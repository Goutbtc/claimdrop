// Hardening tests for src/stellar.mjs with a mocked Horizon server (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  createClaimableBalances, claimSponsored, reclaimBalances, feeBumpPayment,
  claimableBalanceExists, classifyHorizonError, horizonErrorDetail,
  fetchDynamicFee, horizonServer, makeAsset, isValidClaimableBalanceId,
} from "../src/stellar.mjs";

const balanceId = (n) => `00000000${n.toString(16).padStart(64, "0")}`;

function horizonError(status, resultCodes) {
  const e = new Error("raw horizon message that must not leak");
  e.response = {
    status,
    data: {
      detail: "leaky horizon detail that must not leak",
      ...(resultCodes ? { extras: { result_codes: resultCodes } } : {}),
    },
  };
  return e;
}
const txFailed = (...ops) => horizonError(400, { transaction: "tx_failed", operations: ops });
const txCode = (code) => horizonError(400, { transaction: code, operations: [] });

// Craft a result_xdr whose createClaimableBalance ops yield distinct balance ids.
function resultXdr(opCount, startAt) {
  const x = StellarSdk.xdr;
  const opResults = Array.from({ length: opCount }, (_, i) =>
    x.OperationResult.opInner(
      x.OperationResultTr.createClaimableBalance(
        x.CreateClaimableBalanceResult.createClaimableBalanceSuccess(
          x.ClaimableBalanceId.fromXdr(Buffer.from(balanceId(startAt + i), "hex")),
        ),
      ),
    ));
  return new x.TransactionResult({
    feeCharged: 1000n,
    result: x.TransactionResultResult.txSuccess(opResults),
    ext: x.TransactionResultExt.v0(),
  }).toXdr("base64");
}

// Mock Horizon. `accounts`: id -> plain account object, or null for 404; unlisted ids get a
// fresh SDK Account with an incrementing sequence (like a real chain). `existing` is the set
// of claimable balance ids that exist. `onSubmit(tx, callNumber)` may throw or return a result.
function mockServer({ accounts = {}, existing = new Set(), onSubmit, feeStats } = {}) {
  let seq = 100;
  let idCounter = 1;
  const server = {
    submitted: [],
    loadCalls: [],
    existing,
    async loadAccount(id) {
      server.loadCalls.push(id);
      if (Object.hasOwn(accounts, id)) {
        if (accounts[id] === null) throw horizonError(404);
        return accounts[id];
      }
      return new StellarSdk.Account(id, String(seq++));
    },
    async submitTransaction(tx) {
      server.submitted.push(tx);
      if (onSubmit) {
        const r = await onSubmit(tx, server.submitted.length);
        if (r) return r;
      }
      const n = server.submitted.length;
      const result_xdr = resultXdr(tx.operations.length, idCounter);
      idCounter += tx.operations.length;
      return { hash: `hash${n}`, ledger: 1000 + n, fee_charged: "1000", result_xdr };
    },
    claimableBalances() {
      return {
        claimableBalance(id) {
          return {
            async call() {
              if (!existing.has(id)) throw horizonError(404);
              return { id };
            },
          };
        },
      };
    },
    ...(feeStats ? { feeStats } : {}),
  };
  return server;
}

function setup() {
  const sponsorKp = StellarSdk.Keypair.random();
  const recipientKp = StellarSdk.Keypair.random();
  const asset = makeAsset("CDROP", sponsorKp.publicKey());
  return { sponsorKp, recipientKp, asset };
}
const expiry = () => Math.floor(Date.now() / 1000) + 86_400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- validation -------------------------------------------------------------

