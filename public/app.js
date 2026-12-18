/* ClaimDrop UI — hash-routed SPA, zero dependencies.
   All wire-format knowledge lives in api.js; this file only renders. */
import { api, state, onMockChange, setAdminToken } from './api.js';
/* Claim links are returned ONCE at creation — kept in memory only, never stored. */
const createdLinks = new Map(); // campaignId -> recipients with claimUrl

const app = document.getElementById('app');
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let timers = [];
const every = (ms, fn) => { const id = setInterval(fn, ms); timers.push(id); return id; };
const clearTimers = () => { timers.forEach(clearInterval); timers = []; };

/* ---------- formatting ---------- */
const fmtAmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 7 });
const fmtDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};
const fmtDateTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};
const shortHash = (h) => (h && h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h || '—');
const shortAcct = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-5)}` : a || '—');
const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${encodeURIComponent(h)}`;
const claimLink = (r) => r.claimUrl ? new URL(r.claimUrl, location.origin).href : '';
const txLink = (hash, mode) => (hash && mode === 'testnet' ? explorerTx(hash) : null);
const pill = (s) => `<span class="pill ${esc(s)}">${esc(s)}</span>`;

function toast(msg, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function copyText(text, label = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(`${label} — ready to paste.`); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(`${label} — ready to paste.`); }
    catch { toast('Copy failed — long-press the link to copy it manually.', true); }
    ta.remove();
  }
}

/* animated counters (instant under reduced-motion) */
function animateCounters(root = app) {
  root.querySelectorAll('[data-count]').forEach((el) => {
    const target = Number(el.dataset.count) || 0;
    const suffix = el.dataset.suffix || '';
    if (reducedMotion || target === 0) { el.textContent = fmtAmt(target) + suffix; return; }
    const t0 = performance.now(), dur = 750;
    const tick = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      el.textContent = fmtAmt(Math.round(target * (1 - Math.pow(1 - p, 3)))) + suffix;
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const skeleton = (rows = 4) => `
  <div class="panel" aria-busy="true" aria-label="Loading">
    <div class="skel" style="width:38%;height:26px;margin-bottom:16px"></div>
    ${Array.from({ length: rows }, () => `<div class="skel" style="height:18px;margin-bottom:11px"></div>`).join('')}
  </div>`;

function errorBox(title, body, retryHash) {
  return `<div class="panel state-box" role="alert">
    <h2>${esc(title)}</h2><p class="muted">${esc(body)}</p>
    ${retryHash ? `<p style="margin-top:18px"><a class="btn" href="${esc(retryHash)}">Try again</a></p>` : ''}
  </div>`;
}
/* unreachable ≠ failed: say which one happened */
function describeError(e) {
  if (e && e.kind === 'unreachable') return ['Couldn’t reach the ClaimDrop server', 'That’s a connection problem, not a failed claim — nothing was submitted. Check your connection and try again.'];
  if (e && e.status === 404) return ['Not found', e.message || 'That link doesn’t match anything we know. Check you copied the whole link.'];
  return ['Something went wrong', (e && e.message) || 'Unknown error. Nothing was submitted — it’s safe to retry.'];
}

/* ---------- header status + ticker ---------- */
async function refreshStatus() {
  const dot = $('[data-status-dot]'), label = $('[data-status-state]');
  try {
    const h = await api.health();
    // Recipients opening a claim link should not fetch the sender's campaign
    // list (titles/totals in the ticker), and with ADMIN_TOKEN set that call
    // 401s — which used to mislabel a healthy server as UNREACHABLE.
    let campaigns = [];
    if (!location.hash.includes('k=')) {
      try { campaigns = await api.campaigns(); } catch { campaigns = []; }
    }
    const totals = {
      claimed: campaigns.reduce((a, c) => a + c.claimedCount, 0),
      pending: campaigns.reduce((a, c) => a + c.pendingCount, 0),
      expired: campaigns.reduce((a, c) => a + c.expiredCount + c.reclaimedCount, 0),
    };
    dot.className = `status-dot ${state.mock || h.mode !== 'testnet' ? 'demo' : 'live'}`;
    label.textContent = state.mock ? 'DEMO DATA' : h.mode.toUpperCase();
    const banner = $('[data-mock-banner]');
    if (state.mock) {
      banner.innerHTML = '<strong>Demo data</strong> — the ClaimDrop server isn’t reachable from this page yet, so you’re seeing sample campaigns. Nothing here is on-chain. The UI switches to live data automatically once the API answers.';
      banner.hidden = false;
    } else if (h.mode === 'demo-simulated') {
      banner.innerHTML = '<strong>Demo-simulated mode</strong> — the server has no sponsor key configured, so flows are simulated locally. Hashes are digests, not on-chain transactions.';
      banner.hidden = false;
    } else if (h.autoSponsor) {
      const caps = h.caps ? ` Demo caps: max ${h.caps.maxRecipients} recipients, ${h.caps.maxAmountPerRecipient} per recipient, ${h.caps.maxTotal} per campaign.` : '';
      banner.innerHTML = `<strong>Hosted testnet demo</strong> — real Stellar testnet transactions, but the sponsor is auto-generated and Friendbot-funded (testnet only, valueless). Anyone can create a small demo campaign.${caps}`;
      banner.hidden = false;
    } else banner.hidden = true;
    $('[data-status-campaigns]').textContent = campaigns.length || '—';
    $('[data-status-claimed]').textContent = campaigns.length ? `${totals.claimed} claimed · ${totals.pending} pending` : '—';
    $('[data-status-updated]').textContent = fmtDateTime(new Date().toISOString());
    renderTicker(campaigns, totals);
    return { h, campaigns };
  } catch {
    dot.className = 'status-dot down';
    label.textContent = 'UNREACHABLE';
    return null;
  }
}
function renderTicker(campaigns, s) {
  const wrap = $('[data-ticker]'), track = $('[data-ticker-track]');
  if (!campaigns.length) { wrap.hidden = true; return; }
  const items = [
    `<span class="tick-item">NETWORK <b>STELLAR TESTNET</b></span>`,
    `<span class="tick-item">RECIPIENT NEEDS <b>0 XLM</b></span>`,
    `<span class="tick-item">CLAIMED <b class="up">${s.claimed}</b></span>`,
    `<span class="tick-item">PENDING <b class="warn">${s.pending}</b></span>`,
    `<span class="tick-item">EXPIRED <b>${s.expired}</b></span>`,
    ...campaigns.map((c) => `<span class="tick-item">${esc(c.name.toUpperCase())} <b>${fmtAmt(c.totalAmount)} ${esc(c.asset)}</b> · ${c.claimedCount}/${c.recipientCount} CLAIMED</span>`),
  ].join('');
  track.innerHTML = items + items; /* doubled for a seamless loop */
  wrap.hidden = false;
}
onMockChange(() => refreshStatus());

/* ---------- sortable table helper (keyboard: real <button>s in <th>) ---------- */
function sortHeader(key, label, sort, align = '') {
  const active = sort.key === key;
  const arrow = active ? (sort.dir === 1 ? '▲' : '▼') : '';
  return `<th class="${align}" ${active ? `aria-sort="${sort.dir === 1 ? 'ascending' : 'descending'}"` : ''}>
    <button type="button" class="sort-btn" data-sort="${key}" aria-label="Sort by ${esc(label)}">${esc(label)}<span class="arrow" aria-hidden="true">${arrow}</span></button></th>`;
}
function wireSort(root, sort, rerender) {
  root.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.sort;
    if (sort.key === k) sort.dir *= -1; else { sort.key = k; sort.dir = 1; }
    rerender();
  }));
}
const byKey = (sort) => (a, b) => {
  const x = a[sort.key], y = b[sort.key];
  const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''));
  return c * sort.dir;
};
const progressBar = (c) => {
  const t = Math.max(1, c.recipientCount);
  return `<div class="progress" role="img" aria-label="${c.claimedCount} claimed, ${c.pendingCount} pending, ${c.expiredCount} expired of ${c.recipientCount}">
    <i class="p-claimed" style="width:${(c.claimedCount / t) * 100}%"></i>
    <i class="p-pending" style="width:${(c.pendingCount / t) * 100}%"></i>
    <i class="p-expired" style="width:${(c.expiredCount / t) * 100}%"></i></div>`;
};

