// ClaimDrop business logic. Chain access goes through an adapter:
// - real testnet adapter (sponsor secret configured) -> real Stellar testnet txs
// - simulated adapter (no sponsor secret) -> local simulation, ALWAYS labelled simulated,
//   fake hashes are SHA-256 digests with no explorer links. Never presented as on-chain.
import * as StellarSdk from "@stellar/stellar-sdk";
import { parseRecipientsCsv, amountToStroops, stroopsToAmount } from "./csv.mjs";
import { generateClaimCode, hashClaimCode, verifyClaimCode, newId, sha256Hex } from "./crypto.mjs";
import { effectiveStatus, summarizeCampaign, canTransition } from "./state.mjs";
import { RateLimiter } from "./ratelimit.mjs";
import {
  horizonServer, makeAsset, deriveRecipientKeypair, isValidAccountId,
  createClaimableBalances, claimSponsored, reclaimBalances, feeBumpPayment,
  explorerTx, horizonErrorDetail, checkClaimState, reconcileTransaction, isQueueError,
} from "./stellar.mjs";

// An ambiguous chain error may have landed: never report it as a plain
// failure / "still pending". Queue errors are the opposite: pre-submit,
// nothing was sent, honest 503.
export const isAmbiguousChainError = (e) =>
  e?.classification === "ambiguous" || e?.reconciled === "unknown";
function queueApiError(e) {
  return new ApiError(503, "server busy — transaction queue is full, nothing was submitted; retry shortly",
    { detail: horizonErrorDetail(e), preSubmit: true });
}

export class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Request bodies must be plain objects: JSON null / arrays / primitives used
// to fall through destructuring into 500s (or silently mean "all recipients"
// in reclaim). Reject them as the 400s they are.
export function assertPlainObjectBody(input) {
  if (input === undefined) return {};
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "request body must be a JSON object");
  }
  return input;
}

// IDs are cmp_/rcp_ + 12 base64url chars. Validate shape/length BEFORE any
// rate-limiter key is built from them, so huge ids can't bloat limiter state.
const CAMPAIGN_ID_RE = /^cmp_[A-Za-z0-9_-]{1,32}$/;
const RECIPIENT_ID_RE = /^rcp_[A-Za-z0-9_-]{1,32}$/;
export const isCampaignId = (v) => typeof v === "string" && CAMPAIGN_ID_RE.test(v);
export const isRecipientId = (v) => typeof v === "string" && RECIPIENT_ID_RE.test(v);

export function simulatedChain(assetCode = "CDROP") {
  const fakeHash = (label) => sha256Hex(`claimdrop-simulated:${label}:${Date.now()}:${Math.random()}`);
  return {
    mode: "demo-simulated",
    asset: { code: assetCode, issuer: null },
    sponsor: null,
    async createBalances(items) {
      return items.map((it) => ({ balanceId: sha256Hex(`sim-balance:${it.destination}:${it.amount}:${Math.random()}`), txHash: fakeHash("create"), ledger: null }));
    },
    async claim() { return { txHash: fakeHash("claim"), ledger: null, sponsoredSetup: true }; },
    async reclaim(balanceIds) { const txHash = fakeHash("reclaim"); return balanceIds.map((balanceId) => ({ balanceId, txHash, ledger: null })); },
    async pay() { return { txHash: fakeHash("pay"), innerTxHash: fakeHash("pay-inner"), ledger: null }; },
  };
}

export function testnetChain({ sponsorSecret, assetCode = "CDROP", horizonUrl, autoSponsor = false, caps = null } = {}) {
  const sponsorKp = StellarSdk.Keypair.fromSecret(sponsorSecret); // throws on malformed secret
  const server = horizonServer(horizonUrl);
  const asset = makeAsset(assetCode, sponsorKp.publicKey());
  return {
    mode: "testnet",
    autoSponsor,
    caps: autoSponsor ? caps : null,
    asset: { code: assetCode, issuer: assetCode === "XLM" ? null : sponsorKp.publicKey() },
    sponsor: sponsorKp.publicKey(),
    async createBalances(items, expiresAtSec) {
      return createClaimableBalances({ server, sponsorKp, asset, items, expiresAtSec });
    },
    async claim({ recipientKp, balanceId, amount }) {
      return claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId, amount });
    },
    async reclaim(balanceIds) {
      return reclaimBalances({ server, sponsorKp, balanceIds });
    },
    async pay({ recipientKp, destination, amount }) {
      return feeBumpPayment({ server, sponsorKp, recipientKp, destination, asset, amount });
    },
    // Reconciliation hooks for ambiguous claim/pay (tx-hash polling already
    // happened in stellar.mjs; these are the second layer).
    async checkClaim({ recipient, amount }) {
      return checkClaimState(server, {
        recipientPub: recipient.account, asset, balanceId: recipient.balanceId, amount,
      });
    },
    async txStatus(txHash) {
      return reconcileTransaction(server, txHash, { attempts: 3, delaysMs: [1000, 2000] });
    },
  };
}

