/* ClaimDrop API adapter — the ONLY file that knows the wire format.
 * Implements ~/workspace/claimdrop-planning/API.md (core agent's contract):
 *   GET  /api/health                 {ok, mode, network, asset:{code,issuer}, sponsor}
 *   POST /api/campaigns              {title, csv, expiryDays, assetCode}
 *                                    -> 201 {campaign, recipients:[{...,claimCode,claimUrl}]} (codes ONCE)
 *   GET  /api/campaigns              {campaigns:[summary]}
 *   GET  /api/campaigns/:id          {campaign, recipients} (no codes)
 *   GET  /api/campaigns/:id/share-card
 *   POST /api/claim/preview          {campaignId, recipientId, code}
 *   POST /api/claim                  {campaignId, recipientId, code}
 *                                    -> {status, account, txHash, explorer|null, simulated, recipientSecret, warning}
 *   POST /api/pay                    {campaignId, recipientId, code, destination, amount} (fee-bump)
 *   POST /api/campaigns/:id/reclaim  {recipientId?}
 *   GET  /api/proof                  {available, network, txs:[{step,hash,explorer,ledger}], checks, notes}
 * Modes: "testnet" = real txs; "demo-simulated" = local simulation, hashes are
 * digests, explorer is null — UI must never present those as on-chain.
 * Sender endpoints may need x-admin-token (sessionStorage 'cd-admin-token').
 *
 * If the server is unreachable entirely (page opened without it), fall back to
 * clearly-labelled DEMO data (state.mock) so the UI can be reviewed. A server
 * that answers with an HTTP error is never masked by mock data:
 * unreachable is not the same as failed, and neither is hidden. */

export const state = { mock: false, mode: null, network: 'testnet' };
const TIMEOUT_MS = 6000;
const listeners = new Set();
export function onMockChange(fn) { listeners.add(fn); }
function setMock(v) { if (state.mock !== v) { state.mock = v; listeners.forEach((f) => f(v)); } }

export function setAdminToken(t) {
  try { t ? sessionStorage.setItem('cd-admin-token', t) : sessionStorage.removeItem('cd-admin-token'); } catch { /* private mode */ }
}
function adminToken() { try { return sessionStorage.getItem('cd-admin-token') || ''; } catch { return ''; } }

async function request(path, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeout || TIMEOUT_MS);
  let res;
  try {
    res = await fetch(path, {
      ...opts, signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        ...(adminToken() ? { 'x-admin-token': adminToken() } : {}),
        ...(opts.headers || {}),
      },
    });
  } catch {
    clearTimeout(t);
    const err = new Error('unreachable'); err.kind = 'unreachable'; throw err;
  }
  clearTimeout(t);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    if (data === null) { const e = new Error('unreachable'); e.kind = 'unreachable'; throw e; } // static host / no API
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.kind = 'http'; err.status = res.status; err.data = data;
    err.rowErrors = (data && data.rowErrors) || null;
    throw err;
  }
  if (data === null && text) { const e = new Error('unreachable'); e.kind = 'unreachable'; throw e; }
  return data;
}

/* ---------- normalizers ---------- */
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const str = (v, d = '') => (v == null ? d : String(v));
const assetCode = (a) => (a && typeof a === 'object' ? str(a.code, 'XLM') : str(a, 'XLM'));