/* ================= DASHBOARD ================= */
async function viewDashboard() {
  app.innerHTML = skeleton(6);
  let campaigns;
  try { campaigns = await api.campaigns(); }
  catch (e) {
    if (e.status === 401 || e.status === 403) { viewAdminToken(() => viewDashboard()); return; }
    const [t, b] = describeError(e); app.innerHTML = errorBox(t, b, '#/dashboard'); return;
  }

  const claimed = campaigns.reduce((a, c) => a + c.claimedCount, 0);
  const pending = campaigns.reduce((a, c) => a + c.pendingCount, 0);
  const expired = campaigns.reduce((a, c) => a + c.expiredCount + c.reclaimedCount, 0);
  const recipients = campaigns.reduce((a, c) => a + c.recipientCount, 0);
  const rate = recipients ? Math.round((claimed / recipients) * 100) : 0;
  const sort = { key: 'createdAt', dir: -1 };

  const render = () => {
    const rows = [...campaigns].sort(byKey(sort)).map((c) => `
      <tr>
        <td><a class="camp-name" href="#/campaign/${encodeURIComponent(c.id)}">${esc(c.name)}</a>
          <div class="dim small">created ${fmtDate(c.createdAt)} · ${esc(c.mode)}</div></td>
        <td class="r num"><b>${fmtAmt(c.totalAmount)}</b> <span class="dim">${esc(c.asset)}</span></td>
        <td class="r num">${c.recipientCount}</td>
        <td style="min-width:150px">${progressBar(c)}
          <div class="dim small num" style="margin-top:5px">${c.claimedCount} claimed · ${c.pendingCount} pending${c.expiredCount ? ` · ${c.expiredCount} expired` : ''}${c.reclaimedCount ? ` · ${c.reclaimedCount} reclaimed` : ''}</div></td>
        <td>${pill(c.status)}</td>
        <td class="num">${fmtDate(c.expiresAt)}</td>
        <td class="r"><a class="btn small" href="#/campaign/${encodeURIComponent(c.id)}">Open</a></td>
      </tr>`).join('');

    app.innerHTML = `
      <section class="hero">
        <div>
          <p class="eyebrow">Stellar testnet · claimable balances</p>
          <h1>Send money people can claim with <span class="grad">zero XLM</span> and no wallet.</h1>
          <p class="lede">Upload a CSV. ClaimDrop locks each payment as a Stellar <b>claimable balance</b> and gives you a claim link per person.
          They open it, tap once, and a <b>sponsored account</b> is created for them — reserves and fees covered by fee-bump. Nothing to install, nothing to fund first.</p>
          <div class="row">
            <a class="btn primary" href="#/create">＋ New campaign</a>
            ${state.mock ? '<a class="btn" href="#/claim/demo-claim">Try a demo claim →</a>' : '<a class="btn" href="#/proof">See on-chain proof</a>'}
          </div>
        </div>
        <div class="how" aria-label="How it works">
          <div class="how-step"><span class="n">1</span><p><b>Sender uploads a CSV</b> — names and amounts. Claimable balances are created on testnet.</p></div>
          <div class="how-step"><span class="n">2</span><p><b>Each person gets a private link.</b> It’s a bearer link — treat it like cash, send it privately.</p></div>
          <div class="how-step"><span class="n">3</span><p><b>One tap to claim.</b> Sponsored account + trustline + claim in one flow, fees bumped by the sender.</p></div>
        </div>
      </section>

      <section class="stats" aria-label="Totals">
        <div class="stat"><div class="label">Campaigns</div><div class="value" data-count="${campaigns.length}">0</div><div class="sub">${recipients} recipients total</div></div>
        <div class="stat claimed"><div class="label">Claimed</div><div class="value" data-count="${claimed}">0</div><div class="sub">${rate}% claim rate</div></div>
        <div class="stat pending"><div class="label">Pending</div><div class="value" data-count="${pending}">0</div><div class="sub">links not opened yet</div></div>
        <div class="stat expired"><div class="label">Expired</div><div class="value" data-count="${expired}">0</div><div class="sub">returned to sender</div></div>
      </section>

      <section class="panel" style="padding:0;overflow:hidden">
        <div class="row spread" style="padding:18px 20px 6px">
          <h2 style="margin:0">Campaigns</h2>
          <a class="btn small primary" href="#/create">＋ New campaign</a>
        </div>
        ${campaigns.length ? `<div class="table-wrap" style="border:0;border-radius:0">
          <table aria-label="Campaigns">
            <thead><tr>
              ${sortHeader('name', 'Campaign', sort)}
              ${sortHeader('totalAmount', 'Total', sort, 'r')}
              ${sortHeader('recipientCount', 'People', sort, 'r')}
              <th>Progress</th><th>Status</th>
              ${sortHeader('expiresAt', 'Expires', sort)}
              <th class="r"><span class="dim">—</span></th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table></div>`
        : `<div class="empty"><div class="big">No campaigns yet</div>
            <p>Create your first one from a CSV — it takes about a minute.</p>
            <p><a class="btn primary" href="#/create">＋ New campaign</a></p></div>`}
      </section>`;
    wireSort(app, sort, render);
    animateCounters(app);
  };
  render();
}

/* ================= CREATE CAMPAIGN ================= */
const SAMPLE_CSV = `name,amount,contact
Adaeze O.,250,adaeze@example.com
Tunde B.,250,
Fatima S.,180,fatima@example.com
Chidi E.,180,
Blessing A.,120,`;

function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const src = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell); rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function validateCSV(text) {
  const raw = parseCSV(text);
  const errors = [], recipients = [];
  if (!raw.length) return { recipients, errors: ['The CSV is empty. Add at least one row: name,amount'] };
  let start = 0, cols = { name: 0, amount: 1, contact: 2 };
  const head = raw[0].map((c) => c.trim().toLowerCase());
  if (head.some((h) => ['name', 'amount', 'contact', 'email', 'recipient'].includes(h))) {
    start = 1;
    cols = {
      name: Math.max(0, head.findIndex((h) => ['name', 'recipient'].includes(h))),
      amount: head.indexOf('amount'),
      contact: head.findIndex((h) => ['contact', 'email', 'phone'].includes(h)),
    };
    if (cols.amount < 0) errors.push('Header row found but no "amount" column. Use: name,amount,contact');
  }
  const seen = new Map();
  for (let i = start; i < raw.length; i++) {
    const line = i + 1, r = raw[i];
    const name = (r[cols.name] || '').trim();
    const amountRaw = (r[cols.amount] || '').trim().replace(/,/g, '');
    const amount = Number(amountRaw);
    const contact = cols.contact >= 0 ? (r[cols.contact] || '').trim() : '';
    if (!name) { errors.push(`Line ${line}: name is missing.`); continue; }
    if (!amountRaw || !Number.isFinite(amount)) { errors.push(`Line ${line} (${name}): "${amountRaw || '—'}" is not a number.`); continue; }
    if (amount <= 0) { errors.push(`Line ${line} (${name}): amount must be more than 0.`); continue; }
    if (seen.has(name.toLowerCase())) errors.push(`Line ${line}: "${name}" appears twice (also line ${seen.get(name.toLowerCase())}) — both rows will get separate links.`);
    seen.set(name.toLowerCase(), line);
    recipients.push({ name, amount, contact });
  }
  if (recipients.length > 500) errors.push(`That’s ${recipients.length} recipients — the limit per campaign is 500. Split it into two campaigns.`);
  return { recipients, errors };
}

