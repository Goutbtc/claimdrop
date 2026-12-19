// Public redacted dashboard: unauthenticated list/detail/share-card must
// show counts/amounts/statuses/tx hashes/expiry and NEVER recipient
// names/contacts/codes or the campaign title. Full view only with token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaimDropService, simulatedChain } from "../src/service.mjs";
import { Store } from "../src/store.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TITLE = "Payroll for Adaeze Secretname";
const CSV = "name,contact,amount\nAdaeze Secretname,adaeze.secret@example.com,25\nTunde Hidden,+2348012345678,15\n";
const PII = ["Adaeze", "Secretname", "adaeze.secret@example.com", "Tunde", "Hidden", "+2348012345678", "Payroll for"];

function assertNoPii(text, label) {
  for (const needle of PII) assert.ok(!text.includes(needle), `${label} leaked PII: ${needle}`);
  assert.ok(!text.includes("claimCode"), `${label} leaked claimCode field`);
  assert.ok(!text.includes("codeHash"), `${label} leaked codeHash field`);
  assert.ok(!text.includes("claimUrl"), `${label} leaked claimUrl field`);
}

test("service: redacted list/detail/share-card hide PII, keep counts/amounts/hashes/expiry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-redact-"));
  const service = new ClaimDropService({ store: new Store(dir), chain: simulatedChain() });
  const created = await service.createCampaign({ title: TITLE, csv: CSV, expiryDays: 30 });
  const code = created.recipients[0].claimCode;
  const id = created.campaign.id;
  // Claim one so claimTx/status variety exists in the redacted view.
  const r0 = created.recipients[0];
  await service.claim({ campaignId: id, recipientId: r0.id, code });
  const dest = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  await service.pay({ campaignId: id, recipientId: r0.id, code, destination: dest, amount: "5" });

  const list = service.listCampaigns({ redacted: true });
  assert.equal(list.redacted, true);
  assert.equal(list.campaigns.length, 1);
  assert.match(list.campaigns[0].title, /^Campaign ····/);
  assert.equal(list.campaigns[0].total, 2);
  assert.equal(list.campaigns[0].claimed, 1);
  assert.equal(list.campaigns[0].pending, 1);
  assert.equal(list.campaigns[0].totalAmount, "40");
  assert.ok(list.campaigns[0].expiresAt);
  assertNoPii(JSON.stringify(list), "redacted list");
  assert.ok(!JSON.stringify(list).includes(code), "redacted list leaked claim code");

  const detail = service.getCampaign(id, { redacted: true });
  assert.equal(detail.redacted, true);
  assert.equal(detail.recipients[0].name, "Recipient 1");
  assert.equal(detail.recipients[1].name, "Recipient 2");
  assert.equal(detail.recipients[0].status, "claimed");
  assert.ok(detail.recipients[0].claimTx, "tx hash stays public");
  assert.ok(detail.recipients[0].createTx);
  assert.equal(detail.recipients[0].amount, "25");
  assert.ok(!("id" in detail.recipients[0]), "recipient id hidden");
  assert.ok(!("contact" in detail.recipients[0]), "contact hidden");
  assertNoPii(JSON.stringify(detail), "redacted detail");
  assert.ok(!JSON.stringify(detail).includes(code), "redacted detail leaked claim code");
  assert.ok(!JSON.stringify(detail).includes(r0.id), "redacted detail leaked recipient id");
  assert.equal(detail.recipients[0].payments.length, 1);
  assert.ok(detail.recipients[0].payments[0].txHash, "payment tx hash public");
  assert.ok(!JSON.stringify(detail).includes(dest), "redacted detail leaked payment destination");
  assert.ok(!("destination" in detail.recipients[0].payments[0]));

  const card = service.shareCard(id, { redacted: true });
  assert.match(card.title, /^Campaign ····/);
  assertNoPii(JSON.stringify(card), "redacted share-card");

  // Full view unchanged.
  const full = service.getCampaign(id);
  assert.equal(full.redacted, false);
  assert.equal(full.campaign.title, TITLE);
  assert.equal(full.recipients[0].name, "Adaeze Secretname");
  assert.equal(full.recipients[0].contact, "adaeze.secret@example.com");
  assert.equal(service.listCampaigns().campaigns[0].title, TITLE);
  assert.equal(service.shareCard(id).title, TITLE);
});