export class ClaimDropService {
  constructor({ store, chain, now = () => Date.now(), rateLimiter } = {}) {
    this.store = store;
    this.chain = chain;
    this.now = now;
    this.rateLimiter = rateLimiter ?? new RateLimiter({ limit: 10, windowMs: 10 * 60_000, now });
    // Global cap on sponsor-fee-spending actions (claim/pay): per-IP limits are
    // bypassed by IP rotation, and every fee-bump/claim tx costs the sponsor a
    // fee even when the inner tx fails (e.g. pay to a no-trustline destination).
    this._globalLimiter = new RateLimiter({ limit: 120, windowMs: 10 * 60_000, now });
    // Auto-sponsor hosted demo: campaign creation may be open (no ADMIN_TOKEN),
    // so bound it per-IP and globally — each campaign spends sponsor fees and
    // locks sponsored reserves. Only active when chain.caps is set.
    const caps = chain?.caps;
    this._campaignIpLimiter = caps ? new RateLimiter({ limit: caps.campaignsPerIpPerHour, windowMs: 60 * 60_000, now }) : null;
    this._campaignGlobalLimiter = caps ? new RateLimiter({ limit: caps.campaignsGlobalPerDay, windowMs: 24 * 60 * 60_000, now }) : null;
    this._inFlight = new Set(); // recipientIds with a claim/pay tx in flight (double-submit guard)
  }

  health() {
    return {
      ok: true, service: "claimdrop", mode: this.chain.mode, network: "testnet",
      asset: this.chain.asset, sponsor: this.chain.sponsor,
      autoSponsor: !!this.chain.autoSponsor,
      caps: this.chain.caps ?? null,
      time: new Date(this.now()).toISOString(),
      warning: this.chain.mode === "demo-simulated"
        ? "Demo simulation: no on-chain transactions. Set SPONSOR_SECRET (testnet) for real testnet mode."
        : this.chain.autoSponsor
          ? "Hosted testnet demo: sponsor is auto-generated and Friendbot-funded (testnet only, valueless). Anyone can create small demo campaigns within caps. Claim links are bearer credentials — anyone with a link can claim."
          : "Stellar testnet only. Claim links are bearer credentials — anyone with a link can claim.",
    };
  }

  // Persist after an on-chain success must never swallow the result: if the
  // disk write fails, callers still return codes/secret with a loud warning
  // (the in-memory state is correct; only durability is at risk).
  _trySave() {
    try { this.store.save(); return true; } catch { return false; }
  }
  _persistCampaign(campaign) {
    try {
      this.store.addCampaign(campaign);
      return true;
    } catch {
      // addCampaign pushes before saving; one retry covers transient errors.
      return this._trySave();
    }
  }