function viewCreate() {
  app.innerHTML = `
    <p class="eyebrow">New campaign</p>
    <h1>CSV in. <span class="grad">Claim links out.</span></h1>
    <p class="lede">One row per person: <code>name,amount</code> and an optional contact. Recipients don’t need a Stellar account or any XLM — that’s the whole point.</p>
    <form id="create-form" novalidate>
      <section class="panel">
        <div class="form-grid">
          <label class="field"><span>Campaign name</span>
            <input type="text" id="f-name" placeholder="Community grants — December" maxlength="80" required></label>
          <label class="field"><span>Asset</span>
            <select id="f-asset"><option value="CDROP">CDROP (ClaimDrop testnet asset)</option><option value="XLM">XLM (native, testnet)</option></select></label>
          <label class="field"><span>Links expire after</span>
            <select id="f-expiry"><option value="7">7 days</option><option value="14" selected>14 days</option><option value="30">30 days</option></select></label>
        </div>
        <p class="small muted" style="margin:2px 0 0">Unclaimed balances return to you after expiry. Testnet funds only — no real value moves.</p>
      </section>

      <section class="panel">
        <h2>Recipients</h2>
        <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Upload a CSV file">
          <p style="margin:0 0 4px"><b style="color:var(--text)">Drop a .csv file here</b> or click to choose one</p>
          <p class="small" style="margin:0">Columns: name, amount, contact (optional). Max 500 people.</p>
          <input type="file" id="f-file" accept=".csv,text/csv,text/plain">
        </div>
        <p class="row spread" style="margin:16px 0 8px">
          <span class="small muted">…or paste rows:</span>
          <button type="button" class="btn small" id="btn-sample">Use sample rows</button>
        </p>
        <label class="field" style="margin:0"><span class="sr-only" style="position:absolute;left:-9999px">Recipient CSV</span>
          <textarea id="f-csv" spellcheck="false" placeholder="name,amount,contact&#10;Adaeze O.,250,adaeze@example.com&#10;Tunde B.,250,"></textarea></label>
        <div id="csv-feedback" aria-live="polite"></div>
      </section>

      <div class="row spread" style="margin-top:18px">
        <a class="btn" href="#/dashboard">← Dashboard</a>
        <button type="submit" class="btn primary" id="btn-create" disabled>Create campaign &amp; claim links</button>
      </div>
      <p class="small dim" style="text-align:right">Creating locks the total as claimable balances on testnet.</p>
    </form>`;

  const csvEl = $('#f-csv'), feedback = $('#csv-feedback'), createBtn = $('#btn-create');
  api.health().then((h) => { /* default to the server's configured asset */
    const sel = $('#f-asset');
    if (sel && h.asset && ![...sel.options].some((o) => o.value === h.asset)) {
      sel.insertAdjacentHTML('afterbegin', `<option value="${esc(h.asset)}">${esc(h.asset)} (server asset)</option>`);
    }
    if (sel && h.asset) { sel.value = h.asset; [...sel.options].forEach((o) => { o.disabled = o.value !== h.asset; }); } /* server supports one configured asset only */
  }).catch(() => {});
  let parsed = { recipients: [], errors: [] };

  const refreshPreview = () => {
    const text = csvEl.value.trim();
    if (!text) { feedback.innerHTML = ''; createBtn.disabled = true; parsed = { recipients: [], errors: [] }; return; }
    parsed = validateCSV(text);
    const asset = $('#f-asset').value;
    const total = parsed.recipients.reduce((a, r) => a + r.amount, 0);
    const hardErrors = parsed.errors.filter((e) => !e.includes('appears twice'));
    const warnings = parsed.errors.filter((e) => e.includes('appears twice'));
    feedback.innerHTML = `
      ${hardErrors.length ? `<div class="error-list" role="alert"><b>Fix these rows first:</b><ul>${hardErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${warnings.length ? `<div class="warn-note" style="margin-top:14px"><b>Worth a look:</b><ul style="margin:6px 0 0;padding-left:18px">${warnings.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${parsed.recipients.length ? `
        <div class="row spread" style="margin:16px 0 10px">
          <b>${parsed.recipients.length} ${parsed.recipients.length === 1 ? 'person' : 'people'}</b>
          <span class="mono num">Total <b>${fmtAmt(total)} ${esc(asset)}</b></span>
        </div>
        <div class="table-wrap"><table aria-label="Recipient preview">
          <thead><tr><th>#</th><th>Name</th><th class="r">Amount</th><th>Contact</th></tr></thead>
          <tbody>${parsed.recipients.slice(0, 50).map((r, i) => `<tr>
            <td class="dim num">${i + 1}</td><td><b>${esc(r.name)}</b></td>
            <td class="r num">${fmtAmt(r.amount)} <span class="dim">${esc(asset)}</span></td>
            <td class="muted">${esc(r.contact || '—')}</td></tr>`).join('')}
          ${parsed.recipients.length > 50 ? `<tr><td colspan="4" class="dim">…and ${parsed.recipients.length - 50} more</td></tr>` : ''}
          </tbody></table></div>` : ''}`;
    createBtn.disabled = !(parsed.recipients.length && !hardErrors.length);
  };
  csvEl.addEventListener('input', refreshPreview);
  $('#f-asset').addEventListener('change', refreshPreview);
  $('#btn-sample').addEventListener('click', () => { csvEl.value = SAMPLE_CSV; refreshPreview(); csvEl.focus(); });

  const dz = $('#dropzone'), fileEl = $('#f-file');
  const loadFile = (file) => {
    if (!file) return;
    file.text().then((t) => { csvEl.value = t; refreshPreview(); toast(`Loaded ${file.name} — check the preview below.`); })
      .catch(() => toast('Couldn’t read that file. Paste the rows instead.', true));
  };
  dz.addEventListener('click', () => fileEl.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileEl.click(); } });
  fileEl.addEventListener('change', () => loadFile(fileEl.files[0]));
  ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => loadFile(e.dataTransfer.files[0]));

  $('#create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#f-name').value.trim();
    if (!name) { toast('Give the campaign a name first.', true); $('#f-name').focus(); return; }
    createBtn.disabled = true;
    createBtn.textContent = 'Creating claimable balances…';
    try {
      const { campaign, recipients } = await api.createCampaign({
        title: name, csv: csvEl.value, assetCode: $('#f-asset').value,
        expiryDays: Number($('#f-expiry').value), recipients: parsed.recipients,
      });
      createdLinks.set(campaign.id, recipients);
      viewCreated(campaign, recipients);
    } catch (err) {
      if (err.status === 401 || err.status === 403) { viewAdminToken(() => viewCreate()); return; }
      const [t, b] = describeError(err);
      const rows = err.rowErrors && err.rowErrors.length
        ? ' ' + err.rowErrors.map((r) => `Line ${r.line}: ${r.message}`).join(' ') : '';
      toast(`${t}. ${b}${rows}`, true);
      createBtn.disabled = false;
      createBtn.textContent = 'Create campaign & claim links';
    }
  });
}

