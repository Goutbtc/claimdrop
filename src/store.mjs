// File-backed campaign store. Atomic writes (tmp + rename). Hashed claim secrets only:
// save() refuses to persist anything that looks like a raw claim code/secret field.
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

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "campaigns.json");
    this.data = { campaigns: [] };
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (!Array.isArray(parsed.campaigns)) throw new Error("campaigns is not an array");
        this.data = parsed;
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