  async createCampaign(input = {}) {
    const { title, csv, expiryDays, expiresAt, assetCode, ip } = assertPlainObjectBody(input);
    if (typeof title !== "string" || !title.trim() || title.trim().length > 80) {
      throw new ApiError(400, "title is required (max 80 characters)");
    }
    if (assetCode !== undefined && assetCode !== this.chain.asset.code) {
      const shown = typeof assetCode === "string" ? assetCode.slice(0, 24) : typeof assetCode;
      throw new ApiError(400, `unsupported assetCode "${shown}" — this server is configured for ${this.chain.asset.code}`);
    }
    if (typeof csv !== "string") throw new ApiError(400, "csv is required (string)");
    const nowMs = this.now();
    let expiresAtMs;
    if (expiresAt !== undefined) {
      // Strict types: a JSON number/bool/object must not be coerced by
      // Date.parse into some unintended date.
      const m = typeof expiresAt === "string"
        ? /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(expiresAt.trim())
        : null;
      if (!m) throw new ApiError(400, "expiresAt must be an ISO date/time string");
      // Round-trip check: Date.parse("2027-02-31") silently becomes Mar 3.
      // Reject impossible dates/times rather than shifting the expiry.
      const [yy, mo, dd, hh = 0, mi = 0, ss = 0] = m.slice(1).map((v) => (v === undefined ? 0 : Number(v)));
      const probe = new Date(Date.UTC(yy, mo - 1, dd));
      if (probe.getUTCFullYear() !== yy || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== dd
          || hh > 23 || mi > 59 || ss > 59) {
        throw new ApiError(400, "expiresAt is not a real calendar date/time");
      }
      expiresAtMs = Date.parse(expiresAt.trim());
      if (!Number.isFinite(expiresAtMs)) throw new ApiError(400, "expiresAt must be an ISO date/time string");
    } else {
      const days = expiryDays === undefined ? 30 : expiryDays;
      if (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > 365) {
        throw new ApiError(400, "expiryDays must be a number between 0 and 365");
      }
      expiresAtMs = nowMs + days * 86_400_000;
    }
    // On-chain predicates are second-granular; truncate so the stored expiry,
    // effectiveStatus and the claimable-balance predicate all agree exactly.
    expiresAtMs = Math.floor(expiresAtMs / 1000) * 1000;
    if (expiresAtMs < nowMs + 30_000) throw new ApiError(400, "expiry must be at least 30 seconds in the future");
    if (expiresAtMs > nowMs + 366 * 86_400_000) throw new ApiError(400, "expiry must be within about a year");

    const { recipients: parsed, errors } = parseRecipientsCsv(csv);
    if (errors.length) throw new ApiError(400, "CSV validation failed — nothing was created", { rowErrors: errors });

    // Hosted auto-sponsor demo caps + creation rate limits. Checked after CSV
    // validation (bad input must not burn quota) and before any chain call
    // (a valid attempt that reaches the sponsor counts, success or failure).
    const caps = this.chain.caps;
    if (caps) {
      if (parsed.length > caps.maxRecipients) {
        throw new ApiError(400, `hosted demo cap: max ${caps.maxRecipients} recipients per campaign`);
      }
      const maxEach = amountToStroops(caps.maxAmountPerRecipient);
      const maxTotal = amountToStroops(caps.maxTotal);
      let total = 0n;
      for (const r of parsed) {
        if (BigInt(r.stroops) > maxEach) throw new ApiError(400, `hosted demo cap: max ${caps.maxAmountPerRecipient} ${this.chain.asset.code} per recipient`);
        total += BigInt(r.stroops);
      }
      if (total > maxTotal) throw new ApiError(400, `hosted demo cap: max ${caps.maxTotal} ${this.chain.asset.code} per campaign`);
      if (expiresAtMs > nowMs + caps.maxExpiryDays * 86_400_000) {
        throw new ApiError(400, `hosted demo cap: expiry max ${caps.maxExpiryDays} days`);
      }
      const perIp = this._campaignIpLimiter.check(`campaign:${ip ?? "unknown"}`);
      if (!perIp.ok) throw new ApiError(429, "too many demo campaigns from this address — wait and try again", { retryAfterSeconds: perIp.retryAfterSeconds });
      const global = this._campaignGlobalLimiter.check("campaign:global");
      if (!global.ok) throw new ApiError(429, "demo campaign limit reached for today — try again later", { retryAfterSeconds: global.retryAfterSeconds });
    }

    // Generate codes + derived recipient accounts. Raw codes live only in this response.
    const prepared = parsed.map((r) => {
      const code = generateClaimCode();
      const account = deriveRecipientKeypair(code).publicKey();
      return { ...r, code, account };
    });

    // Campaign id up front so claim links can be formed (and returned for
    // recovery) even when creation only partially lands.
    const campaignId = newId("cmp_");
    const simulated = this.chain.mode === "demo-simulated";
    const buildCampaign = (rows, createdRows, partial) => ({
      id: campaignId,
      title: title.trim(),
      mode: this.chain.mode,
      asset: this.chain.asset,
      ...(partial ? { partial: true } : {}),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      recipients: rows.map((r, i) => ({
        id: newId("rcp_"),
        name: r.name,
        contact: r.contact,
        amount: r.amount,
        stroops: r.stroops,
        account: r.account,
        balanceId: createdRows[i].balanceId,
        createTx: createdRows[i].txHash,
        codeHash: hashClaimCode(r.code),
        status: "pending",
        claimTx: null, claimedAt: null, reclaimTx: null, reclaimedAt: null,
        payments: [],
      })),
    });
    const recipientViews = (campaign, rows) => campaign.recipients.map((r, i) => ({
      id: r.id, name: r.name, contact: r.contact, amount: r.amount, status: "pending",
      account: r.account, balanceId: r.balanceId, createTx: r.createTx,
      explorer: simulated ? null : explorerTx(r.createTx),
      claimCode: rows[i].code,
      claimUrl: `/claim.html#c=${campaign.id}&r=${r.id}&k=${rows[i].code}`,
    }));
    const codesWarning = "Claim codes/links below are shown ONCE. Anyone with a full link can claim that recipient's funds — send each link only to its recipient.";
    const saveWarning = "WARNING: balances were created on-chain but saving the campaign to disk FAILED. Copy every claim link below NOW — if the server restarts before a successful save, these links are the only record.";

    let created;
    try {
      created = await this.chain.createBalances(
        prepared.map((r) => ({ destination: r.account, amount: r.amount })),
        Math.floor(expiresAtMs / 1000),
      );
    } catch (e) {
      // Partial batches already landed on-chain: persist + return that
      // partial campaign with its codes instead of discarding them (the
      // balances exist and are claimable; losing the codes strands funds).
      const partial = Array.isArray(e?.partialResults) ? e.partialResults : [];
      if (partial.length > 0 && partial.length < prepared.length) {
        const rows = prepared.slice(0, partial.length);
        const campaign = buildCampaign(rows, partial, true);
        const persisted = this._persistCampaign(campaign);
        const ambiguous = isAmbiguousChainError(e);
        return {
          campaign: summarizeCampaign(campaign, nowMs),
          simulated,
          partial: true,
          persisted,
          createdCount: partial.length,
          failedCount: prepared.length - partial.length,
          notCreated: prepared.slice(partial.length).map((r) => ({ name: r.name, contact: r.contact, amount: r.amount })),
          ...(ambiguous && e.txHash ? { ambiguousTxHash: e.txHash, ambiguousExplorer: simulated ? null : explorerTx(e.txHash) } : {}),
          warning: `${persisted ? "" : `${saveWarning} `}PARTIAL CAMPAIGN: only ${partial.length} of ${prepared.length} balances were created${ambiguous ? "; the next batch's outcome is UNKNOWN and may still have landed on-chain (check the tx hash) — do not re-create those recipients until you have checked" : "; the rest were NOT created and can be put in a new campaign"}. ${codesWarning}`,
          detail: horizonErrorDetail(e),
          recipients: recipientViews(campaign, rows),
        };
      }
      if (isQueueError(e) && partial.length === 0) throw queueApiError(e);
      if (isAmbiguousChainError(e)) {
        // Nothing confirmed landed, but the batch may have: return the codes
        // for recovery with the tx hash instead of pretending it simply failed.
        throw new ApiError(502,
          "campaign creation outcome UNKNOWN — the transaction may have landed on-chain. Do not re-create until you check the tx hash; claim codes are included for recovery",
          {
            detail: horizonErrorDetail(e), ambiguous: true,
            txHash: e.txHash ?? null,
            explorer: !simulated && e.txHash ? explorerTx(e.txHash) : null,
            campaignId,
            recipients: prepared.map((r) => ({
              name: r.name, contact: r.contact, amount: r.amount, account: r.account,
              claimCode: r.code,
            })),
          });
      }
      throw new ApiError(502, "failed to create claimable balances on testnet — campaign not saved", { detail: horizonErrorDetail(e) });
    }
    if (created.length !== prepared.length) throw new ApiError(502, "chain adapter returned wrong number of balances");

    const campaign = buildCampaign(prepared, created, false);
    const persisted = this._persistCampaign(campaign);
    return {
      campaign: summarizeCampaign(campaign, nowMs),
      simulated,
      persisted,
      warning: persisted ? codesWarning : `${saveWarning} ${codesWarning}`,
      recipients: recipientViews(campaign, prepared),
    };
  }

