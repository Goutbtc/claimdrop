// HTTP-level regression tests: spawn the real server (simulated chain, tmp
// data dir) and exercise auth modes, Host allowlist, exact routes, static
// methods, body validation and corrupt-proof handling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CSV = "name,contact,amount\nAda,ada@example.com,25\n";

function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: p, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* static HTML */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const jsonPost = (port, p, obj, headers = {}) => request(port, {
  method: "POST", path: p,
  headers: { "content-type": "application/json", ...headers },
  body: typeof obj === "string" ? obj : JSON.stringify(obj),
});

async function startServer(t, env = {}, { corruptProof = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claimdrop-srv-"));
  if (corruptProof) fs.writeFileSync(path.join(dataDir, "proof.json"), "{corrupt!!");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), HOST: "127.0.0.1",
      CLAIMDROP_DATA_DIR: dataDir,
      SPONSOR_SECRET: "", CLAIMDROP_AUTO_SPONSOR: "", ADMIN_TOKEN: "", TRUST_PROXY: "",
      ...env,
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
      if (health.status === 200) return { port, dataDir, health: health.json };
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("local mode: sender endpoints open, Host allowlist, exact routes, static methods, body 400s, corrupt proof", async (t) => {
  const { port } = await startServer(t, {}, { corruptProof: true });

  // Create + list + detail open locally (unchanged demo behaviour); the
  // create response shows the creator their own claim links.
  const created = await jsonPost(port, "/api/campaigns", { title: "T", csv: CSV, expiryDays: 30 });
  assert.equal(created.status, 201, created.text);
  assert.match(created.json.recipients[0].claimUrl, /#c=/);
  const id = created.json.campaign.id;
  assert.equal((await request(port, { path: "/api/campaigns" })).status, 200);
  const detail = await request(port, { path: `/api/campaigns/${id}` });
  assert.equal(detail.status, 200);
  assert.ok(detail.text.includes("ada@example.com"));

  // M8: DNS-rebinding Host rejected in localhost mode; localhost Host ok.
  assert.equal((await request(port, { path: "/api/campaigns", headers: { host: "evil.example.com" } })).status, 403);
  assert.equal((await request(port, { path: "/api/campaigns", headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await request(port, { path: "/api/campaigns", headers: { host: `[::1]:${port}` } })).status, 200);

  // L1: exact route segments only.
  assert.equal((await request(port, { path: `/api/campaigns/${id}/share-card` })).status, 200);
  assert.equal((await request(port, { path: `/api/campaigns/${id}/share-card/extra` })).status, 404);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim/extra`, {})).status, 404);
  assert.equal((await request(port, { path: `/api/campaigns/${id}/nope` })).status, 404);

  // L2: static files are GET/HEAD only; HEAD has headers but no body.
  const post = await request(port, { method: "POST", path: "/index.html" });
  assert.equal(post.status, 405);
  assert.match(post.headers.allow, /GET/);
  const head = await request(port, { method: "HEAD", path: "/index.html" });
  assert.equal(head.status, 200);
  assert.equal(head.text, "");
  assert.ok(Number(head.headers["content-length"]) > 0);

  // M2: null/array bodies and bad recipientId are 400, not 500.
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, "null")).status, 400);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, "[]")).status, 400);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, { recipientId: 42 })).status, 400);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, { recipientId: "" })).status, 400);
  assert.equal((await jsonPost(port, "/api/claim", "null")).status, 400);
  assert.equal((await jsonPost(port, `/api/campaigns/${id}/reclaim`, {})).status, 200);

  // Corrupt proof.json degrades gracefully (bundled fallback or
  // available:false) — never a 500.
  const proof = await request(port, { path: "/api/proof" });
  assert.equal(proof.status, 200);
  assert.equal(typeof proof.json.available, "boolean");
});

test("non-local bind without ADMIN_TOKEN — public redacted dashboard, reclaim/create locked, no PII leak", async (t) => {
  const { port } = await startServer(t, { HOST: "0.0.0.0" });
  const list = await request(port, { path: "/api/campaigns" });
  assert.equal(list.status, 200);
  assert.equal(list.json.redacted, true);
  assert.deepEqual(list.json.campaigns, []);
  assert.equal((await request(port, { path: "/api/campaigns/cmp_whatever" })).status, 404);
  assert.equal((await jsonPost(port, "/api/campaigns/cmp_whatever/reclaim", {})).status, 401);
  assert.equal((await jsonPost(port, "/api/campaigns", { title: "T", csv: CSV })).status, 401);
  // Public surfaces still work.
  assert.equal((await request(port, { path: "/api/health" })).status, 200);
  assert.equal((await request(port, { path: "/api/campaigns/cmp_whatever/share-card" })).status, 404);
});

test("non-local auto-sponsor demo without ADMIN_TOKEN — create open within caps, dashboard redacted, reclaim 401", async (t) => {
  // Dead local Horizon: auto-sponsor setup degrades (funded=false) without
  // any external network; campaign creation then fails at the chain (502),
  // which still proves it passed auth — while PII endpoints stay locked.
  const { port, health } = await startServer(t, {
    HOST: "0.0.0.0", CLAIMDROP_AUTO_SPONSOR: "1", HORIZON_URL: "https://127.0.0.1:9",
  });
  assert.equal(health.autoSponsor, true);
  assert.equal(health.adminTokenConfigured, false);
  const list = await request(port, { path: "/api/campaigns" });
  assert.equal(list.status, 200);
  assert.equal(list.json.redacted, true);
  assert.equal((await request(port, { path: "/api/campaigns/cmp_whatever" })).status, 404);
  assert.equal((await jsonPost(port, "/api/campaigns/cmp_whatever/reclaim", {})).status, 401);
  const create = await jsonPost(port, "/api/campaigns", { title: "T", csv: CSV, expiryDays: 7 });
  assert.notEqual(create.status, 401, `create must be open in auto demo, got ${create.status}: ${create.text}`);
  assert.equal(create.status, 502); // chain unreachable, auth passed
});

test("ADMIN_TOKEN unlocks full view; unauthenticated is redacted; failed attempts throttled", async (t) => {
  const { port } = await startServer(t, { HOST: "0.0.0.0", ADMIN_TOKEN: "test-token-123" });
  const auth = { "x-admin-token": "test-token-123" };
  const pubList = await request(port, { path: "/api/campaigns" });
  assert.equal(pubList.status, 200);
  assert.equal(pubList.json.redacted, true);
  assert.equal((await request(port, { path: "/api/campaigns", headers: { "x-admin-token": "wrong" } })).status, 401,
    "wrong token is a hard 401, never a silent redacted downgrade");
  const fullList = await request(port, { path: "/api/campaigns", headers: auth });
  assert.equal(fullList.status, 200);
  assert.equal(fullList.json.redacted, false);
  assert.equal((await jsonPost(port, "/api/campaigns", { title: "T", csv: CSV })).status, 401);
  const created = await jsonPost(port, "/api/campaigns", { title: "T", csv: CSV }, auth);
  assert.equal(created.status, 201, created.text);
  const pubDetail = await request(port, { path: `/api/campaigns/${created.json.campaign.id}` });
  assert.equal(pubDetail.status, 200);
  assert.equal(pubDetail.json.redacted, true);
  assert.ok(!pubDetail.text.includes("ada@example.com"), "no contact in redacted detail");
  const fullDetail = await request(port, { path: `/api/campaigns/${created.json.campaign.id}`, headers: auth });
  assert.equal(fullDetail.status, 200);
  assert.equal(fullDetail.json.redacted, false);
  assert.ok(fullDetail.text.includes("ada@example.com"), "full view shows contact");

  // 2 failures so far (wrong-token list, unauthenticated create); 18 more reach the
  // 20-failure throttle. Further WRONG tokens get 429, but a CORRECT token
  // is never throttled (failure spray must not lock the real admin out).
  for (let i = 0; i < 18; i++) {
    assert.equal((await request(port, { path: "/api/campaigns", headers: { "x-admin-token": "wrong" } })).status, 401);
  }
  const throttled = await request(port, { path: "/api/campaigns", headers: { "x-admin-token": "wrong" } });
  assert.equal(throttled.status, 429);
  assert.ok(throttled.json.retryAfterSeconds >= 1);
  assert.equal((await request(port, { path: "/api/campaigns", headers: auth })).status, 200,
    "correct admin token must never be throttled");
});

test("malformed % campaign id is 400 not 500; favicon served", async (t) => {
  const { port } = await startServer(t, {});
  const bad = await request(port, { path: "/api/campaigns/cmp_%E0%A4%A" });
  assert.equal(bad.status, 400, bad.text);
  const badShare = await request(port, { path: "/api/campaigns/%zz/share-card" });
  assert.equal(badShare.status, 400, badShare.text);
  const fav = await request(port, { path: "/favicon.ico" });
  assert.equal(fav.status, 200);
  assert.match(fav.headers["content-type"], /image\/svg/);
});

test("TRUST_PROXY: X-Forwarded-For last entry is the rate-limit identity", async (t) => {
  const { port } = await startServer(t, {
    HOST: "0.0.0.0", ADMIN_TOKEN: "test-token-123", TRUST_PROXY: "1",
  });
  // 20 failures with varying spoofed first entries, same last entry.
  for (let i = 0; i < 20; i++) {
    const r = await request(port, {
      path: "/api/campaigns",
      headers: { "x-admin-token": "wrong", "x-forwarded-for": `10.0.0.${i}, 2.2.2.2` },
    });
    assert.equal(r.status, 401, `failure ${i}`);
  }
  // Same last entry (new spoofed first) -> throttled: first entry ignored.
  const throttled = await request(port, {
    path: "/api/campaigns",
    headers: { "x-admin-token": "wrong", "x-forwarded-for": "9.9.9.9, 2.2.2.2" },
  });
  assert.equal(throttled.status, 429);
  // Different last entry -> different identity, not throttled.
  const other = await request(port, {
    path: "/api/campaigns",
    headers: { "x-admin-token": "wrong", "x-forwarded-for": "9.9.9.9, 3.3.3.3" },
  });
  assert.equal(other.status, 401);
  // Correct token from the throttled identity still works.
  const ok = await request(port, {
    path: "/api/campaigns",
    headers: { "x-admin-token": "test-token-123", "x-forwarded-for": "9.9.9.9, 2.2.2.2" },
  });
  assert.equal(ok.status, 200);
});
