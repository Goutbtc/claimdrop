// CSV parsing + validation for campaign recipient lists.
// Pure module, no I/O. Amounts handled as stroops (BigInt, 7 decimals) to avoid float error.

export const LIMITS = {
  maxRows: 500,
  maxAmountStroops: 100_000n * 10_000_000n, // 100,000 units per recipient
  maxTotalStroops: 1_000_000n * 10_000_000n, // 1,000,000 units per campaign
  maxNameLen: 80,
  maxContactLen: 80,
};

export function amountToStroops(str) {
  if (typeof str !== "string") return null;
  const s = str.trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const stroops = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  return stroops;
}

export function stroopsToAmount(stroops) {
  const v = BigInt(stroops);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// Minimal RFC-4180-style parser: quoted fields, "" escapes, commas/newlines in quotes, CRLF, BOM.
export function parseCsvText(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field); field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (inQuotes) return { rows: null, error: "unterminated quoted field" };
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return { rows, error: null };
}

const HEADER_ALIASES = {
  name: ["name", "recipient", "full name", "fullname"],
  contact: ["contact", "phone", "phone number", "email", "mobile", "whatsapp"],
  amount: ["amount", "value", "pay", "salary"],
};

export function normalizeContact(contact) {
  return String(contact).trim().toLowerCase().replace(/[\s\-()]/g, "");
}

function validContact(contact) {
  if (contact.length < 3 || contact.length > LIMITS.maxContactLen) return false;
  if (/[\u0000-\u001f]/.test(contact)) return false;
  if (contact.includes("@")) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
  const digits = contact.replace(/\D/g, "");
  return digits.length >= 7 || /^[a-z0-9._+]+$/i.test(contact);
}

// Returns { recipients: [{line,name,contact,amount,stroops}], errors: [{line,message}] }
// Any error => caller must create nothing (all-or-nothing campaign creation).
export function parseRecipientsCsv(text) {
  const errors = [];
  const { rows, error } = parseCsvText(text);
  if (error) return { recipients: [], errors: [{ line: 1, message: `CSV parse error: ${error}` }] };
  const nonEmpty = rows
    .map((cells, idx) => ({ cells, line: idx + 1 }))
    .filter(({ cells }) => cells.some((c) => c.trim() !== ""));
  if (!nonEmpty.length) return { recipients: [], errors: [{ line: 1, message: "CSV is empty" }] };

  const header = nonEmpty[0].cells.map((c) => c.trim().toLowerCase());
  const col = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    col[key] = header.findIndex((h) => aliases.includes(h));
    if (col[key] === -1) errors.push({ line: nonEmpty[0].line, message: `missing required column: ${key} (header must include name, contact/phone/email, amount)` });
  }
  if (errors.length) return { recipients: [], errors };

  const dataRows = nonEmpty.slice(1);
  if (!dataRows.length) return { recipients: [], errors: [{ line: nonEmpty[0].line, message: "CSV has a header but no recipient rows" }] };
  if (dataRows.length > LIMITS.maxRows) {
    return { recipients: [], errors: [{ line: nonEmpty[0].line, message: `too many rows: ${dataRows.length} (max ${LIMITS.maxRows} per campaign)` }] };
  }

  const recipients = [];
  const seen = new Map(); // normalized contact -> first line
  let total = 0n;
  for (const { cells, line } of dataRows) {
    const name = (cells[col.name] ?? "").trim();
    const contact = (cells[col.contact] ?? "").trim();
    const amountRaw = (cells[col.amount] ?? "").trim();
    let ok = true;
    if (!name || name.length > LIMITS.maxNameLen || /[\u0000-\u001f]/.test(name)) {
      errors.push({ line, message: "name is empty, too long, or contains control characters" }); ok = false;
    }
    // Contact is a sender-side label only (nothing is sent to it), so it may be
    // empty — the UI sample rows rely on this. Validate it when present.
    if (contact && !validContact(contact)) {
      errors.push({ line, message: `invalid contact "${contact}" (use a phone number or email)` }); ok = false;
    }
    const stroops = amountToStroops(amountRaw);
    if (stroops === null) {
      errors.push({ line, message: `invalid amount "${amountRaw}" (positive number, max 7 decimals)` }); ok = false;
    } else if (stroops <= 0n) {
      errors.push({ line, message: "amount must be greater than 0" }); ok = false;
    } else if (stroops > LIMITS.maxAmountStroops) {
      errors.push({ line, message: `amount exceeds per-recipient max of ${stroopsToAmount(LIMITS.maxAmountStroops)}` }); ok = false;
    }
    const norm = normalizeContact(contact);
    if (contact && seen.has(norm)) {
      errors.push({ line, message: `duplicate contact (first seen on line ${seen.get(norm)})` }); ok = false;
    } else if (contact) seen.set(norm, line);
    if (ok) {
      total += stroops;
      recipients.push({ line, name, contact, amount: stroopsToAmount(stroops), stroops: stroops.toString() });
    }
  }
  if (!errors.length && total > LIMITS.maxTotalStroops) {
    errors.push({ line: nonEmpty[0].line, message: `campaign total exceeds max of ${stroopsToAmount(LIMITS.maxTotalStroops)}` });
  }
  return { recipients: errors.length ? [] : recipients, errors };
}
