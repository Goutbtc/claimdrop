import { test } from "node:test";
import assert from "node:assert/strict";
import { generateClaimCode, hashClaimCode, verifyClaimCode, deriveRecipientSeed } from "../src/crypto.mjs";
import { recipientPredicate, senderPredicate, evaluatePredicate, effectiveStatus, canTransition, summarizeCampaign } from "../src/state.mjs";
import { deriveRecipientKeypair } from "../src/stellar.mjs";

test("claim codes are unique, high-entropy shaped, and verify only against their hash", () => {
  const a = generateClaimCode(), b = generateClaimCode();
  assert.notEqual(a, b);
  assert.match(a, /^cd_[A-Za-z0-9_-]{32}$/);
  assert.equal(verifyClaimCode(a, hashClaimCode(a)), true);
  assert.equal(verifyClaimCode(b, hashClaimCode(a)), false);
  assert.equal(verifyClaimCode("", hashClaimCode(a)), false);
  assert.equal(verifyClaimCode(a, "deadbeef"), false);
});

test("stored hash is not the code and cannot be used as the code", () => {
  const code = generateClaimCode();
  const hash = hashClaimCode(code);
  assert.notEqual(hash, code);
  assert.equal(verifyClaimCode(hash, hash), false);
});

test("recipient keypair derivation is deterministic per code, distinct across codes", () => {
  const code = generateClaimCode();
  assert.equal(deriveRecipientSeed(code).length, 32);
  assert.equal(deriveRecipientKeypair(code).publicKey(), deriveRecipientKeypair(code).publicKey());
  assert.notEqual(deriveRecipientKeypair(code).publicKey(), deriveRecipientKeypair(generateClaimCode()).publicKey());
  assert.match(deriveRecipientKeypair(code).publicKey(), /^G[A-Z2-7]{55}$/);
});

test("predicates partition time exactly at expiry (no overlap, no gap)", () => {
  const expiry = 1_800_000_000;
  const recip = recipientPredicate(expiry), sender = senderPredicate(expiry);
  for (const t of [expiry - 100, expiry - 1, expiry, expiry + 1, expiry + 100]) {
    const r = evaluatePredicate(recip, t), s = evaluatePredicate(sender, t);
    assert.notEqual(r, s, `t=${t}: exactly one claimant must be eligible`);
  }
  assert.equal(evaluatePredicate(recip, expiry - 1), true);
  assert.equal(evaluatePredicate(recip, expiry), false);
  assert.equal(evaluatePredicate(sender, expiry), true);
});

test("effective status: pending becomes expired at expiry, terminal states stick", () => {
  const expiryMs = 1_800_000_000_000;
  assert.equal(effectiveStatus({ status: "pending" }, expiryMs, expiryMs - 1), "pending");
  assert.equal(effectiveStatus({ status: "pending" }, expiryMs, expiryMs), "expired");
  assert.equal(effectiveStatus({ status: "claimed" }, expiryMs, expiryMs + 1), "claimed");
  assert.equal(effectiveStatus({ status: "reclaimed" }, expiryMs, expiryMs + 1), "reclaimed");
});

test("state transitions only allow pending -> claimed/reclaimed", () => {
  assert.equal(canTransition("pending", "claimed"), true);
  assert.equal(canTransition("pending", "reclaimed"), true);
  assert.equal(canTransition("claimed", "reclaimed"), false);
  assert.equal(canTransition("reclaimed", "claimed"), false);
  assert.equal(canTransition("claimed", "claimed"), false);
});

test("summarize counts claimed/pending/expired and amounts", () => {
  const now = Date.parse("2026-12-18T00:00:00Z");
  const campaign = {
    id: "cmp_x", title: "T", mode: "demo-simulated", asset: { code: "CDROP", issuer: null },
    createdAt: "2026-12-01T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z",
    recipients: [
      { status: "claimed", stroops: "250000000" },
      { status: "pending", stroops: "100000000" },
      { status: "reclaimed", stroops: "50000000" },
    ],
  };
  const s = summarizeCampaign(campaign, now);
  assert.deepEqual([s.total, s.claimed, s.pending, s.expired, s.reclaimed], [3, 1, 1, 0, 1]);
  assert.equal(s.totalAmount, "40");
  assert.equal(s.claimedAmount, "25");
  const later = summarizeCampaign(campaign, Date.parse("2027-02-01T00:00:00Z"));
  assert.equal(later.expired, 1);
  assert.equal(later.pending, 0);
});
