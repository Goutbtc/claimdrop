// ClaimDrop server — one command: npm start (port 4175). Stellar TESTNET only.
// Mode: SPONSOR_SECRET set -> real testnet txs; unset -> clearly-labelled demo simulation.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./src/store.mjs";
import { ClaimDropService, ApiError, simulatedChain, testnetChain } from "./src/service.mjs";
import { resolveAutoSponsor, AUTO_CAPS } from "./src/autosponsor.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4175);
// Localhost by default: sender endpoints are open unless ADMIN_TOKEN is set, so
// binding every interface would expose campaign creation/reclaim to the LAN.
// Hosted deployments must opt in with HOST=0.0.0.0 and set ADMIN_TOKEN.
const HOST = process.env.HOST || "127.0.0.1";
const isLocalHost = ["127.0.0.1", "::1", "localhost"].includes(HOST);
const DATA_DIR = process.env.CLAIMDROP_DATA_DIR || path.join(dir, "data");
const PUBLIC_DIR = path.join(dir, "public");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || null;
const ASSET_CODE = process.env.ASSET_CODE || "CDROP";

const AUTO_SPONSOR = process.env.CLAIMDROP_AUTO_SPONSOR === "1";
let chain;
if (process.env.SPONSOR_SECRET) {
  try {
    chain = testnetChain({ sponsorSecret: process.env.SPONSOR_SECRET, assetCode: ASSET_CODE, horizonUrl: process.env.HORIZON_URL });
  } catch {
    console.error("[claimdrop] SPONSOR_SECRET is not a valid Stellar secret key — refusing to start");
    process.exit(1);
  }
  if (AUTO_SPONSOR) console.log("[claimdrop] SPONSOR_SECRET is set — it wins over CLAIMDROP_AUTO_SPONSOR (auto mode off, no demo caps)");
} else if (AUTO_SPONSOR) {
  // Hosted demo: generate/reuse a testnet-only sponsor persisted in DATA_DIR
  // (mount a volume there). Secret never travels via env/chat/browser.
  let auto;
  try {
    auto = await resolveAutoSponsor({ dataDir: DATA_DIR, horizonUrl: process.env.HORIZON_URL });
  } catch (e) {
    console.error(`[claimdrop] auto-sponsor setup failed (${e.message}) — check CLAIMDROP_DATA_DIR is writable (volume mounted?)`);
    process.exit(1);
  }
  chain = testnetChain({ sponsorSecret: auto.secret, assetCode: ASSET_CODE, horizonUrl: process.env.HORIZON_URL, autoSponsor: true, caps: AUTO_CAPS });
} else {
  chain = simulatedChain(ASSET_CODE);
}
if (!isLocalHost && chain.mode === "testnet" && !ADMIN_TOKEN && !chain.autoSponsor) {
  console.error("[claimdrop] refusing to start: HOST is not localhost, SPONSOR_SECRET is set, but ADMIN_TOKEN is unset — anyone could create campaigns and drain the sponsor. Set ADMIN_TOKEN (or use CLAIMDROP_AUTO_SPONSOR=1 for a capped hosted demo).");
  process.exit(1);
}
if (!isLocalHost && chain.autoSponsor && !ADMIN_TOKEN) {
  console.log("[claimdrop] hosted auto-sponsor demo: campaign creation is OPEN within demo caps + rate limits (set ADMIN_TOKEN to gate sender endpoints)");
}
const service = new ClaimDropService({ store: new Store(DATA_DIR), chain });

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".md": "text/markdown; charset=utf-8" };

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS });
  res.end(body);
}

async function readJsonBody(req) {
  // Require JSON: a cross-origin "simple request" (text/plain, form-encoded)
  // cannot set this header without a CORS preflight, which we never approve.
  // Without this, any website could CSRF campaign creation against a locally
  // running ClaimDrop (sender endpoints are open in local-demo mode).
  const ct = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") throw new ApiError(415, "content-type must be application/json");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new ApiError(413, "request body too large (max 1MB)");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "request body must be valid JSON");
  }
}

function requireAdmin(req) {
  if (!ADMIN_TOKEN) return; // local demo: open, documented in API.md / .env.example
  const given = Buffer.from(String(req.headers["x-admin-token"] ?? ""));
  const expected = Buffer.from(ADMIN_TOKEN);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new ApiError(401, "missing or wrong x-admin-token");
  }
}