/* ---- one-time claim links (returned once by the API, never again) ---- */
function viewCreated(c, recipients) {
  setActiveNav('create');
  const withLinks = recipients.filter((r) => r.claimUrl);
  app.innerHTML = `
    <p class="eyebrow">Campaign created · ${esc(c.mode)}</p>
    <h1>${esc(c.name)} is live.</h1>
    <p class="lede">${fmtAmt(c.totalAmount)} ${esc(c.asset)} locked as claimable balances for ${recipients.length}
    ${recipients.length === 1 ? 'person' : 'people'}. Links expire <b>${fmtDate(c.expiresAt)}</b>.</p>
    <div class="warn-note" style="margin-bottom:18px" role="alert"><b>Copy these links now — they are shown once.</b>
      For safety the server keeps only a hash of each code, so links can’t be shown again.
      Each link is a bearer link: whoever opens it can claim. Send each one privately.</div>
    <section class="panel">
      <div class="row spread" style="margin-bottom:12px">
        <h2 style="margin:0">Claim links</h2>
        <button type="button" class="btn small primary" id="btn-copy-links">Copy all links</button>
      </div>
      <div class="table-wrap"><table aria-label="Claim links">
        <thead><tr><th>Name</th><th class="r">Amount</th><th>Claim link</th><th class="r">Action</th></tr></thead>
        <tbody>${recipients.map((r) => `<tr>
          <td><b>${esc(r.name)}</b>${r.contact ? `<div class="dim small">${esc(r.contact)}</div>` : ''}</td>
          <td class="r num">${fmtAmt(r.amount)} <span class="dim">${esc(c.asset)}</span></td>
          <td><span class="hash">${esc(claimLink(r) || '—')}</span></td>
          <td class="r"><button type="button" class="btn small" data-copy="${esc(claimLink(r))}">Copy</button></td>
        </tr>`).join('')}</tbody></table></div>
      <div class="row" style="margin-top:18px;justify-content:flex-end">
        <a class="btn" href="#/dashboard">Dashboard</a>
        <a class="btn primary" href="#/campaign/${encodeURIComponent(c.id)}">Open campaign →</a>
      </div>
    </section>`;
  app.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, 'Claim link copied')));
  $('#btn-copy-links').addEventListener('click', () => copyText(
    withLinks.map((r) => `${r.name}: ${claimLink(r)}`).join('\n'), 'All claim links copied'));
  refreshStatus();
}

/* ---- admin token gate (only when server sets ADMIN_TOKEN) ---- */
function viewAdminToken(retry) {
  app.innerHTML = `<div class="claim-wrap"><form class="panel state-box" id="token-form" style="text-align:left">
    <h2>Admin token needed</h2>
    <p class="muted">This ClaimDrop server protects sender pages with an admin token.
    Paste it to continue — it stays in this tab’s session only, never in the page or a link.</p>
    <label class="field"><span>Admin token</span>
      <input type="password" id="f-token" autocomplete="off" style="width:100%;background:rgba(6,12,22,.75);border:1px solid var(--line-strong);border-radius:11px;color:var(--text);padding:11px 13px"></label>
    <button class="btn primary big" type="submit">Unlock sender pages</button>
  </form></div>`;
  $('#f-token').focus();
  $('#token-form').addEventListener('submit', (e) => {
    e.preventDefault();
    setAdminToken($('#f-token').value.trim());
    retry();
  });
}