test("create validates batchSize, amounts, destination before any network call", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer();
  const base = { server, sponsorKp, asset, expiresAtSec: expiry() };
  const good = [{ destination: recipientKp.publicKey(), amount: "10" }];

  for (const batchSize of [0, -1, 101, 1.5, NaN, "50"]) {
    await assert.rejects(createClaimableBalances({ ...base, items: good, batchSize }), /batchSize/);
  }
  for (const amount of ["0", "0.0000000", "-1", "1.12345678", "abc", "1e3", "", 10, null]) {
    await assert.rejects(
      createClaimableBalances({ ...base, items: [{ destination: recipientKp.publicKey(), amount }] }),
      /amount/,
    );
  }
  await assert.rejects(
    createClaimableBalances({ ...base, items: [{ destination: sponsorKp.publicKey(), amount: "1" }] }),
    /must not be the sponsor/,
  );
  await assert.rejects(
    createClaimableBalances({ ...base, items: [{ destination: "not-an-account", amount: "1" }] }),
    /destination/,
  );
  // A bad row in a later batch must not leave earlier batches created.
  await assert.rejects(
    createClaimableBalances({
      ...base, batchSize: 1,
      items: [...good, { destination: recipientKp.publicKey(), amount: "0" }],
    }),
    /amount/,
  );
  assert.equal(server.submitted.length, 0);
  assert.equal(server.loadCalls.length, 0);
});

test("claim/reclaim/fee-bump validate recipient, balanceId, amounts, batchSize", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer();
  await assert.rejects(
    claimSponsored({ server, sponsorKp, recipientKp: sponsorKp, asset, balanceId: balanceId(1) }),
    /recipient must not be the sponsor/,
  );
  await assert.rejects(
    claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId: "abcd" }),
    /balanceId/,
  );
  await assert.rejects(
    claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId: balanceId(1), amount: "-5" }),
    /amount/,
  );
  await assert.rejects(
    reclaimBalances({ server, sponsorKp, balanceIds: [balanceId(1)], batchSize: 0 }),
    /batchSize/,
  );
  await assert.rejects(
    feeBumpPayment({ server, sponsorKp, recipientKp: sponsorKp, destination: recipientKp.publicKey(), asset, amount: "1" }),
    /recipient must not be the sponsor/,
  );
  await assert.rejects(
    feeBumpPayment({ server, sponsorKp, recipientKp, destination: recipientKp.publicKey(), asset, amount: "1" }),
    /own account/,
  );
  await assert.rejects(
    feeBumpPayment({ server, sponsorKp, recipientKp, destination: sponsorKp.publicKey(), asset, amount: "0" }),
    /amount/,
  );
  assert.equal(server.submitted.length, 0);
  assert.equal(isValidClaimableBalanceId(balanceId(7)), true);
  assert.equal(isValidClaimableBalanceId("ff".repeat(36)), false);
  assert.equal(isValidClaimableBalanceId(balanceId(7).slice(2)), false);
});

// --- create: batches, partial results, retries ------------------------------

test("create batches and returns aligned balance ids", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer();
  const items = [1, 2, 3].map((n) => ({ destination: recipientKp.publicKey(), amount: `${n}.5` }));
  const results = await createClaimableBalances({
    server, sponsorKp, asset, items, expiresAtSec: expiry(), batchSize: 2,
  });
  assert.equal(server.submitted.length, 2);
  assert.equal(server.submitted[0].operations.length, 2);
  assert.equal(results.length, 3);
  assert.deepEqual(results.map((r) => r.balanceId), [balanceId(1), balanceId(2), balanceId(3)]);
  assert.equal(results[0].txHash, results[1].txHash);
  assert.notEqual(results[1].txHash, results[2].txHash);
});

test("create attaches partialResults to the thrown error when a later batch fails", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    onSubmit: (tx, n) => { if (n === 2) throw txFailed("op_underfunded"); },
  });
  const items = [1, 2, 3].map(() => ({ destination: recipientKp.publicKey(), amount: "1" }));
  await assert.rejects(
    createClaimableBalances({ server, sponsorKp, asset, items, expiresAtSec: expiry(), batchSize: 1 }),
    (e) => {
      assert.equal(e.partialResults.length, 1);
      assert.equal(e.partialResults[0].balanceId, balanceId(1));
      assert.equal(e.completedCount, 1);
      assert.equal(e.failedBatchStart, 1);
      assert.equal(e.classification, "permanent");
      return true;
    },
  );
  assert.equal(server.submitted.length, 2); // third batch never attempted
});

