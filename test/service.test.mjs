import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.mjs";
import { ClaimDropService, simulatedChain, ApiError } from "../src/service.mjs";

function makeService(nowRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-svc-"));
  const store = new Store(dir);
  const service = new ClaimDropService({ store, chain: simulatedChain(), now: () => nowRef.t });
  return { service, store, dir };
}
const CSV = "name,contact,amount\nAda,ada@example.com,25\nGrace,grace@example.com,10\n";
const DEST = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"; // valid-format test destination

test("full simulated flow: create -> preview -> claim -> pay -> dashboard", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service, dir } = makeService(nowRef);
  const created = await service.createCampaign({ title: "Payroll Dec", csv: CSV, expiryDays: 30 });
  assert.equal(created.simulated, true);
  assert.equal(created.recipients.length, 2);
  const ada = created.recipients[0];
  assert.match(ada.claimCode, /^cd_/);
  assert.ok(ada.claimUrl.includes("#c=") && ada.claimUrl.includes(ada.claimCode));
  assert.equal(ada.explorer, null); // simulated hashes never get explorer links

  // Raw code must not be at rest.
  const onDisk = fs.readFileSync(path.join(dir, "campaigns.json"), "utf8");
  assert.ok(!onDisk.includes(ada.claimCode), "raw claim code leaked to disk");

  // Wrong code -> 403; right code previews.
  assert.throws(() => service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: "cd_wrong", ip: "1.1.1.1" }),
    (e) => e instanceof ApiError && e.status === 403);
  const preview = service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  assert.equal(preview.amount, "25");

  const claimed = await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.simulated, true);
  assert.match(claimed.recipientSecret, /^S[A-Z2-7]{55}$/);

  // Double claim -> 409.
  await assert.rejects(service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" }),
    (e) => e.status === 409);

  // Pay within balance ok; overpay and bad destination rejected.
  const paid = await service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "5", ip: "1.1.1.1" });
  assert.equal(paid.ok, true);
  await assert.rejects(service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "21", ip: "1.1.1.1" }),
    (e) => e.status === 400);
  await assert.rejects(service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: "not-an-account", amount: "1", ip: "1.1.1.1" }),
    (e) => e.status === 400);

  const dash = service.getCampaign(created.campaign.id);
  assert.equal(dash.campaign.claimed, 1);
  assert.equal(dash.campaign.pending, 1);
  assert.equal(dash.campaign.claimedAmount, "25");
  assert.ok(!JSON.stringify(dash).includes(ada.claimCode));
  assert.ok(!JSON.stringify(dash).includes("codeHash"));

  const card = service.shareCard(created.campaign.id);
  assert.match(card.headline, /1\/2 claimed/);
  assert.ok(!JSON.stringify(card).includes("ada@example.com"), "share card must not leak contacts");
});

test("expiry: claim after expiry -> 410, reclaim works once, claimed rows skipped", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  const created = await service.createCampaign({ title: "Short", csv: CSV, expiryDays: 1 });
  const [ada, grace] = created.recipients;
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "2.2.2.2" });

  // Reclaim before expiry: nothing reclaimed.
  const early = await service.reclaim(created.campaign.id, {});
  assert.equal(early.reclaimed.length, 0);
  assert.equal(early.skipped.length, 2);

  nowRef.t += 2 * 86_400_000; // past expiry
  await assert.rejects(service.claim({ campaignId: created.campaign.id, recipientId: grace.id, code: grace.claimCode, ip: "2.2.2.2" }),
    (e) => e.status === 410);
  const dashBefore = service.getCampaign(created.campaign.id);
  assert.equal(dashBefore.campaign.expired, 1);

  const reclaimed = await service.reclaim(created.campaign.id, {});
  assert.equal(reclaimed.reclaimed.length, 1);
  assert.equal(reclaimed.reclaimed[0].recipientId, grace.id);
  assert.equal(reclaimed.skipped.length, 1); // Ada already claimed

  const again = await service.reclaim(created.campaign.id, {});
  assert.equal(again.reclaimed.length, 0);
  assert.equal(service.getCampaign(created.campaign.id).campaign.reclaimed, 1);
});