/* ================= SHARE CARDS (SVG, dated, watermarked) ================= */
function shareCardSVG({ kicker, title, big, bigSub, rows }) {
  const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const rowSvg = rows.map(([k, v], i) => `
    <text x="72" y="${452 + i * 44}" font-family="ui-monospace,Consolas,monospace" font-size="19" letter-spacing="3" fill="#7d93ab">${esc(k.toUpperCase())}</text>
    <text x="1128" y="${452 + i * 44}" text-anchor="end" font-family="system-ui,sans-serif" font-size="27" font-weight="700" fill="#e6f0fa">${esc(v)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675" role="img" aria-label="${esc(title)}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2dd4bf"/><stop offset=".55" stop-color="#38bdf8"/><stop offset="1" stop-color="#a78bfa"/>
    </linearGradient>
    <radialGradient id="glow1" cx=".12" cy=".05" r=".75"><stop offset="0" stop-color="#2dd4bf" stop-opacity=".34"/><stop offset="1" stop-color="#2dd4bf" stop-opacity="0"/></radialGradient>
    <radialGradient id="glow2" cx=".92" cy=".1" r=".8"><stop offset="0" stop-color="#a78bfa" stop-opacity=".36"/><stop offset="1" stop-color="#a78bfa" stop-opacity="0"/></radialGradient>
    <pattern id="grid" width="44" height="44" patternUnits="userSpaceOnUse">
      <path d="M44 0H0v44" fill="none" stroke="#7dd3fc" stroke-opacity=".07"/></pattern>
  </defs>
  <rect width="1200" height="675" fill="#060a12"/>
  <rect width="1200" height="675" fill="url(#glow1)"/><rect width="1200" height="675" fill="url(#glow2)"/>
  <rect width="1200" height="675" fill="url(#grid)"/>
  <text x="600" y="400" text-anchor="middle" transform="rotate(-16 600 400)" font-family="system-ui,sans-serif"
    font-size="150" font-weight="800" letter-spacing="10" fill="#7dd3fc" fill-opacity=".055">CLAIMDROP</text>
  <rect x="10" y="10" width="1180" height="655" rx="26" fill="none" stroke="url(#g)" stroke-width="2.5"/>
  <g transform="translate(64,52) scale(1.15)">
    <rect x="3" y="3" width="58" height="58" rx="14" fill="rgba(56,189,248,.08)" stroke="url(#g)" stroke-width="3"/>
    <path d="M14 27a18 13 0 0 1 36 0c-4-3-8-3-12 0-4-3-8-3-12 0-4-3-8-3-12 0Z" fill="url(#g)"/>
    <path d="M17 28 29 42M47 28 35 42M32 27v13" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round" fill="none"/>
    <path d="M32 40c3.4 4 5 6.6 5 9a5 5 0 1 1-10 0c0-2.4 1.6-5 5-9Z" fill="#a78bfa"/>
  </g>
  <text x="152" y="96" font-family="system-ui,sans-serif" font-size="40" font-weight="800" fill="#e6f0fa">Claim<tspan fill="#38bdf8">Drop</tspan></text>
  <text x="154" y="124" font-family="ui-monospace,Consolas,monospace" font-size="15" letter-spacing="3.5" fill="#93a7bd">ZERO-XLM CLAIM LINKS · STELLAR</text>
  <rect x="922" y="62" width="206" height="40" rx="20" fill="rgba(251,191,36,.1)" stroke="#fbbf24" stroke-opacity=".55"/>
  <text x="1025" y="88" text-anchor="middle" font-family="ui-monospace,Consolas,monospace" font-size="17" font-weight="700" letter-spacing="3" fill="#fbbf24">TESTNET</text>
  <text x="72" y="212" font-family="ui-monospace,Consolas,monospace" font-size="19" letter-spacing="4" fill="#38bdf8">${esc(kicker.toUpperCase())}</text>
  <text x="70" y="300" font-family="system-ui,sans-serif" font-size="76" font-weight="800" letter-spacing="-1.5" fill="#e6f0fa">${esc(big)}</text>
  <text x="72" y="348" font-family="system-ui,sans-serif" font-size="28" fill="#93a7bd">${esc(bigSub)}</text>
  <line x1="72" y1="392" x2="1128" y2="392" stroke="#7dd3fc" stroke-opacity=".2"/>
  ${rowSvg}
  <text x="72" y="622" font-family="ui-monospace,Consolas,monospace" font-size="17" letter-spacing="2" fill="#64798f">${esc(date.toUpperCase())} · RECIPIENT NEEDED 0 XLM</text>
  <text x="1128" y="622" text-anchor="end" font-family="ui-monospace,Consolas,monospace" font-size="17" letter-spacing="2" fill="#64798f">SPONSORED + FEE-BUMP</text>
</svg>`;
}

let lastFocus = null;
let closeModal = null; // route() calls this so the keydown listener never leaks
function openCardModal(card, filename) {
  lastFocus = document.activeElement;
  const root = $('#modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" role="dialog" aria-modal="true" aria-label="Share card preview">
        <div class="row spread">
          <h2>Share card</h2>
          <button type="button" class="icon-btn" data-close-btn aria-label="Close preview">✕</button>
        </div>
        <p class="small muted" style="margin:6px 0 0">Dated today, marked testnet. Safe to post — it shows totals, never claim links.</p>
        <div class="card-preview">${shareCardSVG(card)}</div>
        <div class="row" style="justify-content:flex-end">
          <button type="button" class="btn" data-close-btn>Close</button>
          <button type="button" class="btn primary" id="btn-png">Download PNG</button>
        </div>
      </div>
    </div>`;
  const modal = $('.modal', root);
  const close = () => {
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey, true);
    if (closeModal === close) closeModal = null;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  };
  closeModal = close;
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') { /* focus trap */
      const focusables = [...modal.querySelectorAll('button, a[href], input, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0], last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  root.querySelector('[data-close]').addEventListener('click', (e) => { if (e.target.hasAttribute('data-close')) close(); });
  root.querySelectorAll('[data-close-btn]').forEach((b) => b.addEventListener('click', close));
  $('#btn-png', root).addEventListener('click', () => downloadPNG(shareCardSVG(card), filename));
  $('.icon-btn', root).focus();
}

function downloadPNG(svg, filename) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200; canvas.height = 675;
    canvas.getContext('2d').drawImage(img, 0, 0, 1200, 675);
    URL.revokeObjectURL(url);
    canvas.toBlob((blob) => {
      if (!blob) { toast('PNG export failed in this browser.', true); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Share card downloaded.');
    }, 'image/png');
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('PNG export failed in this browser.', true); };
  img.src = url;
}

/* ================= CAMPAIGN DETAIL ================= */
async function viewCampaign(id) {
  app.innerHTML = skeleton(7);
  let c;
  try { c = await api.campaign(id); }
  catch (e) {
    if (e.status === 401 || e.status === 403) { viewAdminToken(() => viewCampaign(id)); return; }
    const [t, b] = describeError(e); app.innerHTML = errorBox(t, b, '#/dashboard'); return;
  }
  const recipients = c.recipients || [];
  const fresh = createdLinks.get(c.id) || [];
  const linkFor = (r) => { const f = fresh.find((x) => x.id === r.id); return f ? claimLink(f) : ''; };
  let filter = 'all';
  const sort = { key: 'name', dir: 1 };

  const render = () => {
    const shown = recipients.filter((r) => filter === 'all' || r.status === filter).sort(byKey(sort));
    const rows = shown.map((r) => `
      <tr>
        <td><b>${esc(r.name)}</b>${r.contact ? `<div class="dim small">${esc(r.contact)}</div>` : ''}</td>
        <td class="r num"><b>${fmtAmt(r.amount)}</b> <span class="dim">${esc(c.asset)}</span></td>
        <td>${pill(r.status)}${r.claimedAt ? `<div class="dim small">${fmtDateTime(r.claimedAt)}</div>` : ''}</td>
        <td>${r.account ? `<span class="hash" title="${esc(r.account)}">${esc(shortAcct(r.account))}</span>` : '<span class="dim">—</span>'}</td>
        <td>${r.txHash ? (txLink(r.txHash, c.mode)
            ? `<a class="hash" href="${txLink(r.txHash, c.mode)}" target="_blank" rel="noopener" title="${esc(r.txHash)}">${esc(shortHash(r.txHash))} ↗</a>`
            : `<span class="hash" title="${esc(r.txHash)}">${esc(shortHash(r.txHash))} <span class="dim">(simulated)</span></span>`)
          : '<span class="dim">—</span>'}</td>
        <td class="r">${r.status === 'pending' && linkFor(r)
          ? `<button type="button" class="btn small" data-copy="${esc(linkFor(r))}">Copy link</button>`
          : r.status === 'claimed'
            ? `<button type="button" class="btn small" data-card="${esc(r.id)}">Proof card</button>`
            : r.status === 'pending' ? '<span class="dim small">link shown once at creation</span>'
            : '<span class="dim small">returned</span>'}</td>
      </tr>`).join('');

    app.innerHTML = `
      <p class="eyebrow"><a href="#/dashboard">← Dashboard</a> · Campaign</p>
      <div class="row spread" style="align-items:flex-start">
        <div>
          <h1>${esc(c.name)}</h1>
          <p class="muted" style="margin:0">Created ${fmtDate(c.createdAt)} · mode <b style="color:var(--text)">${esc(c.mode)}</b> · links expire <b style="color:var(--text)">${fmtDate(c.expiresAt)}</b></p>
        </div>
        <div class="row">
          ${pill(c.status)}
          <button type="button" class="btn small" id="btn-campaign-card">Share card</button>
        </div>
      </div>

      <section class="stats" style="margin-top:22px" aria-label="Campaign totals">
        <div class="stat"><div class="label">Total locked</div><div class="value num">${fmtAmt(c.totalAmount)} <span style="font-size:16px" class="dim">${esc(c.asset)}</span></div><div class="sub">${c.recipientCount} people</div></div>
        <div class="stat claimed"><div class="label">Claimed</div><div class="value" data-count="${c.claimedCount}">0</div><div class="sub">${c.recipientCount ? Math.round((c.claimedCount / c.recipientCount) * 100) : 0}% of recipients</div></div>
        <div class="stat pending"><div class="label">Pending</div><div class="value" data-count="${c.pendingCount}">0</div><div class="sub">links still live</div></div>
        <div class="stat expired"><div class="label">Expired</div><div class="value" data-count="${c.expiredCount}">0</div><div class="sub">returned to sender</div></div>
      </section>

      <section class="panel">
        <div class="row spread">
          <h2 style="margin:0">Recipients</h2>
          <div class="row">
            <div class="chips" role="group" aria-label="Filter by status">
              ${['all', 'claimed', 'pending', 'expired', 'reclaimed'].map((f) =>
                `<button type="button" class="chip" data-filter="${f}" aria-pressed="${filter === f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}
            </div>
            ${fresh.length ? '<button type="button" class="btn small" id="btn-copy-all">Copy all pending links</button>' : ''}
            ${c.expiredCount ? '<button type="button" class="btn small" id="btn-reclaim">Reclaim expired</button>' : ''}
          </div>
        </div>
        <div style="margin:16px 0 4px">${progressBar(c)}
          <div class="legend">
            <span><i style="background:var(--green)"></i>Claimed ${c.claimedCount}</span>
            <span><i style="background:var(--amber)"></i>Pending ${c.pendingCount}</span>
            <span><i style="background:var(--red)"></i>Expired ${c.expiredCount}</span>
          </div>
        </div>
        <p class="warn-note" style="margin:14px 0"><b>Bearer links:</b> anyone holding a link can claim that payment, so links are shown once at creation and only their hashes are stored. Send each link privately — never post links publicly.</p>
        ${shown.length ? `<div class="table-wrap"><table aria-label="Recipients">
          <thead><tr>
            ${sortHeader('name', 'Name', sort)}
            ${sortHeader('amount', 'Amount', sort, 'r')}
            ${sortHeader('status', 'Status', sort)}
            <th>Link / account</th><th>Claim tx</th><th class="r">Action</th>
          </tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="empty"><div class="big">Nobody here</div><p>No recipients are ${esc(filter)} in this campaign.</p></div>`}
      </section>`;

    animateCounters(app);
    app.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.filter; render(); }));
    app.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, 'Claim link copied')));
    const copyAll = $('#btn-copy-all');
    if (copyAll) copyAll.addEventListener('click', () => copyText(
      fresh.filter((r) => { const cur = recipients.find((x) => x.id === r.id); return !cur || cur.status === 'pending'; })
        .map((r) => `${r.name}: ${claimLink(r)}`).join('\n'),
      'All pending links copied'));
    const reclaimBtn = $('#btn-reclaim');
    if (reclaimBtn) reclaimBtn.addEventListener('click', async () => {
      reclaimBtn.disabled = true; reclaimBtn.textContent = 'Reclaiming…';
      try {
        const out = await api.reclaim(c.id);
        toast(`Reclaimed ${out.reclaimed.length} expired ${out.reclaimed.length === 1 ? 'balance' : 'balances'} back to the sender.`);
        viewCampaign(c.id);
      } catch (e) { const [t, b] = describeError(e); toast(`${t}. ${b}`, true); reclaimBtn.disabled = false; reclaimBtn.textContent = 'Reclaim expired'; }
    });
    $('#btn-campaign-card').addEventListener('click', () => openCardModal({
      kicker: 'Campaign progress', title: `${c.name} — ClaimDrop`,
      big: `${c.claimedCount} of ${c.recipientCount} claimed`,
      bigSub: c.name,
      rows: [
        ['Total locked', `${fmtAmt(c.totalAmount)} ${c.asset}`],
        ['Pending', `${c.pendingCount} links live`],
        ['Mode', c.mode],
      ],
    }, 'claimdrop-campaign.png'));
    app.querySelectorAll('[data-card]').forEach((b) => b.addEventListener('click', () => {
      const r = recipients.find((x) => x.id === b.dataset.card);
      if (r) openCardModal(proofCardFor(c, r), 'claimdrop-proof.png');
    }));
    wireSort(app, sort, render);
  };
  render();
}

