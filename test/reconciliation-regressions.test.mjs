// Regression tests for ambiguous-submit reconciliation, partial campaigns,
// save-failure returns, queue bounds, claim/reclaim race, limiter spray,
// client timeouts/hosted-mock rules. Mocked Horizon only — no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { Store } from "../src/store.mjs";
import { ClaimDropService, simulatedChain, ApiError } from "../src/service.mjs";
import {
  createClaimableBalances, claimSponsored, feeBumpPayment, makeAsset,
  reconcileTransaction, withSponsorLock, friendbot, checkClaimState,
} from "../src/stellar.mjs";
import { MUTATION_TIMEOUTS, isHostedOrigin } from "../public/api.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-rec-"));
const CSV = "name,contact,amount\nAda,ada@example.com,25\nGrace,grace@example.com,10\n";
const DEST = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const HASH = "ab".repeat(32);
const balanceId = (n) => `00000000${n.toString(16).padStart(64, "0")}`;
const expiry = () => Math.floor(Date.now() / 1000) + 86_400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function horizonError(status, resultCodes) {
  const e = new Error("horizon boom");
  e.response = { status, data: resultCodes ? { extras: { result_codes: resultCodes } } : {} };
  return e;
}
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
// Mock Horizon whose submit throws `submitError` but whose transaction lookup
// answers from `txRecord` (null = 404 forever).
function ambiguousServer({ submitError = horizonError(504), txRecord = null, accounts = {} } = {}) {
  let seq = 100;
  const server = {
    submitted: [], lookups: [],
    async loadAccount(id) {
      if (Object.hasOwn(accounts, id)) {
        if (accounts[id] === null) throw horizonError(404);
        return accounts[id];
      }
      return new StellarSdk.Account(id, String(seq++));
    },
    async submitTransaction(tx) {
      server.submitted.push(tx);
      throw submitError;
    },
    transactions() {
      return {
        transaction(hash) {
          return {
            async call() {
              server.lookups.push(hash);
              if (!txRecord) throw horizonError(404);
              return { hash, ...txRecord };
            },
          };
        },
      };
    },
  };
  return server;
}
const fastReconcile = { attempts: 3, delaysMs: [1, 1], sleep: async () => {} };

// --- stellar: ambiguous submit reconciliation by pre-captured hash ----------

test("ambiguous create that landed is reconciled by tx hash, balance ids recovered", async () => {
  const sponsorKp = StellarSdk.Keypair.random();
  const recipientKp = StellarSdk.Keypair.random();
  const asset = makeAsset("CDROP", sponsorKp.publicKey());
  const server = ambiguousServer({
    txRecord: { successful: true, ledger: 4242, fee_charged: "1000", result_xdr: resultXdr(2, 7) },
  });
  const results = await createClaimableBalances({
    server, sponsorKp, asset, expiresAtSec: expiry(), reconcileOptions: fastReconcile,
    items: [
      { destination: recipientKp.publicKey(), amount: "1" },
      { destination: recipientKp.publicKey(), amount: "2" },
    ],
  });
  assert.deepEqual(results.map((r) => r.balanceId), [balanceId(7), balanceId(8)]);
  assert.equal(results[0].ledger, 4242);
  assert.match(results[0].txHash, /^[0-9a-f]{64}$/);
  assert.equal(server.submitted.length, 1); // never resubmitted
  assert.deepEqual(server.lookups, [results[0].txHash]); // looked up the pre-captured hash
});

test("ambiguous claim confirmed failed on Horizon is permanent, with tx hash", async () => {
  const sponsorKp = StellarSdk.Keypair.random();
  const recipientKp = StellarSdk.Keypair.random();
  const asset = makeAsset("CDROP", sponsorKp.publicKey());
  const server = ambiguousServer({
    accounts: { [recipientKp.publicKey()]: null },
    txRecord: { successful: false, ledger: 99 },
  });
  await assert.rejects(
    claimSponsored({
      server, sponsorKp, recipientKp, asset, balanceId: balanceId(1),
      reconcileOptions: fastReconcile,
    }),
    (e) => e.code === "CLAIMDROP_TX_FAILED" && e.classification === "permanent"
      && e.reconciled === "failed" && /^[0-9a-f]{64}$/.test(e.txHash),
  );
  assert.equal(server.submitted.length, 1);
});