test("tx_bad_seq retries with a reload, max 3 attempts", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const items = [{ destination: recipientKp.publicKey(), amount: "1" }];

  const flaky = mockServer({ onSubmit: (tx, n) => { if (n === 1) throw txCode("tx_bad_seq"); } });
  const results = await createClaimableBalances({
    server: flaky, sponsorKp, asset, items, expiresAtSec: expiry(),
  });
  assert.equal(results.length, 1);
  assert.equal(flaky.submitted.length, 2);
  // Sponsor account was reloaded for the retry (fresh sequence), not resubmitted as-is.
  assert.equal(flaky.loadCalls.filter((id) => id === sponsorKp.publicKey()).length, 2);
  assert.notEqual(flaky.submitted[0].sequence, flaky.submitted[1].sequence);

  const stuck = mockServer({ onSubmit: () => { throw txCode("tx_bad_seq"); } });
  await assert.rejects(
    createClaimableBalances({ server: stuck, sponsorKp, asset, items, expiresAtSec: expiry() }),
    (e) => e.attempts === 3 && e.classification === "retryable",
  );
  assert.equal(stuck.submitted.length, 3);
});

test("ambiguous submit failure is never auto-retried", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    onSubmit: () => { const e = new Error("socket hang up"); e.code = "ECONNRESET"; throw e; },
  });
  await assert.rejects(
    createClaimableBalances({
      server, sponsorKp, asset, expiresAtSec: expiry(),
      items: [{ destination: recipientKp.publicKey(), amount: "1" }],
    }),
    (e) => e.classification === "ambiguous" && e.partialResults.length === 0,
  );
  assert.equal(server.submitted.length, 1);
});

test("tx_insufficient_fee retries with a doubled fee", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    onSubmit: (tx, n) => { if (n === 1) throw txCode("tx_insufficient_fee"); },
  });
  await createClaimableBalances({
    server, sponsorKp, asset, expiresAtSec: expiry(), fee: "1000",
    items: [{ destination: recipientKp.publicKey(), amount: "1" }],
  });
  assert.equal(server.submitted.length, 2);
  assert.equal(server.submitted[0].fee, "1000");
  assert.equal(server.submitted[1].fee, "2000");
});

// --- sponsor mutex ------------------------------------------------------------

test("concurrent sponsor-source txs are serialized by the sponsor mutex", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  let inFlight = 0;
  let maxInFlight = 0;
  const existing = new Set([balanceId(9)]);
  const server = mockServer({
    existing,
    accounts: { [recipientKp.publicKey()]: null },
    onSubmit: async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(25);
      inFlight--;
    },
  });
  const [created, claimed, reclaimed] = await Promise.all([
    createClaimableBalances({
      server, sponsorKp, asset, expiresAtSec: expiry(),
      items: [{ destination: recipientKp.publicKey(), amount: "1" }],
    }),
    claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId: balanceId(3) }),
    reclaimBalances({ server, sponsorKp, balanceIds: [balanceId(9)] }),
  ]);
  assert.equal(maxInFlight, 1);
  assert.equal(created.length, 1);
  assert.ok(claimed.txHash);
  assert.equal(reclaimed[0].status, "reclaimed");
});

test("a failed sponsor tx does not jam the queue", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    accounts: { [recipientKp.publicKey()]: null },
    onSubmit: (tx, n) => { if (n === 1) throw txFailed("op_no_claimable_balance"); },
  });
  const first = claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId: balanceId(1) });
  const second = claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId: balanceId(2) });
  await assert.rejects(first);
  const res = await second;
  assert.ok(res.txHash);
});

// --- reclaim ------------------------------------------------------------------

test("reclaim pre-filters gone balances and reports per-balance results in order", async () => {
  const { sponsorKp } = setup();
  const [a, b, c] = [balanceId(1), balanceId(2), balanceId(3)];
  const server = mockServer({ existing: new Set([a, c]) });
  const results = await reclaimBalances({ server, sponsorKp, balanceIds: [a, b, c, a, "junk"] });
  assert.deepEqual(results.map((r) => r.status),
    ["reclaimed", "already-gone", "reclaimed", "already-gone", "failed"]);
  assert.equal(results[1].alreadyGone, true);
  assert.equal(results[1].txHash, null);
  assert.equal(results[3].duplicate, true);
  assert.equal(results[4].classification, "permanent");
  // One batch tx containing only the two existing balances.
  assert.equal(server.submitted.length, 1);
  assert.equal(server.submitted[0].operations.length, 2);
  assert.equal(results[0].txHash, results[2].txHash);
});