function proofCardFor(c, r) {
  return {
    kicker: 'Payment claimed', title: `${fmtAmt(r.amount)} ${c.asset} claimed — ClaimDrop`,
    big: `${fmtAmt(r.amount)} ${c.asset}`,
    bigSub: `Claimed by ${r.name} · ${c.name}`,
    rows: [
      ['Campaign', c.name || '—'],
      ['Account', shortAcct(r.account)],
      ['Tx', shortHash(r.txHash)],
    ],
  };
}

/* ================= CLAIM ================= */
const CLAIM_STEPS = [
  ['account', 'Sponsored account created', 'A new Stellar account is opened for you in the same transaction. The sender sponsors its reserves — you need 0 XLM.'],
  ['trustline', 'Trustline added', 'Your account opts in to hold the asset, still under sponsorship.'],
  ['claim', 'Balance claimed', 'The claimable balance moves into your account.'],
  ['feebump', 'Fees covered', 'The sender (sponsor) pays the claim fees, and a fee-bump covers sending onward. You pay nothing.'],
];

function stepsHTML(activeIdx, doneKeys = new Set(), failedKey = null) {
  return `<ol class="steps" aria-label="Claim progress">${CLAIM_STEPS.map(([key, label, desc], i) => {
    const cls = failedKey === key ? 'failed' : doneKeys.has(key) ? 'done' : i === activeIdx ? 'doing' : '';
    const mark = doneKeys.has(key) ? '✓' : failedKey === key ? '✕' : i + 1;
    return `<li class="step ${cls}"><span class="dot" aria-hidden="true">${mark}</span>
      <span><b>${esc(label)}</b><p>${esc(desc)}</p></span></li>`;
  }).join('')}</ol>`;
}

function countdownText(expiresAt) {
  if (!expiresAt) return 'no expiry set';
  const ms = new Date(expiresAt) - Date.now();
  if (ms <= 0) return 'expired';
  const d = Math.floor(ms / 864e5), h = Math.floor((ms % 864e5) / 36e5),
    m = Math.floor((ms % 36e5) / 6e4), s = Math.floor((ms % 6e4) / 1e3);
  return d > 0 ? `${d}d ${h}h ${m}m left` : `${h}h ${m}m ${String(s).padStart(2, '0')}s left`;
}

