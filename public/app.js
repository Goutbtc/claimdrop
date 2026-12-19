/* ClaimDrop UI — hash-routed SPA, zero dependencies.
   All wire-format knowledge lives in api.js; this file only renders. */
import { api, state, onMockChange, setAdminToken, safeClaimUrl, safeExplorerUrl } from './api.js';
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
/* esc also strips C0/DEL control chars (invalid in HTML attrs and XML/SVG). */
const esc = (v) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let timers = [];
const every = (ms, fn) => { const id = setInterval(fn, ms); timers.push(id); return id; };
const clearTimers = () => { timers.forEach(clearInterval); timers = []; };
/* Route race token: every navigation/retry bumps it; async views render only
 * if their token is still current, so a slow earlier view can't overwrite a
 * newer one. */
let routeSeq = 0;
const isCurrent = (token) => token === routeSeq;
const safeDecode = (v) => { try { return decodeURIComponent(v); } catch { return null; } };

/* ---------- formatting ---------- */
const fmtAmt = (n) => {
  const v = Number(n);
  return (Number.isFinite(v) ? v : 0).toLocaleString('en-US', { maximumFractionDigits: 7 });
};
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
/* Total + allowlisted: malformed/foreign/javascript: claim URLs become ''
 * instead of throwing or rendering as a live link. */
const claimLink = (r) => safeClaimUrl(r && r.claimUrl);
const explorerLink = (u) => safeExplorerUrl(u);
const txLink = (hash, mode) => (mode === 'testnet' && /^[0-9a-f]{64}$/i.test(hash || '') ? explorerTx(hash) : null);
const pill = (s) => `<span class="pill ${esc(String(s ?? '').replace(/[^a-z0-9-]/gi, ''))}">${esc(s)}</span>`;

