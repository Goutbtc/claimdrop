// Stellar testnet operations for ClaimDrop. TESTNET ONLY — network passphrase is hardcoded
// to testnet so a mainnet secret can never accidentally move real funds through this code.
//
// Patterns reused from AnchorWatch testnet proof (2026-12-18):
// - Sponsored reserves sandwich: beginSponsoring / sponsored op(s) / endSponsoring(source=sponsored),
//   tx source = sponsor (pays fee), both sponsor + sponsored sign.
// - Fee-bump: recipient signs inner tx, sponsor is fee source; recipient XLM stays 0.
import * as StellarSdk from "@stellar/stellar-sdk";
import { deriveRecipientSeed } from "./crypto.mjs";

export const HORIZON_URL = process.env.HORIZON_URL || "https://horizon-testnet.stellar.org";
export const NETWORK = StellarSdk.Networks.TESTNET;
const BASE_FEE = "1000"; // stroops per op; headroom over the 100-stroop minimum, still trivial on testnet
export const BATCH_SIZE = 50; // claimable-balance ops per tx (protocol max is 100 ops/tx)

export function horizonServer(url = HORIZON_URL) {
  return new StellarSdk.Horizon.Server(url);
}
export function makeAsset(code, issuer) {
  return code === "XLM" ? StellarSdk.Asset.native() : new StellarSdk.Asset(code, issuer);
}
export function isNative(asset) {
  return asset.isNative();
}
export function deriveRecipientKeypair(code) {
  return StellarSdk.Keypair.fromRawEd25519Seed(deriveRecipientSeed(code));
}
export function isValidAccountId(id) {
  return typeof id === "string" && StellarSdk.StrKey.isValidEd25519PublicKey(id);
}
export function explorerTx(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export function horizonErrorDetail(e) {
  const extras = e?.response?.data?.extras;
  if (extras?.result_codes) return JSON.stringify(extras.result_codes);
  return e?.response?.data?.detail || e?.message || String(e);
}

async function loadAccountOrNull(server, id) {
  try {
    return await server.loadAccount(id);
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}

export async function friendbot(publicKey) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`friendbot failed ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j; // { hash, ledger, ... }
}

export async function accountSummary(server, id) {
  const a = await loadAccountOrNull(server, id);
  if (!a) return null;
  return {
    id,
    balances: a.balances.map((b) => ({
      asset: b.asset_type === "native" ? "XLM" : `${b.asset_code}:${b.asset_issuer}`,
      balance: b.balance,
      ...(b.sponsor ? { sponsor: b.sponsor } : {}),
    })),
    num_sponsoring: a.num_sponsoring,
    num_sponsored: a.num_sponsored,
    subentry_count: a.subentry_count,
  };
}

// Claimants for one recipient: recipient before expiry, sender at/after expiry (exact partition).
export function buildClaimants(recipientPub, senderPub, expiresAtSec) {
  const expiry = String(Math.floor(expiresAtSec));
  return [
    new StellarSdk.Claimant(recipientPub, StellarSdk.Claimant.predicateBeforeAbsoluteTime(expiry)),
    new StellarSdk.Claimant(senderPub, StellarSdk.Claimant.predicateNot(StellarSdk.Claimant.predicateBeforeAbsoluteTime(expiry))),
  ];
}

// Batch-create claimable balances. items: [{destination, amount}] (amount = decimal string).
// Returns [{balanceId, txHash, ledger}] aligned with items. Sequential batches keep sequence numbers sane.
export async function createClaimableBalances({ server, sponsorKp, asset, items, expiresAtSec, batchSize = BATCH_SIZE }) {
  const results = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    const sponsorAcct = await server.loadAccount(sponsorKp.publicKey());
    const builder = new StellarSdk.TransactionBuilder(sponsorAcct, { fee: BASE_FEE, networkPassphrase: NETWORK });
    for (const item of batch) {
      builder.addOperation(StellarSdk.Operation.createClaimableBalance({
        asset,
        amount: item.amount,
        claimants: buildClaimants(item.destination, sponsorKp.publicKey(), expiresAtSec),
      }));
    }
    const tx = builder.setTimeout(180).build();
    tx.sign(sponsorKp);
    const res = await server.submitTransaction(tx);
    const resultXdr = StellarSdk.xdr.TransactionResult.fromXdr(res.result_xdr, "base64");
    batch.forEach((_, i) => {
      results.push({
        balanceId: StellarSdk.getClaimableBalanceIdFromResult(resultXdr, i),
        txHash: res.hash,
        ledger: res.ledger,
      });
    });
  }
  return results;
}

// Claim in as few txs as the protocol allows: ONE tx when the recipient has no account yet —
// sponsored create (0 XLM) + sponsored trustline + claim. Sponsor is tx source (pays fee),
// recipient signs for the sponsored ops + claim. If account/trustline already exist, ops are skipped.
export async function claimSponsored({ server, sponsorKp, recipientKp, asset, balanceId }) {
  const recipientPub = recipientKp.publicKey();
  const existing = await loadAccountOrNull(server, recipientPub);
  const hasTrustline = !!existing && (isNative(asset) ||
    existing.balances.some((b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer));
  const needsSponsorship = !existing || !hasTrustline;

  const sponsorAcct = await server.loadAccount(sponsorKp.publicKey());
  const builder = new StellarSdk.TransactionBuilder(sponsorAcct, { fee: BASE_FEE, networkPassphrase: NETWORK });
  if (needsSponsorship) {
    builder.addOperation(StellarSdk.Operation.beginSponsoringFutureReserves({ sponsoredId: recipientPub }));
    if (!existing) {
      builder.addOperation(StellarSdk.Operation.createAccount({ destination: recipientPub, startingBalance: "0" }));
    }
    if (!hasTrustline && !isNative(asset)) {
      builder.addOperation(StellarSdk.Operation.changeTrust({ asset, source: recipientPub }));
    }
    builder.addOperation(StellarSdk.Operation.endSponsoringFutureReserves({ source: recipientPub }));
  }
  builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId, source: recipientPub }));
  const tx = builder.setTimeout(180).build();
  tx.sign(sponsorKp, recipientKp);
  const res = await server.submitTransaction(tx);
  return { txHash: res.hash, ledger: res.ledger, feeCharged: res.fee_charged, sponsoredSetup: needsSponsorship };
}

// Reclaim expired balances: sender claims as second claimant (predicate true at/after expiry).
// Batched into one tx per BATCH_SIZE. Returns [{balanceId, txHash, ledger}].
export async function reclaimBalances({ server, sponsorKp, balanceIds, batchSize = BATCH_SIZE }) {
  const results = [];
  for (let start = 0; start < balanceIds.length; start += batchSize) {
    const batch = balanceIds.slice(start, start + batchSize);
    const sponsorAcct = await server.loadAccount(sponsorKp.publicKey());
    const builder = new StellarSdk.TransactionBuilder(sponsorAcct, { fee: BASE_FEE, networkPassphrase: NETWORK });
    for (const balanceId of batch) {
      builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
    }
    const tx = builder.setTimeout(180).build();
    tx.sign(sponsorKp);
    const res = await server.submitTransaction(tx);
    for (const balanceId of batch) results.push({ balanceId, txHash: res.hash, ledger: res.ledger });
  }
  return results;
}

// Fee-bump payment: recipient (0 XLM) signs the inner payment, sponsor pays the fee.
export async function feeBumpPayment({ server, sponsorKp, recipientKp, destination, asset, amount }) {
  const recipientAcct = await server.loadAccount(recipientKp.publicKey());
  const inner = new StellarSdk.TransactionBuilder(recipientAcct, { fee: StellarSdk.BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(StellarSdk.Operation.payment({ destination, asset, amount }))
    .setTimeout(180)
    .build();
  inner.sign(recipientKp);
  const innerHash = Buffer.from(inner.hash()).toString("hex");
  const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(sponsorKp, BASE_FEE, inner, NETWORK);
  bump.sign(sponsorKp);
  const res = await server.submitTransaction(bump);
  return { txHash: res.hash, innerTxHash: innerHash, ledger: res.ledger, feeCharged: res.fee_charged };
}

export async function claimableBalanceExists(server, balanceId) {
  try {
    await server.claimableBalances().claimableBalance(balanceId).call();
    return true;
  } catch (e) {
    if (e?.response?.status === 404) return false;
    throw e;
  }
}
