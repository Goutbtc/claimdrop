// ClaimDrop REAL testnet proof — Stellar testnet only, no real funds, no mainnet.
// Friendbot sponsor (also CDROP issuer) -> batch claimable balances -> sponsored
// create+trustline+claim for a 0-XLM recipient (one tx) -> fee-bump payment ->
// short-expiry balance reclaimed by sender after expiry (second-claimant predicate).
//
// Secrets: sponsor key generated into a file OUTSIDE the entry folder
// (default ../../claimdrop-planning/.keys.local.json, chmod 600, gitignored there),
// never printed. Claim codes are generated in-memory and never saved.
// Public output only: data/proof.json (served at GET /api/proof) + PROOF.md.
import * as StellarSdk from "@stellar/stellar-sdk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecipientsCsv } from "../src/csv.mjs";
import { generateClaimCode } from "../src/crypto.mjs";
import {
  horizonServer, makeAsset, deriveRecipientKeypair, friendbot, accountSummary,
  createClaimableBalances, claimSponsored, reclaimBalances, feeBumpPayment,
  claimableBalanceExists, explorerTx, horizonErrorDetail, HORIZON_URL,
} from "../src/stellar.mjs";

const entryDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEYS_FILE = process.env.CLAIMDROP_KEYS || path.join(entryDir, "..", "claimdrop-planning", ".keys.local.json");
const PROOF_JSON = path.join(entryDir, "data", "proof.json");
const PROOF_MD = process.env.CLAIMDROP_PROOF_MD || path.join(entryDir, "..", "claimdrop-planning", "PROOF.md");
const ASSET_CODE = "CDROP";
const force = process.argv.includes("--force");

if (fs.existsSync(PROOF_JSON) && fs.existsSync(KEYS_FILE) && !force) {
  console.log("proof already exists (data/proof.json). Re-run with --force for a fresh sponsor + fresh proof.");
  process.exit(0);
}

function loadOrCreateSponsor() {
  if (!force && fs.existsSync(KEYS_FILE)) {
    return StellarSdk.Keypair.fromSecret(JSON.parse(fs.readFileSync(KEYS_FILE, "utf8")).sponsor);
  }
  const kp = StellarSdk.Keypair.random();
  fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
  fs.writeFileSync(KEYS_FILE, JSON.stringify({ sponsor: kp.secret() }, null, 2), { mode: 0o600 });
  fs.chmodSync(KEYS_FILE, 0o600);
  return kp;
}