  // Public redacted view: counts/amounts/statuses/tx hashes/expiry only.
  // Campaign titles can contain PII ("Payroll for X"), so they are masked;
  // recipient names/contacts/ids and payment destinations never leave the
  // server unauthenticated. Claim codes/hashes are never in either view.
  _redactSummary(summary) {
    return { ...summary, title: `Campaign ····${String(summary.id).slice(-4)}`, redacted: true };
  }

  listCampaigns({ redacted = false } = {}) {
    const campaigns = this.store.listCampaigns().map((c) => summarizeCampaign(c, this.now()));
    return { redacted, campaigns: redacted ? campaigns.map((c) => this._redactSummary(c)) : campaigns };
  }

  getCampaign(id, { redacted = false } = {}) {
    if (!isCampaignId(id)) throw new ApiError(404, "campaign not found");
    const campaign = this.store.getCampaign(id);
    if (!campaign) throw new ApiError(404, "campaign not found");
    const nowMs = this.now();
    const expiresAtMs = Date.parse(campaign.expiresAt);
    const summary = summarizeCampaign(campaign, nowMs);
    return {
      redacted,
      campaign: redacted ? this._redactSummary(summary) : summary,
      recipients: campaign.recipients.map((r, i) => redacted ? {
        name: `Recipient ${i + 1}`, amount: r.amount,
        status: effectiveStatus(r, expiresAtMs, nowMs),
        account: r.account, balanceId: r.balanceId,
        createTx: r.createTx, claimTx: r.claimTx, claimedAt: r.claimedAt,
        reclaimTx: r.reclaimTx, reclaimedAt: r.reclaimedAt,
        payments: (r.payments ?? []).map((p) => ({
          amount: p.amount, txHash: p.txHash, at: p.at, status: p.status,
        })),
      } : {
        id: r.id, name: r.name, contact: r.contact, amount: r.amount,
        status: effectiveStatus(r, expiresAtMs, nowMs),
        account: r.account, balanceId: r.balanceId,
        createTx: r.createTx, claimTx: r.claimTx, claimedAt: r.claimedAt,
        reclaimTx: r.reclaimTx, reclaimedAt: r.reclaimedAt,
        payments: r.payments,
      }),
    };
  }

