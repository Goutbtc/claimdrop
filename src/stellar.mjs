// Stellar testnet operations for ClaimDrop. TESTNET ONLY — network passphrase is hardcoded
// to testnet so a mainnet secret can never accidentally move real funds through this code.
//
// Patterns reused from AnchorWatch testnet proof (2026-12-18):
// - Sponsored reserves sandwich: beginSponsoring / sponsored op(s) / endSponsoring(source=sponsored),
//   tx source = sponsor (pays fee), both sponsor + sponsored sign.
// - Fee-bump: recipient signs inner tx, sponsor is fee source; recipient XLM stays 0.
//
// Hardening (2026-12-19):
// - Sponsor-source txs (create / claim / reclaim) run through a per-sponsor mutex queue so
//   concurrent calls cannot load the same sequence number and collide. tx_bad_seq (and
//   tx_insufficient_fee, with a doubled fee) retry with a fresh account load, max 3 attempts.
//   Ambiguous submit failures (timeout / 5xx / network, no result codes) are NEVER auto-retried:
//   the tx may have landed, and resubmitting a create would duplicate balances.
// - reclaimBalances pre-filters balances that no longer exist, splits batches, and on a batch
//   failure falls back to single-balance txs, returning one result per input balanceId
//   (status "reclaimed" | "already-gone" | "failed") instead of letting one dead op jam all.
// - createClaimableBalances attaches confirmed prior batches to a thrown error as
//   e.partialResults so the caller can persist what already landed on-chain.
// - claimSponsored accepts an optional amount and raises a short trustline limit (changeTrust
//   outside the sponsorship sandwich) / authorizes the trustline when the sponsor is issuer.
// - Horizon GETs (and submits) are time-bounded; fees come from feeStats with a capped fallback.
// - Ambiguous submits are reconciled by the tx hash captured BEFORE submit: poll Horizon
//   /transactions/:hash (bounded) for landed / failed / unknown instead of guessing.
// - The per-account queue is capped and waiters have a deadline: overload is an honest
//   pre-submit 503 (nothing was submitted), never an unbounded silent wait.
// - Inputs are validated before any network call: batchSize, amounts, account ids,
//   destination/recipient != sponsor, claimable balance id shape.
import * as StellarSdk from "@stellar/stellar-sdk";
import { deriveRecipientSeed } from "./crypto.mjs";

export const HORIZON_URL = process.env.HORIZON_URL || "https://horizon-testnet.stellar.org";
export const NETWORK = StellarSdk.Networks.TESTNET;
const BASE_FEE = "1000"; // stroops per op; headroom over the 100-stroop minimum, still trivial on testnet
export const BATCH_SIZE = 50; // claimable-balance ops per tx (protocol max is 100 ops/tx)
export const MAX_BATCH_SIZE = 100; // protocol max operations per transaction
export const MAX_FEE_STROOPS = 100_000; // per-op fee cap (0.01 XLM/op) for dynamic fees / retries
export const MAX_SEQ_ATTEMPTS = 3; // total load-build-submit attempts when tx_bad_seq / fee too low
export const DEFAULT_HORIZON_TIMEOUT_MS = 15_000; // GETs: loadAccount, feeStats, existence checks
export const DEFAULT_SUBMIT_TIMEOUT_MS = 60_000; // matches the SDK's own submit timeout
const MAX_STROOPS = 9_223_372_036_854_775_807n; // int64 max: largest Stellar amount / trustline limit
const FEE_CACHE_MS = 10_000;
export const SPONSOR_QUEUE_MAX = 24; // running + waiting txs per account before honest 503
export const SPONSOR_QUEUE_WAIT_MS = 60_000; // max time queued before pre-submit 503
export const RECONCILE_ATTEMPTS = 7; // Horizon /transactions/:hash polls after ambiguous submit
export const RECONCILE_DELAYS_MS = [1000, 2000, 3000, 4000, 5000, 5000]; // ~20s of polling
export const FRIENDBOT_TIMEOUT_MS = 15_000;
const EXISTS_CONCURRENCY = 10;

// ---------------------------------------------------------------------------
// Small helpers: validation, amounts, timeouts
// ---------------------------------------------------------------------------

function validationError(message, ErrorClass = TypeError) {
  const e = new ErrorClass(message);
  e.code = "CLAIMDROP_VALIDATION";
  e.classification = "permanent";
  return e;
}

const AMOUNT_RE = /^(?:\d+(?:\.\d{1,7})?|\.\d{1,7})$/;

// Parse a Stellar decimal amount string to stroops (BigInt). Strict: string only (numbers
// lose precision), max 7 decimals, > 0 unless allowZero, <= int64 max stroops.
function parseDecimalToStroops(amount, { label = "amount", allowZero = false } = {}) {
  if (typeof amount !== "string" || !AMOUNT_RE.test(amount)) {
    throw validationError(`${label} must be a decimal string with at most 7 decimal places`);
  }
  const [whole, frac = ""] = amount.split(".");
  const stroops = BigInt(whole || "0") * 10_000_000n + BigInt(frac.padEnd(7, "0") || "0");
  if (stroops === 0n && !allowZero) throw validationError(`${label} must be greater than zero`);
  if (stroops > MAX_STROOPS) throw validationError(`${label} exceeds the maximum Stellar amount`);
  return stroops;
}

export function parseAmountToStroops(amount, label = "amount") {
  return parseDecimalToStroops(amount, { label });
}

// Lenient parse for Horizon-reported balance/limit fields: null when absent/malformed so a
// missing field never blocks a claim that would otherwise work.
function tryParseDecimalToStroops(value) {
  try {
    return parseDecimalToStroops(value, { allowZero: true });
  } catch {
    return null;
  }
}