async function viewClaim(ref) {
  if (!ref || !ref.code) {
    app.innerHTML = `
      <div class="claim-wrap">
        <p class="eyebrow">Claim a payment</p>
        <h1>Got a claim link?</h1>
        <p class="lede">Open the link you were sent — it carries your claim code after the <code>#</code>, so the code never reaches a server log.
        You don’t need a wallet or any XLM.</p>
        <form class="panel" id="code-form">
          <label class="field"><span>Paste your claim link</span>
            <input type="text" id="f-code" placeholder="…/claim.html#c=…&amp;r=…&amp;k=…" autocomplete="off" spellcheck="false"></label>
          <button class="btn primary big" type="submit">Check my payment</button>
          ${state.mock ? '<p class="small muted" style="text-align:center;margin:14px 0 0">Demo: <a href="#/claim/demo-claim">pending claim</a> · <a href="#/claim/demo-claimed">already claimed</a> · <a href="#/claim/demo-expired">expired</a></p>' : ''}
        </form>
      </div>`;
    $('#code-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('#f-code').value.trim();
      const frag = v.includes('#') ? v.slice(v.indexOf('#') + 1) : v;
      if (frag) location.hash = frag.startsWith('/') ? `#${frag}` : `#${frag}`;
    });
    return;
  }

  app.innerHTML = `<div class="claim-wrap"><div class="panel state-box"><div class="spinner" aria-hidden="true"></div>
    <h2>Checking your link…</h2><p class="muted">Validating the code against the claimable balance. This doesn’t claim anything yet.</p></div></div>`;
  let p;
  try { p = await api.claimPreview(ref); }
  catch (e) {
    const [t, b] = e.status === 410 ? ['This link has expired', 'The unclaimed balance went back to the sender. Ask them to send a fresh link.']
      : e.status === 409 ? ['Already claimed', 'This payment has already been claimed. If that wasn’t you, tell the sender straight away — the link is a bearer link.']
      : e.status === 403 ? ['That code doesn’t match', 'Part of the link may have been cut off when it was copied. Open the original link exactly as sent.']
      : describeError(e);
    app.innerHTML = `<div class="claim-wrap">${errorBox(t, b, '#/claim')}</div>`;
    return;
  }

  const renderClaim = (preview, phase = 'ready', result = null, errorMsg = '') => {
    const d = result || preview;
    const expiredByTime = preview.expiresAt && new Date(preview.expiresAt) < Date.now() && preview.status === 'pending';
    const status = phase === 'done' ? 'claimed' : expiredByTime ? 'expired' : preview.status;
    const simulated = d.simulated || preview.simulated;

    let action = '';
    if (phase === 'done' || status === 'claimed') {
      action = `
        <div class="ok-note" style="margin-top:20px"><b>Claimed.</b> The money is in your new Stellar account — sponsored, so it cost you nothing.
        ${simulated ? '<br><b>Simulated:</b> this server is in demo-simulated mode, so no real transaction happened.' : ''}</div>
        <div class="claim-meta">
          <div><div class="k">Your account</div><div class="v hash" title="${esc(d.account)}">${esc(shortAcct(d.account))}</div></div>
          <div><div class="k">Transaction</div><div class="v">${d.txHash
            ? (d.explorer ? `<a class="hash" href="${esc(d.explorer)}" target="_blank" rel="noopener">${esc(shortHash(d.txHash))} ↗</a>`
              : `<span class="hash" title="${esc(d.txHash)}">${esc(shortHash(d.txHash))} <span class="dim">(simulated)</span></span>`)
            : '—'}</div></div>
        </div>
        ${result && result.recipientSecret ? `
        <div class="warn-note" style="margin-bottom:14px">
          <b>Save your secret key — shown once.</b> ${esc(result.warning || 'Anyone with this secret or the claim link can spend these funds.')}
          <div class="row" style="margin-top:10px">
            <code class="hash" id="secret-val" style="flex:1;min-width:200px">••••••••••••••••••••••••••••••••</code>
            <button type="button" class="btn small" id="btn-reveal">Reveal</button>
            <button type="button" class="btn small" id="btn-copy-secret">Copy secret</button>
          </div>
        </div>` : ''}
        <div class="row">
          <button type="button" class="btn primary" id="btn-proof-card">Share proof card</button>
          ${d.account ? '<button type="button" class="btn" id="btn-copy-acct">Copy account address</button>' : ''}
        </div>
        ${phase === 'done' ? `
        <form id="pay-form" style="margin-top:22px;border-top:1px solid var(--line);padding-top:18px">
          <h2 style="font-size:16px">Send it onward — fees covered</h2>
          <p class="small muted">Pay someone from your new account. A fee-bump covers the network fee, so your XLM stays at 0.</p>
          <label class="field"><span>Destination account (G…)</span>
            <input type="text" id="f-dest" placeholder="G…" autocomplete="off" spellcheck="false"></label>
          <label class="field"><span>Amount (${esc(preview.asset)})</span>
            <input type="number" id="f-pay-amount" min="0" step="any" value="${esc(preview.amount)}"></label>
          <button class="btn big" type="submit" id="btn-pay">Send with fee-bump</button>
          <div id="pay-result" aria-live="polite"></div>
        </form>` : ''}
        <p class="small muted" style="margin-top:14px">This is Stellar testnet — test funds only, no real value.</p>`;
    } else if (status === 'expired' || status === 'reclaimed') {
      action = `<div class="error-list" style="margin-top:20px" role="alert"><b>This link has expired.</b>
        The unclaimed balance returned to the sender. Ask them to send a fresh link.</div>`;
    } else if (phase === 'claiming') {
      action = `<button class="btn primary big" disabled style="margin-top:20px">Claiming — don’t close this page…</button>`;
    } else {
      action = `
        ${errorMsg ? `<div class="error-list" style="margin-top:20px" role="alert">${esc(errorMsg)}</div>` : ''}
        <button class="btn primary big" id="btn-claim" style="margin-top:20px">Claim ${fmtAmt(preview.amount)} ${esc(preview.asset)} — free</button>
        <p class="small muted" style="text-align:center;margin:12px 0 0">No wallet. No XLM. No fees. One tap does the steps below in a single transaction.</p>`;
    }

    app.innerHTML = `
      <div class="claim-wrap">
        <p class="eyebrow" style="text-align:center">You’ve been sent a payment · Stellar testnet${simulated ? ' · simulated' : ''}</p>
        <section class="claim-card" aria-label="Your payment">
          <div class="row spread">
            <span class="muted small">ClaimDrop payment</span>
            ${pill(status)}
          </div>
          <div class="claim-amount" style="margin-top:14px">${fmtAmt(preview.amount)} <span class="asset">${esc(preview.asset)}</span></div>
          <div class="claim-meta">
            <div><div class="k">For</div><div class="v">${esc(preview.name || 'You')}</div></div>
            <div><div class="k">Your new account</div><div class="v hash" title="${esc(preview.account)}">${esc(shortAcct(preview.account))}</div></div>
            <div><div class="k">Expires</div><div class="v">${fmtDate(preview.expiresAt)}</div></div>
            <div><div class="k">Time left</div><div class="v countdown" data-countdown>${esc(countdownText(preview.expiresAt))}</div></div>
          </div>
          <p class="warn-note" style="margin:0"><b>This link is the money.</b> Anyone who opens it can claim and spend this payment. Don’t forward it or post it anywhere.</p>
          ${action}
          <div id="claim-steps">${phase === 'claiming' || phase === 'done'
            ? stepsHTML(phase === 'done' ? -1 : 0, phase === 'done' ? new Set(CLAIM_STEPS.map((s) => s[0])) : new Set())
            : stepsHTML(-1)}</div>
        </section>
        <p class="small dim" style="text-align:center;margin-top:16px">Testnet demo — test funds only. <a href="#/proof">How ClaimDrop works &amp; proof</a></p>
      </div>`;

    const cd = $('[data-countdown]');
    if (cd && status === 'pending') every(1000, () => { cd.textContent = countdownText(preview.expiresAt); });

    const claimBtn = $('#btn-claim');
    if (claimBtn) claimBtn.addEventListener('click', () => doClaim());
    const cardBtn = $('#btn-proof-card');
    if (cardBtn) cardBtn.addEventListener('click', () => openCardModal(proofCardFor(
      { asset: preview.asset, name: 'ClaimDrop payment' },
      { name: preview.name || 'Recipient', amount: preview.amount, account: d.account, txHash: d.txHash },
    ), 'claimdrop-proof.png'));
    const acctBtn = $('#btn-copy-acct');
    if (acctBtn) acctBtn.addEventListener('click', () => copyText(d.account, 'Account address copied'));
    const revealBtn = $('#btn-reveal');
    if (revealBtn) revealBtn.addEventListener('click', () => {
      $('#secret-val').textContent = result.recipientSecret;
      revealBtn.remove();
    });
    const secretBtn = $('#btn-copy-secret');
    if (secretBtn) secretBtn.addEventListener('click', () => copyText(result.recipientSecret, 'Secret key copied — store it somewhere safe'));

    const payForm = $('#pay-form');
    if (payForm) payForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const dest = $('#f-dest').value.trim(), amtRaw = $('#f-pay-amount').value.trim(), amt = Number(amtRaw);
      const out = $('#pay-result'), btn = $('#btn-pay');
      if (!/^G[A-Z2-7]{55}$/.test(dest)) { out.innerHTML = '<div class="error-list" role="alert">That destination doesn’t look like a Stellar account (G… , 56 characters).</div>'; return; }
      if (!(amt > 0)) { out.innerHTML = '<div class="error-list" role="alert">Enter an amount above 0.</div>'; return; }
      btn.disabled = true; btn.textContent = 'Sending (fee-bump)…';
      try {
        const r = await api.pay({ ...ref, destination: dest, amount: amtRaw }); /* string: 0.0000001 must not become 1e-7 */
        out.innerHTML = `<div class="ok-note" style="margin-top:14px"><b>Sent ${fmtAmt(amt)} ${esc(preview.asset)}.</b>
          Fee covered by fee-bump — your XLM stayed at 0.
          ${r.explorer ? `<br><a class="hash" href="${esc(r.explorer)}" target="_blank" rel="noopener">tx ${esc(shortHash(r.txHash))} ↗</a>`
            : `<br><span class="hash">tx ${esc(shortHash(r.txHash))} (simulated)</span>`}</div>`;
        btn.disabled = false; btn.textContent = 'Send with fee-bump';
      } catch (err) {
        const [t, b] = describeError(err);
        out.innerHTML = `<div class="error-list" role="alert"><b>${esc(t)}.</b> ${esc(b)}</div>`;
        btn.disabled = false; btn.textContent = 'Send with fee-bump';
      }
    });
  };

  async function doClaim() {
    renderClaim(p, 'claiming');
    /* Animate steps while the server submits the one sponsored transaction;
       final state comes from its reply — a failed request resets the steps. */
    let idx = 0;
    const done = new Set();
    const stepTimer = every(900, () => {
      const box = $('#claim-steps');
      if (!box) return;
      if (idx > 0) done.add(CLAIM_STEPS[idx - 1][0]);
      box.innerHTML = stepsHTML(Math.min(idx, CLAIM_STEPS.length - 1), done);
      idx = Math.min(idx + 1, CLAIM_STEPS.length);
    });
    try {
      const result = await api.claimExecute(ref);
      clearInterval(stepTimer);
      renderClaim(p, 'done', result);
      refreshStatus();
      toast(result.simulated ? 'Claimed (simulated mode).' : 'Claimed — welcome to Stellar. It cost you 0 XLM.');
    } catch (e) {
      clearInterval(stepTimer);
      const [t, b] = e.status === 502
        ? ['The chain rejected the claim', `${e.message} Your payment is still pending — it’s safe to try again.`]
        : describeError(e);
      renderClaim(p, 'ready', null, `${t}. ${b}`);
    }
  }

  renderClaim(p);
}