test("reclaim splits a failed batch into singles so one dead op cannot jam the rest", async () => {
  const { sponsorKp } = setup();
  const [a, b, c] = [balanceId(1), balanceId(2), balanceId(3)];
  const server = mockServer({
    existing: new Set([a, b, c]),
    onSubmit: (tx) => {
      if (tx.operations.length > 1) throw txFailed("op_success", "op_no_claimable_balance", "op_success");
      if (tx.operations[0].balanceId === b) throw txFailed("op_no_claimable_balance");
    },
  });
  const results = await reclaimBalances({ server, sponsorKp, balanceIds: [a, b, c] });
  assert.deepEqual(results.map((r) => r.status), ["reclaimed", "already-gone", "reclaimed"]);
  assert.equal(server.submitted.length, 4); // 1 batch + 3 singles
});

test("reclaim reports a permanently failing single in-band and still reclaims others", async () => {
  const { sponsorKp } = setup();
  const [a, b] = [balanceId(1), balanceId(2)];
  const server = mockServer({
    existing: new Set([a, b]),
    onSubmit: (tx) => {
      if (tx.operations.length > 1) throw txFailed("op_success", "op_cannot_claim");
      if (tx.operations[0].balanceId === b) throw txFailed("op_cannot_claim");
    },
  });
  const results = await reclaimBalances({ server, sponsorKp, balanceIds: [a, b] });
  assert.equal(results[0].status, "reclaimed");
  assert.equal(results[1].status, "failed");
  assert.equal(results[1].classification, "permanent");
  assert.match(results[1].error, /op_cannot_claim/);
});

test("reclaim ambiguous batch that actually landed marks balances already-gone, no resubmit", async () => {
  const { sponsorKp } = setup();
  const [a, b] = [balanceId(1), balanceId(2)];
  const existing = new Set([a, b]);
  const server = mockServer({
    existing,
    onSubmit: () => {
      existing.clear(); // the batch landed; only the response was lost
      throw horizonError(504);
    },
  });
  const results = await reclaimBalances({ server, sponsorKp, balanceIds: [a, b] });
  assert.deepEqual(results.map((r) => r.status), ["already-gone", "already-gone"]);
  assert.equal(results[0].ambiguous, true);
  assert.equal(server.submitted.length, 1);
});

// --- claim: sandwich, trustline headroom, authorization ------------------------

test("claim for a brand-new recipient keeps the sponsored sandwich", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({ accounts: { [recipientKp.publicKey()]: null } });
  const res = await claimSponsored({
    server, sponsorKp, recipientKp, asset, balanceId: balanceId(1), amount: "25",
  });
  assert.deepEqual(server.submitted[0].operations.map((o) => o.type), [
    "beginSponsoringFutureReserves", "createAccount", "changeTrust",
    "endSponsoringFutureReserves", "claimClaimableBalance",
  ]);
  assert.equal(res.sponsoredSetup, true);
  assert.equal(res.trustlineAdjusted, false);
});

function existingRecipient(sponsorKp, line) {
  return {
    balances: [{
      asset_type: "credit_alphanum4", asset_code: "CDROP", asset_issuer: sponsorKp.publicKey(),
      balance: "90.0000000", limit: "100.0000000", is_authorized: true,
      buying_liabilities: "5.0000000", selling_liabilities: "0.0000000", ...line,
    }],
  };
}

