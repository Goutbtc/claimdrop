// ClaimDrop server — one command: npm start (port 4175). Stellar TESTNET only.
// Mode: SPONSOR_SECRET set -> real testnet txs; unset -> clearly-labelled demo simulation.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./src/store.mjs";
import { ClaimDropService, ApiError, simulatedChain, testnetChain, assertPlainObjectBody } from "./src/service.mjs";
import { RateLimiter } from "./src/ratelimit.mjs";
import { resolveAutoSponsor, AUTO_CAPS } from "./src/autosponsor.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4175);
// Localhost by default: sender endpoints are open locally unless ADMIN_TOKEN
// is set. On a non-local bind, list/detail serve a PUBLIC REDACTED view
// (counts/amounts/statuses/tx hashes/expiry; titles masked, no recipient
// names/contacts/codes) unless a valid ADMIN_TOKEN is presented, which
// unlocks the full sender view. Reclaim always requires the token (or
// localhost), and campaign creation is open only in capped auto-sponsor
// demo mode; otherwise it requires the token too.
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
  try {
    chain = testnetChain({ sponsorSecret: auto.secret, assetCode: ASSET_CODE, horizonUrl: process.env.HORIZON_URL, autoSponsor: true, caps: AUTO_CAPS });
  } catch (e) {
    console.error(`[claimdrop] auto-sponsor chain setup failed (${e.message}) — check HORIZON_URL/ASSET_CODE`);
    process.exit(1);
  }
} else {
  chain = simulatedChain(ASSET_CODE);
}
if (!isLocalHost && chain.mode === "testnet" && !ADMIN_TOKEN && !chain.autoSponsor) {
  console.error("[claimdrop] refusing to start: HOST is not localhost, SPONSOR_SECRET is set, but ADMIN_TOKEN is unset — anyone could create campaigns and drain the sponsor. Set ADMIN_TOKEN (or use CLAIMDROP_AUTO_SPONSOR=1 for a capped hosted demo).");
  process.exit(1);
}
if (!isLocalHost && chain.autoSponsor && !ADMIN_TOKEN) {
  console.log("[claimdrop] hosted auto-sponsor demo: campaign creation is OPEN within demo caps + rate limits; dashboard is public-redacted (no names/contacts/codes), reclaim locked until ADMIN_TOKEN is set. Creators still see their own claim links in the create response.");
}
if (!isLocalHost && !chain.autoSponsor && !ADMIN_TOKEN) {
  console.log("[claimdrop] WARNING: non-local bind without ADMIN_TOKEN — dashboard is public-redacted; create/reclaim disabled (401) until ADMIN_TOKEN is set");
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
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "request body must be valid JSON");
  }
  // null / arrays / primitives are 400s on every endpoint, never 500s and
  // never silently "no recipientId" in reclaim.
  return assertPlainObjectBody(parsed);
}

// Failed admin-token attempts are throttled per IP (peek before evaluating,
// consume only on failure) so the token can't be guessed at line rate.
const adminFailLimiter = new RateLimiter({ limit: 20, windowMs: 10 * 60_000 });

function checkAdminToken(req) {
  // Evaluate the token FIRST: a correct token is never throttled (an attacker
  // spraying failures from a shared IP must not lock the real admin out).
  // Only failures count, and only failures get 429 once over the limit.
  const given = Buffer.from(String(req.headers["x-admin-token"] ?? ""));
  const expected = Buffer.from(ADMIN_TOKEN);
  if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return;
  const ip = clientIp(req);
  const throttle = adminFailLimiter.peek(`admin:${ip}`);
  if (!throttle.ok) {
    throw new ApiError(429, "too many failed admin attempts — wait and try again", { retryAfterSeconds: throttle.retryAfterSeconds });
  }
  adminFailLimiter.check(`admin:${ip}`); // count the failure
  throw new ApiError(401, "missing or wrong x-admin-token");
}

// Full sender view (names/contacts) needs a valid ADMIN_TOKEN, or a local
// bind with no token configured (demo). Everyone else gets the redacted
// public view. A WRONG token is a hard 401 (throttled), never a silent
// downgrade — otherwise the unlock form would appear to accept anything.
function isAdmin(req) {
  if (ADMIN_TOKEN) {
    if (!req.headers["x-admin-token"]) return false;
    checkAdminToken(req); // throws 401/429 on wrong token
    return true;
  }
  return isLocalHost;
}

// reclaim moves funds: full admin only, never the redacted public view.
function requireAdmin(req) {
  if (isAdmin(req)) return;
  throw new ApiError(401, ADMIN_TOKEN
    ? "missing or wrong x-admin-token"
    : "admin token required: set ADMIN_TOKEN on the server to enable reclaim");
}

// create: token-gated when a token is set; open locally, and open on a
// non-local bind ONLY in capped auto-sponsor demo mode (judges can create +
// claim; the create response shows them their own links once).
function requireCreateAdmin(req) {
  if (ADMIN_TOKEN) return checkAdminToken(req);
  if (isLocalHost || chain.autoSponsor) return;
  throw new ApiError(401, "admin token required: set ADMIN_TOKEN on the server to enable campaign creation");
}

