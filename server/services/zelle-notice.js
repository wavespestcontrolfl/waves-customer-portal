/**
 * Zelle payment-notice helpers — pure parsing (no DB, no LLM). Money must
 * never depend on a model verdict, so everything here is deterministic and
 * unit-tested. Holds the invoice-number memo reader, the Plaid bank-feed line
 * parser (GATE_ZELLE_BANK_RECONCILE) and the Authentication-Results clause
 * splitter the inbox hygiene checks share. (The Capital One email-notice
 * parser and sender-trust predicate were removed 2026-11-26 with the dropped
 * email route.)
 */
const { properCase } = require('../utils/name-case');

// Invoice numbers as minted by services/invoice.js (WPC-YYYY-NNNN…).
const INVOICE_NUMBER_RE = /\bWPC-\d{4}-\d{3,6}\b/gi;

const PAYER_MAX = 120;

function memoInvoiceNumbers(memo) {
  const found = String(memo || '').match(INVOICE_NUMBER_RE) || [];
  return [...new Set(found.map((n) => n.toUpperCase()))];
}

// ── Bank-feed lines (GATE_ZELLE_BANK_RECONCILE) ─────────────────────────────
// Capital One's own wording for a received Zelle on the account's transaction
// list — the statement CSV and Plaid's original_description — is "Zelle money
// received from <payer>". The payer is the sender's Zelle profile name, or an
// email address when the sender's bank sent no name. A bank line has no memo.
// Plaid's cleaned `description` may drop the payer, so the bank's own wording
// is read first. The feed itself is the trust: the row came from the bank
// through Plaid, so there is no sender to authenticate.
const BANK_ZELLE_RE = /\bzelle\b/i;
// Money coming BACK (a returned, reversed or cancelled outgoing transfer) is
// not a payment from a customer.
const BANK_NOT_A_PAYMENT_RE = /\b(?:return(?:ed)?|revers(?:al|ed)|refund(?:ed)?|cancel(?:l?ed)?)\b/i;
const BANK_RECEIVED_RE = /^zelle\s+(?:money\s+)?(?:received|payment|transfer)\s+from\s+(.+)$/i;
// A trailing reference some banks append ("… Conf# AB12CD", "…; Ref 123").
const BANK_TRAILER_RE = /\s*(?:[;|].*|\s(?:conf(?:irmation)?|ref(?:erence)?)\b.*)$/i;
// Words that appear in bank, transfer, merchant, or business credit lines on
// checking accounts whose Plaid FDX feed drops the "Zelle" prefix and emits
// bare strings (e.g. "Capital One Bank", "Monthly Interest Paid", "Home Depot").
const BANK_NON_PERSON_RE = /\b(?:interest|paypal|venmo|cash\s*app|cash\s*added|check|deposit|mobile|transfer|ach|direct\s*dep(?:osit)?|payroll|dividend|rewards?|bonus|rebate|adjustment|credit|debit|stripe|square|atm|wire|fee|bank|capital\s*one|chase|wells\s*fargo|bofa|citibank|navy\s*federal|usaa|truist|pnc|regions|suntrust|fcu|credit\s*union|treasury|irs|ssa|tax|unemployment|insurance|mortgage|loan|escrow|settlement|payout|withdrawal|online|payment|billing|autopay|auto\s*pay|merchant|pos|purchase|store|market|pharmacy|grocery|amazon|walmart|target|costco|home\s*depot|lowes|lowe's|apple|google|uber|lyft|doordash|instacart|llc|inc|corp|ltd|co|company|enterprises|services|solutions|holdings|group|partners|associates|properties|management|pest|control|lawn)\b/i;
const BARE_PERSON_CHARS_RE = /^[A-Za-zÀ-ÖØ-öø-ÿ.' -]+$/;

const tidyBankText = (v) => String(v || '').replace(/\s+/g, ' ').trim();

function parseBareNameAccounts(raw) {
  if (raw instanceof Set) {
    return new Set([...raw].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));
  }
  return new Set(String(raw || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean));
}

function isBareNameAccount(row, bareNameAccounts) {
  if (!(bareNameAccounts instanceof Set) || bareNameAccounts.size === 0) return false;
  const label = String(row?.account_label || '').trim().toLowerCase();
  return !!label && bareNameAccounts.has(label);
}

function isBareNameAllowed(row, { bareNameAccounts, allowBareName } = {}) {
  return allowBareName === true || isBareNameAccount(row, bareNameAccounts);
}

// A bare person-name string emitted by Plaid FDX on configured checking
// accounts ("PAT DOE", "Mary Ann Jones", "José Nuñez"), rejecting single-word
// tokens, digits, and bank/merchant/corporate wording.
function parseBarePersonName(text) {
  const t = tidyBankText(text);
  if (!t || t.length > 80 || /\d/.test(t) || !BARE_PERSON_CHARS_RE.test(t)) return null;
  if (BANK_ZELLE_RE.test(t) || BANK_NOT_A_PAYMENT_RE.test(t) || BANK_NON_PERSON_RE.test(t)) return null;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 5) return null;
  const substantial = words.filter((w) => w.replace(/[.'-]/g, '').length >= 2);
  if (substantial.length < 2) return null;
  return properCase(t);
}

// The line that names the Zelle transfer, or null when neither field does.
// On configured bare-name accounts (ZELLE_BARE_NAME_ACCOUNTS) or historical
// bare-name notices (allowBareName), a line with no explicit "Zelle" wording
// that parses as a person name is also accepted.
function bankZelleText(row = {}, opts = {}) {
  const { original_description: original, description } = row || {};
  for (const text of [tidyBankText(original), tidyBankText(description)]) {
    if (BANK_ZELLE_RE.test(text)) return text;
  }
  if (!isBareNameAllowed(row, opts)) return null;
  const candidate = tidyBankText(original) || tidyBankText(description);
  return parseBarePersonName(candidate) ? candidate : null;
}

// A staged credit that reads as a Zelle payment someone sent us.
function isZelleBankCredit(row = {}, opts = {}) {
  const text = bankZelleText(row, opts);
  return !!text && !BANK_NOT_A_PAYMENT_RE.test(text);
}

// The payer on a "Zelle money received from …" line, or null when the line
// does not name one in that shape.
function parseZelleBankPayer(text) {
  const m = tidyBankText(text).match(BANK_RECEIVED_RE);
  if (!m) return null;
  const name = m[1].replace(BANK_TRAILER_RE, '').trim().slice(0, PAYER_MAX);
  if (!name) return null;
  return name.includes('@') ? name.toLowerCase() : properCase(name);
}

// Payer extraction for a bank row: explicit Zelle wording takes priority (and
// never falls back to bare-name parsing if a line literally mentions "Zelle"),
// then bare person names on configured bare-name accounts or historical
// bare-name notices.
function parseBankZellePayer(row = {}, opts = {}) {
  const explicit = bankZelleText(row);
  if (explicit) return parseZelleBankPayer(explicit);
  if (!isBareNameAllowed(row, opts)) return null;
  const candidate = tidyBankText(row?.original_description) || tidyBankText(row?.description);
  return parseBarePersonName(candidate);
}

// Authentication-Results header parsing (RFC 8601), shared with inbox hygiene:
// clauses are split on ';' OUTSIDE quoted strings and parenthesised comments,
// quoted strings and comments are dropped; a comment containing a quote or
// backslash (the ingredients of every break-out payload) yields no clauses.
// Skip a quoted run starting at text[i] === '"', honouring backslash
// escapes; returns the index of the closing quote (or the end of text).
function skipQuoted(text, i) {
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '\\') { j += 1; continue; }
    if (text[j] === '"') return j;
  }
  return text.length;
}
// Top-level method clauses of an Authentication-Results header. Quoted
// strings are skipped (escape-aware) and comments are dropped. FAIL CLOSED
// on anything a genuine Google header never carries inside a comment — a
// quote or a backslash — because those are exactly the characters every
// break-out payload needs; such a header yields NO clauses at all.
function authResultClauses(authResults) {
  const text = String(authResults || '');
  const clauses = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (depth > 0) {
      if (ch === '"' || ch === '\\') return [];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      continue;
    }
    if (ch === '"') { i = skipQuoted(text, i); continue; }
    if (ch === '\\') { i += 1; continue; }
    if (ch === '(') { depth = 1; continue; }
    if (ch === ';') { clauses.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (depth > 0) return [];
  clauses.push(cur);
  return clauses.map((c) => c.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
}

module.exports = {
  memoInvoiceNumbers,
  authResultClauses,
  bankZelleText,
  isZelleBankCredit,
  parseZelleBankPayer,
  parseBareNameAccounts,
  parseBarePersonName,
  parseBankZellePayer,
};