export function stroopsToAmountString(stroops) {
  const s = BigInt(stroops);
  const whole = s / 10_000_000n;
  const frac = (s % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${frac}`;
}

function validateBatchSize(batchSize) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw validationError(
      `batchSize must be an integer between 1 and ${MAX_BATCH_SIZE} (protocol max ops per tx)`,
      RangeError,
    );
  }
  return batchSize;
}

function validateTimeoutMs(value, label) {
  if (!Number.isFinite(value) || value <= 0) {
    throw validationError(`${label} must be a positive number of milliseconds`, RangeError);
  }
  return value;
}

function requireServer(server) {
  if (!server || typeof server.loadAccount !== "function" || typeof server.submitTransaction !== "function") {
    throw validationError("a Horizon server with loadAccount/submitTransaction is required");
  }
  return server;
}

function requireKeypair(kp, label) {
  if (!kp || typeof kp.publicKey !== "function" || !isValidAccountId(kp.publicKey())) {
    throw validationError(`${label} must be a Stellar keypair`);
  }
  return kp;
}

function requireAsset(asset) {
  if (!asset || (typeof asset.isNative !== "function" && typeof asset.code !== "string")) {
    throw validationError("asset must be a Stellar Asset (see makeAsset)");
  }
  if (!isNative(asset) && !isValidAccountId(asset.issuer)) {
    throw validationError("asset issuer must be a valid Stellar account id");
  }
  return asset;
}

// Claimable balance ids are 36 bytes hex: 4-byte type (0 = v0) + 32-byte hash.
export function isValidClaimableBalanceId(id) {
  return typeof id === "string" && /^00000000[0-9a-fA-F]{64}$/.test(id);
}

// Time-bound a Horizon call. The SDK has no per-call AbortSignal for GETs, so this races the
// promise: the underlying request may still finish in the background, which is harmless for
// GETs. For submits a timeout is AMBIGUOUS (the tx may have landed) — callers must not retry
// blindly; classifyHorizonError encodes that.
function withTimeout(fn, timeoutMs, label) {
  validateTimeoutMs(timeoutMs, "timeoutMs");
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`horizon ${label} timed out after ${timeoutMs}ms`);
      e.code = "HORIZON_TIMEOUT";
      reject(e);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(fn), timeout]).finally(() => clearTimeout(timer));
}

function httpStatusOf(e) {
  const status = e?.response?.status ?? e?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

// ---------------------------------------------------------------------------
// Error classification + safe error detail
// ---------------------------------------------------------------------------

const RESULT_CODE_RE = /^(?:tx|op)_[a-z0-9_]{1,60}$/;

// Allowlisted result codes only: anything that is not a plain tx_*/op_* code is dropped, so
// Horizon detail text (which can echo request data) never reaches callers or users.
function extractResultCodes(e) {
  const rc = e?.response?.data?.extras?.result_codes ?? e?.extras?.result_codes;
  if (!rc || typeof rc !== "object") return { transaction: null, operations: [] };
  const transaction = typeof rc.transaction === "string" && RESULT_CODE_RE.test(rc.transaction)
    ? rc.transaction
    : null;
  const operations = Array.isArray(rc.operations)
    ? rc.operations.filter((c) => typeof c === "string" && RESULT_CODE_RE.test(c)).slice(0, MAX_BATCH_SIZE)
    : [];
  return { transaction, operations };
}

// Safe, user-presentable detail: allowlisted result codes, our own validation messages, or a
// generic HTTP/timeout line. Never raw Horizon `detail` or arbitrary error messages.
export function horizonErrorDetail(e) {
  const { transaction, operations } = extractResultCodes(e);
  if (transaction || operations.length) {
    return JSON.stringify({
      ...(transaction ? { transaction } : {}),
      ...(operations.length ? { operations } : {}),
    });
  }
  if (e?.code === "CLAIMDROP_VALIDATION") return e.message;
  if (e?.code === "CLAIMDROP_QUEUE_FULL" || e?.code === "CLAIMDROP_QUEUE_TIMEOUT") {
    return "server busy: transaction queue full — nothing was submitted";
  }
  if (e?.code === "CLAIMDROP_TX_FAILED") return "transaction failed on-chain (confirmed via Horizon)";
  if (e?.code === "HORIZON_TIMEOUT") return "horizon request timed out";
  const status = httpStatusOf(e);
  if (status) return `horizon request failed (HTTP ${status})`;
  return "horizon request failed";
}

const RETRYABLE_TX_CODES = new Set([
  "tx_bad_seq", // reload account, rebuild
  "tx_insufficient_fee", // rebuild with a higher fee
  "tx_too_late", // rebuild with fresh timebounds
  "tx_too_early",
  "tx_bad_min_seq_age_or_gap",
  "tx_internal_error", // core rejected without applying; safe to rebuild
]);

// Classify a Horizon/SDK error for retry decisions:
// - "retryable": definitely not applied (or a read); rebuilding/retrying is safe.
// - "permanent": deterministically failed; retrying the same thing will fail again.
// - "ambiguous": may have been applied (submit timeout/5xx/network with no result codes);
//   verify on-chain state before any resubmit.
// Pass { operation: "get" } for reads, where network/5xx failures are plain retryable.
export function classifyHorizonError(e, { operation } = {}) {
  const { transaction, operations } = extractResultCodes(e);
  const status = httpStatusOf(e);
  const done = (classification) => ({
    classification,
    retryable: classification === "retryable",
    status,
    transactionCode: transaction,
    operationCodes: operations,
  });

  if (e?.code === "CLAIMDROP_VALIDATION") return done("permanent");
  if (transaction) {
    // A result code means the network gave a definitive answer.
    if (RETRYABLE_TX_CODES.has(transaction)) return done("retryable");
    return done("permanent"); // includes tx_failed: op codes are deterministic failures
  }
  if (status === 429) return done("retryable");
  if (status !== null && status < 500) return done("permanent"); // 400/401/403/404...
  // 5xx, timeout, network error, or unknown: for a submit this may have landed.
  return done(operation === "get" ? "retryable" : "ambiguous");
}

function annotateError(e, operation = "submit") {
  try {
    if (e && typeof e === "object" && !e.classification) {
      e.classification = classifyHorizonError(e, { operation }).classification;
    }
  } catch { /* frozen error objects: annotation is best-effort */ }
  return e;
}

// ---------------------------------------------------------------------------
// Server / asset / key basics (existing exports, signatures unchanged)
// ---------------------------------------------------------------------------

export function horizonServer(url = HORIZON_URL, { timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS } = {}) {
  validateTimeoutMs(timeoutMs, "timeoutMs");
  const server = new StellarSdk.Horizon.Server(url || HORIZON_URL);
  // SDK timeout config: httpClient defaults apply to GETs; submitTransaction passes its own
  // explicit 60s timeout which overrides this. Our withTimeout races cover injected servers too.
  try {
    if (server.httpClient?.defaults) server.httpClient.defaults.timeout = timeoutMs;
  } catch { /* defaults are best-effort */ }
  return server;
}
export function makeAsset(code, issuer) {
  return code === "XLM" ? StellarSdk.Asset.native() : new StellarSdk.Asset(code, issuer);
}
export function isNative(asset) {
  if (!asset) return false;
  return typeof asset.isNative === "function" ? asset.isNative() : asset.code === "XLM";
}
export function deriveRecipientKeypair(code) {
  return StellarSdk.Keypair.fromRawEd25519Seed(deriveRecipientSeed(code));
}
export function isValidAccountId(id) {
  return typeof id === "string" && StellarSdk.StrKey.isValidEd25519PublicKey(id);
}
export function explorerTx(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

async function loadAccountOrNull(server, id, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS) {
  try {
    return await withTimeout(() => server.loadAccount(id), timeoutMs, "load_account");
  } catch (e) {
    if (httpStatusOf(e) === 404) return null;
    throw annotateError(e, "get");
  }
}

export async function friendbot(publicKey, { timeoutMs = FRIENDBOT_TIMEOUT_MS, fetchFn = fetch } = {}) {
  validateTimeoutMs(timeoutMs, "timeoutMs");
  let r;
  try {
    r = await fetchFn(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      const err = new Error(`friendbot timed out after ${timeoutMs}ms`);
      err.code = "FRIENDBOT_TIMEOUT";
      throw err;
    }
    throw e;
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`friendbot failed ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j; // { hash, ledger, ... }
}

export async function accountSummary(server, id, { timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS } = {}) {
  requireServer(server);
  const a = await loadAccountOrNull(server, id, timeoutMs);
  if (!a) return null;
  return {
    id,
    balances: a.balances.map((b) => ({
      asset: b.asset_type === "native" ? "XLM" : `${b.asset_code}:${b.asset_issuer}`,
      balance: b.balance,
      ...(b.limit !== undefined ? { limit: b.limit } : {}),
      ...(b.is_authorized !== undefined ? { is_authorized: b.is_authorized } : {}),
      ...(b.sponsor ? { sponsor: b.sponsor } : {}),
    })),
    num_sponsoring: a.num_sponsoring,
    num_sponsored: a.num_sponsored,
    subentry_count: a.subentry_count,
  };
}

// Claimants for one recipient: recipient before expiry, sender at/after expiry (exact partition).
export function buildClaimants(recipientPub, senderPub, expiresAtSec) {
  const expiry = String(Math.floor(expiresAtSec));
  return [
    new StellarSdk.Claimant(recipientPub, StellarSdk.Claimant.predicateBeforeAbsoluteTime(expiry)),
    new StellarSdk.Claimant(senderPub, StellarSdk.Claimant.predicateNot(StellarSdk.Claimant.predicateBeforeAbsoluteTime(expiry))),
  ];
}

// ---------------------------------------------------------------------------
// Dynamic fee via feeStats, capped, with fallback
// ---------------------------------------------------------------------------

const feeCache = new WeakMap(); // server -> { fee: string, at: number }

function validateFeeStroops(value, label) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n <= 0) {
    throw validationError(`${label} must be a positive integer number of stroops`, RangeError);
  }
  return n;
}