const server = horizonServer();
const sponsorKp = loadOrCreateSponsor();
const sponsorPub = sponsorKp.publicKey();
const asset = makeAsset(ASSET_CODE, sponsorPub);
const txs = [];
function record(step, hash, ledger, extra = {}) {
  txs.push({ step, hash, ledger: ledger ?? null, explorer: explorerTx(hash), horizon: `${HORIZON_URL}/transactions/${hash}`, ...extra });
  console.log(step, hash);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. Friendbot-fund the sponsor/issuer.
  let sponsorAcct = await accountSummary(server, sponsorPub);
  if (!sponsorAcct) {
    const fb = await friendbot(sponsorPub);
    record("friendbot_sponsor", fb.hash, fb.ledger);
    sponsorAcct = await accountSummary(server, sponsorPub);
  } else console.log("sponsor already funded, skip friendbot");
  console.log("sponsor", sponsorPub);

  // 2. CSV -> recipients (Ada claims, Grace stays pending, Ngozi expires + reclaimed).
  const { recipients, errors } = parseRecipientsCsv(
    "name,contact,amount\nAda,ada@example.com,25\nGrace,grace@example.com,10\nNgozi,ngozi@example.com,7\n");
  if (errors.length) throw new Error(`sample CSV invalid: ${JSON.stringify(errors)}`);
  const people = recipients.map((r) => {
    const code = generateClaimCode(); // in-memory only, never saved/printed
    const kp = deriveRecipientKeypair(code);
    return { ...r, kp, account: kp.publicKey() };
  });
  const [ada, grace, ngozi] = people;

  // 3. Batch-create claimable balances for Ada+Grace in ONE tx (2 ops), long expiry.
  const longExpirySec = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const batch = await createClaimableBalances({
    server, sponsorKp, asset,
    items: [ada, grace].map((p) => ({ destination: p.account, amount: p.amount })),
    expiresAtSec: longExpirySec,
  });
  record("batch_create_claimable_balances_ada_grace", batch[0].txHash, batch[0].ledger,
    { ops: 2, balanceIds: batch.map((b) => b.balanceId) });
  ada.balanceId = batch[0].balanceId;
  grace.balanceId = batch[1].balanceId;

  // 4. Ngozi: short expiry (45s) so reclaim can be proven in this run.
  const shortExpirySec = Math.floor(Date.now() / 1000) + 45;
  const [ngoziCreated] = await createClaimableBalances({
    server, sponsorKp, asset,
    items: [{ destination: ngozi.account, amount: ngozi.amount }],
    expiresAtSec: shortExpirySec,
  });
  record("create_claimable_balance_ngozi_short_expiry", ngoziCreated.txHash, ngoziCreated.ledger,
    { balanceIds: [ngoziCreated.balanceId], expiresAt: new Date(shortExpirySec * 1000).toISOString() });
  ngozi.balanceId = ngoziCreated.balanceId;

  // Recipient accounts must not exist yet (zero setup, zero XLM).
  const adaBefore = await accountSummary(server, ada.account);
  if (adaBefore) throw new Error("Ada account already exists before claim — expected no account");

  // 5. Ada claims: sponsored create (0 XLM) + sponsored trustline + claim in ONE tx.
  const claim = await claimSponsored({ server, sponsorKp, recipientKp: ada.kp, asset, balanceId: ada.balanceId });
  record("sponsored_create_trustline_claim_ada", claim.txHash, claim.ledger, { feeCharged: claim.feeCharged });
  const adaAfterClaim = await accountSummary(server, ada.account);
  console.log("ada after claim", JSON.stringify(adaAfterClaim));

  // 6. Ada pays 1 CDROP back to sponsor via fee-bump (Ada XLM stays 0).
  const pay = await feeBumpPayment({ server, sponsorKp, recipientKp: ada.kp, destination: sponsorPub, asset, amount: "1" });
  record("fee_bump_payment_ada_to_sponsor_1_cdrop", pay.txHash, pay.ledger,
    { innerTxHash: pay.innerTxHash, feeCharged: pay.feeCharged });
  const adaAfterPay = await accountSummary(server, ada.account);
  console.log("ada after pay", JSON.stringify(adaAfterPay));

  // 7. Wait for Ngozi expiry, then sender reclaims as second claimant.
  const waitMs = shortExpirySec * 1000 + 10_000 - Date.now();
  if (waitMs > 0) { console.log(`waiting ${Math.ceil(waitMs / 1000)}s for short expiry...`); await sleep(waitMs); }
  const [reclaimed] = await reclaimBalances({ server, sponsorKp, balanceIds: [ngozi.balanceId] });
  record("expiry_reclaim_ngozi_by_sender", reclaimed.txHash, reclaimed.ledger, { balanceIds: [ngozi.balanceId] });
  const ngoziBalanceGone = !(await claimableBalanceExists(server, ngozi.balanceId));
  const graceBalanceStillThere = await claimableBalanceExists(server, grace.balanceId);
  const sponsorAfter = await accountSummary(server, sponsorPub);
  console.log("sponsor after", JSON.stringify(sponsorAfter));

  // 8. Re-verify every recorded tx on Horizon.
  for (const t of txs) {
    const r = await fetch(t.horizon);
    const j = await r.json();
    t.verifiedSuccessful = r.ok && j.successful === true;
    if (!t.verifiedSuccessful) throw new Error(`tx ${t.step} ${t.hash} not successful on Horizon`);
  }

  const xlmOf = (summary) => summary?.balances.find((b) => b.asset === "XLM")?.balance ?? null;
  const cdropOf = (summary) => summary?.balances.find((b) => b.asset.startsWith(`${ASSET_CODE}:`))?.balance ?? null;
  const checks = {
    recipientAccountDidNotExistBeforeClaim: adaBefore === null,
    recipientXlmAfterClaim: xlmOf(adaAfterClaim),
    recipientCdropAfterClaim: cdropOf(adaAfterClaim),
    recipientTrustlineSponsoredBySponsor: adaAfterClaim.balances.some((b) => b.asset.startsWith(`${ASSET_CODE}:`) && b.sponsor === sponsorPub),
    recipientNumSponsored: adaAfterClaim.num_sponsored,
    recipientXlmAfterFeeBumpPay: xlmOf(adaAfterPay),
    recipientCdropAfterFeeBumpPay: cdropOf(adaAfterPay),
    expiredBalanceReclaimedAndGone: ngoziBalanceGone,
    pendingBalanceStillClaimable: graceBalanceStillThere,
    allTxsVerifiedSuccessfulOnHorizon: txs.every((t) => t.verifiedSuccessful),
  };
  const ok =
    checks.recipientAccountDidNotExistBeforeClaim &&
    checks.recipientXlmAfterClaim === "0.0000000" &&
    checks.recipientCdropAfterClaim === "25.0000000" &&
    checks.recipientTrustlineSponsoredBySponsor &&
    checks.recipientXlmAfterFeeBumpPay === "0.0000000" &&
    checks.recipientCdropAfterFeeBumpPay === "24.0000000" &&
    checks.expiredBalanceReclaimedAndGone &&
    checks.pendingBalanceStillClaimable &&
    checks.allTxsVerifiedSuccessfulOnHorizon;
  if (!ok) throw new Error(`proof checks failed: ${JSON.stringify(checks)}`);

  const proof = {
    available: true,
    network: "testnet",
    generatedAt: new Date().toISOString(),
    horizon: HORIZON_URL,
    asset: { code: ASSET_CODE, issuer: sponsorPub },
    accounts: {
      sponsorIssuer: sponsorPub,
      adaClaimed: ada.account,
      gracePending: grace.account,
      ngoziExpiredReclaimed: ngozi.account,
    },
    balances: { ada: ada.balanceId, grace: grace.balanceId, ngozi: ngozi.balanceId },
    txs,
    checks,
    notes: [
      "Stellar testnet only. CDROP is a valueless test asset issued by the sponsor account.",
      "Ada had no account before claiming; one sponsored tx created her account (0 XLM), sponsored her CDROP trustline, and claimed 25 CDROP.",
      "Ada then paid 1 CDROP via fee-bump; her XLM balance stayed 0.0000000.",
      "Ngozi's balance had a 45-second expiry; after expiry the sender reclaimed it as second claimant (predicate not-before-expiry). No clawback involved.",
      "Grace's balance remains pending and claimable until its 30-day expiry.",
      "Claim links are bearer credentials: anyone with a full link can claim. Server stores only SHA-256 of each code.",
    ],
  };
  fs.mkdirSync(path.dirname(PROOF_JSON), { recursive: true });
  fs.writeFileSync(PROOF_JSON, JSON.stringify(proof, null, 2));

  const md = `# ClaimDrop — Testnet Proof (Stellar Hacks: Full Orbit)

Run live ${proof.generatedAt} on **Stellar testnet only. No mainnet, no real funds.**
Stack: Node ${process.version}, \`@stellar/stellar-sdk\` 17.5.0, Horizon \`${HORIZON_URL}\`.
Sponsor key lives outside the entry folder (\`claimdrop-planning/.keys.local.json\`, chmod 600),
never printed/committed. Claim codes were generated in-memory and never saved.
Every hash below was re-verified via Horizon \`GET /transactions/<hash>\` (\`successful=true\` for all).
Machine-readable copy: \`claimdrop-entry/data/proof.json\`, served at \`GET /api/proof\`.
Reproduce: \`cd ~/workspace/claimdrop-entry && npm run proof -- --force\` (fresh sponsor + fresh proof).

## Headline
Ada had **no Stellar account at all** before claiming. One sponsored transaction created her
account with **0.0000000 XLM**, sponsored her CDROP trustline, and claimed **25 CDROP** from a
claimable balance. She then paid 1 CDROP back via fee-bump — XLM still **0.0000000**.
Ngozi's unclaimed balance (45-second expiry) was reclaimed by the sender after expiry.
Grace's balance is still pending/claimable (30-day expiry).

## Accounts
| Role | Address |
|---|---|
| sponsor + CDROP issuer | \`${sponsorPub}\` |
| Ada (claimed) | \`${ada.account}\` |
| Grace (pending) | \`${grace.account}\` |
| Ngozi (expired, reclaimed) | \`${ngozi.account}\` |

Asset: \`CDROP\` issuer \`${sponsorPub}\` (valueless test asset).
Claimable balance IDs: Ada \`${ada.balanceId}\` · Grace \`${grace.balanceId}\` · Ngozi \`${ngozi.balanceId}\`.

## Transactions (all successful on testnet)
| Step | Ledger | Tx hash |
|---|---|---|
${txs.map((t) => `| ${t.step} | ${t.ledger ?? "—"} | [\`${t.hash}\`](${t.explorer}) |`).join("\n")}