test("ambiguous pay with no Horizon record stays unknown, hashes captured", async () => {
  const sponsorKp = StellarSdk.Keypair.random();
  const recipientKp = StellarSdk.Keypair.random();
  const asset = makeAsset("CDROP", sponsorKp.publicKey());
  const server = ambiguousServer({ txRecord: null });
  await assert.rejects(
    feeBumpPayment({
      server, sponsorKp, recipientKp, destination: sponsorKp.publicKey(), asset,
      amount: "1", reconcileOptions: fastReconcile,
    }),
    (e) => e.classification === "ambiguous" && e.reconciled === "unknown"
      && /^[0-9a-f]{64}$/.test(e.txHash) && /^[0-9a-f]{64}$/.test(e.innerTxHash),
  );
  assert.equal(server.lookups.length, 3); // bounded polling
});

test("reconcileTransaction: landed/failed/unknown, bounded, no-method = unknown", async () => {
  const landed = ambiguousServer({ txRecord: { successful: true, ledger: 5 } });
  assert.equal((await reconcileTransaction(landed, HASH, fastReconcile)).outcome, "landed");
  const failed = ambiguousServer({ txRecord: { successful: false, ledger: 5 } });
  assert.equal((await reconcileTransaction(failed, HASH, fastReconcile)).outcome, "failed");
  const missing = ambiguousServer({ txRecord: null });
  assert.equal((await reconcileTransaction(missing, HASH, fastReconcile)).outcome, "unknown");
  assert.equal(missing.lookups.length, 3);
  assert.equal((await reconcileTransaction({}, HASH, fastReconcile)).outcome, "unknown");
  assert.equal((await reconcileTransaction(landed, "not-a-hash", fastReconcile)).outcome, "unknown");
});

test("checkClaimState: pending / claimed / unknown from balance+account", async () => {
  const sponsorKp = StellarSdk.Keypair.random();
  const recipientKp = StellarSdk.Keypair.random();
  const asset = makeAsset("CDROP", sponsorKp.publicKey());
  const mk = ({ exists, account }) => ({
    claimableBalances: () => ({
      claimableBalance: () => ({
        call: async () => { if (!exists) throw horizonError(404); return { id: balanceId(1) }; },
      }),
    }),
    loadAccount: async () => {
      if (!account) throw horizonError(404);
      return account;
    },
  });
  const funded = {
    balances: [{
      asset_type: "credit_alphanum4", asset_code: "CDROP",
      asset_issuer: sponsorKp.publicKey(), balance: "25.0000000",
    }],
  };
  const base = { recipientPub: recipientKp.publicKey(), asset, balanceId: balanceId(1), amount: "25" };
  assert.equal((await checkClaimState(mk({ exists: true, account: null }), base)).state, "pending");
  assert.equal((await checkClaimState(mk({ exists: false, account: funded }), base)).state, "claimed");
  assert.equal((await checkClaimState(mk({ exists: false, account: null }), base)).state, "unknown");
  assert.equal((await checkClaimState(mk({ exists: false, account: { balances: [] } }), base)).state, "unknown");
});

// --- stellar: queue cap + deadline, friendbot timeout ------------------------

test("sponsor queue: cap rejects, deadline rejects pre-submit and fn never runs", async () => {
  const id = StellarSdk.Keypair.random().publicKey();
  let releaseFirst;
  const first = withSponsorLock(id, () => new Promise((r) => { releaseFirst = r; }),
    { maxQueue: 2, waitTimeoutMs: 5_000 });
  await sleep(10); // first is running
  let secondRan = false;
  const second = withSponsorLock(id, async () => { secondRan = true; },
    { maxQueue: 2, waitTimeoutMs: 30 });
  await assert.rejects(
    withSponsorLock(id, async () => {}, { maxQueue: 2, waitTimeoutMs: 30 }),
    (e) => e.code === "CLAIMDROP_QUEUE_FULL" && e.status === 503 && e.preSubmit === true,
  );
  await assert.rejects(second,
    (e) => e.code === "CLAIMDROP_QUEUE_TIMEOUT" && e.status === 503 && e.preSubmit === true);
  releaseFirst("done");
  assert.equal(await first, "done");
  await sleep(10);
  assert.equal(secondRan, false, "timed-out waiter must never submit");
  // Queue usable afterwards.
  assert.equal(await withSponsorLock(id, async () => 42, { maxQueue: 2, waitTimeoutMs: 1000 }), 42);
});

