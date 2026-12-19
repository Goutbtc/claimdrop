// File-backed campaign store. Atomic writes (tmp + rename). Hashed claim secrets only:
// save() refuses to persist anything that looks like a raw claim code/secret field.
//
// On load every campaign is schema-validated and rebuilt from known fields
// only. A campaign that fails validation (hand-edited file, partial write,
// schema drift) is quarantined to campaigns.quarantine-<ts>.json instead of
// crashing list/claim paths later (e.g. BigInt(r.stroops) on garbage) or
// taking every good campaign down with it.
import fs from "node:fs";
import path from "node:path";

const FORBIDDEN_KEYS = new Set(["claimCode", "secret", "recipientSecret", "sponsorSecret"]);
// Value shapes that must never be at rest: a raw claim code or a Stellar secret seed.
const SECRET_VALUE = /^(cd_[A-Za-z0-9_-]{32}|S[A-Z2-7]{55})$/;
function assertNoRawSecrets(value, trail = "") {
  if (typeof value === "string" && SECRET_VALUE.test(value)) {
    throw new Error(`refusing to persist raw secret value at ${trail}`);
  }
  if (Array.isArray(value)) return value.forEach((v, i) => assertNoRawSecrets(v, `${trail}[${i}]`));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error(`refusing to persist raw secret field "${k}" at ${trail}`);
      // Sender-supplied labels are not secrets we generated; a recipient whose
      // name happens to look like a secret string must not make save() throw
      // after on-chain balances were already created.
      if (k === "name" || k === "contact" || k === "title") continue;
      assertNoRawSecrets(v, `${trail}.${k}`);
    }
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v, max) => typeof v === "string" && v.length <= max;
const isNullableStr = (v, max) => v === null || v === undefined || isStr(v, max);
const AMOUNT_RE = /^\d{1,15}(\.\d{1,7})?$/;
const STROOPS_RE = /^\d{1,20}$/;
const STATUSES = new Set(["pending", "claimed", "reclaimed"]);

