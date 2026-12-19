// Campaign/recipient state + claimable-balance predicate logic (pure, testable).
//
// Expiry design (what the protocol supports, no clawback needed):
// - Recipient claimant predicate: beforeAbsoluteTime(expiry)  -> can claim while ledger time < expiry
// - Sender claimant predicate:    NOT beforeAbsoluteTime(expiry) -> can reclaim when ledger time >= expiry
// The two predicates partition time exactly: no overlap (both claimable) and no gap (neither).
import { stroopsToAmount } from "./csv.mjs";

export function recipientPredicate(expiresAtSec) {
  return { type: "beforeAbsoluteTime", time: String(Math.floor(expiresAtSec)) };
}
export function senderPredicate(expiresAtSec) {
  return { type: "not", inner: recipientPredicate(expiresAtSec) };
}
export function evaluatePredicate(pred, ledgerTimeSec) {
  switch (pred.type) {
    case "unconditional": return true;
    case "beforeAbsoluteTime": return ledgerTimeSec < Number(pred.time);
    case "not": return !evaluatePredicate(pred.inner, ledgerTimeSec);
    case "and": return pred.inner.every((p) => evaluatePredicate(p, ledgerTimeSec));
    case "or": return pred.inner.some((p) => evaluatePredicate(p, ledgerTimeSec));
    default: throw new Error(`unknown predicate type: ${pred.type}`);
  }
}

// Stored status changes only on claim/reclaim; "expired" is computed from the clock.
export function effectiveStatus(recipient, expiresAtMs, nowMs) {
  if (recipient.status === "pending" && nowMs >= expiresAtMs) return "expired";
  return recipient.status;
}

const TRANSITIONS = {
  pending: ["claimed", "reclaimed"],
  claimed: [],
  reclaimed: [],
};
export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

export function summarizeCampaign(campaign, nowMs) {
  const expiresAtMs = Date.parse(campaign.expiresAt);
  const counts = { total: 0, claimed: 0, pending: 0, expired: 0, reclaimed: 0 };
  let totalStroops = 0n, claimedStroops = 0n;
  for (const r of campaign.recipients) {
    const s = effectiveStatus(r, expiresAtMs, nowMs);
    counts.total++;
    if (s in counts) counts[s]++;
    totalStroops += BigInt(r.stroops);
    if (s === "claimed") claimedStroops += BigInt(r.stroops);
  }
  return {
    id: campaign.id,
    title: campaign.title,
    mode: campaign.mode,
    network: "testnet",
    asset: campaign.asset,
    createdAt: campaign.createdAt,
    expiresAt: campaign.expiresAt,
    ...(campaign.partial ? { partial: true } : {}),
    ...counts,
    totalAmount: stroopsToAmount(totalStroops),
    claimedAmount: stroopsToAmount(claimedStroops),
  };
}