function normRecipient(r = {}) {
  return {
    id: str(r.id), name: str(r.name, 'Recipient'), contact: str(r.contact),
    amount: num(r.amount), status: str(r.status, 'pending').toLowerCase(),
    claimCode: str(r.claimCode), claimUrl: str(r.claimUrl),
    account: str(r.account), balanceId: str(r.balanceId),
    txHash: str(r.claimTx ?? r.txHash), reclaimTx: str(r.reclaimTx),
    claimedAt: r.claimedAt ?? null,
  };
}
function normCampaign(c = {}, recipients = null) {
  const recips = recipients ? recipients.map(normRecipient)
    : Array.isArray(c.recipients) ? c.recipients.map(normRecipient) : null;
  const count = (s) => (recips ? recips.filter((r) => r.status === s).length : null);
  const pending = num(c.pending ?? count('pending') ?? 0);
  const expired = num(c.expired ?? count('expired') ?? 0);
  return {
    id: str(c.id), name: str(c.title ?? c.name, 'Untitled campaign'),
    mode: str(c.mode, state.mode || 'demo-simulated'),
    asset: assetCode(c.asset ?? c.assetCode),
    createdAt: c.createdAt ?? null, expiresAt: c.expiresAt ?? null,
    totalAmount: num(c.totalAmount ?? c.total_amount ?? (recips ? recips.reduce((a, r) => a + r.amount, 0) : 0)),
    claimedAmount: num(c.claimedAmount ?? 0),
    recipientCount: num(c.total ?? c.recipientCount ?? (recips ? recips.length : 0)),
    claimedCount: num(c.claimed ?? count('claimed') ?? 0),
    pendingCount: pending, expiredCount: expired,
    reclaimedCount: num(c.reclaimed ?? count('reclaimed') ?? 0),
    status: pending > 0 ? 'active' : expired > 0 ? 'closing' : 'complete',
    recipients: recips,
  };
}
const normClaim = (d = {}) => ({
  status: str(d.status, 'pending').toLowerCase(),
  name: str(d.name), amount: num(d.amount), asset: assetCode(d.asset),
  expiresAt: d.expiresAt ?? null, account: str(d.account),
  txHash: str(d.txHash), explorer: d.explorer || null,
  simulated: d.simulated === true || d.mode === 'demo-simulated',
  recipientSecret: str(d.recipientSecret), warning: str(d.warning),
});

async function withFallback(realFn, mockFn) {
  try { const out = await realFn(); setMock(false); return out; }
  catch (e) {
    if (e.kind === 'unreachable') { setMock(true); state.mode = 'demo-simulated'; return mockFn(); }
    throw e;
  }
}

export const api = {
  health: () => withFallback(
    async () => {
      const d = await request('/api/health');
      state.mode = str(d.mode, 'demo-simulated'); state.network = str(d.network, 'testnet');
      return { ok: d.ok !== false, mode: state.mode, network: state.network, asset: assetCode(d.asset), sponsor: d.sponsor || null, autoSponsor: d.autoSponsor === true, caps: d.caps || null };
    },
    () => ({ ok: true, mode: 'demo-simulated', network: 'testnet', asset: 'XLM', sponsor: null }),
  ),

  campaigns: () => withFallback(
    async () => ((await request('/api/campaigns')).campaigns || []).map((c) => normCampaign(c)),
    () => mockCampaigns().map((c) => normCampaign(c, c.recipients)),
  ),

  campaign: (id) => withFallback(
    async () => { const d = await request(`/api/campaigns/${encodeURIComponent(id)}`); return normCampaign(d.campaign || d, d.recipients); },
    () => {
      const c = mockCampaigns().find((x) => x.id === id);
      if (!c) { const e = new Error('Campaign not found in demo data.'); e.kind = 'http'; e.status = 404; throw e; }
      return normCampaign(c, c.recipients.map(({ claimCode, claimUrl, ...r }) => r)); // codes never re-shown
    },
  ),

  /* payload: {title, csv, expiryDays, assetCode, recipients(for mock only)} */
  createCampaign: ({ recipients, ...payload }) => withFallback(
    async () => {
      const d = await request('/api/campaigns', { method: 'POST', body: JSON.stringify(payload), timeout: 60000 });
      return { campaign: normCampaign(d.campaign || {}, d.recipients), recipients: (d.recipients || []).map(normRecipient) };
    },
    () => mockCreate(payload, recipients || []),
  ),

  reclaim: (id, recipientId) => withFallback(
    async () => request(`/api/campaigns/${encodeURIComponent(id)}/reclaim`, {
      method: 'POST', body: JSON.stringify(recipientId ? { recipientId } : {}), timeout: 60000,
    }),
    () => mockReclaim(id),
  ),

  claimPreview: (ref) => withFallback(
    async () => normClaim(await request('/api/claim/preview', { method: 'POST', body: JSON.stringify(ref) })),
    () => mockClaimPreview(ref),
  ),

  claimExecute: (ref) => withFallback(
    async () => normClaim(await request('/api/claim', { method: 'POST', body: JSON.stringify(ref), timeout: 90000 })),
    () => mockClaimExecute(ref),
  ),

  pay: (ref) => withFallback(
    async () => {
      const d = await request('/api/pay', { method: 'POST', body: JSON.stringify(ref), timeout: 90000 });
      return { txHash: str(d.txHash), innerTxHash: str(d.innerTxHash), explorer: d.explorer || null, simulated: d.simulated === true };
    },
    async () => { await sleep(1400); return { txHash: fakeHash(77), innerTxHash: fakeHash(78), explorer: null, simulated: true }; },
  ),

  proof: () => withFallback(
    async () => {
      const d = await request('/api/proof');
      if (!d || d.available === false) return { available: false, txs: [], checks: {}, notes: [] };
      return {
        available: true, network: str(d.network, 'testnet'), generatedAt: d.generatedAt ?? null,
        asset: assetCode(d.asset), accounts: d.accounts || {},
        txs: (d.txs || []).map((t) => ({
          label: str(t.step ?? t.label, 'Transaction'), hash: str(t.hash),
          explorer: t.explorer || null, ledger: t.ledger ?? null,
        })),
        checks: d.checks || {}, notes: Array.isArray(d.notes) ? d.notes : [],
      };
    },
    () => mockProof(),
  ),
};