// --- HTTP level: hosted bind, token configured ---
function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* html */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const jsonPost = (port, p, obj, headers = {}) => request(port, {
  method: "POST", path: p, headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(obj),
});

async function startServer(t, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-redact-srv-"));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), HOST: "0.0.0.0",
      CLAIMDROP_DATA_DIR: dataDir, SPONSOR_SECRET: "", CLAIMDROP_AUTO_SPONSOR: "",
      ADMIN_TOKEN: "", TRUST_PROXY: "", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  t.after(() => { child.kill("SIGKILL"); });
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log}`);
    try {
      const health = await request(port, { path: "/api/health" });
      if (health.status === 200) return { port, health: health.json };
    } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("HTTP hosted + ADMIN_TOKEN: public redacted, wrong token 401, correct token full, reclaim locked", async (t) => {
  const { port, health } = await startServer(t, { ADMIN_TOKEN: "test-token-123" });
  assert.equal(health.adminTokenConfigured, true);
  assert.equal(health.publicDashboard, "redacted");
  const auth = { "x-admin-token": "test-token-123" };
  const created = await jsonPost(port, "/api/campaigns", { title: TITLE, csv: CSV, expiryDays: 30 }, auth);
  assert.equal(created.status, 201, created.text);
  const id = created.json.campaign.id;
  const code = created.json.recipients[0].claimCode;

  for (const p of ["/api/campaigns", `/api/campaigns/${id}`, `/api/campaigns/${id}/share-card`]) {
    const pub = await request(port, { path: p });
    assert.equal(pub.status, 200, p);
    assert.equal(pub.json.redacted, true, p);
    assertNoPii(pub.text, `public ${p}`);
    assert.ok(!pub.text.includes(code), `public ${p} leaked claim code`);
  }
  const detail = await request(port, { path: `/api/campaigns/${id}` });
  assert.equal(detail.json.campaign.total, 2);
  assert.equal(detail.json.recipients[0].name, "Recipient 1");
  assert.ok(detail.json.recipients[0].createTx, "create tx hash public");

  // Wrong token: hard 401 on reads too (no silent downgrade).
  assert.equal((await request(port, { path: "/api/campaigns", headers: { "x-admin-token": "nope" } })).status, 401);
  assert.equal((await request(port, { path: `/api/campaigns/${id}`, headers: { "x-admin-token": "nope" } })).status, 401);

  // Correct token: full view with PII.
  const full = await request(port, { path: `/api/campaigns/${id}`, headers: auth });
  assert.equal(full.status, 200);
  assert.equal(full.json.redacted, false);
  assert.ok(full.text.includes("Adaeze Secretname"));
  assert.ok(full.text.includes("adaeze.secret@example.com"));
  assert.equal((await request(port, { path: "/api/campaigns", headers: auth })).json.campaigns[0].title, TITLE);

  // Reclaim stays locked unauthenticated and with wrong token.
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, {})).status, 401);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, {}, { "x-admin-token": "nope" })).status, 401);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, {}, auth)).status, 200);
});

test("HTTP hosted, no ADMIN_TOKEN (live-demo shape): redacted dashboard works, reclaim locked", async (t) => {
  // Seed data via a localhost full-access boot sharing the data dir is
  // complex; instead verify the empty-state contract + health flags here,
  // and PII redaction with data in the token test above (same code path:
  // isAdmin false -> redacted).
  const { port, health } = await startServer(t, {});
  assert.equal(health.adminTokenConfigured, false);
  const list = await request(port, { path: "/api/campaigns" });
  assert.equal(list.status, 200);
  assert.equal(list.json.redacted, true);
  assert.equal((await jsonPost(port, "/api/campaigns/cmp_whatever/reclaim", {})).status, 401);
  // A token header when none is configured does not unlock anything.
  const withHeader = await request(port, { path: "/api/campaigns", headers: { "x-admin-token": "anything" } });
  assert.equal(withHeader.status, 200);
  assert.equal(withHeader.json.redacted, true);
});
