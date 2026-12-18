import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAutoSponsor, AUTO_CAPS, AUTO_SPONSOR_FILE } from "../src/autosponsor.mjs";
import { ClaimDropService, simulatedChain, ApiError } from "../src/service.mjs";
import { Store } from "../src/store.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-auto-"));
const quiet = { log: () => {}, warn: () => {} };

test("auto sponsor: generates, persists 0600 in data dir, friendbot-funds", async () => {
  const dataDir = tmp();
  let fundedFor = null;
  const r = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => false,
    friendbotFn: async (pub) => { fundedFor = pub; },
  });
  assert.equal(r.created, true);
  assert.equal(r.funded, true);
  assert.equal(fundedFor, r.publicKey);
  const file = path.join(dataDir, AUTO_SPONSOR_FILE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.publicKey, r.publicKey);
  assert.equal(saved.network, "testnet");
});

test("auto sponsor: restart reuses same sponsor, no new friendbot call", async () => {
  const dataDir = tmp();
  const first = await resolveAutoSponsor({ dataDir, ...quiet, accountExistsFn: async () => false, friendbotFn: async () => {} });
  let friendbotCalls = 0;
  const second = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => true,
    friendbotFn: async () => { friendbotCalls++; },
  });
  assert.equal(second.created, false);
  assert.equal(second.publicKey, first.publicKey);
  assert.equal(second.secret, first.secret);
  assert.equal(friendbotCalls, 0);
});

test("auto sponsor: existing but unfunded (testnet reset) re-funds same key", async () => {
  const dataDir = tmp();
  const first = await resolveAutoSponsor({ dataDir, ...quiet, accountExistsFn: async () => true, friendbotFn: async () => {} });
  let fundedFor = null;
  const second = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => false,
    friendbotFn: async (pub) => { fundedFor = pub; },
  });
  assert.equal(second.publicKey, first.publicKey);
  assert.equal(fundedFor, first.publicKey);
  assert.equal(second.funded, true);
});

test("auto sponsor: corrupt file is backed up and regenerated, not crash-loop", async () => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, AUTO_SPONSOR_FILE), "{not json");
  const r = await resolveAutoSponsor({ dataDir, ...quiet, accountExistsFn: async () => false, friendbotFn: async () => {} });
  assert.equal(r.created, true);
  assert.ok(fs.readdirSync(dataDir).some((f) => f.includes(".corrupt-")));
});

test("auto sponsor: friendbot failure still returns sponsor (funded=false), secret persisted", async () => {
  const dataDir = tmp();
  const r = await resolveAutoSponsor({
    dataDir, ...quiet,
    accountExistsFn: async () => false,
    friendbotFn: async () => { throw new Error("friendbot down"); }, retryDelayMs: 1,
  });
  assert.equal(r.funded, false);
  assert.ok(fs.existsSync(path.join(dataDir, AUTO_SPONSOR_FILE)));
});

function autoService(caps = AUTO_CAPS) {
  const chain = { ...simulatedChain("CDROP"), mode: "testnet", autoSponsor: true, caps, sponsor: "GTEST" };
  return new ClaimDropService({ store: new Store(tmp()), chain });
}
const csv = (rows) => "name,contact,amount\n" + rows.map((r, i) => `${r[0]},+23480000000${i},${r[1]}`).join("\n");

test("auto caps: recipients, per-recipient, total and expiry enforced", async () => {
  const svc = autoService();
  await assert.rejects(svc.createCampaign({ title: "x", csv: csv(Array.from({ length: 21 }, (_, i) => [`P${i}`, 1])) }),
    (e) => e instanceof ApiError && /max 20 recipients/.test(e.message));
  await assert.rejects(svc.createCampaign({ title: "x", csv: csv([["Ada", 101]]) }),
    (e) => /max 100/.test(e.message));
  await assert.rejects(svc.createCampaign({ title: "x", csv: csv([["Ada", 100], ["Bo", 100], ["Cy", 100], ["Di", 100], ["Ed", 100], ["Fi", 100]]) }),
    (e) => /max 500/.test(e.message));
  await assert.rejects(svc.createCampaign({ title: "x", csv: csv([["Ada", 1]]), expiryDays: 31 }),
    (e) => /expiry max 30/.test(e.message));
  const ok = await svc.createCampaign({ title: "ok", csv: csv([["Ada", 100], ["Bo", 50]]), expiryDays: 30 });
  assert.equal(ok.recipients.length, 2);
});

test("auto caps: campaign creation rate-limited per IP and globally", async () => {
  const svc = autoService({ ...AUTO_CAPS, campaignsPerIpPerHour: 2, campaignsGlobalPerDay: 3 });
  const mk = (ip) => svc.createCampaign({ title: "t", csv: csv([["Ada", 1]]), ip });
  await mk("1.1.1.1"); await mk("1.1.1.1");
  await assert.rejects(mk("1.1.1.1"), (e) => e.status === 429);
  await mk("2.2.2.2"); // global now 3
  await assert.rejects(mk("3.3.3.3"), (e) => e.status === 429 && /limit reached/.test(e.message));
});

test("auto caps: invalid CSV does not burn rate-limit quota", async () => {
  const svc = autoService({ ...AUTO_CAPS, campaignsPerIpPerHour: 1 });
  await assert.rejects(svc.createCampaign({ title: "t", csv: "name,contact,amount\nAda,+234800000001,notanumber", ip: "1.1.1.1" }));
  const ok = await svc.createCampaign({ title: "t", csv: csv([["Ada", 1]]), ip: "1.1.1.1" });
  assert.equal(ok.recipients.length, 1);
});

test("health labels auto-sponsor demo and exposes caps", () => {
  const h = autoService().health();
  assert.equal(h.autoSponsor, true);
  assert.equal(h.caps.maxRecipients, 20);
  assert.match(h.warning, /auto-generated/);
});

test("default clone unchanged: simulated chain has no caps", () => {
  const svc = new ClaimDropService({ store: new Store(tmp()), chain: simulatedChain("CDROP") });
  const h = svc.health();
  assert.equal(h.mode, "demo-simulated");
  assert.equal(h.autoSponsor, false);
  assert.equal(h.caps, null);
});