## Checks (verified from Horizon account state)
\`\`\`json
${JSON.stringify(checks, null, 2)}
\`\`\`

## How expiry/reclaim works (honest protocol note)
Each claimable balance has two claimants: the recipient with predicate
\`beforeAbsoluteTime(expiry)\`, and the sender with predicate \`NOT beforeAbsoluteTime(expiry)\`.
They partition time exactly — recipient can claim before expiry, sender can reclaim at/after
expiry, never both, never neither. No clawback flag or issuer trustline trick is needed;
reclaiming to the issuer burns the test asset back.

## Honest limits
- Testnet only; CDROP is valueless. Mainnet would need a real asset/anchor, real XLM for
  sponsor reserves+fees, and abuse controls.
- Claim links are **bearer credentials**: anyone with the full link can claim and spend.
  Mitigations in core: 192-bit codes, SHA-256 at rest, code in URL fragment, rate limiting,
  short expiries. A production version should add a second factor (e.g. phone OTP) for payroll.
- Sponsorship is a reserve liability on the sponsor (~0.5 XLM locked per sponsored entry),
  not an XLM transfer; sponsor balance above minimum must be monitored.
`;
  fs.mkdirSync(path.dirname(PROOF_MD), { recursive: true });
  fs.writeFileSync(PROOF_MD, md);
  console.log("PROOF OK", JSON.stringify(checks));
  console.log("wrote", PROOF_JSON, "and", PROOF_MD);
} catch (e) {
  console.error("PROOF FAILED", horizonErrorDetail(e));
  process.exit(1);
}