  shareCard(id, { redacted = false } = {}) {
    if (!isCampaignId(id)) throw new ApiError(404, "campaign not found");
    const campaign = this.store.getCampaign(id);
    if (!campaign) throw new ApiError(404, "campaign not found");
    const raw = summarizeCampaign(campaign, this.now());
    const s = redacted ? this._redactSummary(raw) : raw;
    return {
      redacted,
      title: s.title, asset: s.asset, mode: s.mode, network: "testnet",
      total: s.total, claimed: s.claimed, pending: s.pending, expired: s.expired, reclaimed: s.reclaimed,
      totalAmount: s.totalAmount, claimedAmount: s.claimedAmount, expiresAt: s.expiresAt,
      headline: `${s.claimed}/${s.total} claimed — ${s.claimedAmount} of ${s.totalAmount} ${s.asset.code}`,
      subline: `ClaimDrop on Stellar testnet · recipients needed 0 XLM and no wallet setup · expires ${s.expiresAt.slice(0, 10)}`,
    };
  }

  _findRecipient(campaignId, recipientId) {
    const campaign = this.store.getCampaign(campaignId);
    if (!campaign) throw new ApiError(404, "campaign not found");
    const recipient = campaign.recipients.find((r) => r.id === recipientId);
    if (!recipient) throw new ApiError(404, "recipient not found");
    return { campaign, recipient };
  }

  _authorizeClaim({ campaignId, recipientId, code, ip, action = "preview" }) {
    // Validate id/code shape BEFORE building any rate-limiter key from them.
    if (!isCampaignId(campaignId) || !isRecipientId(recipientId)) {
      throw new ApiError(400, "invalid campaignId/recipientId — open the full claim link; a bare code alone cannot locate the payment");
    }
    if (typeof code !== "string" || !code || code.length > 128) {
      throw new ApiError(403, "invalid claim code");
    }
    // Existence BEFORE the limiter: sprayed fake campaign/recipient ids must
    // not create limiter entries (that filled the map and, via the overflow
    // bucket, locked out legitimate new keys). Only real recipients get a
    // guessing-throttle bucket.
    const { campaign, recipient } = this._findRecipient(campaignId, recipientId);
    // Separate bucket per action: preview+claim+pay used to share one 10/10min
    // budget, so a few retries (or a claim race) locked the recipient out of
    // paying. Guessing is still infeasible (192-bit codes). This per-IP
    // bucket is the pre-auth guessing throttle.
    const rl = this.rateLimiter.check(`${action}:${String(ip ?? "unknown").slice(0, 64)}:${campaignId}:${recipientId}`);
    if (!rl.ok) throw new ApiError(429, "too many attempts — wait and try again", { retryAfterSeconds: rl.retryAfterSeconds });
    if (!verifyClaimCode(code, recipient.codeHash)) throw new ApiError(403, "invalid claim code");
    return { campaign, recipient };
  }

  // Global sponsor-fee cap. Consumed ONLY by authenticated requests that are
  // actually about to hit the chain (called from claim/pay after auth +
  // status/amount validation): unauthenticated spray must not be able to
  // exhaust it and lock out every real claimant.
  _checkGlobalChainBudget() {
    const g = this._globalLimiter.check("global-claim-pay");
    if (!g.ok) throw new ApiError(429, "too many claims/payments right now — wait and try again", { retryAfterSeconds: g.retryAfterSeconds });
  }