function toast(msg, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function copyText(text, label = 'Copied') {
  if (!text || !String(text).trim()) { toast('Nothing to copy.', true); return false; }
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard API');
    await navigator.clipboard.writeText(text);
    toast(`${label}.`);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    try { ta.setSelectionRange(0, ta.value.length); } catch { /* older engines */ }
    let ok = false;
    try { ok = document.execCommand('copy') === true; } catch { ok = false; }
    ta.remove();
    toast(ok ? `${label}.` : 'Copy failed — copy it manually.', !ok);
    return ok;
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

/* Retry is a BUTTON that re-invokes the view — an <a href="#/same-route">
 * would not fire hashchange and would silently do nothing. */
function errorBox(title, body, retryLabel) {
  return `<div class="panel state-box" role="alert">
    <h2>${esc(title)}</h2><p class="muted">${esc(body)}</p>
    ${retryLabel ? `<p style="margin-top:18px"><button type="button" class="btn" data-retry>${esc(retryLabel)}</button></p>` : ''}
  </div>`;
}
function bindRetry(fn) {
  const b = $('[data-retry]', app);
  if (b) b.addEventListener('click', () => {
    const token = ++routeSeq;
    clearTimers();
    fn(token);
  });
}
/* unreachable ≠ failed ≠ unknown outcome: say which one happened */
function describeError(e) {
  if (e && e.kind === 'unknown') return ['Outcome unknown', e.message || 'Connection lost — it may or may not have gone through. Check before retrying.'];
  if (e && e.kind === 'unreachable') return ['Server unreachable', 'Connection problem — check connection, then retry.'];
  if (e && e.status === 404) return ['Not found', e.message || 'Check you copied the whole link.'];
  return ['Something went wrong', (e && e.message) || 'Safe to retry.'];
}

/* ---------- header status + ticker ---------- */
let statusSeq = 0;
async function refreshStatus() {
  const seq = ++statusSeq;
  const dot = $('[data-status-dot]'), label = $('[data-status-state]');
  try {
    const h = await api.health();
    if (seq !== statusSeq) return null; // a newer refresh owns the header
    // Recipients opening a claim link should not fetch the campaign list
    // (totals in the ticker). Unauthenticated list is redacted server-side
    // (masked titles, no names/contacts), so the ticker is safe to show.
    let campaigns = [];
    if (!location.hash.includes('k=')) {
      try { campaigns = (await api.campaigns()).campaigns; } catch { campaigns = []; }
    }
    if (seq !== statusSeq) return null;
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
      const caps = h.caps ? ` Caps: ≤${esc(fmtAmt(h.caps.maxRecipients))} people · ≤${esc(fmtAmt(h.caps.maxAmountPerRecipient))} each · ≤${esc(fmtAmt(h.caps.maxTotal))} total.` : '';
      banner.innerHTML = `<strong>Hosted testnet demo</strong> — real testnet txs; auto-generated Friendbot sponsor (valueless). Anyone can create a small campaign.${caps}`;
      banner.hidden = false;
    } else banner.hidden = true;
    $('[data-status-campaigns]').textContent = campaigns.length || '—';
    $('[data-status-claimed]').textContent = campaigns.length ? `${totals.claimed} claimed · ${totals.pending} pending` : '—';
    $('[data-status-updated]').textContent = fmtDateTime(new Date().toISOString());
    renderTicker(campaigns, totals);
    return { h, campaigns };
  } catch {
    if (seq !== statusSeq) return null;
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
const clampPct = (part, total) => (total > 0 && Number.isFinite(part)
  ? Math.min(100, Math.max(0, (part / total) * 100)) : 0);
const miniBar = (part, total, color = 'var(--green)') => {
  const pct = Math.round(clampPct(part, total));
  return `<div aria-hidden="true" style="height:4px;border-radius:999px;background:rgba(125,147,171,.18);overflow:hidden;margin-top:8px"><i style="display:block;height:100%;width:${pct}%;border-radius:999px;background:${color};transition:width .6s ease"></i></div>`;
};
const progressBar = (c) => {
  const t = Math.max(1, c.recipientCount);
  return `<div class="progress" role="img" style="height:6px;border-radius:999px;overflow:hidden" aria-label="${c.claimedCount} claimed, ${c.pendingCount} pending, ${c.expiredCount} expired of ${c.recipientCount}">
    <i class="p-claimed" style="width:${clampPct(c.claimedCount, t)}%"></i>
    <i class="p-pending" style="width:${clampPct(c.pendingCount, t)}%"></i>
    <i class="p-expired" style="width:${clampPct(c.expiredCount, t)}%"></i></div>`;
};

/* Public redacted view banner: counts/hashes are public, names/contacts/
 * codes never are. Sender unlocks full view with the server ADMIN_TOKEN. */
function redactedBanner() {
  return `<div class="warn-note" style="margin-bottom:18px" role="note">
    <b>Public view.</b> Counts, amounts, statuses and tx hashes only — recipient
    names, contacts and claim links are hidden.
    ${state.adminTokenConfigured
      ? 'Sender? <button type="button" class="btn small" data-unlock>Enter admin token</button> to unlock names, contacts and reclaim.'
      : 'Sender? Set <code>ADMIN_TOKEN</code> on the server, then enter it here to unlock names, contacts and reclaim.'}
  </div>`;
}
function wireUnlock(retry) {
  const b = $('[data-unlock]', app);
  if (b) b.addEventListener('click', () => viewAdminToken(retry));
}

/* ================= DASHBOARD ================= */
async function viewDashboard(token = routeSeq) {
  app.innerHTML = skeleton(6);
  let campaigns, redacted = false;
  try { ({ campaigns, redacted } = await api.campaigns()); }
  catch (e) {
    if (!isCurrent(token)) return;
    if (e.status === 401 || e.status === 403) { viewAdminToken((t) => viewDashboard(t), e); return; }
    const [t, b] = describeError(e);
    app.innerHTML = errorBox(t, b, 'Try again');
    bindRetry((t2) => viewDashboard(t2));
    return;
  }
  if (!isCurrent(token)) return;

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

      ${redacted ? redactedBanner() : ''}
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
    wireUnlock((t) => viewDashboard(t));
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

/* Frontend CSV validation mirrors the server (src/csv.mjs) exactly, so the
 * preview never promises what creation will reject: header required
 * (name/contact/amount aliases), strict amount (digits, max 7 decimals, no
 * commas/exponents/signs), per-row/total caps, name/contact caps, duplicate
 * normalised contacts rejected. Line numbers are the ORIGINAL file lines,
 * counting blank lines and newlines inside quoted fields. */
const CSV_LIMITS = { maxRows: 500, maxName: 80, maxContact: 80, maxBytes: 1_000_000 };
const amountToStroops = (raw) => {
  if (!/^\d+(\.\d{1,7})?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, '0'));
};
const stroopsToText = (v) => {
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  let line = 1, rowLine = 1;
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else { if (ch === '\n') line++; cell += ch; }
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push({ cells: row, line: rowLine }); row = [];
      line++; rowLine = line;
    } else cell += ch;
  }
  if (quoted) return { rows: null, error: `Line ${rowLine}: unterminated quoted field.` };
  if (cell !== '' || row.length) { row.push(cell); rows.push({ cells: row, line: rowLine }); }
  return { rows: rows.filter((r) => r.cells.some((c) => c.trim() !== '')), error: null };
}

const CSV_ALIASES = {
  name: ['name', 'recipient', 'full name', 'fullname'],
  contact: ['contact', 'phone', 'phone number', 'email', 'mobile', 'whatsapp'],
  amount: ['amount', 'value', 'pay', 'salary'],
};
const validContact = (contact) => {
  if (contact.length < 3 || contact.length > CSV_LIMITS.maxContact) return false;
  if (/[\u0000-\u001f]/.test(contact)) return false;
  if (contact.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
  const digits = contact.replace(/\D/g, '');
  return digits.length >= 7 || /^[a-z0-9._+]+$/i.test(contact);
};

function validateCSV(text) {
  const errors = [], warnings = [], recipients = [];
  if (new Blob([text]).size > CSV_LIMITS.maxBytes) {
    return { recipients, warnings, errors: ['CSV is over 1 MB — split the campaign.'] };
  }
  const { rows, error } = parseCSV(text);
  if (error) return { recipients, warnings, errors: [error] };
  if (!rows.length) return { recipients, warnings, errors: ['Empty CSV. Header + rows: name,amount,contact'] };
  const head = rows[0].cells.map((c) => c.trim().toLowerCase());
  const cols = {};
  for (const [key, aliases] of Object.entries(CSV_ALIASES)) {
    cols[key] = head.findIndex((h) => aliases.includes(h));
    if (cols[key] < 0) {
      errors.push(`Line ${rows[0].line}: missing "${key}" column — first row must be a header: name,amount,contact`);
    }
  }
  if (errors.length) return { recipients, warnings, errors };
  const dataRows = rows.slice(1);
  if (!dataRows.length) return { recipients, warnings, errors: [`Line ${rows[0].line}: header but no recipient rows.`] };
  if (dataRows.length > CSV_LIMITS.maxRows) {
    return { recipients, warnings, errors: [`${dataRows.length} recipients — max ${CSV_LIMITS.maxRows}. Split the campaign.`] };
  }
  const seenNames = new Map(), seenContacts = new Map();
  let totalStroops = 0n;
  for (const { cells, line } of dataRows) {
    const name = (cells[cols.name] || '').trim();
    const amountRaw = (cells[cols.amount] || '').trim();
    const contact = (cells[cols.contact] || '').trim();
    let ok = true;
    if (!name) { errors.push(`Line ${line}: name missing.`); ok = false; }
    else if (name.length > CSV_LIMITS.maxName || /[\u0000-\u001f]/.test(name)) {
      errors.push(`Line ${line}: name over ${CSV_LIMITS.maxName} characters or has control characters.`); ok = false;
    }
    if (contact && !validContact(contact)) {
      errors.push(`Line ${line} (${name || '—'}): contact "${contact.slice(0, 40)}" invalid or over ${CSV_LIMITS.maxContact} characters (phone or email).`); ok = false;
    }
    const stroops = amountToStroops(amountRaw);
    if (stroops === null) {
      errors.push(`Line ${line} (${name || '—'}): "${amountRaw || '—'}" is not a valid amount (digits only, max 7 decimals, e.g. 250 or 0.0000001).`); ok = false;
    } else if (stroops <= 0n) { errors.push(`Line ${line} (${name}): amount must be > 0.`); ok = false; }
    else if (stroops > 100_000n * 10_000_000n) {
      errors.push(`Line ${line} (${name}): amount over per-person max 100,000.`); ok = false;
    }
    const normContact = contact.toLowerCase().replace(/[\s\-()]/g, '');
    if (contact && seenContacts.has(normContact)) {
      errors.push(`Line ${line}: duplicate contact (first on line ${seenContacts.get(normContact)}).`); ok = false;
    } else if (contact) seenContacts.set(normContact, line);
    if (name && seenNames.has(name.toLowerCase())) {
      warnings.push(`Line ${line}: "${name}" appears twice (line ${seenNames.get(name.toLowerCase())}) — separate links.`);
    }
    if (name) seenNames.set(name.toLowerCase(), line);
    if (ok) {
      totalStroops += stroops;
      recipients.push({ name, amount: Number(stroopsToText(stroops)), amountText: stroopsToText(stroops), contact, line });
    }
  }
  if (!errors.length && totalStroops > 1_000_000n * 10_000_000n) {
    errors.push('Campaign total over max 1,000,000 — split the campaign.');
  }
  return { recipients: errors.length ? [] : recipients, preview: recipients, totalText: stroopsToText(totalStroops), errors, warnings };
}

function viewCreate(saved = null, token = routeSeq) {
  app.innerHTML = `
    <p class="eyebrow">New campaign</p>
    <h1>CSV in. <span class="grad">Claim links out.</span></h1>
    <p class="lede hide-mobile">Header <code>name,amount,contact</code>, one row per person (contact can be blank). No wallet or XLM needed.</p>
    <form id="create-form" novalidate>
      <section class="panel">
        <div class="form-grid">
          <label class="field"><span>Campaign name</span>
            <input type="text" id="f-name" placeholder="Community grants — December" maxlength="80" required value=""></label>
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
          <p class="small" style="margin:0">name, amount, contact · max 500 · max 1 MB</p>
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
    if (!isCurrent(token)) return;
    const sel = $('#f-asset');
    if (!sel || !sel.isConnected) return;
    if (sel && h.asset && ![...sel.options].some((o) => o.value === h.asset)) {
      sel.insertAdjacentHTML('afterbegin', `<option value="${esc(h.asset)}">${esc(h.asset)} (server asset)</option>`);
    }
    if (sel && h.asset) { sel.value = h.asset; [...sel.options].forEach((o) => { o.disabled = o.value !== h.asset; }); } /* server supports one configured asset only */
  }).catch(() => {});
  let parsed = { recipients: [], preview: [], errors: [], warnings: [] };

  const refreshPreview = () => {
    const text = csvEl.value.trim();
    if (!text) { feedback.innerHTML = ''; createBtn.disabled = true; parsed = { recipients: [], preview: [], errors: [], warnings: [] }; return; }
    parsed = validateCSV(text);
    const asset = $('#f-asset').value;
    const shown = parsed.preview || parsed.recipients;
    const hardErrors = parsed.errors;
    const warnings = parsed.warnings || [];
    feedback.innerHTML = `
      ${hardErrors.length ? `<div class="error-list" role="alert"><b>Fix:</b><ul>${hardErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${warnings.length ? `<div class="warn-note" style="margin-top:14px"><b>Check:</b><ul style="margin:6px 0 0;padding-left:18px">${warnings.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${shown.length ? `
        <div class="row spread" style="margin:16px 0 10px">
          <b>${shown.length} ${shown.length === 1 ? 'person' : 'people'}</b>
          <span class="mono num">Total <b>${esc(parsed.totalText || '0')} ${esc(asset)}</b></span>
        </div>
        <div class="table-wrap"><table aria-label="Recipient preview">
          <thead><tr><th>#</th><th>Name</th><th class="r">Amount</th><th>Contact</th></tr></thead>
          <tbody>${shown.slice(0, 50).map((r, i) => `<tr>
            <td class="dim num">${i + 1}</td><td><b>${esc(r.name)}</b></td>
            <td class="r num">${esc(r.amountText)} <span class="dim">${esc(asset)}</span></td>
            <td class="muted">${esc(r.contact || '—')}</td></tr>`).join('')}
          ${shown.length > 50 ? `<tr><td colspan="4" class="dim">…+${shown.length - 50} more</td></tr>` : ''}
          </tbody></table></div>` : ''}`;
    createBtn.disabled = !(parsed.recipients.length && !hardErrors.length);
  };
  csvEl.addEventListener('input', refreshPreview);
  $('#f-asset').addEventListener('change', refreshPreview);
  $('#btn-sample').addEventListener('click', () => { csvEl.value = SAMPLE_CSV; refreshPreview(); csvEl.focus(); });

  const dz = $('#dropzone'), fileEl = $('#f-file');
  const loadFile = (file) => {
    if (!file) return;
    if (file.size > CSV_LIMITS.maxBytes) {
      toast(`File is ${(file.size / 1e6).toFixed(1)} MB — max 1 MB / ${CSV_LIMITS.maxRows} rows. Split it.`, true);
      return;
    }
    file.text().then((t) => {
      if (new Blob([t]).size > CSV_LIMITS.maxBytes) { toast('File over 1 MB — split it.', true); return; }
      csvEl.value = t; refreshPreview(); toast(`Loaded ${file.name}.`);
    }).catch(() => toast('Couldn’t read file — paste rows.', true));
  };
  dz.addEventListener('click', () => fileEl.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileEl.click(); } });
  fileEl.addEventListener('change', () => { loadFile(fileEl.files[0]); fileEl.value = ''; });
  ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => loadFile(e.dataTransfer.files[0]));

  if (saved) {
    $('#f-name').value = saved.name || '';
    if (saved.asset) $('#f-asset').value = saved.asset;
    if (saved.expiry) $('#f-expiry').value = saved.expiry;
    csvEl.value = saved.csv || '';
    refreshPreview();
  }

  let creating = false;
  $('#create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (creating) return; // in-flight guard: Enter/double-submit can't re-fire
    const name = $('#f-name').value.trim();
    if (!name) { toast('Name the campaign first.', true); $('#f-name').focus(); return; }
    if (!parsed.recipients.length || parsed.errors.length) { refreshPreview(); return; }
    creating = true;
    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';
    const formState = { name, csv: csvEl.value, asset: $('#f-asset').value, expiry: $('#f-expiry').value };
    try {
      const { campaign, recipients, ...createExtra } = await api.createCampaign({
        title: name, csv: csvEl.value, assetCode: formState.asset,
        expiryDays: Number(formState.expiry), recipients: parsed.recipients,
      });
      createdLinks.set(campaign.id, recipients);
      if (!isCurrent(token)) { toast('Campaign created — open it from the dashboard for its links.'); refreshStatus(); return; }
      viewCreated(campaign, recipients, token, createExtra);
    } catch (err) {
      creating = false;
      if (!isCurrent(token)) return;
      if (err.status === 401 || err.status === 403) {
        /* Preserve the whole form across the admin gate (re-read live fields
         * in case they were edited while the request was in flight). */
        const live = { name: $('#f-name').value, csv: csvEl.value, asset: $('#f-asset').value, expiry: $('#f-expiry').value };
        viewAdminToken((t) => viewCreate(live, t), err);
        return;
      }
      if (err.data && err.data.ambiguous && Array.isArray(err.data.recipients)) {
        /* Recovery screen: balances may exist on-chain; codes shown once here
         * are the only record. Never silently discard them. */
        const recips = err.data.recipients;
        app.innerHTML = `
          <p class="eyebrow">Campaign creation · outcome unknown</p>
          <h1>Check before re-creating.</h1>
          <div class="error-list" role="alert" style="margin-bottom:18px">${esc(err.message)}
            ${err.data.txHash ? `<br>Tx: <span class="hash">${esc(err.data.txHash)}</span>` : ''}</div>
          <section class="panel">
            <div class="row spread" style="margin-bottom:12px">
              <h2 style="margin:0">Recovery codes — copy now</h2>
              <button type="button" class="btn small primary" id="btn-copy-recovery">Copy all</button>
            </div>
            <div class="table-wrap"><table aria-label="Recovery codes">
              <thead><tr><th>Name</th><th class="r">Amount</th><th>Claim code</th><th>Account</th></tr></thead>
              <tbody>${recips.map((r) => `<tr><td><b>${esc(r.name)}</b></td>
                <td class="r num">${esc(r.amount)}</td>
                <td><span class="hash">${esc(r.claimCode)}</span></td>
                <td><span class="hash">${esc(shortAcct(r.account))}</span></td></tr>`).join('')}</tbody>
            </table></div>
            <p class="small muted" style="margin-top:14px">If the tx landed, these balances exist on-chain but the campaign was not saved — keep this list and check the tx on the explorer before creating anything again.</p>
          </section>`;
        $('#btn-copy-recovery').addEventListener('click', () => copyText(
          recips.map((r) => `${r.name}: ${r.claimCode} (${r.account})`).join('\n'), 'Recovery codes copied'));
        return;
      }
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
function viewCreated(c, recipients, token = routeSeq, extra = {}) {
  if (!isCurrent(token)) return;
  setActiveNav('create');
  const withLinks = recipients.filter((r) => r.claimUrl);
  app.innerHTML = `
    <p class="eyebrow">Campaign created · ${esc(c.mode)}</p>
    <h1>${esc(c.name)} is ${extra.partial ? 'partially live' : 'live'}.</h1>
    <p class="lede">${fmtAmt(c.totalAmount)} ${esc(c.asset)} locked · ${recipients.length}
    ${recipients.length === 1 ? 'person' : 'people'} · expires <b>${fmtDate(c.expiresAt)}</b></p>
    <div class="warn-note" style="margin-bottom:18px" role="alert"><b>Copy now — shown once.</b>
      Server stores only hashes. Link = money: send privately.</div>
    ${extra.partial ? `<div class="error-list" style="margin-bottom:18px" role="alert"><b>Partial campaign.</b>
      ${esc(extra.warning || 'Only some balances were created.')}
      ${extra.notCreated && extra.notCreated.length ? `<br>Not created: ${extra.notCreated.map((r) => esc(r.name)).join(', ')}.` : ''}</div>`
    : extra.persisted === false ? `<div class="error-list" style="margin-bottom:18px" role="alert">${esc(extra.warning || 'Saving to disk failed — copy every link now.')}</div>` : ''}
    <section class="panel">
      <div class="row spread" style="margin-bottom:12px">
        <h2 style="margin:0">Claim links</h2>
        <button type="button" class="btn small primary" id="btn-copy-links"${withLinks.length ? '' : ' disabled'}>Copy all links</button>
      </div>
      <div class="table-wrap"><table aria-label="Claim links">
        <thead><tr><th>Name</th><th class="r">Amount</th><th>Claim link</th><th class="r">Action</th></tr></thead>
        <tbody>${recipients.map((r) => `<tr>
          <td><b>${esc(r.name)}</b>${r.contact ? `<div class="dim small">${esc(r.contact)}</div>` : ''}</td>
          <td class="r num">${fmtAmt(r.amount)} <span class="dim">${esc(c.asset)}</span></td>
          <td><span class="hash">${esc(claimLink(r) || '—')}</span></td>
          <td class="r"><button type="button" class="btn small" data-copy="${esc(claimLink(r))}"${claimLink(r) ? '' : ' disabled'}>Copy</button></td>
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
function viewAdminToken(retry, cause = null) {
  const token = routeSeq;
  /* Reached from the redacted public view's unlock button, or a 401 on
   * create/reclaim. The public dashboard needs no token; this unlocks the
   * full sender view (names/contacts/reclaim). */
  const noTokenOnServer = cause && /set ADMIN_TOKEN/i.test(cause.message || '');
  app.innerHTML = `<div class="claim-wrap"><form class="panel state-box" id="token-form" style="text-align:left">
    <h2>Admin token</h2>
    ${noTokenOnServer ? `<p class="muted">This server has no <code>ADMIN_TOKEN</code> set yet, so reclaim stays locked and the dashboard stays in its public redacted view. Operator: set <code>ADMIN_TOKEN</code> on the server, then enter it below.</p>
    <div class="row" style="margin:16px 0">
      <a class="btn primary" href="#/dashboard">Public dashboard</a>
      <a class="btn" href="#/proof">On-chain proof</a>
    </div>`
    : `<p class="muted lede">${cause && cause.status === 401 ? 'That token was rejected. ' : ''}Unlocks recipient names, contacts and reclaim. Token stays in this tab only.</p>
    <p class="small dim">No token? <button type="button" class="btn small" id="btn-public-view">Continue in public view</button></p>`}
    <label class="field"><span>Admin token</span>
      <input type="password" id="f-token" autocomplete="off" style="width:100%;background:var(--panel-2);border:1px solid var(--line-strong);border-radius:11px;color:var(--text);padding:11px 13px"></label>
    <button class="btn primary big" type="submit">Unlock</button>
  </form></div>`;
  $('#f-token').focus();
  const pub = $('#btn-public-view');
  if (pub) pub.addEventListener('click', () => { setAdminToken(''); retry(++routeSeq); });
  let unlocking = false;
  $('#token-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (unlocking || !isCurrent(token)) return;
    unlocking = true;
    setAdminToken($('#f-token').value.trim());
    retry(++routeSeq);
  });
}

/* ================= SHARE CARDS (SVG, dated, watermarked) ================= */
/* Strip XML-1.0-invalid chars (incl. lone surrogates) and truncate to the
 * card's fixed geometry so long names can't overflow or break PNG export. */
const cleanCardText = (v, max) => {
  let t = String(v ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
  return t;
};
function shareCardSVG({ kicker, title, big, bigSub, rows }) {
  kicker = cleanCardText(kicker, 44);
  title = cleanCardText(title, 110);
  big = cleanCardText(big, 32);
  bigSub = cleanCardText(bigSub, 68);
  rows = (rows || []).slice(0, 3).map(([k, v]) => [cleanCardText(k, 22), cleanCardText(v, 42)]);
  const light = document.documentElement.getAttribute('data-theme') === 'light';
  const C = light
    ? { bg: '#eef4fa', ink: '#0b1c2c', sub: '#3d556e', dim: '#4d657c', accent: '#0369a1', amber: '#92400e', line: '#0369a1' }
    : { bg: '#060a12', ink: '#e6f0fa', sub: '#93a7bd', dim: '#7a90a8', accent: '#38bdf8', amber: '#fbbf24', line: '#7dd3fc' };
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
async function viewCampaign(id, token = routeSeq) {
  app.innerHTML = skeleton(7);
  let c;
  try { c = await api.campaign(id); }
  catch (e) {
    if (!isCurrent(token)) return;
    if (e.status === 401 || e.status === 403) { viewAdminToken((t) => viewCampaign(id, t), e); return; }
    const [t, b] = describeError(e);
    app.innerHTML = errorBox(t, b, 'Try again');
    bindRetry((t2) => viewCampaign(id, t2));
    return;
  }
  if (!isCurrent(token)) return;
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
            ? `<a class="hash" href="${esc(txLink(r.txHash, c.mode))}" target="_blank" rel="noopener" title="${esc(r.txHash)}">${esc(shortHash(r.txHash))} ↗</a>`
            : `<span class="hash" title="${esc(r.txHash)}">${esc(shortHash(r.txHash))} <span class="dim">(simulated)</span></span>`)
          : '<span class="dim">—</span>'}</td>
        <td class="r">${c.redacted ? (r.status === 'claimed'
          ? `<button type="button" class="btn small" data-card="${esc(r.name)}">Proof card</button>`
          : '<span class="dim small">hidden</span>')
        : r.status === 'pending' && linkFor(r)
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

      ${c.redacted ? `<div style="margin-top:18px">${redactedBanner()}</div>` : ''}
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
            ${fresh.length && !c.redacted ? '<button type="button" class="btn small" id="btn-copy-all">Copy pending links</button>' : ''}
            ${c.expiredCount && !c.redacted ? '<button type="button" class="btn small" id="btn-reclaim">Reclaim expired</button>' : ''}
          </div>
        </div>
        <div style="margin:16px 0 4px">${progressBar(c)}
          <div class="legend">
            <span><i style="background:var(--green)"></i>Claimed ${c.claimedCount}</span>
            <span><i style="background:var(--amber)"></i>Pending ${c.pendingCount}</span>
            <span><i style="background:var(--red)"></i>Expired ${c.expiredCount}</span>
          </div>
        </div>
        ${c.redacted
          ? '<p class="warn-note" style="margin:14px 0"><b>Public view.</b> Names, contacts and claim links are hidden; reclaim needs the admin token.</p>'
          : '<p class="warn-note" style="margin:14px 0"><b>Link = money.</b> Shown once, hashes only stored. Send privately, never post.</p>'}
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
    let reclaiming = false;
    if (reclaimBtn) reclaimBtn.addEventListener('click', async () => {
      if (reclaiming) return;
      reclaiming = true;
      reclaimBtn.disabled = true; reclaimBtn.textContent = 'Reclaiming…';
      try {
        const out = await api.reclaim(c.id);
        const n = Array.isArray(out.reclaimed) ? out.reclaimed.length : 0;
        toast(`Reclaimed ${n} expired ${n === 1 ? 'balance' : 'balances'}.`);
        if (isCurrent(token)) viewCampaign(c.id, ++routeSeq);
      } catch (e) {
        reclaiming = false;
        if (!isCurrent(token)) return;
        const [t, b] = describeError(e); toast(`${t}. ${b}`, true);
        reclaimBtn.disabled = false; reclaimBtn.textContent = 'Reclaim expired';
      }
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
      const r = recipients.find((x) => (x.id || x.name) === b.dataset.card);
      if (r) openCardModal(proofCardFor(c, r), 'claimdrop-proof.png');
    }));
    wireSort(app, sort, render);
    wireUnlock((t) => viewCampaign(c.id, t));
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
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(ms)) return 'expiry unknown';
  if (ms <= 0) return 'expired';
  const d = Math.floor(ms / 864e5), h = Math.floor((ms % 864e5) / 36e5),
    m = Math.floor((ms % 36e5) / 6e4), s = Math.floor((ms % 6e4) / 1e3);
  return d > 0 ? `${d}d ${h}h ${m}m left` : `${h}h ${m}m ${String(s).padStart(2, '0')}s left`;
}
const expiryMs = (expiresAt) => {
  if (!expiresAt) return null;
  const t = new Date(expiresAt).getTime();
  return Number.isFinite(t) ? t : null;
};

/* Parse whatever a recipient pastes: full claim URL (fragment or query),
 * bare "c=…&r=…&k=…" / "?c=…", "#/claim/<code>", or a bare code.
 * Returns {ref} or {error} — garbage shows an error, never the dashboard. */
function parseClaimPaste(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return { error: 'Paste your claim link or code first.' };
  if (/\s/.test(v)) return { error: 'That has spaces in it — paste the whole link exactly as sent.' };
  let frag = '';
  if (v.includes('#')) frag = v.slice(v.indexOf('#') + 1);
  else if (v.includes('?')) frag = v.slice(v.indexOf('?') + 1);
  else if (v.includes('=')) frag = v;
  if (frag) {
    const f = frag.replace(/^\//, '');
    if (f.startsWith('claim/')) {
      const code = safeDecode(f.slice('claim/'.length).split(/[/?&#]/)[0]);
      return code ? { ref: { code } } : { error: 'That link looks damaged — open the original, exactly as sent.' };
    }
    const q = new URLSearchParams(f);
    const code = q.get('k') || '';
    if (code) return { ref: { campaignId: q.get('c') || '', recipientId: q.get('r') || '', code } };
    return { error: 'No claim code in that link (missing k=…). Paste the whole link, exactly as sent.' };
  }
  const pathCode = v.match(/\/claim\/([^/?#]+)$/);
  if (pathCode) {
    const code = safeDecode(pathCode[1]);
    return code ? { ref: { code } } : { error: 'That link looks damaged — open the original, exactly as sent.' };
  }
  if (/^cd_[A-Za-z0-9_-]+$/.test(v)) {
    return { error: 'That is only the claim code — it cannot locate your payment by itself. Paste the FULL claim link (it contains c=…, r=… and k=…), exactly as sent.' };
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._~-]{2,255}$/.test(v)) return { ref: { code: v } };
  return { error: 'That doesn’t look like a claim link or code. Paste the whole link, exactly as sent.' };
}

let countdownTimer = null;
async function viewClaim(ref, token = routeSeq) {
  if (ref && ref.code && !ref.campaignId && /^cd_/.test(ref.code) && !state.mock) {
    app.innerHTML = `<div class="claim-wrap">${errorBox('Full link needed',
      'That is only the claim code — it cannot locate your payment by itself. Open the full claim link (contains c=…, r=… and k=…), exactly as sent.',
      'Paste the full link')}</div>`;
    bindRetry((t) => { if (location.hash !== '#/claim') location.hash = '#/claim'; else viewClaim(null, t); });
    return;
  }
  if (!ref || !ref.code) {
    app.innerHTML = `
      <div class="claim-wrap">
        <p class="eyebrow">Claim</p>
        <h1>Got a claim link?</h1>
        <p class="lede hide-mobile">Paste your link. Code after <code>#</code> stays out of server logs. No wallet, 0 XLM.</p>
        <form class="panel" id="code-form">
          <label class="field"><span>Paste claim link</span>
            <input type="text" id="f-code" placeholder="…/claim.html#c=…&amp;r=…&amp;k=…" autocomplete="off" spellcheck="false"></label>
          <div id="code-error" aria-live="polite"></div>
          <button class="btn primary big" type="submit">Check payment</button>
          ${state.mock ? '<p class="small muted" style="text-align:center;margin:14px 0 0">Demo: <a href="#/claim/demo-claim">pending</a> · <a href="#/claim/demo-claimed">claimed</a> · <a href="#/claim/demo-expired">expired</a></p>' : ''}
        </form>
      </div>`;
    $('#code-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const { ref: parsedRef, error } = parseClaimPaste($('#f-code').value);
      if (error) {
        $('#code-error').innerHTML = `<div class="error-list" role="alert">${esc(error)}</div>`;
        $('#f-code').focus();
        return;
      }
      const target = parsedRef.campaignId || parsedRef.recipientId
        ? `#c=${encodeURIComponent(parsedRef.campaignId)}&r=${encodeURIComponent(parsedRef.recipientId)}&k=${encodeURIComponent(parsedRef.code)}`
        : `#/claim/${encodeURIComponent(parsedRef.code)}`;
      if (location.hash === target) viewClaim(parsedRef, ++routeSeq); // same hash: re-invoke directly
      else location.hash = target;
    });
    return;
  }

  app.innerHTML = `<div class="claim-wrap"><div class="panel state-box"><div class="spinner" aria-hidden="true"></div>
    <h2>Checking…</h2><p class="muted">Not claimed yet.</p></div></div>`;
  let p;
  try { p = await api.claimPreview(ref); }
  catch (e) {
    if (!isCurrent(token)) return;
    const [t, b] = e.status === 410 ? ['Link expired', 'Balance returned to sender. Ask for a fresh link.']
      : e.status === 409 ? ['Already claimed', 'Not you? Tell the sender now — link = money.']
      : e.status === 403 ? ['Code doesn’t match', 'Link may be cut off. Open the original, exactly as sent.']
      : describeError(e);
    const retryable = e.kind === 'unreachable' || e.kind === 'unknown' || e.status >= 500;
    app.innerHTML = `<div class="claim-wrap">${errorBox(t, b, retryable ? 'Try again' : 'Paste a different link')}</div>`;
    bindRetry((t2) => {
      if (retryable) viewClaim(ref, t2);
      else if (location.hash !== '#/claim') location.hash = '#/claim';
      else viewClaim(null, t2);
    });
    return;
  }
  if (!isCurrent(token)) return;

  const renderClaim = (preview, phase = 'ready', result = null, errorMsg = '') => {
    const d = result || preview;
    const expMs = expiryMs(preview.expiresAt);
    const expiredByTime = expMs !== null && expMs <= Date.now() && preview.status === 'pending';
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
            ? (explorerLink(d.explorer) ? `<a class="hash" href="${esc(explorerLink(d.explorer))}" target="_blank" rel="noopener">${esc(shortHash(d.txHash))} ↗</a>`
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
            <input type="text" inputmode="decimal" id="f-pay-amount" value="${esc(preview.amount)}"></label>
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
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    if (cd && status === 'pending' && expMs !== null) {
      countdownTimer = every(1000, () => {
        if (!isCurrent(token) || !cd.isConnected) { clearInterval(countdownTimer); countdownTimer = null; return; }
        cd.textContent = countdownText(preview.expiresAt);
        if (expMs <= Date.now() && phase === 'ready') {
          clearInterval(countdownTimer); countdownTimer = null;
          renderClaim(preview, 'ready', null, 'This link has expired — the balance returns to the sender.');
        }
      });
    }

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
    let paying = false;
    if (payForm) payForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (paying) return; // in-flight guard
      const destEl = $('#f-dest'), amtEl = $('#f-pay-amount');
      const dest = destEl.value.trim(), amtRaw = amtEl.value.trim();
      const out = $('#pay-result'), btn = $('#btn-pay');
      if (!/^G[A-Z2-7]{55}$/.test(dest)) { out.innerHTML = '<div class="error-list" role="alert">Not a Stellar account (G…, 56 chars).</div>'; return; }
      const stroops = amountToStroops(amtRaw);
      if (stroops === null || stroops <= 0n) {
        out.innerHTML = '<div class="error-list" role="alert">Amount must be &gt; 0, digits only, max 7 decimals.</div>'; return;
      }
      paying = true;
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        const r = await api.pay({ ...ref, destination: dest, amount: amtRaw }); /* string: 0.0000001 must not become 1e-7 */
        if (!isCurrent(token) || !out.isConnected) return;
        out.innerHTML = `<div class="ok-note" style="margin-top:14px"><b>Sent ${esc(stroopsToText(stroops))} ${esc(preview.asset)}.</b>
          Fee-bump covered fee; XLM still 0.
          ${explorerLink(r.explorer) ? `<br><a class="hash" href="${esc(explorerLink(r.explorer))}" target="_blank" rel="noopener">tx ${esc(shortHash(r.txHash))} ↗</a>`
            : `<br><span class="hash">tx ${esc(shortHash(r.txHash))} (simulated)</span>`}
          ${r.persisted === false ? `<br><b>${esc(r.note || 'Saving to disk failed — keep the tx hash.')}</b>` : ''}</div>`;
        destEl.value = ''; amtEl.value = ''; /* clear so a stray re-submit can't re-send */
      } catch (err) {
        if (!isCurrent(token) || !out.isConnected) return;
        const [t, b] = err.data && err.data.ambiguous
          ? ['Outcome unknown', `${err.message}${err.data.txHash ? ` Tx: ${err.data.txHash}` : ''}`]
          : describeError(err);
        out.innerHTML = `<div class="error-list" role="alert"><b>${esc(t)}.</b> ${esc(b)}</div>`;
      } finally {
        paying = false;
        if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Send (fee-bump)'; }
      }
    });
  };

  let claiming = false;
  async function doClaim() {
    if (claiming) return; // in-flight guard
    const exp = expiryMs(p.expiresAt);
    if (exp !== null && exp <= Date.now() && p.status === 'pending') {
      renderClaim(p, 'ready', null, 'This link has expired — the balance returns to the sender.');
      return;
    }
    claiming = true;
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
      claiming = false;
      if (!isCurrent(token)) { toast('Claim completed.'); refreshStatus(); return; }
      renderClaim(p, 'done', result);
      refreshStatus();
      toast(result.simulated ? 'Claimed (simulated).' : 'Claimed — 0 XLM spent.');
    } catch (e) {
      clearInterval(stepTimer);
      claiming = false;
      if (!isCurrent(token)) return;
      const [t, b] = e.data && e.data.ambiguous
        ? ['Outcome unknown', `${e.message}${e.data.recipientSecret ? ` Save your secret key now: ${e.data.recipientSecret}` : ''}${e.data.txHash ? ` Tx: ${e.data.txHash}` : ''}`]
        : e.status === 503
          ? ['Server busy', e.message]
          : e.status === 502
            ? ['Chain rejected claim', `${e.message} Still pending — safe to retry.`]
            : describeError(e);
      renderClaim(p, 'ready', null, `${t}. ${b}`);
    }
  }

  renderClaim(p);
}


