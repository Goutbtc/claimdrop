// Claim-code cryptography. Pure Node crypto, no Stellar SDK here.
//
// Design: the claim code is a bearer secret shown ONCE to the sender (in the claim link).
// - Server stores only SHA-256(code) — a database leak does not leak claimable codes.
// - The recipient's Stellar keypair seed is derived from the code, so the claimant
//   destination is known at campaign creation while the server cannot sign for the
//   recipient unless the recipient presents the code at claim/pay time.
// Bearer risk (documented honestly in UI/README): anyone holding the full link can claim.
import crypto from "node:crypto";

export function generateClaimCode() {
  return "cd_" + crypto.randomBytes(24).toString("base64url"); // 192 bits of entropy
}

export function hashClaimCode(code) {
  return crypto.createHash("sha256").update(String(code), "utf8").digest("hex");
}

export function verifyClaimCode(code, expectedHashHex) {
  if (typeof code !== "string" || !code || typeof expectedHashHex !== "string") return false;
  const actual = Buffer.from(hashClaimCode(code), "hex");
  const expected = Buffer.from(expectedHashHex, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// 32-byte ed25519 seed for the recipient keypair (domain-separated from the stored hash).
export function deriveRecipientSeed(code) {
  return crypto.createHash("sha256").update("claimdrop-recipient-v1:" + String(code), "utf8").digest();
}

export function newId(prefix) {
  return prefix + crypto.randomBytes(9).toString("base64url");
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}