test("claim raises a short trustline limit outside the sandwich when amount is given", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    accounts: { [recipientKp.publicKey()]: existingRecipient(sponsorKp) },
  });
  // balance 90 + buying liabilities 5 + claim 10 = 105 > limit 100
  const res = await claimSponsored({
    server, sponsorKp, recipientKp, asset, balanceId: balanceId(1), amount: "10",
  });
  const ops = server.submitted[0].operations;
  assert.deepEqual(ops.map((o) => o.type), ["changeTrust", "claimClaimableBalance"]);
  assert.equal(ops[0].limit, "105.0000000");
  assert.equal(ops[0].source, recipientKp.publicKey());
  assert.equal(res.trustlineAdjusted, true);
  assert.equal(res.sponsoredSetup, false);
});

test("claim with sufficient headroom (or no amount) adds no changeTrust", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  for (const amount of ["4", undefined]) {
    const server = mockServer({
      accounts: { [recipientKp.publicKey()]: existingRecipient(sponsorKp) },
    });
    const res = await claimSponsored({
      server, sponsorKp, recipientKp, asset, balanceId: balanceId(1), amount,
    });
    assert.deepEqual(server.submitted[0].operations.map((o) => o.type), ["claimClaimableBalance"]);
    assert.equal(res.trustlineAdjusted, false);
  }
});

test("claim authorizes an unauthorized trustline when sponsor is issuer, else throws pre-submit", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    accounts: { [recipientKp.publicKey()]: existingRecipient(sponsorKp, { is_authorized: false }) },
  });
  const res = await claimSponsored({
    server, sponsorKp, recipientKp, asset, balanceId: balanceId(1), amount: "1",
  });
  assert.deepEqual(server.submitted[0].operations.map((o) => o.type),
    ["setTrustLineFlags", "claimClaimableBalance"]);
  assert.equal(res.trustlineAuthorized, true);

  const otherIssuer = StellarSdk.Keypair.random();
  const foreignAsset = makeAsset("CDROP", otherIssuer.publicKey());
  const server2 = mockServer({
    accounts: {
      [recipientKp.publicKey()]: {
        balances: [{
          asset_type: "credit_alphanum4", asset_code: "CDROP",
          asset_issuer: otherIssuer.publicKey(), balance: "0.0000000",
          limit: "100.0000000", is_authorized: false,
        }],
      },
    },
  });
  await assert.rejects(
    claimSponsored({ server: server2, sponsorKp, recipientKp, asset: foreignAsset, balanceId: balanceId(1) }),
    /not authorized/,
  );
  assert.equal(server2.submitted.length, 0);
});

// --- fee-bump -------------------------------------------------------------------

test("fee-bump allows paying the sponsor back and retries tx_bad_seq with reload", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const server = mockServer({
    onSubmit: (tx, n) => { if (n === 1) throw txCode("tx_bad_seq"); },
  });
  const res = await feeBumpPayment({
    server, sponsorKp, recipientKp, destination: sponsorKp.publicKey(), asset, amount: "1",
  });
  assert.ok(res.txHash);
  assert.ok(res.innerTxHash);
  assert.equal(server.submitted.length, 2);
  assert.equal(server.loadCalls.filter((id) => id === recipientKp.publicKey()).length, 2);
});

// --- classification + detail allowlist -------------------------------------------

test("classifyHorizonError: retryable / permanent / ambiguous", () => {
  assert.equal(classifyHorizonError(txCode("tx_bad_seq")).classification, "retryable");
  assert.equal(classifyHorizonError(txCode("tx_insufficient_fee")).classification, "retryable");
  assert.equal(classifyHorizonError(txFailed("op_cannot_claim")).classification, "permanent");
  assert.equal(classifyHorizonError(txCode("tx_bad_auth")).classification, "permanent");
  assert.equal(classifyHorizonError(horizonError(429)).classification, "retryable");
  assert.equal(classifyHorizonError(horizonError(404)).classification, "permanent");
  assert.equal(classifyHorizonError(horizonError(504)).classification, "ambiguous");
  assert.equal(classifyHorizonError(horizonError(504), { operation: "get" }).classification, "retryable");
  const net = new Error("fetch failed");
  assert.equal(classifyHorizonError(net).classification, "ambiguous");
  assert.equal(classifyHorizonError(net, { operation: "get" }).classification, "retryable");
  const c = classifyHorizonError(txFailed("op_line_full"));
  assert.equal(c.transactionCode, "tx_failed");
  assert.deepEqual(c.operationCodes, ["op_line_full"]);
  assert.equal(c.retryable, false);
});