// Per-op fee in stroops (string). Uses feeStats fee_charged.p90 when available, never below
// the fallback (our historical 1000) and never above maxFee. Any feeStats failure, timeout,
// or malformed response falls back silently — a fee lookup must never block a claim.
// Results (including fallbacks) are cached briefly per server so batches don't hammer Horizon.
export async function fetchDynamicFee(server, {
  fallbackFee = BASE_FEE,
  maxFee = MAX_FEE_STROOPS,
  timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS,
  cacheMs = FEE_CACHE_MS,
} = {}) {
  const cap = validateFeeStroops(maxFee, "maxFee");
  const fallback = Math.min(validateFeeStroops(fallbackFee, "fallbackFee"), cap);
  if (!server || typeof server.feeStats !== "function") return String(fallback);

  const cached = feeCache.get(server);
  if (cached && Date.now() - cached.at < cacheMs) {
    return String(Math.min(Number(cached.fee), cap));
  }

  let fee = fallback;
  try {
    const stats = await withTimeout(() => server.feeStats(), timeoutMs, "fee_stats");
    const candidate = Number(
      stats?.fee_charged?.p90 ?? stats?.fee_charged?.p50 ?? stats?.last_ledger_base_fee,
    );
    if (Number.isFinite(candidate) && candidate > 0) {
      fee = Math.min(cap, Math.max(fallback, Math.ceil(candidate)));
    }
  } catch { /* fall back: feeStats is advisory only */ }
  feeCache.set(server, { fee: String(fee), at: Date.now() });
  return String(fee);
}

async function resolveFee(server, { fee, maxFee = MAX_FEE_STROOPS, timeoutMs } = {}) {
  const cap = validateFeeStroops(maxFee, "maxFee");
  if (fee !== undefined && fee !== null) {
    return { fee: String(Math.min(validateFeeStroops(fee, "fee"), cap)), maxFee: cap };
  }
  return { fee: await fetchDynamicFee(server, { maxFee: cap, timeoutMs }), maxFee: cap };
}

// ---------------------------------------------------------------------------
// Per-account mutex queue + sponsor-source submit with bad-seq retry
// ---------------------------------------------------------------------------

const accountQueues = new Map(); // accountId -> { tail, depth } (tail never rejects)