function clientIp(req) {
  // Behind a hosting proxy (Railway) the socket address is the proxy, which
  // would collapse per-IP rate limits into one bucket. TRUST_PROXY=1 opts in
  // to X-Forwarded-For — only set it when a trusted proxy sets that header,
  // otherwise clients can spoof it to dodge per-IP limits (global caps remain).
  if (process.env.TRUST_PROXY === "1") {
    // Take the LAST entry: the trusted proxy appends the client it actually
    // saw; earlier entries are client-supplied and spoofable (taking the
    // first let anyone mint a fresh rate-limit identity per request).
    const parts = String(req.headers["x-forwarded-for"] ?? "").split(",")
      .map((v) => v.trim()).filter(Boolean);
    const xff = (parts[parts.length - 1] ?? "").slice(0, 64);
    if (xff) return xff;
  }
  return req.socket.remoteAddress ?? "unknown";
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const method = req.method;
  try {
    if (method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { ...service.health(), adminTokenConfigured: !!ADMIN_TOKEN, publicDashboard: "redacted" });
    }
    if (method === "GET" && url.pathname === "/api/proof") {
      // DATA_DIR may be a fresh volume (hosting); fall back to the proof
      // bundled with the repo so the Proof view works on a hosted demo.
      // A corrupt/unreadable proof file degrades to available:false (trying
      // the next candidate first) — never a 500.
      const candidates = [path.join(DATA_DIR, "proof.json"), path.join(dir, "data", "proof.json")];
      let sawCorrupt = false;
      for (const proofFile of candidates) {
        if (!fs.existsSync(proofFile)) continue;
        try {
          const proof = JSON.parse(fs.readFileSync(proofFile, "utf8"));
          if (proof && typeof proof === "object" && !Array.isArray(proof)) {
            return sendJson(res, 200, { available: true, ...proof });
          }
          sawCorrupt = true;
        } catch { sawCorrupt = true; }
      }
      return sendJson(res, 200, {
        available: false,
        note: sawCorrupt
          ? "Proof file is corrupt/unreadable — re-run `npm run proof` to regenerate real testnet proof."
          : "Run `npm run proof` to generate real testnet proof.",
      });
    }
    if (method === "POST" && url.pathname === "/api/campaigns") {
      requireCreateAdmin(req);
      return sendJson(res, 201, await service.createCampaign({ ...(await readJsonBody(req)), ip: clientIp(req) }));
    }
    if (method === "GET" && url.pathname === "/api/campaigns") {
      return sendJson(res, 200, { ...service.listCampaigns({ redacted: !isAdmin(req) }), adminTokenConfigured: !!ADMIN_TOKEN });
    }
    // Exact segment counts: /api/campaigns/:id/share-card/extra is not a route.
    if (parts[0] === "api" && parts[1] === "campaigns" && parts[2]) {
      let id;
      try {
        id = decodeURIComponent(parts[2]);
      } catch {
        throw new ApiError(400, "malformed campaign id in URL");
      }
      if (method === "GET" && parts.length === 3) return sendJson(res, 200, { ...service.getCampaign(id, { redacted: !isAdmin(req) }), adminTokenConfigured: !!ADMIN_TOKEN });
      if (method === "GET" && parts.length === 4 && parts[3] === "share-card") return sendJson(res, 200, service.shareCard(id, { redacted: !isAdmin(req) }));
      if (method === "POST" && parts.length === 4 && parts[3] === "reclaim") {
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
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return sendJson(res, 405, { error: "method not allowed" });
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { error: "malformed URL" });
  }
  if (pathname.includes("\0")) return sendJson(res, 400, { error: "malformed URL" });
  if (pathname === "/") pathname = "/index.html";
  if (pathname === "/favicon.ico" || pathname === "/favicon.svg") {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2dd4bf"/><stop offset=".55" stop-color="#38bdf8"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs><rect x="3" y="3" width="58" height="58" rx="14" fill="#060a12" stroke="url(#g)" stroke-width="3"/><path d="M14 27a18 13 0 0 1 36 0c-4-3-8-3-12 0-4-3-8-3-12 0-4-3-8-3-12 0Z" fill="url(#g)"/><path d="M32 40c3.4 4 5 6.6 5 9a5 5 0 1 1-10 0c0-2.4 1.6-5 5-9Z" fill="#a78bfa"/></svg>`;
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": Buffer.byteLength(svg), "Cache-Control": "public, max-age=86400", ...SECURITY_HEADERS });
    return res.end(req.method === "HEAD" ? undefined : svg);
  }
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
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] ?? "application/octet-stream", "Content-Length": data.length, "Cache-Control": "no-store", ...SECURITY_HEADERS });
    res.end(req.method === "HEAD" ? undefined : data);
  });
}

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
function hostAllowed(req) {
  if (!isLocalHost) return true; // hosted: platform domain is not known here
  // Localhost mode: only answer to localhost Host headers, so a malicious
  // website can't DNS-rebind its way into the open local sender endpoints.
  const host = String(req.headers.host ?? "").trim().toLowerCase();
  const hostname = host.startsWith("[")
    ? host.slice(1, host.indexOf("]"))
    : host.split(":")[0];
  return LOCAL_HOSTNAMES.has(hostname);
}

const server = http.createServer((req, res) => {
  // A malformed request must never take the process down (one bad URL used to
  // crash the server via an uncaught URIError in decodeURIComponent).
  try {
    if (!hostAllowed(req)) return sendJson(res, 403, { error: "host not allowed" });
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
  if (!ADMIN_TOKEN) console.log(chain.autoSponsor && !isLocalHost
    ? "[claimdrop] ADMIN_TOKEN unset — campaign creation open within auto-demo caps; dashboard public-redacted, reclaim locked until ADMIN_TOKEN is set"
    : isLocalHost
      ? "[claimdrop] ADMIN_TOKEN unset — sender endpoints open (local demo only)"
      : "[claimdrop] ADMIN_TOKEN unset — dashboard public-redacted; create/reclaim disabled (401) on this non-local bind");
});
