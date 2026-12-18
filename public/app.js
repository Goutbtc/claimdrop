/* ClaimDrop UI — hash-routed SPA, zero dependencies.
   All wire-format knowledge lives in api.js; this file only renders. */
import { api, state, onMockChange, setAdminToken } from './api.js';
/* Claim links are returned ONCE at creation — kept in memory only, never stored. */
const createdLinks = new Map(); // campaignId -> recipients with claimUrl

const app = document.getElementById('app');
/* fine fade/slide on view swap; no-op under reduced motion */
function enterView() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !app.animate) return;
  app.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
    { duration: 180, easing: 'ease-out' });
}
new MutationObserver(() => enterView()).observe(app, { childList: true });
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
  try { await navigator.clipboard.writeText(text); toast(`${label}.`); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(`${label}.`); }
    catch { toast('Copy failed — copy it manually.', true); }
    ta.remove();
  }
}

/* animated counters (instant under reduced-motion) */
function animateCounters(root = app) {
  root.querySelectorAll('[data-count]').forEach((el) => {
    el.style.fontVariantNumeric = 'tabular-nums';
    const target = Number(el.dataset.count) || 0;
    const suffix = el.dataset.suffix || '';
    if (reducedMotion || target === 0) { el.textContent = fmtAmt(target) + suffix; return; }
    const t0 = performance.now(), dur = 600;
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
  if (e && e.kind === 'unreachable') return ['Server unreachable', 'Connection problem — nothing submitted. Check connection, retry.'];
  if (e && e.status === 404) return ['Not found', e.message || 'Check you copied the whole link.'];
  return ['Something went wrong', (e && e.message) || 'Nothing submitted — safe to retry.'];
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
      banner.innerHTML = '<strong>Demo data</strong> — sample campaigns, nothing on-chain. Live data loads when the API answers.';
      banner.hidden = false;
    } else if (h.mode === 'demo-simulated') {
      banner.innerHTML = '<strong>Demo-simulated</strong> — no sponsor key; flows simulated, hashes aren’t on-chain txs.';
      banner.hidden = false;
    } else if (h.autoSponsor) {
      const caps = h.caps ? ` Caps: ≤${h.caps.maxRecipients} people · ≤${h.caps.maxAmountPerRecipient} each · ≤${h.caps.maxTotal} total.` : '';
      banner.innerHTML = `<strong>Hosted testnet demo</strong> — real testnet txs; auto-generated Friendbot sponsor (valueless). Anyone can create a small campaign.${caps}`;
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
/* fine proportion bar from real counts — never decorative data */
const miniBar = (part, total, color = 'var(--green)') => {
  const pct = total ? Math.min(100, Math.round((part / total) * 100)) : 0;
  return `<div aria-hidden="true" style="height:4px;border-radius:999px;background:rgba(125,147,171,.18);overflow:hidden;margin-top:8px"><i style="display:block;height:100%;width:${pct}%;border-radius:999px;background:${color};transition:width .6s ease"></i></div>`;
};
const progressBar = (c) => {
  const t = Math.max(1, c.recipientCount);
  return `<div class="progress" role="img" style="height:6px;border-radius:999px;overflow:hidden" aria-label="${c.claimedCount} claimed, ${c.pendingCount} pending, ${c.expiredCount} expired of ${c.recipientCount}">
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
          <div class="dim small">${fmtDate(c.createdAt)} · ${esc(c.mode)}</div></td>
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
          <p class="eyebrow">Stellar testnet · 0 XLM to claim</p>
          <h1>Claim links. <span class="grad">Zero XLM.</span></h1>
          <p class="lede hide-mobile">CSV in → <b>claimable balances</b> + one private link per person. One tap creates their <b>sponsored account</b>. No wallet, no fees.</p>
          <div class="row">
            <a class="btn primary" href="#/create">＋ New campaign</a>
            ${state.mock ? '<a class="btn" href="#/claim/demo-claim">Try demo claim →</a>' : '<a class="btn" href="#/proof">On-chain proof</a>'}
          </div>
        </div>
        <div class="how hide-mobile" aria-label="How it works">
          <div class="how-step"><span class="n">1</span><p><b>Upload CSV</b> — name + amount per row.</p></div>
          <div class="how-step"><span class="n">2</span><p><b>Send each link privately.</b> Link = money.</p></div>
          <div class="how-step"><span class="n">3</span><p><b>Recipient taps once.</b> Sponsored account, 0 XLM.</p></div>
        </div>
      </section>

      <section class="stats" aria-label="Totals">
        <div class="stat"><div class="label">Campaigns</div><div class="value" data-count="${campaigns.length}">0</div><div class="sub">${recipients} recipients</div></div>
        <div class="stat claimed"><div class="label">Claimed</div><div class="value" data-count="${claimed}">0</div><div class="sub">${rate}% claimed</div>${miniBar(claimed, recipients)}</div>
        <div class="stat pending"><div class="label">Pending</div><div class="value" data-count="${pending}">0</div><div class="sub">not claimed</div>${miniBar(pending, recipients, 'var(--amber)')}</div>
        <div class="stat expired"><div class="label">Expired</div><div class="value" data-count="${expired}">0</div><div class="sub">back to sender</div>${miniBar(expired, recipients, 'var(--red)')}</div>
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
            <p>Start from a CSV.</p>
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
  if (!raw.length) return { recipients, errors: ['Empty CSV. Add: name,amount'] };
  let start = 0, cols = { name: 0, amount: 1, contact: 2 };
  const head = raw[0].map((c) => c.trim().toLowerCase());
  if (head.some((h) => ['name', 'amount', 'contact', 'email', 'recipient'].includes(h))) {
    start = 1;
    cols = {
      name: Math.max(0, head.findIndex((h) => ['name', 'recipient'].includes(h))),
      amount: head.indexOf('amount'),
      contact: head.findIndex((h) => ['contact', 'email', 'phone'].includes(h)),
    };
    if (cols.amount < 0) errors.push('No "amount" column. Use: name,amount,contact');
  }
  const seen = new Map();
  for (let i = start; i < raw.length; i++) {
    const line = i + 1, r = raw[i];
    const name = (r[cols.name] || '').trim();
    const amountRaw = (r[cols.amount] || '').trim().replace(/,/g, '');
    const amount = Number(amountRaw);
    const contact = cols.contact >= 0 ? (r[cols.contact] || '').trim() : '';
    if (!name) { errors.push(`Line ${line}: name missing.`); continue; }
    if (!amountRaw || !Number.isFinite(amount)) { errors.push(`Line ${line} (${name}): "${amountRaw || '—'}" not a number.`); continue; }
    if (amount <= 0) { errors.push(`Line ${line} (${name}): amount must be > 0.`); continue; }
    if (seen.has(name.toLowerCase())) errors.push(`Line ${line}: "${name}" appears twice (line ${seen.get(name.toLowerCase())}) — separate links.`);
    seen.set(name.toLowerCase(), line);
    recipients.push({ name, amount, contact });
  }
  if (recipients.length > 500) errors.push(`${recipients.length} recipients — max 500. Split the campaign.`);
  return { recipients, errors };
}

function viewCreate() {
  app.innerHTML = `
    <p class="eyebrow">New campaign</p>
    <h1>CSV in. <span class="grad">Claim links out.</span></h1>
    <p class="lede hide-mobile"><code>name,amount</code> per row (+ optional contact). No wallet or XLM needed.</p>
    <form id="create-form" novalidate>
      <section class="panel">
        <div class="form-grid">
          <label class="field"><span>Campaign name</span>
            <input type="text" id="f-name" placeholder="Community grants — December" maxlength="80" required></label>
          <label class="field"><span>Asset</span>
            <select id="f-asset"><option value="CDROP">CDROP (testnet)</option><option value="XLM">XLM (testnet)</option></select></label>
          <label class="field"><span>Links expire after</span>
            <select id="f-expiry"><option value="7">7 days</option><option value="14" selected>14 days</option><option value="30">30 days</option></select></label>
        </div>
        <p class="small muted hide-mobile" style="margin:2px 0 0">Expiry → unclaimed returns to you. Testnet only, no real value.</p>
      </section>

      <section class="panel">
        <h2>Recipients</h2>
        <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Upload a CSV file">
          <p style="margin:0 0 4px"><b style="color:var(--text)">Drop .csv here</b> or click</p>
          <p class="small" style="margin:0">name, amount, contact? · max 500</p>
          <input type="file" id="f-file" accept=".csv,text/csv,text/plain">
        </div>
        <p class="row spread" style="margin:16px 0 8px">
          <span class="small muted">Or paste:</span>
          <button type="button" class="btn small" id="btn-sample">Sample rows</button>
        </p>
        <label class="field" style="margin:0"><span class="sr-only" style="position:absolute;left:-9999px">Recipient CSV</span>
          <textarea id="f-csv" spellcheck="false" placeholder="name,amount,contact&#10;Adaeze O.,250,adaeze@example.com&#10;Tunde B.,250,"></textarea></label>
        <div id="csv-feedback" aria-live="polite"></div>
      </section>

      <div class="row spread" style="margin-top:18px">
        <a class="btn" href="#/dashboard">← Dashboard</a>
        <button type="submit" class="btn primary" id="btn-create" disabled>Create + claim links</button>
      </div>
      <p class="small dim hide-mobile" style="text-align:right">Locks total on testnet.</p>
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
      ${hardErrors.length ? `<div class="error-list" role="alert"><b>Fix:</b><ul>${hardErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${warnings.length ? `<div class="warn-note" style="margin-top:14px"><b>Check:</b><ul style="margin:6px 0 0;padding-left:18px">${warnings.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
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
          ${parsed.recipients.length > 50 ? `<tr><td colspan="4" class="dim">…+${parsed.recipients.length - 50} more</td></tr>` : ''}
          </tbody></table></div>` : ''}`;
    createBtn.disabled = !(parsed.recipients.length && !hardErrors.length);
  };
  csvEl.addEventListener('input', refreshPreview);
  $('#f-asset').addEventListener('change', refreshPreview);
  $('#btn-sample').addEventListener('click', () => { csvEl.value = SAMPLE_CSV; refreshPreview(); csvEl.focus(); });

  const dz = $('#dropzone'), fileEl = $('#f-file');
  const loadFile = (file) => {
    if (!file) return;
    file.text().then((t) => { csvEl.value = t; refreshPreview(); toast(`Loaded ${file.name}.`); })
      .catch(() => toast('Couldn’t read file — paste rows.', true));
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
    if (!name) { toast('Name the campaign first.', true); $('#f-name').focus(); return; }
    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';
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
      createBtn.textContent = 'Create + claim links';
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
    <p class="lede">${fmtAmt(c.totalAmount)} ${esc(c.asset)} locked · ${recipients.length}
    ${recipients.length === 1 ? 'person' : 'people'} · expires <b>${fmtDate(c.expiresAt)}</b></p>
    <div class="warn-note" style="margin-bottom:18px" role="alert"><b>Copy now — shown once.</b>
      Server stores only hashes. Link = money: send privately.</div>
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
  app.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, 'Link copied')));
  $('#btn-copy-links').addEventListener('click', () => copyText(
    withLinks.map((r) => `${r.name}: ${claimLink(r)}`).join('\n'), 'All links copied'));
  refreshStatus();
}

/* ---- admin token gate (only when server sets ADMIN_TOKEN) ---- */
function viewAdminToken(retry) {
  app.innerHTML = `<div class="claim-wrap"><form class="panel state-box" id="token-form" style="text-align:left">
    <h2>Admin token</h2>
    <p class="muted lede">Sender pages are protected. Token stays in this tab only.</p>
    <label class="field"><span>Admin token</span>
      <input type="password" id="f-token" autocomplete="off" style="width:100%;background:var(--panel-2);border:1px solid var(--line-strong);border-radius:11px;color:var(--text);padding:11px 13px"></label>
    <button class="btn primary big" type="submit">Unlock</button>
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
  const light = document.documentElement.getAttribute('data-theme') === 'light';
  const C = light
    ? { bg: '#eef4fa', ink: '#0b1c2c', sub: '#3d556e', dim: '#4d657c', accent: '#0369a1', amber: '#92400e', line: '#0369a1' }
    : { bg: '#060a12', ink: '#e6f0fa', sub: '#93a7bd', dim: '#64798f', accent: '#38bdf8', amber: '#fbbf24', line: '#7dd3fc' };
  const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const rowSvg = rows.map(([k, v], i) => `
    <text x="72" y="${452 + i * 44}" font-family="ui-monospace,Consolas,monospace" font-size="19" letter-spacing="3" fill="${C.dim}">${esc(k.toUpperCase())}</text>
    <text x="1128" y="${452 + i * 44}" text-anchor="end" font-family="system-ui,sans-serif" font-size="27" font-weight="700" fill="${C.ink}">${esc(v)}</text>`).join('');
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
  <rect width="1200" height="675" fill="${C.bg}"/>
  <rect width="1200" height="675" fill="url(#glow1)"/><rect width="1200" height="675" fill="url(#glow2)"/>
  <rect width="1200" height="675" fill="url(#grid)"/>
  <text x="600" y="400" text-anchor="middle" transform="rotate(-16 600 400)" font-family="system-ui,sans-serif"
    font-size="132" font-weight="800" letter-spacing="10" fill="${C.line}" fill-opacity="${light ? .07 : .04}">CLAIMDROP</text>
  <circle cx="1060" cy="560" r="150" fill="none" stroke="${C.line}" stroke-opacity=".12"/>
  <circle cx="1060" cy="560" r="104" fill="none" stroke="${C.line}" stroke-opacity=".09"/>
  <rect x="10" y="10" width="1180" height="655" rx="26" fill="none" stroke="url(#g)" stroke-width="1.5" stroke-opacity=".8"/>
  <g transform="translate(64,52) scale(1.15)">
    <rect x="3" y="3" width="58" height="58" rx="14" fill="rgba(56,189,248,.08)" stroke="url(#g)" stroke-width="3"/>
    <path d="M14 27a18 13 0 0 1 36 0c-4-3-8-3-12 0-4-3-8-3-12 0-4-3-8-3-12 0Z" fill="url(#g)"/>
    <path d="M17 28 29 42M47 28 35 42M32 27v13" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round" fill="none"/>
    <path d="M32 40c3.4 4 5 6.6 5 9a5 5 0 1 1-10 0c0-2.4 1.6-5 5-9Z" fill="#a78bfa"/>
  </g>
  <text x="152" y="94" font-family="system-ui,sans-serif" font-size="34" font-weight="800" fill="${C.ink}">Claim<tspan fill="${C.accent}">Drop</tspan></text>
  <text x="154" y="124" font-family="ui-monospace,Consolas,monospace" font-size="15" letter-spacing="3.5" fill="${C.sub}">ZERO-XLM CLAIM LINKS · STELLAR</text>
  <rect x="922" y="62" width="206" height="40" rx="20" fill="rgba(251,191,36,.1)" stroke="${C.amber}" stroke-opacity=".6"/>
  <text x="1025" y="88" text-anchor="middle" font-family="ui-monospace,Consolas,monospace" font-size="17" font-weight="700" letter-spacing="3" fill="${C.amber}">TESTNET</text>
  <text x="72" y="212" font-family="ui-monospace,Consolas,monospace" font-size="19" letter-spacing="4" fill="${C.accent}">${esc(kicker.toUpperCase())}</text>
  <text x="70" y="292" font-family="system-ui,sans-serif" font-size="60" font-weight="800" letter-spacing="-1.5" fill="${C.ink}">${esc(big)}</text>
  <text x="72" y="340" font-family="system-ui,sans-serif" font-size="24" fill="${C.sub}">${esc(bigSub)}</text>
  <line x1="72" y1="392" x2="1128" y2="392" stroke="${C.line}" stroke-opacity=".3"/>
  ${rowSvg}
  <text x="72" y="622" font-family="ui-monospace,Consolas,monospace" font-size="17" letter-spacing="2" fill="${C.dim}">${esc(date.toUpperCase())} · 0 XLM TO CLAIM</text>
  <text x="1128" y="622" text-anchor="end" font-family="ui-monospace,Consolas,monospace" font-size="17" letter-spacing="2" fill="${C.dim}">SPONSORED + FEE-BUMP</text>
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
        <p class="small muted" style="margin:6px 0 0">Dated · testnet · totals only, no claim links.</p>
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
            : r.status === 'pending' ? '<span class="dim small">shown once</span>'
            : '<span class="dim small">returned</span>'}</td>
      </tr>`).join('');

    app.innerHTML = `
      <p class="eyebrow"><a href="#/dashboard">← Dashboard</a> · Campaign</p>
      <div class="row spread" style="align-items:flex-start">
        <div>
          <h1>${esc(c.name)}</h1>
          <p class="muted" style="margin:0">${fmtDate(c.createdAt)} · <b style="color:var(--text)">${esc(c.mode)}</b> · expires <b style="color:var(--text)">${fmtDate(c.expiresAt)}</b></p>
        </div>
        <div class="row">
          ${pill(c.status)}
          <button type="button" class="btn small" id="btn-campaign-card">Share card</button>
        </div>
      </div>

      <section class="stats" style="margin-top:22px" aria-label="Campaign totals">
        <div class="stat"><div class="label">Locked</div><div class="value num">${fmtAmt(c.totalAmount)} <span style="font-size:16px" class="dim">${esc(c.asset)}</span></div><div class="sub">${c.recipientCount} people</div></div>
        <div class="stat claimed"><div class="label">Claimed</div><div class="value" data-count="${c.claimedCount}">0</div><div class="sub">${c.recipientCount ? Math.round((c.claimedCount / c.recipientCount) * 100) : 0}% claimed</div>${miniBar(c.claimedCount, c.recipientCount)}</div>
        <div class="stat pending"><div class="label">Pending</div><div class="value" data-count="${c.pendingCount}">0</div><div class="sub">links live</div>${miniBar(c.pendingCount, c.recipientCount, 'var(--amber)')}</div>
        <div class="stat expired"><div class="label">Expired</div><div class="value" data-count="${c.expiredCount}">0</div><div class="sub">back to sender</div>${miniBar(c.expiredCount, c.recipientCount, 'var(--red)')}</div>
      </section>

      <section class="panel">
        <div class="row spread">
          <h2 style="margin:0">Recipients</h2>
          <div class="row">
            <div class="chips" role="group" aria-label="Filter by status">
              ${['all', 'claimed', 'pending', 'expired', 'reclaimed'].map((f) =>
                `<button type="button" class="chip" data-filter="${f}" aria-pressed="${filter === f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}
            </div>
            ${fresh.length ? '<button type="button" class="btn small" id="btn-copy-all">Copy pending links</button>' : ''}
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
        <p class="warn-note" style="margin:14px 0"><b>Link = money.</b> Shown once, hashes only stored. Send privately, never post.</p>
        ${shown.length ? `<div class="table-wrap"><table aria-label="Recipients">
          <thead><tr>
            ${sortHeader('name', 'Name', sort)}
            ${sortHeader('amount', 'Amount', sort, 'r')}
            ${sortHeader('status', 'Status', sort)}
            <th>Account</th><th>Tx</th><th class="r">Action</th>
          </tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="empty"><div class="big">None ${esc(filter)}</div></div>`}
      </section>`;

    animateCounters(app);
    app.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.filter; render(); }));
    app.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, 'Link copied')));
    const copyAll = $('#btn-copy-all');
    if (copyAll) copyAll.addEventListener('click', () => copyText(
      fresh.filter((r) => { const cur = recipients.find((x) => x.id === r.id); return !cur || cur.status === 'pending'; })
        .map((r) => `${r.name}: ${claimLink(r)}`).join('\n'),
      'Pending links copied'));
    const reclaimBtn = $('#btn-reclaim');
    if (reclaimBtn) reclaimBtn.addEventListener('click', async () => {
      reclaimBtn.disabled = true; reclaimBtn.textContent = 'Reclaiming…';
      try {
        const out = await api.reclaim(c.id);
        toast(`Reclaimed ${out.reclaimed.length} expired ${out.reclaimed.length === 1 ? 'balance' : 'balances'}.`);
        viewCampaign(c.id);
      } catch (e) { const [t, b] = describeError(e); toast(`${t}. ${b}`, true); reclaimBtn.disabled = false; reclaimBtn.textContent = 'Reclaim expired'; }
    });
    $('#btn-campaign-card').addEventListener('click', () => openCardModal({
      kicker: 'Campaign', title: `${c.name} — ClaimDrop`,
      big: `${c.claimedCount} of ${c.recipientCount} claimed`,
      bigSub: c.name,
      rows: [
        ['Locked', `${fmtAmt(c.totalAmount)} ${c.asset}`],
        ['Pending', `${c.pendingCount} live`],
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
    kicker: 'Claimed', title: `${fmtAmt(r.amount)} ${c.asset} claimed — ClaimDrop`,
    big: `${fmtAmt(r.amount)} ${c.asset}`,
    bigSub: `${r.name} · ${c.name}`,
    rows: [
      ['Campaign', c.name || '—'],
      ['Account', shortAcct(r.account)],
      ['Tx', shortHash(r.txHash)],
    ],
  };
}

/* ================= CLAIM ================= */
const CLAIM_STEPS = [
  ['account', 'Sponsored account', 'Created for you. Sender covers reserves — 0 XLM.'],
  ['trustline', 'Trustline', 'Opt-in to hold the asset, sponsored.'],
  ['claim', 'Balance claimed', 'Payment lands in your account.'],
  ['feebump', 'Fees covered', 'Sender pays via fee-bump. You pay 0.'],
];

function stepsHTML(activeIdx, doneKeys = new Set(), failedKey = null) {
  return `<ol class="steps" aria-label="Claim progress">${CLAIM_STEPS.map(([key, label, desc], i) => {
    const cls = failedKey === key ? 'failed' : doneKeys.has(key) ? 'done' : i === activeIdx ? 'doing' : '';
    const mark = doneKeys.has(key) ? '✓' : failedKey === key ? '✕' : i + 1;
    return `<li class="step ${cls}" data-state="${cls || 'todo'}"${cls === 'doing' ? ' aria-current="step"' : ''}><span class="dot" aria-hidden="true">${mark}</span>
      <span><b>${esc(label)}</b><p class="hide-mobile">${esc(desc)}</p></span></li>`;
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
        <p class="eyebrow">Claim</p>
        <h1>Got a claim link?</h1>
        <p class="lede hide-mobile">Paste your link. Code after <code>#</code> stays out of server logs. No wallet, 0 XLM.</p>
        <form class="panel" id="code-form">
          <label class="field"><span>Paste claim link</span>
            <input type="text" id="f-code" placeholder="…/claim.html#c=…&amp;r=…&amp;k=…" autocomplete="off" spellcheck="false"></label>
          <button class="btn primary big" type="submit">Check payment</button>
          ${state.mock ? '<p class="small muted" style="text-align:center;margin:14px 0 0">Demo: <a href="#/claim/demo-claim">pending</a> · <a href="#/claim/demo-claimed">claimed</a> · <a href="#/claim/demo-expired">expired</a></p>' : ''}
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
    <h2>Checking…</h2><p class="muted">Not claimed yet.</p></div></div>`;
  let p;
  try { p = await api.claimPreview(ref); }
  catch (e) {
    const [t, b] = e.status === 410 ? ['Link expired', 'Balance returned to sender. Ask for a fresh link.']
      : e.status === 409 ? ['Already claimed', 'Not you? Tell the sender now — link = money.']
      : e.status === 403 ? ['Code doesn’t match', 'Link may be cut off. Open the original, exactly as sent.']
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
        <div class="ok-note" style="margin-top:20px"><b>Claimed.</b> In your sponsored account — cost you 0.
        ${simulated ? '<br><b>Simulated</b> — demo mode, no real tx.' : ''}</div>
        <div class="claim-meta">
          <div><div class="k">Account</div><div class="v hash" title="${esc(d.account)}">${esc(shortAcct(d.account))}</div></div>
          <div><div class="k">Tx</div><div class="v">${d.txHash
            ? (d.explorer ? `<a class="hash" href="${esc(d.explorer)}" target="_blank" rel="noopener">${esc(shortHash(d.txHash))} ↗</a>`
              : `<span class="hash" title="${esc(d.txHash)}">${esc(shortHash(d.txHash))} <span class="dim">(simulated)</span></span>`)
            : '—'}</div></div>
        </div>
        ${result && result.recipientSecret ? `
        <div class="warn-note" style="margin-bottom:14px">
          <b>Save secret — shown once.</b> ${esc(result.warning || 'Secret or link = spend access.')}
          <div class="row" style="margin-top:10px">
            <code class="hash" id="secret-val" style="flex:1;min-width:200px">••••••••••••••••••••••••••••••••</code>
            <button type="button" class="btn small" id="btn-reveal">Reveal</button>
            <button type="button" class="btn small" id="btn-copy-secret">Copy secret</button>
          </div>
        </div>` : ''}
        <div class="row">
          <button type="button" class="btn primary" id="btn-proof-card">Proof card</button>
          ${d.account ? '<button type="button" class="btn" id="btn-copy-acct">Copy account</button>' : ''}
        </div>
        ${phase === 'done' ? `
        <form id="pay-form" style="margin-top:22px;border-top:1px solid var(--line);padding-top:18px">
          <h2 style="font-size:16px">Send onward</h2>
          <p class="small muted hide-mobile">Fee-bump covers the fee. Your XLM stays 0.</p>
          <label class="field"><span>Destination (G…)</span>
            <input type="text" id="f-dest" placeholder="G…" autocomplete="off" spellcheck="false"></label>
          <label class="field"><span>Amount (${esc(preview.asset)})</span>
            <input type="number" id="f-pay-amount" min="0" step="any" value="${esc(preview.amount)}"></label>
          <button class="btn big" type="submit" id="btn-pay">Send (fee-bump)</button>
          <div id="pay-result" aria-live="polite"></div>
        </form>` : ''}
        <p class="small muted" style="margin-top:14px">Testnet — no real value.</p>`;
    } else if (status === 'expired' || status === 'reclaimed') {
      action = `<div class="error-list" style="margin-top:20px" role="alert"><b>Expired.</b>
        Balance returned to sender. Ask for a fresh link.</div>`;
    } else if (phase === 'claiming') {
      action = `<button class="btn primary big" disabled style="margin-top:20px">Claiming — keep this page open…</button>`;
    } else {
      action = `
        ${errorMsg ? `<div class="error-list" style="margin-top:20px" role="alert">${esc(errorMsg)}</div>` : ''}
        <button class="btn primary big" id="btn-claim" style="margin-top:20px">Claim ${fmtAmt(preview.amount)} ${esc(preview.asset)} — free</button>
        <p class="small muted" style="text-align:center;margin:12px 0 0">No wallet · 0 XLM · no fees</p>`;
    }

    app.innerHTML = `
      <div class="claim-wrap">
        <p class="eyebrow" style="text-align:center">Payment for you · testnet${simulated ? ' · simulated' : ''}</p>
        <section class="claim-card" aria-label="Your payment">
          <div class="row spread">
            <span class="muted small">Payment</span>
            ${pill(status)}
          </div>
          <div class="claim-amount" style="margin-top:14px">${fmtAmt(preview.amount)} <span class="asset">${esc(preview.asset)}</span></div>
          <div class="claim-meta">
            <div><div class="k">For</div><div class="v">${esc(preview.name || 'You')}</div></div>
            <div><div class="k">Account</div><div class="v hash" title="${esc(preview.account)}">${esc(shortAcct(preview.account))}</div></div>
            <div><div class="k">Expires</div><div class="v">${fmtDate(preview.expiresAt)}</div></div>
            <div><div class="k">Time left</div><div class="v countdown" data-countdown>${esc(countdownText(preview.expiresAt))}</div></div>
          </div>
          <p class="warn-note" style="margin:0"><b>Link = money.</b> Anyone with it can claim. Don’t forward or post it.</p>
          ${action}
          <div id="claim-steps">${phase === 'claiming' || phase === 'done'
            ? stepsHTML(phase === 'done' ? -1 : 0, phase === 'done' ? new Set(CLAIM_STEPS.map((s) => s[0])) : new Set())
            : stepsHTML(-1)}</div>
        </section>
        <p class="small dim" style="text-align:center;margin-top:16px">Testnet, no real value. <a href="#/proof">How it works + proof</a></p>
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
    if (acctBtn) acctBtn.addEventListener('click', () => copyText(d.account, 'Account copied'));
    const revealBtn = $('#btn-reveal');
    if (revealBtn) revealBtn.addEventListener('click', () => {
      $('#secret-val').textContent = result.recipientSecret;
      revealBtn.remove();
    });
    const secretBtn = $('#btn-copy-secret');
    if (secretBtn) secretBtn.addEventListener('click', () => copyText(result.recipientSecret, 'Secret copied — store safely'));

    const payForm = $('#pay-form');
    if (payForm) payForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const dest = $('#f-dest').value.trim(), amtRaw = $('#f-pay-amount').value.trim(), amt = Number(amtRaw);
      const out = $('#pay-result'), btn = $('#btn-pay');
      if (!/^G[A-Z2-7]{55}$/.test(dest)) { out.innerHTML = '<div class="error-list" role="alert">Not a Stellar account (G…, 56 chars).</div>'; return; }
      if (!(amt > 0)) { out.innerHTML = '<div class="error-list" role="alert">Amount must be &gt; 0.</div>'; return; }
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        const r = await api.pay({ ...ref, destination: dest, amount: amtRaw }); /* string: 0.0000001 must not become 1e-7 */
        out.innerHTML = `<div class="ok-note" style="margin-top:14px"><b>Sent ${fmtAmt(amt)} ${esc(preview.asset)}.</b>
          Fee-bump covered fee; XLM still 0.
          ${r.explorer ? `<br><a class="hash" href="${esc(r.explorer)}" target="_blank" rel="noopener">tx ${esc(shortHash(r.txHash))} ↗</a>`
            : `<br><span class="hash">tx ${esc(shortHash(r.txHash))} (simulated)</span>`}</div>`;
        btn.disabled = false; btn.textContent = 'Send (fee-bump)';
      } catch (err) {
        const [t, b] = describeError(err);
        out.innerHTML = `<div class="error-list" role="alert"><b>${esc(t)}.</b> ${esc(b)}</div>`;
        btn.disabled = false; btn.textContent = 'Send (fee-bump)';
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
      toast(result.simulated ? 'Claimed (simulated).' : 'Claimed — 0 XLM spent.');
    } catch (e) {
      clearInterval(stepTimer);
      const [t, b] = e.status === 502
        ? ['Chain rejected claim', `${e.message} Still pending — safe to retry.`]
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
      <td><b>${esc(t.label).replaceAll('_', '_<wbr>')}</b></td>
      <td>${t.hash ? (t.explorer
        ? `<a class="hash" href="${esc(t.explorer)}" target="_blank" rel="noopener" title="${esc(t.hash)}">${esc(shortHash(t.hash))} ↗</a>`
        : `<span class="hash" title="${esc(t.hash)}">${esc(shortHash(t.hash))} <span class="dim">(simulated)</span></span>`)
        : '<span class="dim">—</span>'}</td>
      <td class="num">${t.ledger ? `ledger ${esc(t.ledger)}` : '—'}</td>
    </tr>`).join('');
  const checkRows = Object.entries(proof.checks || {}).map(([k, v]) =>
    `<li><b>${esc(k)}:</b> ${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</li>`).join('');

  app.innerHTML = `
    <p class="eyebrow">Proof + method</p>
    <h1>Proof, <span class="grad">on-chain.</span></h1>
    <p class="lede hide-mobile"><b>Stellar testnet</b> · mode <b>${esc(state.mode || '—')}</b>.
    ${proof.available ? 'Open any hash to verify.' : 'No proof run yet — method below still applies.'}
    ${state.mock ? '<b>Demo data:</b> sample hashes.' : ''}</p>

    <section class="panel" style="padding:0;overflow:hidden;margin-bottom:18px">
      <div class="row spread" style="padding:18px 20px 6px">
        <h2 style="margin:0">Transactions ${state.mock ? '<span class="pill pending">demo</span>' : proof.available ? '<span class="pill claimed">testnet</span>' : '<span class="pill neutral">not run</span>'}</h2>
        <span class="mono small dim">${proof.txs.length} tx${proof.generatedAt ? ` · ${fmtDateTime(proof.generatedAt)}` : ''}</span>
      </div>
      ${proof.txs.length ? `<div class="table-wrap" style="border:0;border-radius:0">
        <table aria-label="Proof transactions"><thead><tr><th>Step</th><th>Hash</th><th>Ledger</th></tr></thead>
        <tbody>${txRows}</tbody></table></div>`
      : '<div class="empty"><div class="big">No proof txs yet</div><p>Published after a testnet proof run.</p></div>'}
      ${checkRows || proof.notes.length ? `<div style="padding:4px 20px 18px">
        ${checkRows ? `<h2 style="font-size:15px;margin-top:14px">Checks</h2><ul class="small muted" style="margin:0;padding-left:18px;display:grid;gap:5px">${checkRows}</ul>` : ''}
        ${proof.notes.map((n) => `<p class="small muted">${esc(n)}</p>`).join('')}
      </div>` : ''}
    </section>

    <div class="method-grid">
      <section class="panel">
        <h2>How it works</h2>
        <ul>
          <li><b>Claimable balance:</b> sender locks payment (<code>CreateClaimableBalance</code>); fresh keypair secret in link, until expiry.</li>
          <li><b>Sponsored account:</b> <code>BeginSponsoringFutureReserves</code>; sender covers reserve — recipient <b>0 XLM</b>.</li>
          <li><b>Trustline:</b> sponsored, non-native assets (CDROP). Account + trustline + claim = <b>one tx</b>.</li>
          <li><b>Fee-bump:</b> onward sends paid by sponsor; XLM stays 0.</li>
          <li><b>Expiry:</b> claim <code>beforeAbsoluteTime(expiry)</code>; reclaim <code>not(beforeAbsoluteTime(expiry))</code>. No clawback, no stuck funds.</li>
        </ul>
      </section>
      <section class="panel">
        <h2>Security</h2>
        <ul>
          <li><b>Link = money.</b> Keypair derives from code; holder can claim/spend. No account/password — send privately, like cash.</li>
          <li><b>Fragment only</b> (<code>#c=…&amp;r=…&amp;k=…</code>): not sent/logged. Server stores <code>SHA-256(code)</code>; links shown once.</li>
          <li><b>One claim.</b> Claimed/reclaimed balance is gone; replay gets nothing.</li>
          <li><b>Testnet only.</b> No real value. Mainnet needs audited key handling.</li>
          <li><b>Unreachable ≠ failed.</b> Nothing submitted; done only on chain confirmation.</li>
          <li><b>No recipient tracking.</b> Name/contact = sender labels; claim needs link only.</li>
        </ul>
      </section>
      <section class="panel hide-mobile">
        <h2>Why</h2>
        <p>Usual wall: <b>“get XLM for fees first”</b> — exchange, purchase, withdrawal, before receiving.</p>
        <p>Here: sender pays stroops, recipient taps link.</p>
      </section>
      <section class="panel">
        <h2>Limits</h2>
        <ul>
          <li>Testnet, one configured asset (CDROP or XLM).</li>
          <li>Bearer links forwardable — by design, labelled.</li>
          <li>Fresh sponsored account; later moves need Stellar tooling.</li>
          <li>Max 500/campaign.</li>
        </ul>
        <p style="margin-top:14px"><a class="btn primary" href="#/create">Try it</a></p>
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