function queueError(code, message) {
  const e = new Error(message);
  e.code = code;
  e.status = 503;
  // Pre-submit: the tx was never sent, so retrying later is safe.
  e.classification = "permanent";
  e.preSubmit = true;
  return e;
}
export const isQueueError = (e) =>
  e?.code === "CLAIMDROP_QUEUE_FULL" || e?.code === "CLAIMDROP_QUEUE_TIMEOUT";

// Serialize fn per account id: concurrent sponsor-source txs queue instead of racing on the
// sponsor sequence number. A failing fn does not jam the queue. NOT re-entrant: fn must not
// (directly or indirectly) queue on the same account again (it would wait out the deadline).
// Bounded: at most maxQueue running+waiting entries, and a waiter that has not STARTED
// within waitTimeoutMs is rejected pre-submit (503) and never runs — overload must be an
// honest "nothing was submitted, retry" instead of an unbounded wait that outlives every
// client timeout and leaves the outcome unknowable.
export function withSponsorLock(accountId, fn, {
  maxQueue = SPONSOR_QUEUE_MAX,
  waitTimeoutMs = SPONSOR_QUEUE_WAIT_MS,
} = {}) {
  let entry = accountQueues.get(accountId);
  if (!entry) {
    entry = { tail: Promise.resolve(), depth: 0 };
    accountQueues.set(accountId, entry);
  }
  if (entry.depth >= maxQueue) {
    return Promise.reject(queueError(
      "CLAIMDROP_QUEUE_FULL",
      "transaction queue is full — nothing was submitted, retry shortly",
    ));
  }
  entry.depth++;
  const previous = entry.tail;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  entry.tail = previous.then(() => gate);
  let started = false;
  let abandoned = false;
  const run = previous.then(async () => {
    if (abandoned) return undefined; // deadline passed while queued: never submit
    started = true;
    return fn();
  });
  let finished = false;
  const finishOnce = () => {
    if (finished) return;
    finished = true;
    entry.depth--;
    release();
    if (entry.depth === 0 && accountQueues.get(accountId) === entry) {
      accountQueues.delete(accountId);
    }
  };
  run.then(finishOnce, finishOnce);
  if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs <= 0) return run;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!started) {
        abandoned = true;
        reject(queueError(
          "CLAIMDROP_QUEUE_TIMEOUT",
          "timed out waiting in the transaction queue — nothing was submitted, retry shortly",
        ));
      }
    }, waitTimeoutMs);
    run.then(
      (v) => { clearTimeout(timer); if (!abandoned) resolve(v); },
      (e) => { clearTimeout(timer); if (!abandoned) reject(e); },
    );
  });
}

// ---------------------------------------------------------------------------
// Ambiguous-submit reconciliation by pre-captured tx hash
// ---------------------------------------------------------------------------