/* ================= PROOF & METHODOLOGY ================= */
async function viewProof(token = routeSeq) {
  app.innerHTML = skeleton(6);
  let proof;
  try { proof = await api.proof(); }
  catch (e) {
    if (!isCurrent(token)) return;
    const [t, b] = describeError(e);
    app.innerHTML = errorBox(t, b, 'Try again');
    bindRetry((t2) => viewProof(t2));
    return;
  }
  if (!isCurrent(token)) return;

  const txRows = proof.txs.map((t) => `
    <tr>
      <td><b>${esc(t.label).replaceAll('_', '_<wbr>')}</b></td>
      <td>${t.hash ? (explorerLink(t.explorer)
        ? `<a class="hash" href="${esc(explorerLink(t.explorer))}" target="_blank" rel="noopener" title="${esc(t.hash)}">${esc(shortHash(t.hash))} ↗</a>`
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
  const token = ++routeSeq;
  clearTimers();
  countdownTimer = null;
  if (closeModal) closeModal(); else $('#modal-root').innerHTML = '';
  const rawHash = location.hash.replace(/^#/, '');
  window.scrollTo(0, 0);
  /* Bearer claim link: /claim.html#c=<campaignId>&r=<recipientId>&k=<code>
     (fragment only — the code is never sent to a server or logged). Also
     accepts the query-style fragment "#?c=…&k=…" / "#/claim?k=…". */
  const frag = rawHash.replace(/^\//, '');
  const qStart = frag.indexOf('?');
  const paramString = frag.startsWith('claim?') ? frag.slice('claim?'.length)
    : qStart === 0 ? frag.slice(1)
    : /^[a-z]=/.test(frag) ? frag
    : null;
  if (paramString !== null) {
    const q = new URLSearchParams(paramString);
    if (q.get('k')) {
      setActiveNav('claim');
      await viewClaim({ campaignId: q.get('c') || '', recipientId: q.get('r') || '', code: q.get('k') }, token);
      return;
    }
  }
  const [head, ...rest] = frag.split('/');
  const param = rest.length ? rest.join('/') : undefined;
  const decoded = param !== undefined ? safeDecode(param) : undefined;
  if (param !== undefined && decoded === null) {
    /* Malformed %-encoding: show an error, never crash to a blank page. */
    setActiveNav('dashboard');
    app.innerHTML = errorBox('Damaged link', 'That link is malformed. Open the original, exactly as sent.', 'Go to dashboard');
    bindRetry((t) => { if (location.hash !== '#/dashboard') location.hash = '#/dashboard'; else viewDashboard(t); });
    return;
  }
  if (head === 'create') { setActiveNav('create'); viewCreate(null, token); }
  else if (head === 'campaign' && decoded) { setActiveNav('dashboard'); await viewCampaign(decoded, token); }
  else if (head === 'claim') { setActiveNav('claim'); await viewClaim(decoded ? { code: decoded } : null, token); }
  else if (head === 'proof') { setActiveNav('proof'); await viewProof(token); }
  else { setActiveNav('dashboard'); await viewDashboard(token); }
}
window.addEventListener('hashchange', route);
refreshStatus();
route();
