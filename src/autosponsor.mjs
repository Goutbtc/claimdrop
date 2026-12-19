// Opt-in auto-sponsor for hosted demos (CLAIMDROP_AUTO_SPONSOR=1).
//
// Why: a hosted live demo needs a testnet sponsor secret, but a secret must
// never travel through chat/browser/hosting UIs. Instead the server generates
// its own TESTNET-ONLY sponsor keypair on first boot, Friendbot-funds it, and
// persists the secret ONLY inside the data dir (a mounted volume in hosting,
// gitignored locally, file mode 0600). Restarts reuse it, so the CDROP issuer
// stays stable across deploys as long as the volume survives.
//
// The secret is never logged and never leaves this file + the chain adapter.
import fs from "node:fs";
import path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { friendbot, horizonServer } from "./stellar.mjs";

export const AUTO_SPONSOR_FILE = "sponsor-auto.json";

// Demo caps enforced in auto mode (see service.mjs): small enough that open
// campaign creation cannot drain the Friendbot-funded sponsor, large enough
// for a judge to run a real multi-recipient campaign.
export const AUTO_CAPS = {
  maxRecipients: 20,
  maxAmountPerRecipient: "100", // asset units
  maxTotal: "500",
  maxExpiryDays: 30,
  campaignsPerIpPerHour: 10,
  campaignsGlobalPerDay: 60,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Below this native balance an existing auto sponsor is topped up via
// Friendbot on boot: an account can exist yet be drained (sponsored reserves
// + fees), and existence alone used to count as "funded".
export const AUTO_SPONSOR_MIN_BALANCE_XLM = 50;

// Create-only write: link() fails if the file already exists, so two
// instances racing on first boot cannot overwrite each other's sponsor —
// the loser re-reads the winner's file. Returns false if file already existed.
function writeSecretFile(file, record) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(record, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    fs.unlinkSync(tmp);
    if (e.code === "EEXIST") return false;
    throw e;
  }
  fs.unlinkSync(tmp);
  try { fs.chmodSync(file, 0o600); } catch { /* volume may not support chmod */ }
  return true;
}

function readSecretFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const kp = StellarSdk.Keypair.fromSecret(parsed.secret); // throws if malformed
  if (parsed.publicKey !== kp.publicKey()) throw new Error("publicKey does not match secret");
  return { secret: parsed.secret, publicKey: kp.publicKey(), createdAt: parsed.createdAt ?? null };
}

// Resolve (or create) the auto sponsor. Returns
// { secret, publicKey, created, funded } — funded=false means Friendbot could
// not be reached/fund yet; the server still starts and campaign creation will
// fail honestly until a restart retries funding. Never throws for Friendbot
// problems; throws only for unwritable data dir.
export async function resolveAutoSponsor({
  dataDir,
  horizonUrl,
  friendbotFn = friendbot,
  accountExistsFn = null,
  accountBalanceFn = null, // async (pub) -> native XLM balance number | null (unknown)
  minBalanceXlm = AUTO_SPONSOR_MIN_BALANCE_XLM,
  log = console.log,
  warn = console.error,
  retryDelayMs = 2000,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, AUTO_SPONSOR_FILE);
  let record = null;
  let created = false;

  if (fs.existsSync(file)) {
    try {
      record = readSecretFile(file);
      try { fs.chmodSync(file, 0o600); } catch { /* volume may not support chmod */ }
    } catch (e) {
      // Secret is unreadable => the old issuer is lost either way. Keep the
      // corrupt file for forensics and generate a fresh sponsor so the demo
      // recovers instead of crash-looping. Old pending claims (old issuer)
      // will no longer claim — logged loudly.
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, backup);
      warn(`[claimdrop] auto-sponsor file corrupt (${e.message}); moved to ${backup}, generating a fresh testnet sponsor — campaigns from the old issuer can no longer be claimed`);
    }
  }
  if (!record) {
    const kp = StellarSdk.Keypair.random();
    record = { secret: kp.secret(), publicKey: kp.publicKey(), createdAt: new Date().toISOString() };
    // Persist BEFORE funding: a crash after Friendbot must not orphan the
    // funded account or regenerate a new issuer on next boot.
    const wrote = writeSecretFile(file, { ...record, network: "testnet", note: "Auto-generated TESTNET demo sponsor. Never use on mainnet; never commit." });
    if (!wrote) {
      record = readSecretFile(file); // another instance won the first-boot race
      log(`[claimdrop] auto-sponsor reused from data dir: ${record.publicKey}`);
    } else {
      created = true;
      log(`[claimdrop] auto-sponsor generated (testnet only): ${record.publicKey} — secret stored in data dir only`);
    }
  } else {
    log(`[claimdrop] auto-sponsor reused from data dir: ${record.publicKey}`);
  }

  // Default account lookup loads the account once and answers both
  // existence and native balance from it.
  let loadedAccount; // undefined = not loaded, null = 404
  const loadAccount = async (pub) => {
    if (loadedAccount !== undefined) return loadedAccount;
    try {
      loadedAccount = await horizonServer(horizonUrl).loadAccount(pub);
    } catch (e) {
      if (e?.response?.status === 404) loadedAccount = null;
      else throw e;
    }
    return loadedAccount;
  };
  const exists = accountExistsFn ?? (async (pub) => (await loadAccount(pub)) !== null);
  // If existence was injected (tests) but balance was not, balance is
  // unknown — never fall through to a live Horizon call behind the caller's back.
  const balanceOf = accountBalanceFn ?? (accountExistsFn ? async () => null : async (pub) => {
    const account = await loadAccount(pub);
    const native = account?.balances?.find((b) => b.asset_type === "native");
    const balance = native ? Number(native.balance) : null;
    return Number.isFinite(balance) ? balance : null;
  });

  let funded = false;
  let refilled = false;
  try {
    let needsFunding = !(await exists(record.publicKey));
    if (!needsFunding) {
      // Exists but possibly drained: check the native balance and refill
      // before it starts failing campaign creation mid-demo.
      let balance = null;
      try { balance = await balanceOf(record.publicKey); } catch { /* unknown: don't block boot */ }
      if (balance !== null && balance < minBalanceXlm) {
        log(`[claimdrop] auto-sponsor balance low (${balance} XLM < ${minBalanceXlm}); requesting Friendbot refill`);
        needsFunding = true;
        refilled = true;
      } else {
        funded = true;
      }
    }
    if (needsFunding) {
      // Fresh account, testnet reset, or drained: Friendbot-fund with retries.
      let lastErr;
      for (let attempt = 1; attempt <= 3 && !funded; attempt++) {
        try {
          await friendbotFn(record.publicKey);
          funded = true;
          log(`[claimdrop] auto-sponsor Friendbot-${refilled ? "refilled" : "funded"}: ${record.publicKey}`);
        } catch (e) {
          lastErr = e;
          if (attempt < 3) await sleep(attempt * retryDelayMs);
        }
      }
      if (!funded) warn(`[claimdrop] auto-sponsor Friendbot funding failed (${lastErr?.message}); server starting anyway — campaign creation will fail until funding succeeds on a later restart`);
    }
  } catch (e) {
    warn(`[claimdrop] could not verify auto-sponsor funding (${e.message}); server starting anyway`);
  }
  return { secret: record.secret, publicKey: record.publicKey, created, funded, refilled };
}
