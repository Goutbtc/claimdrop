// Regression tests for the backend security audit fixes (H1/H3-adjacent
// service behaviour, H5, M2–M4, L3, L5, store quarantine, autosponsor refill).
// HTTP-level behaviour (H3, M8, L1, L2, proof) is in server.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.mjs";
import { ClaimDropService, simulatedChain, ApiError } from "../src/service.mjs";
import { RateLimiter } from "../src/ratelimit.mjs";
import { parseRecipientsCsv, amountToStroops } from "../src/csv.mjs";
import { resolveAutoSponsor, AUTO_SPONSOR_FILE } from "../src/autosponsor.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-sec-"));
const CSV = "name,contact,amount\nAda,ada@example.com,25\nGrace,grace@example.com,10\n";
const DEST = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
function makeService(nowRef = { t: Date.parse("2026-12-18T00:00:00Z") }) {
  const dir = tmp();
  return { service: new ClaimDropService({ store: new Store(dir), chain: simulatedChain(), now: () => nowRef.t }), dir, nowRef };
}
const isStatus = (status) => (e) => e instanceof ApiError && e.status === status;

test("H1: unauthenticated claim spray does not consume the global chain budget", async () => {
  const { service } = makeService();
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  // 130 bad-code claims from distinct IPs: more than the 120/10min global cap.
  for (let i = 0; i < 130; i++) {
    await assert.rejects(
      service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: "cd_wrong", ip: `10.1.${i}.1` }),
      isStatus(403));
  }
  // A real claimant is not locked out.
  const claimed = await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "10.2.0.1" });
  assert.equal(claimed.status, "claimed");
  // Authenticated but not chain-bound (already claimed -> 409, bad pay amount
  // -> 400) must not consume the global budget either.
  for (let i = 0; i < 130; i++) {
    await assert.rejects(
      service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "999", ip: `10.3.${i}.1` }),
      isStatus(400));
  }
  const paid = await service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "1", ip: "10.4.0.1" });
  assert.equal(paid.ok, true);
});

test("H5: malformed/huge ids rejected before the limiter; limiter keys are hashed", async () => {
  const { service } = makeService();
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  const huge = "cmp_" + "A".repeat(100_000);
  assert.throws(() => service.preview({ campaignId: huge, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" }), isStatus(400));
  assert.throws(() => service.preview({ campaignId: created.campaign.id, recipientId: 42, code: ada.claimCode, ip: "1.1.1.1" }), isStatus(400));
  assert.throws(() => service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: "x".repeat(100_000), ip: "1.1.1.1" }), isStatus(403));
  // No limiter state was created for the malformed attempts.
  assert.equal(service.rateLimiter.hits.size, 0);
  // Even a directly-supplied huge key is stored only as its hash.
  const rl = new RateLimiter({ limit: 5, windowMs: 60_000 });
  rl.check("k".repeat(100_000));
  assert.deepEqual([...rl.hits.keys()].map((k) => k.length), [64]);
});

test("M3: limiter key spray cannot evict/reset an established bucket", () => {
  let t = 1_000_000;
  const rl = new RateLimiter({ limit: 3, windowMs: 60_000, maxKeys: 5, now: () => t });
  rl.check("victim"); rl.check("victim"); rl.check("victim");
  assert.equal(rl.check("victim").ok, false); // victim at limit
  for (let i = 0; i < 50; i++) rl.check(`spray-${i}`);
  assert.equal(rl.check("victim").ok, false, "spray must not reset the victim bucket");
  assert.ok(rl.hits.size <= 5, "map stays bounded at maxKeys");
  // Overflow-bucket DoS fix: a NEW legitimate key after spray gets its own
  // bucket (evicting a 1-hit spray key) instead of sharing a locked-out
  // overflow bucket. Blocked buckets are never evicted (victim above).
  assert.equal(rl.check("legit-new").ok, true);
  assert.equal(rl.check("victim").ok, false, "victim still blocked after evictions");
  // After the window passes, stale keys are swept and normal service resumes.
  t += 61_000;
  assert.equal(rl.check("fresh").ok, true);
  assert.equal(rl.check("victim").ok, true);
});

test("M3: peek does not consume", () => {
  const rl = new RateLimiter({ limit: 1, windowMs: 60_000 });
  assert.equal(rl.peek("k").ok, true);
  assert.equal(rl.peek("k").ok, true);
  assert.equal(rl.check("k").ok, true);
  assert.equal(rl.peek("k").ok, false);
});

test("M2: non-object bodies and bad recipientId are 400, never 500/all-recipients", async () => {
  const { service } = makeService();
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  for (const bad of [null, [], "x", 42, true]) {
    await assert.rejects(service.reclaim(created.campaign.id, bad), isStatus(400));
    await assert.rejects(service.createCampaign(bad), isStatus(400));
    await assert.rejects(service.claim(bad), isStatus(400));
    await assert.rejects(service.pay(bad), isStatus(400));
    assert.throws(() => service.preview(bad), isStatus(400));
  }
  for (const badId of ["", 42, null, {}, [], "rcp_" + "A".repeat(500)]) {
    await assert.rejects(service.reclaim(created.campaign.id, { recipientId: badId }), isStatus(400));
  }
  // Omitted recipientId still means "all expired" (none expired here).
  const ok = await service.reclaim(created.campaign.id, {});
  assert.equal(ok.reclaimed.length, 0);
});

test("M4: CSV digit/field caps before BigInt; echoed errors truncated", () => {
  assert.equal(amountToStroops("9".repeat(100_000)), null);
  assert.equal(amountToStroops("1." + "0".repeat(100_000)), null);
  const hugeAmount = parseRecipientsCsv(`name,contact,amount\nAda,ada@example.com,${"9".repeat(50_000)}\n`);
  assert.ok(hugeAmount.errors.length >= 1);
  assert.ok(hugeAmount.errors.every((e) => e.message.length < 200), "error echo must be truncated");
  const hugeField = parseRecipientsCsv(`name,contact,amount\n${"A".repeat(50_000)},ada@example.com,5\n`);
  assert.match(hugeField.errors[0].message, /too long/);
  const hugeContact = parseRecipientsCsv(`name,contact,amount\nAda,${"x".repeat(200)}@,5\n`);
  assert.ok(hugeContact.errors.every((e) => e.message.length < 200));
  // Error list itself is capped.
  const manyBad = parseRecipientsCsv("name,contact,amount\n" +
    Array.from({ length: 200 }, (_, i) => `U${i},bad contact!,x`).join("\n"));
  assert.ok(manyBad.errors.length <= 51);
});

test("L3: pay JSON number with >7 decimals rejected, not rounded", async () => {
  const { service } = makeService();
  const created = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  for (const amount of [0.12345678, 1.00000001, 0.1 + 0.2, 1.5e-7]) {
    await assert.rejects(
      service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount, ip: "1.1.1.1" }),
      isStatus(400), String(amount));
  }
  const ok = await service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: 0.0000001, ip: "1.1.1.1" });
  assert.equal(ok.ok, true);
  const okStr = await service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "1.1234567", ip: "1.1.1.1" });
  assert.equal(okStr.ok, true);
});