test("friendbot fetch times out instead of hanging boot", async () => {
  const hangingFetch = (url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  await assert.rejects(
    friendbot(StellarSdk.Keypair.random().publicKey(), { timeoutMs: 20, fetchFn: hangingFetch }),
    (e) => e.code === "FRIENDBOT_TIMEOUT",
  );
});

// --- service helpers ----------------------------------------------------------

function makeService(chainOverrides = {}, nowRef = { t: Date.parse("2026-12-18T00:00:00Z") }) {
  const dir = tmp();
  const store = new Store(dir);
  const chain = { ...simulatedChain(), ...chainOverrides };
  const service = new ClaimDropService({ store, chain, now: () => nowRef.t });
  return { service, store, chain, dir, nowRef };
}
const ambiguousError = (extra = {}) => Object.assign(new Error("socket hang up"), {
  classification: "ambiguous", reconciled: "unknown", txHash: HASH, ...extra,
});

test("partial create: landed batch persisted with codes, rest reported not-created", async () => {
  const { service, store } = makeService({
    createBalances: async () => {
      const e = new Error("batch 2 failed");
      e.classification = "permanent";
      e.partialResults = [{ balanceId: balanceId(1), txHash: HASH, ledger: 1 }];
      throw e;
    },
  });
  const created = await service.createCampaign({ title: "Partial", csv: CSV, expiryDays: 30 });
  assert.equal(created.partial, true);
  assert.equal(created.createdCount, 1);
  assert.equal(created.failedCount, 1);
  assert.equal(created.notCreated[0].name, "Grace");
  assert.equal(created.recipients.length, 1);
  assert.match(created.recipients[0].claimCode, /^cd_/);
  assert.match(created.warning, /PARTIAL CAMPAIGN/);
  const stored = store.getCampaign(created.campaign.id);
  assert.equal(stored.partial, true);
  assert.equal(stored.recipients.length, 1);
  // The partial recipient can actually claim with the returned code.
  const claimed = await service.claim({
    campaignId: created.campaign.id, recipientId: created.recipients[0].id,
    code: created.recipients[0].claimCode, ip: "1.1.1.1",
  });
  assert.equal(claimed.status, "claimed");
});

test("ambiguous create with nothing confirmed: codes + tx hash returned for recovery", async () => {
  const { service } = makeService({
    createBalances: async () => { throw ambiguousError({ partialResults: [] }); },
  });
  await assert.rejects(
    service.createCampaign({ title: "Amb", csv: CSV, expiryDays: 30 }),
    (e) => e instanceof ApiError && e.status === 502 && e.extra.ambiguous === true
      && e.extra.txHash === HASH && e.extra.recipients.length === 2
      && /^cd_/.test(e.extra.recipients[0].claimCode)
      && /UNKNOWN/.test(e.message),
  );
});

test("save failure after on-chain success still returns codes and secret, loudly", async () => {
  const { service, store } = makeService();
  store.save = () => { throw new Error("disk full"); };
  const created = await service.createCampaign({ title: "SaveFail", csv: CSV, expiryDays: 30 });
  assert.equal(created.persisted, false);
  assert.match(created.warning, /saving the campaign to disk FAILED/);
  assert.match(created.recipients[0].claimCode, /^cd_/);

  const ok = makeService();
  const c2 = await ok.service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  ok.store.save = () => { throw new Error("disk full"); };
  const ada = c2.recipients[0];
  const claimed = await ok.service.claim({
    campaignId: c2.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1",
  });
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.persisted, false);
  assert.match(claimed.warning, /saving it to disk FAILED/);
  assert.match(claimed.recipientSecret, /^S[A-Z2-7]{55}$/);
});

test("ambiguous claim reconciles to claimed via balance/account check", async () => {
  const { service } = makeService({
    claim: async () => { throw ambiguousError(); },
    checkClaim: async () => ({ state: "claimed" }),
  });
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  const claimed = await service.claim({
    campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1",
  });
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.reconciled, true);
  assert.equal(claimed.txHash, HASH);
  assert.match(claimed.recipientSecret, /^S[A-Z2-7]{55}$/);
  assert.equal(service.getCampaign(created.campaign.id).recipients[0].status, "claimed");
});

test("ambiguous claim unknown: never says still pending, secret included", async () => {
  const { service } = makeService({
    claim: async () => { throw ambiguousError(); },
    checkClaim: async () => ({ state: "unknown" }),
  });
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await assert.rejects(
    service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" }),
    (e) => e.status === 502 && e.extra.ambiguous === true && e.extra.txHash === HASH
      && /UNKNOWN/.test(e.message) && !/still pending/.test(e.message)
      && /^S[A-Z2-7]{55}$/.test(e.extra.recipientSecret),
  );
});

test("ambiguous pay unknown is recorded and reserves the amount", async () => {
  const { service } = makeService({
    pay: async () => { throw ambiguousError({ innerTxHash: "cd".repeat(32) }); },
    txStatus: async () => ({ outcome: "unknown" }),
  });
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  await assert.rejects(
    service.pay({
      campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode,
      destination: DEST, amount: "25", ip: "1.1.1.1",
    }),
    (e) => e.status === 502 && e.extra.ambiguous === true && e.extra.txHash === HASH,
  );
  const detail = service.getCampaign(created.campaign.id);
  assert.equal(detail.recipients[0].payments.length, 1);
  assert.equal(detail.recipients[0].payments[0].status, "unknown");
  assert.equal(detail.recipients[0].payments[0].txHash, HASH);
  // Blind retry of the same amount cannot double-pay.
  await assert.rejects(
    service.pay({
      campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode,
      destination: DEST, amount: "1", ip: "1.1.1.2",
    }),
    (e) => e.status === 400,
  );
});