function clientIp(req) {
  // Behind a hosting proxy (Railway) the socket address is the proxy, which
  // would collapse per-IP rate limits into one bucket. TRUST_PROXY=1 opts in
  // to X-Forwarded-For — only set it when a trusted proxy sets that header,
  // otherwise clients can spoof it to dodge per-IP limits (global caps remain).
  if (process.env.TRUST_PROXY === "1") {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress ?? "unknown";
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const method = req.method;
  try {
    if (method === "GET" && url.pathname === "/api/health") return sendJson(res, 200, service.health());
    if (method === "GET" && url.pathname === "/api/proof") {
      // DATA_DIR may be a fresh volume (hosting); fall back to the proof
      // bundled with the repo so the Proof view works on a hosted demo.
      const candidates = [path.join(DATA_DIR, "proof.json"), path.join(dir, "data", "proof.json")];
      const proofFile = candidates.find((f) => fs.existsSync(f)) ?? candidates[0];
      if (!fs.existsSync(proofFile)) return sendJson(res, 200, { available: false, note: "Run `npm run proof` to generate real testnet proof." });
      return sendJson(res, 200, { available: true, ...JSON.parse(fs.readFileSync(proofFile, "utf8")) });
    }
    if (method === "POST" && url.pathname === "/api/campaigns") {
      requireAdmin(req);
      return sendJson(res, 201, await service.createCampaign({ ...(await readJsonBody(req)), ip: clientIp(req) }));
    }
    if (method === "GET" && url.pathname === "/api/campaigns") {
      requireAdmin(req);
      return sendJson(res, 200, service.listCampaigns());
    }
    if (parts[1] === "campaigns" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      if (method === "GET" && parts.length === 3) { requireAdmin(req); return sendJson(res, 200, service.getCampaign(id)); }
      if (method === "GET" && parts[3] === "share-card") return sendJson(res, 200, service.shareCard(id));
      if (method === "POST" && parts[3] === "reclaim") {
        requireAdmin(req);
        return sendJson(res, 200, await service.reclaim(id, await readJsonBody(req)));
      }
    }
    if (method === "POST" && url.pathname === "/api/claim/preview") {
      return sendJson(res, 200, service.preview({ ...(await readJsonBody(req)), ip: clientIp(req) }));
    }
    if (method === "POST" && url.pathname === "/api/claim") {
      return sendJson(res, 200, await service.claim({ ...(await readJsonBody(req)), ip: clientIp(req) }));
    }
    if (method === "POST" && url.pathname === "/api/pay") {
      return sendJson(res, 200, await service.pay({ ...(await readJsonBody(req)), ip: clientIp(req) }));
    }
    return sendJson(res, 404, { error: "unknown API route" });
  } catch (e) {
    if (e instanceof ApiError) return sendJson(res, e.status, { error: e.message, ...e.extra });
    console.error("[claimdrop] unexpected error", e);
    return sendJson(res, 500, { error: "internal server error" });
  }
}

function handleStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { error: "malformed URL" });
  }
  if (pathname.includes("\0")) return sendJson(res, 400, { error: "malformed URL" });
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (pathname === "/index.html") {
        return sendJson(res, 200, { service: "claimdrop", mode: chain.mode, note: "UI not built yet — API is live at /api/health" });
      }
      return sendJson(res, 404, { error: "not found" });
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] ?? "application/octet-stream", "Cache-Control": "no-store", ...SECURITY_HEADERS });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  // A malformed request must never take the process down (one bad URL used to
  // crash the server via an uncaught URIError in decodeURIComponent).
  try {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    // Never log claim codes: they travel in POST bodies / URL fragments, not query strings.
    if (url.pathname.startsWith("/api/")) handleApi(req, res, url);
    else handleStatic(req, res, url);
  } catch (e) {
    console.error("[claimdrop] bad request", e?.message);
    if (!res.headersSent) sendJson(res, 400, { error: "bad request" });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[claimdrop] http://${HOST}:${PORT} mode=${chain.mode} network=testnet asset=${chain.asset.code}${chain.sponsor ? ` sponsor=${chain.sponsor}` : ""}`);
  if (chain.mode === "demo-simulated") console.log("[claimdrop] DEMO SIMULATION — set SPONSOR_SECRET (testnet) for real testnet transactions");
  if (!ADMIN_TOKEN) console.log(chain.autoSponsor
    ? "[claimdrop] ADMIN_TOKEN unset — sender endpoints open within auto-demo caps"
    : "[claimdrop] ADMIN_TOKEN unset — sender endpoints open (local demo only)");
});