test("L5: expiry types strict; expiry truncated to whole seconds", async () => {
  const { service, nowRef } = makeService();
  for (const bad of [
    { expiresAt: 1797637244840 }, { expiresAt: true }, { expiresAt: {} }, { expiresAt: "tomorrow" },
    { expiryDays: "30" }, { expiryDays: true }, { expiryDays: null }, { expiryDays: NaN },
  ]) {
    await assert.rejects(service.createCampaign({ title: "T", csv: CSV, ...bad }), isStatus(400), JSON.stringify(bad));
  }
  const created = await service.createCampaign({
    title: "T", csv: CSV,
    expiresAt: new Date(nowRef.t + 3_600_000 + 999).toISOString(), // .999 ms part
  });
  assert.ok(created.campaign.expiresAt.endsWith(".000Z"), created.campaign.expiresAt);
  assert.equal(Date.parse(created.campaign.expiresAt), nowRef.t + 3_600_000);
  const byDays = await service.createCampaign({ title: "T", csv: CSV, expiryDays: 0.5 });
  assert.ok(byDays.campaign.expiresAt.endsWith(".000Z"));
});

test("store: schema-invalid campaigns quarantined, good ones survive", async () => {
  const { service, dir } = makeService();
  const created = await service.createCampaign({ title: "Good", csv: CSV, expiryDays: 30 });
  const file = path.join(dir, "campaigns.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.campaigns.push(
    { id: "cmp_bad1", title: "Bad stroops", mode: "demo-simulated", asset: { code: "CDROP", issuer: null },
      createdAt: "2026-12-18T00:00:00Z", expiresAt: "2027-01-18T00:00:00Z",
      recipients: [{ id: "rcp_x", name: "Eve", contact: "", amount: "5", stroops: "not-a-number",
        account: "GAAA", balanceId: "ab", codeHash: "cd".repeat(32), status: "pending", payments: [] }] },
    { id: created.campaign.id, title: "Dupe id", mode: "demo-simulated", asset: { code: "CDROP", issuer: null },
      createdAt: "2026-12-18T00:00:00Z", expiresAt: "2027-01-18T00:00:00Z", recipients: [] },
    "garbage",
    { id: "cmp_bad2" },
  );
  fs.writeFileSync(file, JSON.stringify(data));
  const reloaded = new Store(dir);
  assert.deepEqual(reloaded.listCampaigns().map((c) => c.id), [created.campaign.id]);
  const quarantine = fs.readdirSync(dir).find((f) => f.startsWith("campaigns.quarantine-"));
  assert.ok(quarantine, "quarantine file written");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, quarantine), "utf8")).length, 4);
  // Service over the reloaded store works (no BigInt crash on summary).
  const svc2 = new ClaimDropService({ store: reloaded, chain: simulatedChain() });
  assert.equal(svc2.listCampaigns().campaigns.length, 1);
});

test("autosponsor: existing but drained account is Friendbot-refilled on boot", async () => {
  const dataDir = tmp();
  const quiet = { log: () => {}, warn: () => {} };
  const first = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => true,
    accountBalanceFn: async () => 10_000,
    friendbotFn: async () => { throw new Error("must not be called"); },
  });
  assert.equal(first.funded, true);
  assert.equal(first.refilled, false);

  let refilledFor = null;
  const drained = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => true, // exists…
    accountBalanceFn: async () => 0.25, // …but drained
    friendbotFn: async (pub) => { refilledFor = pub; },
  });
  assert.equal(refilledFor, first.publicKey);
  assert.equal(drained.funded, true);
  assert.equal(drained.refilled, true);
  assert.equal(drained.publicKey, first.publicKey); // same issuer
  assert.ok(fs.existsSync(path.join(dataDir, AUTO_SPONSOR_FILE)));
});