  preview(input = {}) {
    const { campaignId, recipientId, code, ip } = assertPlainObjectBody(input);
    const { campaign, recipient } = this._authorizeClaim({ campaignId, recipientId, code, ip, action: "preview" });
    const status = effectiveStatus(recipient, Date.parse(campaign.expiresAt), this.now());
    if (status === "claimed") throw new ApiError(409, "already claimed");
    if (status === "expired" || status === "reclaimed") throw new ApiError(410, "this claim has expired");
    return {
      ok: true, name: recipient.name, amount: recipient.amount, asset: campaign.asset,
      expiresAt: campaign.expiresAt, status, account: recipient.account, mode: campaign.mode,
      simulated: campaign.mode === "demo-simulated",
    };
  }

  async claim(input = {}) {
    const { campaignId, recipientId, code, ip } = assertPlainObjectBody(input);
    const { campaign, recipient } = this._authorizeClaim({ campaignId, recipientId, code, ip, action: "claim" });
    const nowMs = this.now();
    const status = effectiveStatus(recipient, Date.parse(campaign.expiresAt), nowMs);
    if (status === "claimed") throw new ApiError(409, "already claimed");
    if (status === "expired" || status === "reclaimed") throw new ApiError(410, "this claim has expired");
    if (!canTransition(recipient.status, "claimed")) throw new ApiError(409, `cannot claim from status ${recipient.status}`);

    const recipientKp = deriveRecipientKeypair(code);
    if (recipientKp.publicKey() !== recipient.account) throw new ApiError(403, "invalid claim code"); // defence in depth
    if (this._inFlight.has(recipient.id)) throw new ApiError(409, "a claim for this recipient is already in progress");
    this._checkGlobalChainBudget(); // authenticated + chain-bound only
    this._inFlight.add(recipient.id);
    const simulated = campaign.mode === "demo-simulated";
    const claimedResponse = (txHash, persisted, reconciled = false) => ({
      ok: true, status: "claimed", account: recipient.account,
      amount: recipient.amount, asset: campaign.asset,
      txHash, explorer: simulated || !txHash ? null : explorerTx(txHash), simulated,
      persisted,
      ...(reconciled ? { reconciled: true } : {}),
      recipientSecret: recipientKp.secret(),
      warning: `${persisted ? "" : "WARNING: your claim succeeded on-chain but saving it to disk FAILED — save your secret key and claim link now; they are your only record if the server restarts. "}Save your secret key now — it controls this account. Your claim link also remains a bearer credential: anyone with it can spend from this account, so keep it private or move funds to your own wallet.`,
    });
    const markClaimed = (txHash) => {
      // Never overwrite a terminal status (claimed/reclaimed) from a race.
      if (recipient.status === "pending") {
        recipient.status = "claimed";
        recipient.claimTx = txHash ?? recipient.claimTx;
        recipient.claimedAt = new Date(nowMs).toISOString();
      }
      return this._trySave();
    };
    let result;
    try {
      result = await this.chain.claim({ recipientKp, balanceId: recipient.balanceId, amount: recipient.amount });
    } catch (e) {
      if (isQueueError(e)) {
        this._inFlight.delete(recipient.id);
        throw queueApiError(e);
      }
      if (isAmbiguousChainError(e)) {
        // Second layer: balance/account check. Gone + funded = claimed, even
        // though the submit response was lost. Never say "still pending".
        let state = "unknown";
        try {
          state = (await this.chain.checkClaim?.({ recipient, amount: recipient.amount }))?.state ?? "unknown";
        } catch { state = "unknown"; }
        this._inFlight.delete(recipient.id);
        if (state === "claimed") {
          const persisted = markClaimed(e.txHash ?? null);
          return claimedResponse(e.txHash ?? null, persisted, true);
        }
        throw new ApiError(502,
          "claim outcome UNKNOWN — the transaction may have landed or may still land. Do not retry blindly: reopen your claim link in a minute; if it says already claimed, your funds are in your account",
          {
            detail: horizonErrorDetail(e), ambiguous: true,
            txHash: e.txHash ?? null,
            explorer: !simulated && e.txHash ? explorerTx(e.txHash) : null,
            recipientSecret: recipientKp.secret(),
          });
      }
      this._inFlight.delete(recipient.id);
      // Definitive failure (result codes / confirmed failed): still pending.
      throw new ApiError(502, "claim transaction failed on testnet — your claim is still pending, try again", { detail: horizonErrorDetail(e) });
    }
    this._inFlight.delete(recipient.id);
    const persisted = markClaimed(result.txHash);
    return claimedResponse(result.txHash, persisted, result.reconciled === true);
  }

