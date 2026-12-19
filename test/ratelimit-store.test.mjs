import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RateLimiter } from "../src/ratelimit.mjs";
import { Store } from "../src/store.mjs";

test("rate limiter allows up to limit, then blocks with retry-after, then recovers", () => {
  let t = 1_000_000;
  const rl = new RateLimiter({ limit: 3, windowMs: 60_000, now: () => t });
  assert.equal(rl.check("k").ok, true);
  assert.equal(rl.check("k").ok, true);
  assert.equal(rl.check("k").ok, true);
  const blocked = rl.check("k");
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);
  assert.equal(rl.check("other").ok, true); // per-key isolation
  t += 60_001;
  assert.equal(rl.check("k").ok, true);
});

test("store persists campaigns atomically and reloads them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-store-"));
  const store = new Store(dir);
  store.addCampaign({
    id: "cmp_1", title: "T", mode: "demo-simulated", asset: { code: "CDROP", issuer: null },
    createdAt: "2026-12-18T00:00:00Z", expiresAt: "2027-01-18T00:00:00Z",
    recipients: [{
      id: "rcp_1", name: "Ada", contact: "ada@example.com", amount: "25", stroops: "250000000",
      account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", balanceId: "ab".repeat(32),
      createTx: null, codeHash: "cd".repeat(32), status: "pending",
      claimTx: null, claimedAt: null, reclaimTx: null, reclaimedAt: null, payments: [],
    }],
  });
  const reloaded = new Store(dir);
  assert.equal(reloaded.getCampaign("cmp_1").title, "T");
  assert.equal(reloaded.getCampaign("nope"), null);
});

test("store refuses to persist raw claim codes or secrets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-store-"));
  const store = new Store(dir);
  assert.throws(
    () => store.addCampaign({ id: "cmp_2", createdAt: "2026-12-18T00:00:00Z", recipients: [{ claimCode: "cd_secret" }] }),
    /refusing to persist raw secret/);
  assert.throws(
    () => store.addCampaign({ id: "cmp_3", createdAt: "2026-12-18T00:00:00Z", recipientSecret: "S..." }),
    /refusing to persist raw secret/);
});

test("store recovers from a corrupt file by backing it up", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-store-"));
  fs.writeFileSync(path.join(dir, "campaigns.json"), "{not json");
  const store = new Store(dir);
  assert.deepEqual(store.listCampaigns(), []);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes("corrupt")));
});