test("horizonErrorDetail only ever returns allowlisted codes or generic text", () => {
  const detail = horizonErrorDetail(txFailed("op_no_claimable_balance"));
  assert.deepEqual(JSON.parse(detail),
    { transaction: "tx_failed", operations: ["op_no_claimable_balance"] });
  assert.ok(!detail.includes("leak"));

  // Non-code junk in result_codes is dropped entirely.
  const junk = horizonError(400, { transaction: "tx_failed; DROP TABLE", operations: ["<script>"] });
  assert.equal(horizonErrorDetail(junk), "horizon request failed (HTTP 400)");

  assert.equal(horizonErrorDetail(horizonError(500)), "horizon request failed (HTTP 500)");
  assert.equal(horizonErrorDetail(new Error("secret-ish message")), "horizon request failed");
  const timeout = new Error("horizon load_account timed out after 5ms");
  timeout.code = "HORIZON_TIMEOUT";
  assert.equal(horizonErrorDetail(timeout), "horizon request timed out");
});

// --- dynamic fee -------------------------------------------------------------------

test("dynamic fee uses feeStats p90, capped, with fallback on any failure", async () => {
  const { sponsorKp, recipientKp, asset } = setup();
  const items = [{ destination: recipientKp.publicKey(), amount: "1" }];
  const create = (server, extra = {}) => createClaimableBalances({
    server, sponsorKp, asset, items, expiresAtSec: expiry(), ...extra,
  });

  const busy = mockServer({ feeStats: async () => ({ fee_charged: { p90: "5000" } }) });
  await create(busy);
  assert.equal(busy.submitted[0].fee, "5000");

  const insane = mockServer({ feeStats: async () => ({ fee_charged: { p90: "999999999" } }) });
  await create(insane);
  assert.equal(insane.submitted[0].fee, "100000"); // MAX_FEE_STROOPS cap

  const broken = mockServer({ feeStats: async () => { throw horizonError(500); } });
  await create(broken);
  assert.equal(broken.submitted[0].fee, "1000"); // fallback

  const noStats = mockServer();
  await create(noStats);
  assert.equal(noStats.submitted[0].fee, "1000");

  // Explicit fee skips feeStats entirely.
  let statsCalls = 0;
  const explicit = mockServer({ feeStats: async () => { statsCalls++; return { fee_charged: { p90: "5000" } }; } });
  await create(explicit, { fee: "2000" });
  assert.equal(explicit.submitted[0].fee, "2000");
  assert.equal(statsCalls, 0);

  // Direct export: quiet network never goes below the fallback floor.
  const quiet = mockServer({ feeStats: async () => ({ fee_charged: { p90: "100" } }) });
  assert.equal(await fetchDynamicFee(quiet), "1000");
});

// --- timeouts + existence -----------------------------------------------------------

test("Horizon GETs time out instead of hanging", async () => {
  const hanging = {
    claimableBalances: () => ({
      claimableBalance: () => ({ call: () => new Promise(() => {}) }),
    }),
    feeStats: () => new Promise(() => {}),
  };
  await assert.rejects(
    claimableBalanceExists(hanging, balanceId(1), { timeoutMs: 20 }),
    (e) => e.code === "HORIZON_TIMEOUT",
  );
  // feeStats timeout falls back instead of blocking.
  assert.equal(await fetchDynamicFee(hanging, { timeoutMs: 20 }), "1000");
});

test("horizonServer sets the SDK httpClient timeout for GETs", () => {
  const server = horizonServer("https://horizon-testnet.stellar.org", { timeoutMs: 1234 });
  assert.equal(server.httpClient.defaults.timeout, 1234);
});

test("claimableBalanceExists true / false / invalid id", async () => {
  const server = mockServer({ existing: new Set([balanceId(1)]) });
  assert.equal(await claimableBalanceExists(server, balanceId(1)), true);
  assert.equal(await claimableBalanceExists(server, balanceId(2)), false);
  await assert.rejects(claimableBalanceExists(server, "nope"), /balanceId/);
});