  async pay(input = {}) {
    const { campaignId, recipientId, code, destination, amount, ip } = assertPlainObjectBody(input);
    const { campaign, recipient } = this._authorizeClaim({ campaignId, recipientId, code, ip, action: "pay" });
    if (recipient.status !== "claimed") throw new ApiError(409, "claim first, then you can pay");
    if (!isValidAccountId(destination)) throw new ApiError(400, "destination must be a valid Stellar account id (G...)");
    if (destination === recipient.account) throw new ApiError(400, "destination is your own account");
    // JSON numbers like 0.0000001 stringify as "1e-7"; normalise via toFixed(7)
    // so the smallest valid amount is not rejected. Strings pass through.
    // A JSON number with more than 7 decimals must be rejected, not silently
    // rounded by toFixed(7) into a different payment. (0.1+0.2-style floats
    // are >7dp as written and are rejected too — send a string instead.)
    if (typeof amount === "number" && Number.isFinite(amount)
        && Number(amount.toFixed(7)) !== amount) {
      throw new ApiError(400, "amount must be a positive number with max 7 decimals");
    }
    const amountStr = typeof amount === "string" ? amount
      : typeof amount === "number" && Number.isFinite(amount) ? amount.toFixed(7) : "";
    const stroops = amountToStroops(amountStr);
    if (stroops === null || stroops <= 0n) throw new ApiError(400, "amount must be a positive number with max 7 decimals");
    const paidStroops = recipient.payments.reduce((sum, p) => sum + BigInt(p.stroops), 0n);
    if (paidStroops + stroops > BigInt(recipient.stroops)) {
      throw new ApiError(400, `amount exceeds remaining claimed balance (${stroopsToAmount(BigInt(recipient.stroops) - paidStroops)} ${campaign.asset.code})`);
    }
    const recipientKp = deriveRecipientKeypair(code);
    // Same double-submit guard as claim: without it, concurrent pays (e.g. from
    // two IPs, so per-IP rate limits don't mask it) each pass the balance check
    // before any payment is recorded — overspending in demo mode and burning
    // sponsor fee-bump fees on failing inner txs in testnet mode.
    if (this._inFlight.has(recipient.id)) throw new ApiError(409, "a payment for this recipient is already in progress");
    this._checkGlobalChainBudget(); // authenticated + chain-bound only
    this._inFlight.add(recipient.id);
    const simulated = campaign.mode === "demo-simulated";
    const recordPayment = (txHash, status) => {
      recipient.payments.push({
        destination, amount: stroopsToAmount(stroops), stroops: stroops.toString(),
        txHash: txHash ?? null, at: new Date(this.now()).toISOString(), status,
      });
      return this._trySave();
    };
    let result;
    try {
      result = await this.chain.pay({ recipientKp, destination, amount: stroopsToAmount(stroops) });
    } catch (e) {
      if (isQueueError(e)) throw queueApiError(e);
      if (isAmbiguousChainError(e)) {
        // Second layer: tx-hash lookup. Landed -> confirmed payment.
        // Failed -> definitive, nothing recorded. Unknown -> record as
        // "unknown" so the amount stays reserved and a blind retry cannot
        // double-pay; the user is told the outcome is not known.
        let outcome = "unknown";
        try {
          outcome = (await this.chain.txStatus?.(e.txHash))?.outcome ?? "unknown";
        } catch { outcome = "unknown"; }
        if (outcome === "landed") {
          const persisted = recordPayment(e.txHash, "confirmed");
          return {
            ok: true, txHash: e.txHash, innerTxHash: e.innerTxHash ?? null,
            explorer: simulated ? null : explorerTx(e.txHash), simulated,
            persisted, reconciled: true,
            note: "Payment confirmed on-chain after a lost response. Fee paid by sponsor via fee-bump — recipient XLM balance stays 0.",
          };
        }
        if (outcome === "failed") {
          throw new ApiError(502, "payment transaction failed on testnet (confirmed) — nothing was paid", { detail: horizonErrorDetail(e) });
        }
        const persisted = recordPayment(e.txHash ?? null, "unknown");
        throw new ApiError(502,
          "payment outcome UNKNOWN — it may have landed or may still land. It has been recorded as unknown and the amount is reserved so it cannot be paid twice; check the tx hash / destination before sending again",
          {
            detail: horizonErrorDetail(e), ambiguous: true, persisted,
            txHash: e.txHash ?? null, innerTxHash: e.innerTxHash ?? null,
            explorer: !simulated && e.txHash ? explorerTx(e.txHash) : null,
          });
      }
      throw new ApiError(502, "payment transaction failed on testnet", { detail: horizonErrorDetail(e) });
    } finally {
      this._inFlight.delete(recipient.id);
    }
    const persisted = recordPayment(result.txHash, "confirmed");
    return {
      ok: true, txHash: result.txHash, innerTxHash: result.innerTxHash ?? null,
      explorer: simulated ? null : explorerTx(result.txHash), simulated,
      persisted,
      note: `${persisted ? "" : "WARNING: payment succeeded on-chain but saving it to disk FAILED — keep the tx hash as your record. "}Fee paid by sponsor via fee-bump — recipient XLM balance stays 0.`,
    };
  }