test("campaign creation validation: bad CSV, bad expiry, bad asset", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  await assert.rejects(service.createCampaign({ title: "X", csv: "name,contact,amount\nAda,ada@example.com,-1\n" }),
    (e) => e.status === 400 && Array.isArray(e.extra.rowErrors));
  await assert.rejects(service.createCampaign({ title: "X", csv: CSV, expiryDays: 0 }), (e) => e.status === 400);
  await assert.rejects(service.createCampaign({ title: "X", csv: CSV, expiresAt: "2020-01-01" }), (e) => e.status === 400);
  await assert.rejects(service.createCampaign({ title: "X", csv: CSV, assetCode: "USDC" }), (e) => e.status === 400);
  await assert.rejects(service.createCampaign({ title: "", csv: CSV }), (e) => e.status === 400);
  assert.equal(service.listCampaigns().campaigns.length, 0); // nothing half-created
});

test("claim endpoint rate limiting kicks in per ip+recipient", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  const created = await service.createCampaign({ title: "RL", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  for (let i = 0; i < 10; i++) {
    assert.throws(() => service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: "cd_nope", ip: "9.9.9.9" }),
      (e) => e.status === 403);
  }
  assert.throws(() => service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "9.9.9.9" }),
    (e) => e.status === 429 && e.extra.retryAfterSeconds >= 1);
  // Different IP still works.
  assert.equal(service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "8.8.8.8" }).ok, true);
});

test("unknown campaign/recipient -> 404", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  assert.throws(() => service.getCampaign("cmp_nope"), (e) => e.status === 404);
  assert.throws(() => service.preview({ campaignId: "cmp_nope", recipientId: "rcp_x", code: "cd_x", ip: "1.1.1.1" }),
    (e) => e.status === 404);
});

test("empty contact is allowed (UI sample rows), present-but-invalid contact still rejected", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  const created = await service.createCampaign({
    title: "Sample",
    csv: "name,amount,contact\nAdaeze O.,250,adaeze@example.com\nTunde B.,250,\nChidi E.,180,",
  });
  assert.equal(created.recipients.length, 3);
  await assert.rejects(
    service.createCampaign({ title: "Bad", csv: "name,contact,amount\nEve,not a contact!,5" }),
    (e) => e.status === 400 && e.extra.rowErrors.length === 1,
  );
});

test("concurrent pays cannot overspend; concurrent reclaims run once", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-race-"));
  const chain = simulatedChain();
  const slow = (fn) => async (...a) => { await new Promise((r) => setTimeout(r, 30)); return fn(...a); };
  chain.pay = slow(chain.pay); chain.reclaim = slow(chain.reclaim);
  const service = new ClaimDropService({ store: new Store(dir), chain, now: () => nowRef.t });
  const created = await service.createCampaign({ title: "Race", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "1.1.1.1" });
  // Distinct IPs so per-IP rate limits cannot mask the race.
  const pays = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
    service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: "25", ip: `10.0.0.${i}` })));
  assert.equal(pays.filter((p) => p.status === "fulfilled").length, 1);
  const det = service.getCampaign(created.campaign.id);
  assert.equal(det.recipients[0].payments.length, 1);

  const exp = await service.createCampaign({ title: "Exp", csv: CSV, expiresAt: new Date(nowRef.t + 60_000).toISOString() });
  nowRef.t += 120_000;
  const reclaims = await Promise.allSettled(Array.from({ length: 4 }, () => service.reclaim(exp.campaign.id, {})));
  assert.equal(reclaims.filter((r) => r.status === "fulfilled").length, 1);
});

test("pay accepts the smallest amount as a JSON number (0.0000001)", async () => {
  const nowRef = { t: Date.parse("2026-12-18T00:00:00Z") };
  const { service } = makeService(nowRef);
  const created = await service.createCampaign({ title: "Tiny", csv: CSV, expiryDays: 30 });
  const ada = created.recipients[0];
  const preview = service.preview({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "2.2.2.2" });
  assert.equal(preview.simulated, true); // preview must label demo mode too
  await service.claim({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, ip: "2.2.2.2" });
  const paid = await service.pay({ campaignId: created.campaign.id, recipientId: ada.id, code: ada.claimCode, destination: DEST, amount: 0.0000001, ip: "2.2.2.2" });
  assert.equal(paid.ok, true);
});