// Returns { campaign } rebuilt from known fields, or { reason } if invalid.
function validateCampaign(raw) {
  if (!isPlainObject(raw)) return { reason: "campaign is not an object" };
  if (!isStr(raw.id, 64) || !raw.id) return { reason: "id missing/too long" };
  if (!isStr(raw.title, 500)) return { reason: "title is not a string" };
  if (!isStr(raw.mode, 32) || !raw.mode) return { reason: "mode missing" };
  if (!isPlainObject(raw.asset) || !isStr(raw.asset.code, 12) || !raw.asset.code
      || !isNullableStr(raw.asset.issuer, 64)) return { reason: "asset malformed" };
  if (!isStr(raw.createdAt, 40) || !Number.isFinite(Date.parse(raw.createdAt))) return { reason: "createdAt unparseable" };
  if (!isStr(raw.expiresAt, 40) || !Number.isFinite(Date.parse(raw.expiresAt))) return { reason: "expiresAt unparseable" };
  if (!Array.isArray(raw.recipients) || raw.recipients.length > 5000) return { reason: "recipients is not an array" };

  const recipientIds = new Set();
  const recipients = [];
  for (const r of raw.recipients) {
    if (!isPlainObject(r)) return { reason: "recipient is not an object" };
    if (!isStr(r.id, 64) || !r.id) return { reason: "recipient id missing/too long" };
    if (recipientIds.has(r.id)) return { reason: `duplicate recipient id ${r.id}` };
    recipientIds.add(r.id);
    if (!isStr(r.name, 500) || !isStr(r.contact, 500)) return { reason: "recipient name/contact not strings" };
    if (!isStr(r.amount, 32) || !AMOUNT_RE.test(r.amount)) return { reason: "recipient amount malformed" };
    if (!isStr(r.stroops, 20) || !STROOPS_RE.test(r.stroops)) return { reason: "recipient stroops malformed" };
    if (!isStr(r.account, 64) || !r.account) return { reason: "recipient account missing" };
    if (!isStr(r.balanceId, 128) || !r.balanceId) return { reason: "recipient balanceId missing" };
    if (!isStr(r.codeHash, 64) || !/^[0-9a-f]{64}$/.test(r.codeHash)) return { reason: "recipient codeHash malformed" };
    if (!STATUSES.has(r.status)) return { reason: `recipient status "${String(r.status).slice(0, 32)}" unknown` };
    for (const f of ["createTx", "claimTx", "claimedAt", "reclaimTx", "reclaimedAt"]) {
      if (!isNullableStr(r[f], 128)) return { reason: `recipient ${f} malformed` };
    }
    if (!Array.isArray(r.payments) || r.payments.length > 10000) return { reason: "recipient payments is not an array" };
    const payments = [];
    for (const p of r.payments) {
      if (!isPlainObject(p) || !isStr(p.destination, 64)
          || !isStr(p.amount, 32) || !AMOUNT_RE.test(p.amount)
          || !isStr(p.stroops, 20) || !STROOPS_RE.test(p.stroops)
          || !isNullableStr(p.txHash, 128) || !isStr(p.at, 40)) {
        return { reason: "payment entry malformed" };
      }
      // status: "confirmed" (default, incl. legacy rows) or "unknown" for an
      // ambiguous pay that may have landed — counted against the balance so
      // it can never be double-spent by a blind retry.
      if (p.status !== undefined && p.status !== "confirmed" && p.status !== "unknown") {
        return { reason: "payment status malformed" };
      }
      payments.push({ destination: p.destination, amount: p.amount, stroops: p.stroops, txHash: p.txHash ?? null, at: p.at, status: p.status ?? "confirmed" });
    }
    recipients.push({
      id: r.id, name: r.name, contact: r.contact, amount: r.amount, stroops: r.stroops,
      account: r.account, balanceId: r.balanceId, createTx: r.createTx ?? null,
      codeHash: r.codeHash, status: r.status,
      claimTx: r.claimTx ?? null, claimedAt: r.claimedAt ?? null,
      reclaimTx: r.reclaimTx ?? null, reclaimedAt: r.reclaimedAt ?? null,
      payments,
    });
  }
  if (raw.partial !== undefined && typeof raw.partial !== "boolean") return { reason: "partial flag malformed" };
  return {
    campaign: {
      id: raw.id, title: raw.title, mode: raw.mode,
      ...(raw.partial ? { partial: true } : {}),
      asset: { code: raw.asset.code, issuer: raw.asset.issuer ?? null },
      createdAt: raw.createdAt, expiresAt: raw.expiresAt, recipients,
    },
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "campaigns.json");
    this.data = { campaigns: [] };
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (!isPlainObject(parsed) || !Array.isArray(parsed.campaigns)) throw new Error("campaigns is not an array");
        const seen = new Set();
        const good = [];
        const bad = [];
        for (const raw of parsed.campaigns) {
          const { campaign, reason } = validateCampaign(raw);
          if (!campaign) { bad.push({ reason, campaign: raw }); continue; }
          if (seen.has(campaign.id)) { bad.push({ reason: `duplicate campaign id ${campaign.id}`, campaign: raw }); continue; }
          seen.add(campaign.id);
          good.push(campaign);
        }
        this.data = { campaigns: good };
        if (bad.length) {
          const quarantine = path.join(dataDir, `campaigns.quarantine-${Date.now()}.json`);
          try {
            fs.writeFileSync(quarantine, JSON.stringify(bad, null, 2), { mode: 0o600 });
            console.error(`[claimdrop] ${bad.length} stored campaign(s) failed schema validation; quarantined to ${quarantine} (${bad.map((b) => b.reason).join("; ")})`);
          } catch (e) {
            console.error(`[claimdrop] ${bad.length} stored campaign(s) failed schema validation and quarantine write failed (${e.message}); dropping them (${bad.map((b) => b.reason).join("; ")})`);
          }
        }
      } catch (e) {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        fs.renameSync(this.file, backup);
        console.error(`[claimdrop] store file corrupt (${e.message}); moved to ${backup}, starting empty`);
      }
    }
  }
  save() {
    assertNoRawSecrets(this.data);
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(this.data, null, 2));
      fs.fsyncSync(fd); // rename alone does not guarantee the bytes hit disk
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    try {
      const dfd = fs.openSync(this.dataDir, "r");
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* directory fsync unsupported on some platforms */ }
  }
  addCampaign(campaign) {
    this.data.campaigns.push(campaign);
    this.save();
    return campaign;
  }
  getCampaign(id) {
    return this.data.campaigns.find((c) => c.id === id) ?? null;
  }
  listCampaigns() {
    return [...this.data.campaigns].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