/* ================= DEMO DATA (server unreachable only) =================
   Sample campaigns for UI review; banner-labelled. Demo claim refs:
   code demo-claim (pending), demo-claimed, demo-expired. */
const DAY = 864e5, now = Date.now();
const iso = (t) => new Date(t).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeHash = (seed) => Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(seed * 7 + i * 13) % 16]).join('');
const fakeAcct = (seed) => 'G' + Array.from({ length: 55 }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(seed * 11 + i * 7) % 32]).join('');

let mockDb = null;
function mockCampaigns() {
  if (mockDb) return mockDb;
  const mk = (cid, rows) => rows.map(([name, amount, status], i) => ({
    id: `${cid}-r${i + 1}`, name, contact: '', amount, status,
    claimCode: cid === 'c1' && i === 0 ? 'demo-claim' : cid === 'c1' && i === 1 ? 'demo-claimed'
      : cid === 'c3' && i === 0 ? 'demo-expired' : `demo-${cid}-${i + 1}`,
    account: fakeAcct(cid.charCodeAt(1) * 10 + i), balanceId: fakeHash(cid.charCodeAt(1) * 3 + i),
    claimTx: status === 'claimed' ? fakeHash(cid.charCodeAt(1) * 10 + i) : '',
    claimedAt: status === 'claimed' ? iso(now - (i + 2) * 36e5) : null,
  }));
  const base = [
    { id: 'c1', title: 'Community grants — December', asset: 'XLM', createdAt: iso(now - 3 * DAY), expiresAt: iso(now + 11 * DAY),
      recipients: mk('c1', [['Adaeze O.', 250, 'pending'], ['Tunde B.', 250, 'claimed'], ['Fatima S.', 180, 'claimed'],
        ['Chidi E.', 180, 'pending'], ['Blessing A.', 120, 'claimed'], ['Yusuf M.', 120, 'pending'],
        ['Ngozi K.', 90, 'pending'], ['Segun F.', 90, 'claimed']]) },
    { id: 'c2', title: 'Contributor payroll — week 50', asset: 'CDROP', createdAt: iso(now - 6 * DAY), expiresAt: iso(now + 8 * DAY),
      recipients: mk('c2', [['Moderator pool', 400, 'claimed'], ['Designer', 350, 'claimed'], ['Writer', 200, 'pending'],
        ['Translator (FR)', 150, 'pending'], ['Community lead', 300, 'claimed']]) },
    { id: 'c3', title: 'Hackathon travel stipends', asset: 'XLM', createdAt: iso(now - 24 * DAY), expiresAt: iso(now - 2 * DAY),
      recipients: mk('c3', [['Team North', 500, 'expired'], ['Team South', 500, 'claimed'],
        ['Team East', 500, 'claimed'], ['Team West', 500, 'expired']]) },
  ];
  for (const c of base) {
    c.mode = 'demo-simulated';
    c.total = c.recipients.length;
    c.totalAmount = c.recipients.reduce((a, r) => a + r.amount, 0);
    c.claimed = c.recipients.filter((r) => r.status === 'claimed').length;
    c.pending = c.recipients.filter((r) => r.status === 'pending').length;
    c.expired = c.recipients.filter((r) => r.status === 'expired').length;
    c.reclaimed = 0;
    c.claimedAmount = c.recipients.filter((r) => r.status === 'claimed').reduce((a, r) => a + r.amount, 0);
  }
  mockDb = base;
  return mockDb;
}
const recount = (c) => {
  c.claimed = c.recipients.filter((r) => r.status === 'claimed').length;
  c.pending = c.recipients.filter((r) => r.status === 'pending').length;
  c.expired = c.recipients.filter((r) => r.status === 'expired').length;
  c.reclaimed = c.recipients.filter((r) => r.status === 'reclaimed').length;
};
function findMock(ref) {
  for (const c of mockCampaigns()) {
    const r = c.recipients.find((x) =>
      (ref.code && x.claimCode === ref.code) || (ref.recipientId && x.id === ref.recipientId && c.id === ref.campaignId));
    if (r) return { campaign: c, recipient: r };
  }
  return null;
}
function mockClaimPreview(ref) {
  const hit = findMock(ref);
  if (!hit) { const e = new Error('That claim code isn’t in the demo data. Try demo-claim.'); e.kind = 'http'; e.status = 404; throw e; }
  const { campaign: c, recipient: r } = hit;
  return normClaim({ status: r.status, name: r.name, amount: r.amount, asset: c.asset, expiresAt: c.expiresAt, account: r.account, simulated: true });
}
async function mockClaimExecute(ref) {
  const hit = findMock(ref);
  if (!hit) { const e = new Error('That claim code isn’t in the demo data.'); e.kind = 'http'; e.status = 404; throw e; }
  const { campaign: c, recipient: r } = hit;
  if (r.status !== 'pending') { const e = new Error(`This payment is already ${r.status}.`); e.kind = 'http'; e.status = 409; throw e; }
  await sleep(2600);
  r.status = 'claimed'; r.claimTx = fakeHash(42); r.claimedAt = iso(Date.now()); recount(c);
  return normClaim({
    status: 'claimed', name: r.name, amount: r.amount, asset: c.asset, expiresAt: c.expiresAt,
    account: r.account, txHash: r.claimTx, explorer: null, simulated: true,
    recipientSecret: 'S' + fakeAcct(43).slice(1),
    warning: 'Demo secret — save your real secret key somewhere safe; anyone with the claim link or this secret can spend the funds.',
  });
}
function mockCreate(payload, recipients) {
  const id = `c${mockCampaigns().length + 1}`;
  const recips = recipients.map((r, i) => ({
    id: `${id}-r${i + 1}`, name: r.name, contact: r.contact || '', amount: num(r.amount),
    status: 'pending', claimCode: `demo-${id}-${i + 1}`,
    claimUrl: `/claim.html#c=${id}&r=${id}-r${i + 1}&k=demo-${id}-${i + 1}`,
    account: fakeAcct(60 + i), balanceId: fakeHash(60 + i), claimTx: '', claimedAt: null,
  }));
  const c = {
    id, title: payload.title || 'Untitled campaign', mode: 'demo-simulated',
    asset: payload.assetCode || 'XLM', createdAt: iso(Date.now()),
    expiresAt: iso(Date.now() + num(payload.expiryDays, 14) * DAY), recipients: recips,
    total: recips.length, totalAmount: recips.reduce((a, r) => a + r.amount, 0), claimedAmount: 0,
  };
  recount(c);
  mockDb.unshift(c);
  return { campaign: normCampaign(c, recips), recipients: recips.map(normRecipient) };
}
function mockReclaim(id) {
  const c = mockCampaigns().find((x) => x.id === id);
  const reclaimed = [];
  if (c) for (const r of c.recipients) if (r.status === 'expired') { r.status = 'reclaimed'; reclaimed.push({ recipientId: r.id, txHash: fakeHash(90), explorer: null, simulated: true }); }
  if (c) recount(c);
  return { ok: true, reclaimed, skipped: [] };
}
function mockProof() {
  const txs = [];
  for (const c of mockCampaigns()) {
    txs.push({ label: `Campaign funded — ${c.title}`, hash: fakeHash(c.id.charCodeAt(1)), explorer: null, ledger: null });
    for (const r of c.recipients.filter((x) => x.status === 'claimed')) {
      txs.push({ label: `Claim by ${r.name} (sponsored, one tx)`, hash: r.claimTx, explorer: null, ledger: null });
    }
  }
  return {
    available: true, network: 'testnet', generatedAt: iso(Date.now()), asset: 'XLM', accounts: {}, txs,
    checks: { 'demo data': 'sample hashes — not on-chain' },
    notes: ['Demo data: the server was unreachable, so this proof list is illustrative only.'],
  };
}
