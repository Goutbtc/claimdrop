import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRecipientsCsv, amountToStroops, stroopsToAmount } from "../src/csv.mjs";

test("parses a valid CSV with phone + email contacts", () => {
  const { recipients, errors } = parseRecipientsCsv(
    "name,phone,amount\nAda Lovelace,+234 801 234 5678,25\nGrace Hopper,grace@example.com,10.5\n");
  assert.deepEqual(errors, []);
  assert.equal(recipients.length, 2);
  assert.equal(recipients[0].amount, "25");
  assert.equal(recipients[1].amount, "10.5");
  assert.equal(recipients[1].stroops, "105000000");
});

test("handles quoted fields with commas, CRLF and BOM", () => {
  const { recipients, errors } = parseRecipientsCsv(
    "\uFEFFname,contact,amount\r\n\"Bello, Amina\",amina@example.com,\"12.25\"\r\n");
  assert.deepEqual(errors, []);
  assert.equal(recipients[0].name, "Bello, Amina");
  assert.equal(recipients[0].amount, "12.25");
});

test("rejects duplicates by normalised contact", () => {
  const { recipients, errors } = parseRecipientsCsv(
    "name,contact,amount\nAda,+2348012345678,5\nAda Again,+234 801-234-5678,5\n");
  assert.equal(recipients.length, 0);
  assert.match(errors[0].message, /duplicate/);
  assert.equal(errors[0].line, 3);
});

test("rejects bad amounts: zero, negative, too many decimals, non-numeric, over max", () => {
  for (const amount of ["0", "-5", "1.12345678", "abc", "100001", ""]) {
    const { recipients, errors } = parseRecipientsCsv(`name,contact,amount\nAda,ada@example.com,${amount}\n`);
    assert.equal(recipients.length, 0, amount);
    assert.ok(errors.length >= 1, amount);
  }
});

test("rejects missing header columns and empty CSV", () => {
  assert.match(parseRecipientsCsv("name,amount\nAda,5\n").errors[0].message, /missing required column/);
  assert.match(parseRecipientsCsv("").errors[0].message, /empty/);
  assert.match(parseRecipientsCsv("name,contact,amount\n").errors[0].message, /no recipient rows/);
});

test("rejects more than 500 rows", () => {
  const rows = Array.from({ length: 501 }, (_, i) => `User ${i},user${i}@example.com,1`).join("\n");
  const { errors } = parseRecipientsCsv(`name,contact,amount\n${rows}\n`);
  assert.match(errors[0].message, /too many rows/);
});

test("all-or-nothing: one bad row voids the whole list", () => {
  const { recipients, errors } = parseRecipientsCsv(
    "name,contact,amount\nAda,ada@example.com,5\nBad,not a contact!!,5\n");
  assert.equal(recipients.length, 0);
  assert.ok(errors.length >= 1);
});

test("stroops conversion round-trips and rejects float traps", () => {
  assert.equal(amountToStroops("0.0000001"), 1n);
  assert.equal(amountToStroops("1e3"), null);
  assert.equal(stroopsToAmount(105000000n), "10.5");
  assert.equal(stroopsToAmount(100000000n), "10");
  assert.equal(stroopsToAmount(1n), "0.0000001");
});