  async reclaim(campaignId, input = {}) {
    const { recipientId } = assertPlainObjectBody(input);
    if (recipientId !== undefined && !isRecipientId(recipientId)) {
      throw new ApiError(400, "recipientId must be a non-empty recipient id string when present");
    }
    if (!isCampaignId(campaignId)) throw new ApiError(404, "campaign not found");
    const campaign = this.store.getCampaign(campaignId);
    if (!campaign) throw new ApiError(404, "campaign not found");
    const nowMs = this.now();
    const expiresAtMs = Date.parse(campaign.expiresAt);
    let targets = [];
    const skipped = [];
    let inFlightSkipped = 0;
    for (const r of campaign.recipients) {
      if (recipientId && r.id !== recipientId) continue;
      const status = effectiveStatus(r, expiresAtMs, nowMs);
      if (status === "expired" && canTransition(r.status, "reclaimed")) {
        // Shared per-recipient guard with claim/pay: a claim that started
        // before expiry and is still in flight must never race a reclaim of
        // the same balance.
        if (this._inFlight.has(r.id)) {
          inFlightSkipped++;
          skipped.push({ recipientId: r.id, reason: "a claim/reclaim for this recipient is in progress — retry reclaim shortly" });
        } else targets.push(r);
      } else skipped.push({ recipientId: r.id, reason: status === "pending" ? "not expired yet" : `status is ${status}` });
    }
    if (recipientId && !targets.length && !skipped.length) throw new ApiError(404, "recipient not found");
    if (!targets.length && inFlightSkipped > 0) {
      throw new ApiError(409, "a claim/reclaim for this recipient is already in progress");
    }
    let persisted = true;
    if (targets.length) {
      // Guard concurrent reclaims of the same campaign: duplicates each submit
      // an on-chain reclaim (all but one fail, sponsor still pays the fee).
      const guardKey = `reclaim:${campaign.id}`;
      if (this._inFlight.has(guardKey)) throw new ApiError(409, "a reclaim for this campaign is already in progress");
      // Claim the per-recipient guards synchronously (no await between check
      // and add) so a concurrent claim cannot slip in.
      this._inFlight.add(guardKey);
      for (const r of targets) this._inFlight.add(r.id);
      let results;
      try {
        results = await this.chain.reclaim(targets.map((r) => r.balanceId));
      } catch (e) {
        if (isQueueError(e)) throw queueApiError(e);
        throw new ApiError(502, "reclaim transaction failed on testnet — nothing marked reclaimed", { detail: horizonErrorDetail(e) });
      } finally {
        this._inFlight.delete(guardKey);
        for (const r of targets) this._inFlight.delete(r.id);
      }
      const byBalance = new Map(results.map((x) => [x.balanceId, x]));
      const done = [];
      for (const r of targets) {
        const res = byBalance.get(r.balanceId);
        // Stellar layer reports per-balance status: only mark reclaimed when
        // the balance was actually reclaimed or is confirmed already gone.
        // A failed balance stays expired so a later reclaim can retry it.
        if (!res || res.status === "failed") {
          skipped.push({ recipientId: r.id, reason: "reclaim failed on testnet — retry" });
          continue;
        }
        // Never overwrite claimed (or any terminal status) with reclaimed:
        // if the recipient claimed while this reclaim was in flight, the
        // claim is the truth on-chain.
        if (r.status !== "pending") {
          skipped.push({ recipientId: r.id, reason: `status is ${r.status} — not overwritten` });
          continue;
        }
        r.status = "reclaimed";
        r.reclaimTx = res.txHash ?? null;
        r.reclaimedAt = new Date(nowMs).toISOString();
        done.push(r);
      }
      persisted = this._trySave();
      targets = done;
    }
    const simulated = campaign.mode === "demo-simulated";
    return {
      ok: true, simulated, persisted,
      ...(persisted ? {} : { warning: "WARNING: reclaim succeeded on-chain but saving to disk FAILED — keep the tx hashes as your record." }),
      reclaimed: targets.map((r) => ({
        recipientId: r.id, txHash: r.reclaimTx,
        explorer: simulated || !r.reclaimTx ? null : explorerTx(r.reclaimTx),
      })),
      skipped,
    };
  }
}