test("ambiguous pay confirmed landed by tx lookup returns success", async () => {
  const { service } = makeService({
    pay: async () => { throw ambiguousError(); },
    txStatus: async () => ({ outcome: "landed" }),
  });
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  const paid = await service.pay({
    campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode,
    destination: DEST, amount: "5", ip: "1.1.1.1",
  });
  assert.equal(paid.ok, true);
  assert.equal(paid.reconciled, true);
  assert.equal(service.getCampaign(created.campaign.id).recipients[0].payments[0].status, "confirmed");
});

test("queue-full claim is an honest pre-submit 503", async () => {
  const queueErr = Object.assign(new Error("queue full"), {
    code: "CLAIMDROP_QUEUE_FULL", status: 503, classification: "permanent", preSubmit: true,
  });
  const { service } = makeService({ claim: async () => { throw queueErr; } });
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await assert.rejects(
    service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" }),
    (e) => e.status === 503 && e.extra.preSubmit === true && /nothing was submitted/.test(e.message),
  );
});

test("nonexistent campaign/recipient spray creates no limiter entries", async () => {
  const { service } = makeService();
  await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  for (let i = 0; i < 50; i++) {
    assert.throws(
      () => service.preview({ campaignId: `cmp_fake${i}`, recipientId: `rcp_fake${i}`, code: "cd_x", ip: `10.0.0.${i}` }),
      (e) => e.status === 404,
    );
  }
  assert.equal(service.rateLimiter.hits.size, 0);
});

test("claim/reclaim race: in-flight claim blocks reclaim, claimed never overwritten", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const base = simulatedChain();
  const { service } = makeService({
    claim: async (...a) => { await sleep(60); return base.claim(...a); },
  }, nowRef);
  const created = await service.createCampaign({
    title: "Race", csv: CSV, expiresAt: new Date(nowRef.t + 60_000).toISOString(),
  });
  const ada = created.recipients[0];
  const claimPromise = service.claim({
    campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1",
  });
  await sleep(10); // claim in flight
  nowRef.t += 120_000; // expiry passes mid-claim
  await assert.rejects(
    service.reclaim(created.campaign.id, { recipientId: ada.id }),
    (e) => e.status === 409,
  );
  const claimed = await claimPromise;
  assert.equal(claimed.status, "claimed");
  const after = await service.reclaim(created.campaign.id, { recipientId: ada.id });
  assert.equal(after.reclaimed.length, 0);
  assert.match(after.skipped[0].reason, /claimed/);
  assert.equal(service.getCampaign(created.campaign.id).recipients[0].status, "claimed");
});

test("expiresAt impossible calendar date rejected, not rolled over", async () => {
  const { service } = makeService({}, { t: Date.parse("2027-06-01T00:00:00Z") });
  for (const bad of ["2027-02-31", "2027-02-29", "2027-04-31T10:00:00Z", "2027-01-01T24:00:00Z"]) {
    await assert.rejects(
      service.createCampaign({ title: "T", csv: CSV, expiresAt: bad }),
      (e) => e.status === 400, bad,
    );
  }
  const ok = await service.createCampaign({ title: "T", csv: CSV, expiresAt: "2028-02-29" }); // leap day
  assert.ok(ok.campaign.id);
});

// --- client: timeouts + hosted mock rules ------------------------------------

test("client mutation timeouts exceed server worst case; hosted origin detection", () => {
  // Server bound ~= 365s per tx (queue 60 + 3x(15+60) + reconcile 20 + loads).
  assert.ok(MUTATION_TIMEOUTS.claimMs > 365_000);
  assert.ok(MUTATION_TIMEOUTS.payMs > 365_000);
  assert.ok(MUTATION_TIMEOUTS.createPerBatchMs > 365_000);
  assert.ok(MUTATION_TIMEOUTS.reclaimMs > MUTATION_TIMEOUTS.claimMs);
  assert.equal(isHostedOrigin({ protocol: "https:", hostname: "claimdrop-production.up.railway.app" }), true);
  assert.equal(isHostedOrigin({ protocol: "http:", hostname: "localhost" }), false);
  assert.equal(isHostedOrigin({ protocol: "http:", hostname: "127.0.0.1" }), false);
  assert.equal(isHostedOrigin({ protocol: "file:", hostname: "" }), false);
  assert.equal(isHostedOrigin(undefined), false);
});