export function txHashOf(tx) {
  try {
    return Buffer.from(tx.hash()).toString("hex");
  } catch {
    return null;
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll Horizon GET /transactions/:hash (bounded attempts/delays/GET timeout) to settle an
// ambiguous submit. Returns { outcome: "landed" | "failed" | "unknown", txHash, ledger,
// result_xdr, fee_charged }. "unknown" means Horizon never showed the tx within the bound:
// it may still land later (tx timebounds are 180s), so callers must not claim it failed or
// is still pending — only that the outcome is not yet known.
export async function reconcileTransaction(server, txHash, {
  attempts = RECONCILE_ATTEMPTS,
  delaysMs = RECONCILE_DELAYS_MS,
  timeoutMs = 5_000,
  sleep = sleepMs,
} = {}) {
  const unknown = { outcome: "unknown", txHash: txHash ?? null, ledger: null };
  if (!txHash || !/^[0-9a-f]{64}$/i.test(txHash)) return unknown;
  if (!server || typeof server.transactions !== "function") return unknown;
  const total = Math.max(1, Math.min(attempts, 20));
  for (let i = 0; i < total; i++) {
    if (i > 0) await sleep(delaysMs[Math.min(i - 1, delaysMs.length - 1)] ?? 1000);
    let rec;
    try {
      rec = await withTimeout(
        () => server.transactions().transaction(txHash).call(),
        timeoutMs, "transaction_lookup",
      );
    } catch (e) {
      if (httpStatusOf(e) === 404) continue; // not on Horizon (yet)
      continue; // flaky GET: keep polling within the bound, then unknown
    }
    if (!rec || typeof rec !== "object") continue;
    if (rec.successful === false) {
      return { outcome: "failed", txHash, ledger: rec.ledger ?? null, result_xdr: rec.result_xdr ?? null, fee_charged: rec.fee_charged ?? null };
    }
    if (rec.successful === true || rec.hash === txHash) {
      return { outcome: "landed", txHash, ledger: rec.ledger ?? null, result_xdr: rec.result_xdr ?? null, fee_charged: rec.fee_charged ?? null };
    }
  }
  return unknown;
}

// After an ambiguous submit error: reconcile by hash. Landed -> a submit-shaped result so
// callers proceed exactly as on a clean submit. Failed -> a definitive permanent error.
// Unknown -> the original error, annotated with txHash + reconciled:"unknown".
async function reconcileAmbiguous(server, e, txHash, reconcileOptions) {
  try {
    e.txHash = txHash;
    e.ambiguous = true;
  } catch { /* best-effort */ }
  const rec = await reconcileTransaction(server, txHash, reconcileOptions);
  if (rec.outcome === "landed") {
    return {
      hash: rec.txHash, ledger: rec.ledger,
      fee_charged: rec.fee_charged, result_xdr: rec.result_xdr,
      reconciled: true,
    };
  }
  if (rec.outcome === "failed") {
    const failed = new Error("transaction failed on-chain (confirmed via Horizon lookup)");
    failed.code = "CLAIMDROP_TX_FAILED";
    failed.classification = "permanent";
    failed.reconciled = "failed";
    failed.txHash = txHash;
    failed.ledger = rec.ledger;
    throw failed;
  }
  try { e.reconciled = "unknown"; } catch { /* best-effort */ }
  throw e;
}

// Load sponsor -> build (build signs) -> submit, all inside the sponsor lock. Retries with a
// fresh load on tx_bad_seq, and with a doubled (capped) fee on tx_insufficient_fee, up to
// MAX_SEQ_ATTEMPTS total attempts. The tx hash is captured BEFORE submit; an ambiguous
// failure (timeout/5xx/network, no result codes) is reconciled via Horizon lookup by that
// hash (landed -> success result, failed -> permanent, unknown -> annotated throw). Every
// other failure throws.
async function submitSponsorTransaction({
  server, sponsorKp, build, fee, maxFee,
  timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS,
  submitTimeoutMs = DEFAULT_SUBMIT_TIMEOUT_MS,
  queueOptions, reconcileOptions,
}) {
  validateTimeoutMs(submitTimeoutMs, "submitTimeoutMs");
  const sponsorPub = sponsorKp.publicKey();
  return withSponsorLock(sponsorPub, async () => {
    let currentFee = BigInt(fee);
    const cap = BigInt(maxFee);
    for (let attempt = 1; attempt <= MAX_SEQ_ATTEMPTS; attempt++) {
      const sponsorAcct = await withTimeout(
        () => server.loadAccount(sponsorPub), timeoutMs, "load_account",
      ).catch((e) => { throw annotateError(e, "get"); });
      const tx = await build(sponsorAcct, currentFee.toString());
      const txHash = txHashOf(tx); // captured pre-submit: the reconciliation key
      try {
        return await withTimeout(() => server.submitTransaction(tx), submitTimeoutMs, "submit_transaction");
      } catch (e) {
        annotateError(e, "submit");
        try { e.attempts = attempt; e.txHash = txHash; } catch { /* best-effort */ }
        const { transaction } = extractResultCodes(e);
        if (attempt < MAX_SEQ_ATTEMPTS && transaction === "tx_bad_seq") continue;
        if (attempt < MAX_SEQ_ATTEMPTS && transaction === "tx_insufficient_fee" && currentFee < cap) {
          currentFee = currentFee * 2n > cap ? cap : currentFee * 2n;
          continue;
        }
        if (e.classification === "ambiguous") {
          return reconcileAmbiguous(server, e, txHash, reconcileOptions);
        }
        throw e;
      }
    }
    throw new Error("unreachable: submit attempts exhausted"); // loop always returns/throws
  }, queueOptions);
}

// Run async fn over items with bounded concurrency, preserving input order in the output.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Create claimable balances (batched, partial results on failure)
// ---------------------------------------------------------------------------

// Batch-create claimable balances. items: [{destination, amount}] (amount = decimal string).
// Returns [{balanceId, txHash, ledger}] aligned with items. All items are validated up front,
// so a bad row can never leave a half-created campaign. If a later batch fails, the thrown
// error carries e.partialResults (confirmed earlier batches, aligned with the items prefix),
// e.completedCount and e.failedBatchStart so the caller can persist what landed. Note an
// ambiguous failure (e.classification === "ambiguous") may mean the failed batch also landed
// with unknown balanceIds — reconcile on-chain before recreating those items.
export async function createClaimableBalances({
  server, sponsorKp, asset, items, expiresAtSec, batchSize = BATCH_SIZE,
  fee, maxFee, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS, submitTimeoutMs,
  queueOptions, reconcileOptions,
} = {}) {
  requireServer(server);
  requireKeypair(sponsorKp, "sponsorKp");
  requireAsset(asset);
  validateBatchSize(batchSize);
  validateTimeoutMs(timeoutMs, "timeoutMs");
  if (!Array.isArray(items)) throw validationError("items must be an array of {destination, amount}");
  if (!Number.isFinite(expiresAtSec) || expiresAtSec <= 0) {
    throw validationError("expiresAtSec must be a positive unix timestamp in seconds", RangeError);
  }
  const sponsorPub = sponsorKp.publicKey();
  const prepared = items.map((item, i) => {
    if (!item || !isValidAccountId(item.destination)) {
      throw validationError(`items[${i}].destination must be a valid Stellar account id (G...)`);
    }
    if (item.destination === sponsorPub) {
      throw validationError(`items[${i}].destination must not be the sponsor account`);
    }
    const stroops = parseAmountToStroops(item.amount, `items[${i}].amount`);
    return { destination: item.destination, amount: stroopsToAmountString(stroops) };
  });
  if (!prepared.length) return [];

  const resolved = await resolveFee(server, { fee, maxFee, timeoutMs });
  const results = [];
  for (let start = 0; start < prepared.length; start += batchSize) {
    const batch = prepared.slice(start, start + batchSize);
    try {
      const res = await submitSponsorTransaction({
        server, sponsorKp, fee: resolved.fee, maxFee: resolved.maxFee, timeoutMs, submitTimeoutMs,
        queueOptions, reconcileOptions,
        build: (sponsorAcct, feePerOp) => {
          const builder = new StellarSdk.TransactionBuilder(sponsorAcct, {
            fee: feePerOp, networkPassphrase: NETWORK,
          });
          for (const item of batch) {
            builder.addOperation(StellarSdk.Operation.createClaimableBalance({
              asset,
              amount: item.amount,
              claimants: buildClaimants(item.destination, sponsorPub, expiresAtSec),
            }));
          }
          const tx = builder.setTimeout(180).build();
          tx.sign(sponsorKp);
          return tx;
        },
      });
      let balanceIds;
      try {
        const resultXdr = StellarSdk.xdr.TransactionResult.fromXdr(res.result_xdr, "base64");
        balanceIds = batch.map((_, i) => StellarSdk.getClaimableBalanceIdFromResult(resultXdr, i));
      } catch (parseErr) {
        // The tx landed (we have its hash) but balanceIds could not be read: surface that
        // explicitly instead of pretending the batch simply failed.
        const e = new Error(
          `create transaction ${res.hash} landed but its claimable balance ids could not be parsed: ${parseErr.message}`,
        );
        e.code = "CLAIMDROP_RESULT_PARSE";
        e.classification = "ambiguous";
        e.txHash = res.hash;
        e.ledger = res.ledger;
        throw e;
      }
      batch.forEach((_, i) => {
        results.push({ balanceId: balanceIds[i], txHash: res.hash, ledger: res.ledger });
      });
    } catch (e) {
      annotateError(e, "submit");
      try {
        e.partialResults = [...results];
        e.completedCount = results.length;
        e.failedBatchStart = start;
        // e.txHash (pre-captured) + e.reconciled identify the failed batch:
        // "unknown" means that batch may still have landed on-chain.
      } catch { /* best-effort */ }
      throw e;
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Claim (sponsored setup + trustline headroom)
// ---------------------------------------------------------------------------

// Claim in as few txs as the protocol allows: ONE tx when the recipient has no account yet —
// sponsored create (0 XLM) + sponsored trustline + claim. Sponsor is tx source (pays fee),
// recipient signs for the sponsored ops + claim. If account/trustline already exist, ops are skipped.
//
// Optional amount (decimal string): when the recipient already has a trustline whose limit
// cannot hold balance + buying liabilities + amount, a changeTrust raising the limit to
// exactly the needed headroom is added OUTSIDE the sponsorship sandwich (raising a limit
// needs no new reserve). An unauthorized trustline is authorized in the same tx when the
// sponsor is the asset issuer; otherwise this throws before submitting (no fee burned).
export async function claimSponsored({
  server, sponsorKp, recipientKp, asset, balanceId, amount,
  fee, maxFee, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS, submitTimeoutMs,
  queueOptions, reconcileOptions,
} = {}) {
  requireServer(server);
  requireKeypair(sponsorKp, "sponsorKp");
  requireKeypair(recipientKp, "recipientKp");
  requireAsset(asset);
  validateTimeoutMs(timeoutMs, "timeoutMs");
  const sponsorPub = sponsorKp.publicKey();
  const recipientPub = recipientKp.publicKey();
  if (recipientPub === sponsorPub) {
    throw validationError("recipient must not be the sponsor account");
  }
  if (!isValidClaimableBalanceId(balanceId)) {
    throw validationError("balanceId must be a 72-character hex claimable balance id");
  }
  const amountStroops = amount === undefined || amount === null
    ? null
    : parseAmountToStroops(amount, "amount");

  const resolved = await resolveFee(server, { fee, maxFee, timeoutMs });
  const meta = { sponsoredSetup: false, trustlineAdjusted: false, trustlineAuthorized: false };

  const res = await submitSponsorTransaction({
    server, sponsorKp, fee: resolved.fee, maxFee: resolved.maxFee, timeoutMs, submitTimeoutMs,
    queueOptions, reconcileOptions,
    build: async (sponsorAcct, feePerOp) => {
      meta.sponsoredSetup = false;
      meta.trustlineAdjusted = false;
      meta.trustlineAuthorized = false;

      const existing = await loadAccountOrNull(server, recipientPub, timeoutMs);
      const native = isNative(asset);
      const line = existing && !native && Array.isArray(existing.balances)
        ? existing.balances.find((b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer)
        : null;
      const hasTrustline = native || !!line;
      const needsSponsorship = !existing || !hasTrustline;
      meta.sponsoredSetup = needsSponsorship;

      const builder = new StellarSdk.TransactionBuilder(sponsorAcct, {
        fee: feePerOp, networkPassphrase: NETWORK,
      });

      if (needsSponsorship) {
        builder.addOperation(StellarSdk.Operation.beginSponsoringFutureReserves({ sponsoredId: recipientPub }));
        if (!existing) {
          builder.addOperation(StellarSdk.Operation.createAccount({ destination: recipientPub, startingBalance: "0" }));
        }
        if (!hasTrustline && !native) {
          // Default changeTrust limit is the int64 max: headroom is never an issue here.
          builder.addOperation(StellarSdk.Operation.changeTrust({ asset, source: recipientPub }));
        }
        builder.addOperation(StellarSdk.Operation.endSponsoringFutureReserves({ source: recipientPub }));
      }

      if (!native) {
        const sponsorIsIssuer = asset.issuer === sponsorPub;
        const needsAuthorize = line
          ? line.is_authorized === false
          // Fresh trustline + issuer requires auth: authorize in the same tx, after the sandwich.
          : sponsorIsIssuer && sponsorAcct?.flags?.auth_required === true;
        if (needsAuthorize) {
          if (!sponsorIsIssuer) {
            throw validationError(
              "recipient trustline is not authorized and the sponsor is not the asset issuer, so it cannot be authorized here",
            );
          }
          builder.addOperation(StellarSdk.Operation.setTrustLineFlags({
            trustor: recipientPub, asset, flags: { authorized: true },
          }));
          meta.trustlineAuthorized = true;
        }

        if (line && amountStroops !== null && line.limit !== undefined) {
          const limit = tryParseDecimalToStroops(line.limit);
          const balance = tryParseDecimalToStroops(line.balance) ?? 0n;
          const buying = tryParseDecimalToStroops(line.buying_liabilities) ?? 0n;
          if (limit !== null && balance + buying + amountStroops > limit) {
            const needed = balance + buying + amountStroops;
            if (needed > MAX_STROOPS) {
              throw validationError("amount exceeds the maximum balance the recipient trustline can ever hold");
            }
            // Outside the sandwich: an existing trustline needs no sponsored reserve to grow.
            builder.addOperation(StellarSdk.Operation.changeTrust({
              asset, limit: stroopsToAmountString(needed), source: recipientPub,
            }));
            meta.trustlineAdjusted = true;
          }
        }
      }

      builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId, source: recipientPub }));
      const tx = builder.setTimeout(180).build();
      tx.sign(sponsorKp, recipientKp);
      return tx;
    },
  });
  return {
    txHash: res.hash,
    ledger: res.ledger,
    feeCharged: res.fee_charged,
    sponsoredSetup: meta.sponsoredSetup,
    trustlineAdjusted: meta.trustlineAdjusted,
    trustlineAuthorized: meta.trustlineAuthorized,
  };
}

// ---------------------------------------------------------------------------
// Reclaim (pre-filter, split batches, per-balance results)
// ---------------------------------------------------------------------------

export async function claimableBalanceExists(server, balanceId, { timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS } = {}) {
  if (!isValidClaimableBalanceId(balanceId)) {
    throw validationError("balanceId must be a 72-character hex claimable balance id");
  }
  if (!server || typeof server.claimableBalances !== "function") {
    throw validationError("a Horizon server with claimableBalances() is required");
  }
  validateTimeoutMs(timeoutMs, "timeoutMs");
  try {
    await withTimeout(
      () => server.claimableBalances().claimableBalance(balanceId).call(),
      timeoutMs, "claimable_balance",
    );
    return true;
  } catch (e) {
    if (httpStatusOf(e) === 404) return false;
    throw annotateError(e, "get");
  }
}

// Second-layer claim reconciliation (after tx-hash polling): did the claim land?
// - balance still exists -> "pending" (not landed YET; an unknown tx may still land
//   within its timebounds, so callers must not promise it is safely retryable)
// - balance gone + recipient account holds >= amount of the asset -> "claimed"
// - anything else / Horizon trouble -> "unknown" (never guess)
export async function checkClaimState(server, { recipientPub, asset, balanceId, amount, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS } = {}) {
  try {
    const exists = await existsOrNull(server, balanceId, timeoutMs);
    if (exists === true) return { state: "pending" };
    if (exists === null) return { state: "unknown" };
    const account = await loadAccountOrNull(server, recipientPub, timeoutMs);
    if (!account) return { state: "unknown" }; // balance gone but no account: not our claim
    const need = amount === undefined || amount === null ? null : parseAmountToStroops(amount, "amount");
    const native = isNative(asset);
    const line = Array.isArray(account.balances)
      ? account.balances.find((b) => native
          ? b.asset_type === "native"
          : b.asset_code === asset.code && b.asset_issuer === asset.issuer)
      : null;
    if (!line) return { state: "unknown" };
    const held = tryParseDecimalToStroops(line.balance);
    if (held === null) return { state: "unknown" };
    if (need !== null && held < need) return { state: "unknown" };
    return { state: "claimed", balance: line.balance };
  } catch {
    return { state: "unknown" };
  }
}

// Existence check that never throws: true / false / null (unknown — Horizon error or a server
// without claimableBalances). Unknown means "attempt the claim and let the split logic sort
// it out", so a flaky GET can never silently drop a reclaim.
async function existsOrNull(server, balanceId, timeoutMs) {
  if (typeof server.claimableBalances !== "function") return null;
  try {
    return await claimableBalanceExists(server, balanceId, { timeoutMs });
  } catch {
    return null;
  }
}

const goneEntry = (balanceId, extra = {}) => ({
  balanceId, txHash: null, ledger: null, status: "already-gone", alreadyGone: true, ...extra,
});
const failedEntry = (balanceId, e) => ({
  balanceId,
  txHash: null,
  ledger: null,
  status: "failed",
  error: horizonErrorDetail(e),
  classification: classifyHorizonError(e, { operation: "submit" }).classification,
});

// Reclaim expired balances: sender claims as second claimant (predicate true at/after expiry).
// Returns one result per input balanceId, in input order:
//   { balanceId, txHash, ledger, status: "reclaimed" }
//   { balanceId, txHash: null, ledger: null, status: "already-gone", alreadyGone: true }
//   { balanceId, txHash: null, ledger: null, status: "failed", error, classification }
// Nonexistent balances are pre-filtered, duplicates collapse to already-gone, and a failed
// batch splits into single-balance txs so one dead op never jams the rest. Only input
// validation throws; per-balance chain failures are reported in-band. Callers must check
// status per balance instead of assuming every target was reclaimed.
export async function reclaimBalances({
  server, sponsorKp, balanceIds, batchSize = BATCH_SIZE,
  fee, maxFee, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS, submitTimeoutMs,
  queueOptions, reconcileOptions,
} = {}) {
  requireServer(server);
  requireKeypair(sponsorKp, "sponsorKp");
  validateBatchSize(batchSize);
  validateTimeoutMs(timeoutMs, "timeoutMs");
  if (!Array.isArray(balanceIds)) throw validationError("balanceIds must be an array");

  const results = new Array(balanceIds.length);
  const seen = new Set();
  const unique = []; // [{ balanceId, index }]
  balanceIds.forEach((balanceId, index) => {
    if (!isValidClaimableBalanceId(balanceId)) {
      results[index] = {
        balanceId, txHash: null, ledger: null, status: "failed",
        error: "invalid claimable balance id", classification: "permanent",
      };
    } else if (seen.has(balanceId)) {
      results[index] = goneEntry(balanceId, { duplicate: true });
    } else {
      seen.add(balanceId);
      unique.push({ balanceId, index });
    }
  });
  if (!unique.length) return results;

  const resolved = await resolveFee(server, { fee, maxFee, timeoutMs });
  const submitOpts = { server, sponsorKp, fee: resolved.fee, maxFee: resolved.maxFee, timeoutMs, submitTimeoutMs, queueOptions, reconcileOptions };

  const buildClaimTx = (ids) => (sponsorAcct, feePerOp) => {
    const builder = new StellarSdk.TransactionBuilder(sponsorAcct, {
      fee: feePerOp, networkPassphrase: NETWORK,
    });
    for (const balanceId of ids) {
      builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
    }
    const tx = builder.setTimeout(180).build();
    tx.sign(sponsorKp);
    return tx;
  };

  async function reclaimSingle({ balanceId, index }) {
    try {
      const res = await submitSponsorTransaction({ ...submitOpts, build: buildClaimTx([balanceId]) });
      results[index] = { balanceId, txHash: res.hash, ledger: res.ledger, status: "reclaimed" };
    } catch (e) {
      const { operations } = extractResultCodes(e);
      if (operations.includes("op_no_claimable_balance")) {
        results[index] = goneEntry(balanceId);
        return;
      }
      // Ambiguous or raced: if it is gone now, that is the outcome that matters.
      if ((await existsOrNull(server, balanceId, timeoutMs)) === false) {
        results[index] = goneEntry(balanceId, { ambiguous: classifyHorizonError(e).classification === "ambiguous" });
        return;
      }
      results[index] = failedEntry(balanceId, e);
    }
  }

  async function reclaimBatch(entries) {
    if (entries.length === 1) return reclaimSingle(entries[0]);
    try {
      const res = await submitSponsorTransaction({
        ...submitOpts, build: buildClaimTx(entries.map((x) => x.balanceId)),
      });
      for (const { balanceId, index } of entries) {
        results[index] = { balanceId, txHash: res.hash, ledger: res.ledger, status: "reclaimed" };
      }
    } catch (e) {
      // Batch failed: never let it jam the rest. Balances that are now gone (claimed by
      // someone else, or this batch actually landed despite an ambiguous error) are marked
      // already-gone; the survivors retry as singles, where each stands or falls alone.
      const ambiguous = classifyHorizonError(e).classification === "ambiguous";
      const survivors = [];
      await mapLimit(entries, EXISTS_CONCURRENCY, async (entry) => {
        if ((await existsOrNull(server, entry.balanceId, timeoutMs)) === false) {
          results[entry.index] = goneEntry(entry.balanceId, ambiguous ? { ambiguous: true } : {});
        } else {
          survivors.push(entry);
        }
      });
      survivors.sort((a, b) => a.index - b.index);
      for (const entry of survivors) await reclaimSingle(entry);
    }
  }

  // Pre-filter: skip balances that no longer exist instead of burning a batch tx on them.
  const toAttempt = [];
  await mapLimit(unique, EXISTS_CONCURRENCY, async (entry) => {
    if ((await existsOrNull(server, entry.balanceId, timeoutMs)) === false) {
      results[entry.index] = goneEntry(entry.balanceId);
    } else {
      toAttempt.push(entry);
    }
  });
  toAttempt.sort((a, b) => a.index - b.index);

  for (let start = 0; start < toAttempt.length; start += batchSize) {
    await reclaimBatch(toAttempt.slice(start, start + batchSize));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Fee-bump payment (recipient sequence, sponsor pays fee)
// ---------------------------------------------------------------------------

// Fee-bump payment: recipient (0 XLM) signs the inner payment, sponsor pays the fee.
// Destination may be the sponsor (paying the sponsor back is legitimate); it must not be
// the recipient themselves. Serialized per recipient so concurrent pays cannot race on the
// recipient sequence; tx_bad_seq reloads and rebuilds, max 3 attempts.
export async function feeBumpPayment({
  server, sponsorKp, recipientKp, destination, asset, amount,
  fee, maxFee, timeoutMs = DEFAULT_HORIZON_TIMEOUT_MS, submitTimeoutMs = DEFAULT_SUBMIT_TIMEOUT_MS,
  queueOptions, reconcileOptions,
} = {}) {
  requireServer(server);
  requireKeypair(sponsorKp, "sponsorKp");
  requireKeypair(recipientKp, "recipientKp");
  requireAsset(asset);
  validateTimeoutMs(timeoutMs, "timeoutMs");
  validateTimeoutMs(submitTimeoutMs, "submitTimeoutMs");
  const recipientPub = recipientKp.publicKey();
  if (recipientPub === sponsorKp.publicKey()) {
    throw validationError("recipient must not be the sponsor account");
  }
  if (!isValidAccountId(destination)) {
    throw validationError("destination must be a valid Stellar account id (G...)");
  }
  if (destination === recipientPub) {
    throw validationError("destination must not be the recipient's own account");
  }
  const amountStr = stroopsToAmountString(parseAmountToStroops(amount, "amount"));

  const resolved = await resolveFee(server, { fee, maxFee, timeoutMs });
  return withSponsorLock(recipientPub, async () => {
    let currentFee = BigInt(resolved.fee);
    const cap = BigInt(resolved.maxFee);
    for (let attempt = 1; attempt <= MAX_SEQ_ATTEMPTS; attempt++) {
      const recipientAcct = await withTimeout(
        () => server.loadAccount(recipientPub), timeoutMs, "load_account",
      ).catch((e) => { throw annotateError(e, "get"); });
      const inner = new StellarSdk.TransactionBuilder(recipientAcct, {
        fee: StellarSdk.BASE_FEE, networkPassphrase: NETWORK,
      })
        .addOperation(StellarSdk.Operation.payment({ destination, asset, amount: amountStr }))
        .setTimeout(180)
        .build();
      inner.sign(recipientKp);
      const innerHash = Buffer.from(inner.hash()).toString("hex");
      const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
        sponsorKp, currentFee.toString(), inner, NETWORK,
      );
      bump.sign(sponsorKp);
      const bumpHash = txHashOf(bump); // captured pre-submit for reconciliation
      try {
        const res = await withTimeout(
          () => server.submitTransaction(bump), submitTimeoutMs, "submit_transaction",
        );
        return { txHash: res.hash, innerTxHash: innerHash, ledger: res.ledger, feeCharged: res.fee_charged };
      } catch (e) {
        annotateError(e, "submit");
        try { e.attempts = attempt; e.txHash = bumpHash; e.innerTxHash = innerHash; } catch { /* best-effort */ }
        const { transaction } = extractResultCodes(e);
        if (attempt < MAX_SEQ_ATTEMPTS && transaction === "tx_bad_seq") continue;
        if (attempt < MAX_SEQ_ATTEMPTS && transaction === "tx_insufficient_fee" && currentFee < cap) {
          currentFee = currentFee * 2n > cap ? cap : currentFee * 2n;
          continue;
        }
        if (e.classification === "ambiguous") {
          const res = await reconcileAmbiguous(server, e, bumpHash, reconcileOptions);
          return { txHash: res.hash, innerTxHash: innerHash, ledger: res.ledger, feeCharged: res.fee_charged, reconciled: true };
        }
        throw e;
      }
    }
    throw new Error("unreachable: submit attempts exhausted");
  }, queueOptions);
}