/* ================= PROOF & METHODOLOGY ================= */
async function viewProof() {
  app.innerHTML = skeleton(6);
  let proof;
  try { proof = await api.proof(); }
  catch (e) { const [t, b] = describeError(e); app.innerHTML = errorBox(t, b, '#/proof'); return; }

  const txRows = proof.txs.map((t) => `
    <tr>
      <td><b>${esc(t.label)}</b></td>
      <td>${t.hash ? (t.explorer
        ? `<a class="hash" href="${esc(t.explorer)}" target="_blank" rel="noopener" title="${esc(t.hash)}">${esc(shortHash(t.hash))} ↗</a>`
        : `<span class="hash" title="${esc(t.hash)}">${esc(shortHash(t.hash))} <span class="dim">(no explorer — simulated/demo)</span></span>`)
        : '<span class="dim">—</span>'}</td>
      <td class="num">${t.ledger ? `ledger ${esc(t.ledger)}` : '—'}</td>
    </tr>`).join('');
  const checkRows = Object.entries(proof.checks || {}).map(([k, v]) =>
    `<li><b>${esc(k)}:</b> ${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</li>`).join('');

  app.innerHTML = `
    <p class="eyebrow">Proof &amp; methodology</p>
    <h1>Every claim, <span class="grad">checkable on-chain.</span></h1>
    <p class="lede">ClaimDrop runs on <b>Stellar testnet</b> (mode: <b>${esc(state.mode || '—')}</b>).
    ${proof.available ? 'Proof transactions are listed below — open any hash on the explorer and verify it yourself.' : 'No proof run has been published yet (<code>npm run proof</code> writes it); the method below is still exactly how claims work.'}
    ${state.mock ? '<b>Right now you’re seeing demo data</b>, so these hashes are samples, not real transactions.' : ''}</p>

    <section class="panel" style="padding:0;overflow:hidden;margin-bottom:18px">
      <div class="row spread" style="padding:18px 20px 6px">
        <h2 style="margin:0">Transactions ${state.mock ? '<span class="pill pending">demo</span>' : proof.available ? '<span class="pill claimed">testnet proof</span>' : '<span class="pill neutral">not run yet</span>'}</h2>
        <span class="mono small dim">${proof.txs.length} tx${proof.generatedAt ? ` · ${fmtDateTime(proof.generatedAt)}` : ''}</span>
      </div>
      ${proof.txs.length ? `<div class="table-wrap" style="border:0;border-radius:0">
        <table aria-label="Proof transactions"><thead><tr><th>Step</th><th>Hash</th><th>Ledger</th></tr></thead>
        <tbody>${txRows}</tbody></table></div>`
      : '<div class="empty"><div class="big">No proof transactions published yet</div><p>They appear here after a proof run against testnet.</p></div>'}
      ${checkRows || proof.notes.length ? `<div style="padding:4px 20px 18px">
        ${checkRows ? `<h2 style="font-size:15px;margin-top:14px">Checks</h2><ul class="small muted" style="margin:0;padding-left:18px;display:grid;gap:5px">${checkRows}</ul>` : ''}
        ${proof.notes.map((n) => `<p class="small muted">${esc(n)}</p>`).join('')}
      </div>` : ''}
    </section>

    <div class="method-grid">
      <section class="panel">
        <h2>How a claim works</h2>
        <ul>
          <li><b>Claimable balance.</b> The sender locks each payment on-chain with <code>CreateClaimableBalance</code>, claimable by a fresh keypair whose secret sits inside the link, until the expiry time.</li>
          <li><b>Sponsored account.</b> On claim, a new account is created with <code>BeginSponsoringFutureReserves</code> — the sender covers the base reserve, so the recipient starts at <b>0 XLM</b>.</li>
          <li><b>Sponsored trustline</b> for non-native assets (e.g. CDROP, issued by the sponsor), so holding the asset costs the recipient nothing either. Account, trustline and claim land in <b>one sponsored transaction</b>.</li>
          <li><b>Fee-bump.</b> Sending onward from the new account is wrapped in a fee-bump paid by the sponsor — the recipient’s XLM stays at 0.</li>
          <li><b>Expiry, exactly partitioned.</b> The recipient can claim <code>beforeAbsoluteTime(expiry)</code>; the sender can reclaim <code>not(beforeAbsoluteTime(expiry))</code>. No clawback, no stuck money.</li>
        </ul>
      </section>
      <section class="panel">
        <h2>Security model — honestly</h2>
        <ul>
          <li><b>The link is the money.</b> The recipient keypair is derived from the claim code, so whoever holds the full link can claim and spend. That’s what makes it work without accounts or passwords — and why links must be sent privately, like cash.</li>
          <li><b>Codes live in the URL fragment</b> (<code>#c=…&amp;r=…&amp;k=…</code>), so they aren’t sent to servers or written to logs. The server stores only <code>SHA-256(code)</code> and shows links once at creation.</li>
          <li><b>One claim only.</b> Once claimed (or expired and reclaimed), the balance is gone; replaying a link gets nothing.</li>
          <li><b>Testnet only.</b> This build moves test funds with no real value. Mainnet would need the same flow plus audited key handling.</li>
          <li><b>Unreachable ≠ failed.</b> If the server or network can’t be reached, the UI says so and nothing is submitted — a claim is only shown as done when the chain confirms it.</li>
          <li><b>No tracking of recipients.</b> Names and contacts are labels for the sender’s dashboard; claiming needs nothing but the link.</li>
        </ul>
      </section>
      <section class="panel">
        <h2>Why this matters</h2>
        <p>Every crypto payroll and airdrop hits the same wall: <b>“first, get some XLM for fees and reserves.”</b>
        For a first-time user that means an exchange account, a purchase, and a withdrawal — before they can receive money that’s already theirs.</p>
        <p>Claimable balances + sponsored reserves + fee-bump remove that wall entirely. The sender pays a few stroops; the recipient just taps a link.</p>
      </section>
      <section class="panel">
        <h2>Limits of this build</h2>
        <ul>
          <li>Testnet only, one server-configured asset (CDROP issued by the sponsor, or native XLM).</li>
          <li>Bearer links can be forwarded — by design, and labelled everywhere they appear.</li>
          <li>Recipients get a fresh sponsored account; moving funds onward later still needs normal Stellar tooling.</li>
          <li>CSV is capped at 500 recipients per campaign.</li>
        </ul>
        <p style="margin-top:14px"><a class="btn primary" href="#/create">Try it — new campaign</a></p>
      </section>
    </div>`;
}

/* ================= ROUTER ================= */
function setActiveNav(route) {
  document.querySelectorAll('.site-nav a').forEach((a) =>
    a.classList.toggle('active', a.dataset.route === route));
}
async function route() {
  clearTimers();
  if (closeModal) closeModal(); else $('#modal-root').innerHTML = '';
  const rawHash = location.hash.replace(/^#/, '');
  window.scrollTo(0, 0);
  /* Bearer claim link: /claim.html#c=<campaignId>&r=<recipientId>&k=<code>
     (fragment only — the code is never sent to a server or logged). */
  if (rawHash.includes('k=')) {
    const q = new URLSearchParams(rawHash.replace(/^\/?/, ''));
    setActiveNav('claim');
    await viewClaim({ campaignId: q.get('c') || '', recipientId: q.get('r') || '', code: q.get('k') || '' });
    return;
  }
  const hash = rawHash.replace(/^\//, '');
  const [head, param] = hash.split('/');
  if (head === 'create') { setActiveNav('create'); viewCreate(); }
  else if (head === 'campaign' && param) { setActiveNav('dashboard'); await viewCampaign(decodeURIComponent(param)); }
  else if (head === 'claim') { setActiveNav('claim'); await viewClaim(param ? { code: decodeURIComponent(param) } : null); }
  else if (head === 'proof') { setActiveNav('proof'); await viewProof(); }
  else { setActiveNav('dashboard'); await viewDashboard(); }
}
window.addEventListener('hashchange', route);
refreshStatus();
route();
