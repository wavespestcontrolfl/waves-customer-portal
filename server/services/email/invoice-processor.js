const Anthropic = require('@anthropic-ai/sdk');
const db = require('../../models/db');
const gmailClient = require('./gmail-client');
const logger = require('../logger');
const MODELS = require('../../config/models');
const featureGates = require('../../config/feature-gates');
// Tolerates a test that partially mocks feature-gates (reader missing = gate off).
const emailAuthStrictLive = () => typeof featureGates.emailAuthStrictLive === 'function' && featureGates.emailAuthStrictLive();
const { anthropicMaxTokens, anthropicEffortConfig } = require('../llm/anthropic-wire');
// First TEXT block of a Message — a thinking block leads the content on
// always-thinking models (Opus 5.5, Fable), so content[0] is not the answer.
const { anthropicText } = require('../llm/call');
const { etDateString, validCalendarDate } = require('../../utils/datetime-et');
const { taxPeriodFor } = require('../../utils/tax-period');
const { ledgerCall, ledgerCallRejected } = require('../llm-dispatch-metrics');
const { observeEmailExpense } = require('../spend-write-guard');
const { acquirePeriodLock } = require('../accounting/ledger');

const anthropic = new Anthropic();

// A reply of {"total":"unknown",...} is a non-null, truthy string that slips
// past a bare `== null` check, and then wins `amount = parsedInvoice?.total
// || parseFloat(...) || 0` below (the string "unknown" is truthy) — no
// crash, `amount > 0` is just false on a NaN-ish comparison, so the expense
// is silently skipped ("no_amount") while the call is recorded a success
// (Codex r10 on #4884). `total`, when present, must be usable as a number —
// a plain finite number, or a strict numeric string (the only string shape
// `amount > 0` and the numeric `expenses.amount` column downstream actually
// coerce correctly).
function isUsableInvoiceTotal(total) {
  if (total == null) return true;
  const n = typeof total === 'number' ? total
    : (typeof total === 'string' && /^-?\d+(\.\d+)?$/.test(total.trim()) ? Number(total) : NaN);
  // expenses.amount is decimal(12,2): a larger total (or a digit run that
  // converts to Infinity) failed the expense insert after acceptance (Codex r21).
  return Number.isFinite(n) && Math.abs(n) < 1e10;
}

// The customer PO printed on the invoice ("PO #"): optional, never degrades the
// answer. Anything but a short non-blank string is null. The SiteOne receipt
// lane closes a restock request only on an exact match (siteone-request-close.js).
function readPurchaseOrder(value) {
  const po = typeof value === 'string' ? value.trim() : '';
  return po && po.length <= INVOICE_NUMBER_MAX ? po : null;
}

const BRANCH_NAME_MAX = 120;
const BRANCH_NUMBER_MAX = 32;
const BRANCH_PLACEHOLDER_RE = /^(unknown|n\/?a|null|none|string)$/i;

// Optional vendor branch/store name printed on the invoice (e.g. SiteOne branch).
// Never degrades the answer so existing invoices without it stay 100% compatible.
function readBranchName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= BRANCH_NAME_MAX && !BRANCH_PLACEHOLDER_RE.test(name) ? name : null;
}

// Optional branch/store number printed on the invoice (string or finite number).
// Never degrades the answer.
function readBranchNumber(value) {
  const raw = typeof value === 'string'
    ? value.trim()
    : (typeof value === 'number' && Number.isFinite(value) ? String(value).trim() : '');
  return raw && raw.length <= BRANCH_NUMBER_MAX && !BRANCH_PLACEHOLDER_RE.test(raw) ? raw : null;
}

// The one read of the extraction: everything downstream uses these values,
// never the raw reply. A present field that is off the prompt's contract is
// dropped to null (so the classifier's own figure is used instead) and marks
// the answer degraded: an invalid invoice_date used to become today's date
// (wrong expense_date / tax_year), and an object invoice_number was written
// into the expense description as "#[object Object]" (Codex-class gap on
// #4884). A zero or negative total is a real value (e.g. a credit memo) that
// simply creates no expense. Returns { invoice, degraded }; invoice is null
// when the reply is not an object.
const INVOICE_NUMBER_MAX = 64;
function readOptionalMoney(raw, key, invoice) {
  invoice[key] = null;
  if (raw[key] === undefined || raw[key] === null) return false;
  if (isUsableInvoiceTotal(raw[key])) {
    invoice[key] = Number(raw[key]);
    return false;
  }
  return true;
}

function readParsedInvoice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { invoice: null, degraded: true };
  let degraded = false;
  const invoice = { ...raw };
  const present = (v) => v !== undefined && v !== null;

  if (['total', 'amount_paid', 'amount_due'].filter((k) => readOptionalMoney(raw, k, invoice)).length > 0) degraded = true;
  invoice.invoice_number = null;
  if (present(raw.invoice_number)) {
    const n = typeof raw.invoice_number === 'string' || (typeof raw.invoice_number === 'number' && Number.isFinite(raw.invoice_number))
      ? String(raw.invoice_number).trim() : '';
    // A real invoice number is short; an OCR run-on long enough to push the
    // expense description past its varchar(300) failed the insert after the
    // call was accepted (Codex r19 on #4884).
    if (n && n.length <= INVOICE_NUMBER_MAX) invoice.invoice_number = n;
    else degraded = true;
  }
  invoice.purchase_order = readPurchaseOrder(raw.purchase_order);
  invoice.branch_name = readBranchName(raw.branch_name);
  invoice.branch_number = readBranchNumber(raw.branch_number);
  invoice.invoice_date = null;
  if (present(raw.invoice_date)) {
    // The shared calendar check (the same one taxPeriodFor applies): a hand-
    // rolled month/day check let years 0000-0099 through, which Date.UTC
    // remaps to 19xx, and taxPeriodFor then returned null and the tax-period
    // destructuring threw (Codex r20 on #4884).
    const date = typeof raw.invoice_date === 'string' ? validCalendarDate(raw.invoice_date.trim()) : null;
    if (date) invoice.invoice_date = date;
    else degraded = true;
  }
  invoice.line_items = [];
  if (present(raw.line_items)) {
    if (Array.isArray(raw.line_items)) {
      invoice.line_items = raw.line_items.filter((l) => l && typeof l === 'object' && !Array.isArray(l));
      if (invoice.line_items.length !== raw.line_items.length) degraded = true;
    } else degraded = true;
  }
  // Neither a total, an amount paid, nor an invoice number: the extraction answered nothing.
  if (invoice.total === null && invoice.amount_paid === null && !invoice.invoice_number) degraded = true;
  return { invoice, degraded };
}

function parseClaudeJson(text) {
  try {
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

// The sender's domain and each parent domain down to two labels, most
// specific first: receipts come from subdomains (mail.anthropic.com,
// ec.siteone.com) while vendor_email_domains lists the company domain. An
// exact-only match left 334 Anthropic receipts as "Unknown Vendor".
// Only LEADING labels are dropped, so anthropic.com.evil.example never
// becomes anthropic.com.
function senderDomainCandidates(address) {
  const domain = String(address || '').split('@')[1]?.trim().toLowerCase().replace(/\.$/, '');
  if (!domain) return [];
  const labels = domain.split('.').filter(Boolean);
  const out = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join('.'));
  return out;
}

// A vendor row may also name one exact sender address. A billing platform
// (Billtrust, Stripe) sends for many companies from one domain, so only its
// per-company address identifies the vendor (siteoneus@billtrust.com, a
// Stripe invoice+statements+acct_… address). The exact address is tried
// first, then the domain and its parents.
function senderVendorKeys(address) {
  const full = String(address || '').trim().toLowerCase();
  const domains = senderDomainCandidates(full);
  return domains.length ? [full, ...domains] : [];
}

async function vendorForSender(address) {
  const candidates = senderVendorKeys(address);
  if (!candidates.length) return null;
  const rows = await db('vendor_email_domains').whereIn('domain', candidates);
  const matched = candidates.map((d) => rows.find((r) => String(r.domain).toLowerCase() === d)).filter(Boolean);
  const primary = matched[0] || null;
  if (!primary) return null;
  // A subdomain row with no category (e.g. mail.anthropic.com) inherits its
  // parent domain's category (anthropic.com) ONLY when both carry the same
  // nonblank vendor name. Exact-address rows on shared billing platforms and
  // blank/distinct subdomain vendor names never inherit.
  if (!realCategoryName(primary.expense_category) && !String(primary.domain).includes('@')) {
    const primaryName = String(primary.vendor_name || '').trim().toLowerCase();
    const parentWithCat = primaryName
      ? matched.slice(1).find((r) => !String(r.domain).includes('@') && realCategoryName(r.expense_category) && String(r.vendor_name || '').trim().toLowerCase() === primaryName)
      : null;
    if (parentWithCat) return { ...primary, expense_category: parentWithCat.expense_category };
  }
  return primary;
}

// The 2026-04-14 seed labelled vendor_email_domains with names no expense
// category has, so whereILike found nothing and every mapped vendor landed
// uncategorized. Read the old labels as the Schedule C categories the
// expense categorizer's own rules name (chemicals and supplies -> Supplies;
// software, SaaS, hosting -> Software & Technology). An admin's own label
// passes through unchanged. No data is rewritten.
const LEGACY_VENDOR_CATEGORY = Object.freeze({
  'products & chemicals': 'Supplies',
  'software & services': 'Software & Technology',
  'hosting & infrastructure': 'Software & Technology',
});
function realCategoryName(label) {
  if (typeof label !== 'string' || !label.trim()) return null;
  return LEGACY_VENDOR_CATEGORY[label.trim().toLowerCase()] || label.trim();
}

// A usable display name from the parsed invoice or the classifier, else null.
function nameOrNull(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && !/^(unknown|n\/a|null|none|string)$/i.test(s) ? s : null;
}

// Same vendor + invoice number + amount already booked: the same receipt
// mailed twice (two inboxes, a forward, a re-send). Without an invoice
// number, or with no known vendor ("Unknown Vendor" groups unrelated
// senders), there is nothing safe to match on, so no row is a duplicate.
// The description is compared WHOLE (the exact string the insert below
// writes), so invoice 12 never matches invoice 12-A or 112.
// A description over the 300-character column is clipped, and two clipped
// descriptions can be equal for different invoices, so no duplicate check
// runs on one (nor on a vendor name over its 200-character column).
function fullExpenseDescription(vendorName, invoiceNumber) {
  return `${vendorName} Invoice${invoiceNumber ? ` #${invoiceNumber}` : ''} — via email`;
}
function expenseDescription(vendorName, invoiceNumber) {
  return fullExpenseDescription(vendorName, invoiceNumber).slice(0, 300);
}

// Only a plain string or finite number up to INVOICE_NUMBER_MAX characters
// can identify a receipt: the classifier's value is untyped, and an object
// would stringify to "[object Object]" for every invoice.
const PLACEHOLDER_NUMBER = /^(unknown|n\/?a|null|none|string|tbd|-+|0+)$/i;
// As read, but a placeholder is no number: it would name the expense "#unknown" and hide it from the copy with the real one.
const printedInvoiceNumber = (n) => (PLACEHOLDER_NUMBER.test(String(n ?? '').trim()) ? null : n);
function scalarInvoiceNumber(n) {
  const s = typeof n === 'string' || (typeof n === 'number' && Number.isFinite(n)) ? String(n).trim() : '';
  // A placeholder ("unknown", "N/A", "string", "-") is no identifier.
  if (!s || s.length > INVOICE_NUMBER_MAX || PLACEHOLDER_NUMBER.test(s)) return null;
  return s;
}
// Only a name from the domain mapping or printed on the invoice identifies
// the merchant. A classifier guess or a sender display name can be a
// platform or a forwarder shared by unrelated merchants, so those never
// drive a duplicate match.
const DEDUPE_SOURCES = new Set(['mapping', 'invoice']);

// The date must come from the invoice or the classifier: the today fallback
// is the processing day, so a mailbox backfill would compare unrelated
// historical receipts under one date.
function duplicateKey(vendorName, invoiceNumber, vendorSource, dateFromInvoice) {
  if (!dateFromInvoice || !DEDUPE_SOURCES.has(vendorSource) || !scalarInvoiceNumber(invoiceNumber)) return null;
  if (fullExpenseDescription(vendorName, invoiceNumber).length > 300 || String(vendorName).length > 200) return null;
  return `expense-dup:${String(vendorName).toLowerCase()}:${invoiceNumber}`;
}

// Some billing senders (e.g. SendGrid) email both a "new invoice" notice
// (INV...) and a separate "payment was successful" notice (P-...) for the
// same charge, hours apart with different IDs and dates. Because the two
// notices carry different IDs, an opposite-kind match within 7 days is parked
// for review ("possible_duplicate") rather than auto-inserted or silently
// merged, while plain receipts (e.g. two $200 AI plans) never match here.
function billingNoticeKind(subject) {
  const s = String(subject || '').trim();
  if (!s) return null;
  if (/\bpayment\s+(?:to\s+.+?\s+)?(?:was\s+)?successful\b|\bpayment\s+confirmation\b/i.test(s)) return 'payment_confirmation';
  if (/\byou\s+have\s+a\s+new\s+invoice\b|\bnew\s+invoice\s+from\b/i.test(s)) return 'invoice_notice';
  return null;
}

const REVIEW_HOLD_ACTIONS = new Set([
  'invoice_detected:amount_mismatch',
  'invoice_detected:possible_duplicate',
  'invoice_detected:closed_period',
]);
const REVIEW_HOLD_LIST_SQL = "coalesce(auto_action, '') NOT IN ('invoice_detected:amount_mismatch', 'invoice_detected:possible_duplicate', 'invoice_detected:closed_period')";

function reviewWindowDates(invoiceDate, dateFromInvoice, receivedAt) {
  const out = dateFromInvoice ? [invoiceDate] : [];
  if (receivedAt) {
    const d = new Date(receivedAt);
    if (!Number.isNaN(d.getTime())) {
      const et = etDateString(d);
      if (!out.includes(et)) out.push(et);
    }
  }
  return out.length ? out : [invoiceDate];
}

async function findOppositeBillingNotice(conn, email, amount, invoiceDate, dateFromInvoice) {
  const kind = billingNoticeKind(email.subject);
  if (!kind || !email.from_address) return null;
  const centers = reviewWindowDates(invoiceDate, dateFromInvoice, email.received_at);
  const oppositeKind = kind === 'payment_confirmation' ? 'invoice_notice' : 'payment_confirmation';
  const windowClauses = centers.map(
    () => "(x.expense_date BETWEEN (?::date - 7) AND (?::date + 7) OR (e.received_at IS NOT NULL AND DATE(e.received_at AT TIME ZONE 'America/New_York') BETWEEN (?::date - 7) AND (?::date + 7)))",
  ).join(' OR ');
  const windowBinds = centers.flatMap((c) => [c, c, c, c]);
  const rows = await conn('expenses as x')
    .join('emails as e', 'e.expense_id', 'x.id')
    .whereRaw('x.amount = round(?::numeric, 2)', [String(amount)])
    .whereRaw(`(${windowClauses})`, windowBinds)
    .whereRaw('lower(e.from_address) = lower(?)', [String(email.from_address)])
    .whereNot('e.id', email.id)
    .orderByRaw('abs(x.expense_date - ?::date) asc, x.created_at asc', [centers[0]])
    .select('x.id as expense_id', 'e.subject');
  if (!Array.isArray(rows) || !rows.length) return null;
  const hit = rows.find((r) => billingNoticeKind(r.subject) === oppositeKind);
  return hit ? { id: hit.expense_id } : null;
}

// Exact half-away-from-zero rounding to integer cents, matching Postgres
// round(?::numeric, 2) without JS binary float drift (1.005 -> 101n, not 100).
function toRoundedCents(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const m = String(n).match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const frac = m[3] || '';
  let cents = BigInt(m[2]) * 100n + BigInt(frac.slice(0, 2).padEnd(2, '0'));
  if (frac.length > 2 && Number(frac[2]) >= 5) cents += 1n;
  return m[1] === '-' ? -cents : cents;
}

// A settled receipt (`amount_due === 0`) whose printed `amount_paid` differs
// from the booked total (credits, 100%-credited $0, negative/refunded payment,
// or deposit-settled final bill) cannot be auto-booked safely. Park for review.
function hasSettledAmountMismatch(parsedInvoice, bookedAmount) {
  if (!parsedInvoice) return false;
  const { amount_paid: paid, amount_due: due } = parsedInvoice;
  if (due !== 0) return false;
  if (typeof paid !== 'number' || !Number.isFinite(paid)) return false;
  const expected = parsedInvoice.total != null ? parsedInvoice.total : bookedAmount;
  if (typeof expected !== 'number' || !Number.isFinite(expected) || expected <= 0) return false;
  const paidCents = toRoundedCents(paid);
  const expectedCents = toRoundedCents(expected);
  return paidCents === null || expectedCents === null || paidCents !== expectedCents;
}

function readStoredAttachmentInvoice(pdfAttachment) {
  if (!pdfAttachment?.extracted_data) return null;
  try {
    const raw = typeof pdfAttachment.extracted_data === 'string'
      ? JSON.parse(pdfAttachment.extracted_data)
      : pdfAttachment.extracted_data;
    return readParsedInvoice(raw).invoice;
  } catch {
    return null;
  }
}

// Preserve prior settled-mismatch evidence if a later PDF retry omits
// amount_paid / amount_due (e.g. after reclassification cleared auto_action).
function preservePriorMismatchFields(priorInvoice, freshInvoice) {
  if (!freshInvoice) return priorInvoice;
  if (!priorInvoice || !hasSettledAmountMismatch(priorInvoice, priorInvoice.total)) return freshInvoice;
  return {
    ...freshInvoice,
    amount_paid: freshInvoice.amount_paid ?? priorInvoice.amount_paid,
    amount_due: freshInvoice.amount_due ?? priorInvoice.amount_due,
  };
}

async function findClosedPeriod(trx, invoiceDate) {
  const periodMonth = String(invoiceDate).slice(0, 7);
  await acquirePeriodLock(trx, periodMonth);
  return trx('gl_periods')
    .where({ period_month: periodMonth })
    .whereIn('status', ['soft_closed', 'locked'])
    .first('period_month', 'status');
}

async function findExactDuplicateMatch(trx, { email, vendorName, invoiceNumber, amount, invoiceDate, key }) {
  const fits = fullExpenseDescription(vendorName, invoiceNumber).length <= 300 && String(vendorName).length <= 200;
  const copy = fits ? await findSameNoticeExpense(trx, email.id, amount, expenseDescription(vendorName, invoiceNumber), invoiceNumber) : null;
  if (copy) {
    // The first copy that prints its invoice number names the expense, so a third one is held to that number.
    if (invoiceNumber && String(copy.description).endsWith(NO_NUMBER)) {
      await trx('expenses').where({ id: copy.id, description: copy.description }).update({ description: expenseDescription(vendorName, invoiceNumber), updated_at: trx.fn.now() });
    }
    return copy;
  }
  if (!key) return null;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [key]);
  return findDuplicateExpense(trx, vendorName, invoiceNumber, amount, invoiceDate);
}

async function findReviewHoldReason(trx, { email, amount, invoiceDate, dateFromInvoice }) {
  const opposite = await findOppositeBillingNotice(trx, email, amount, invoiceDate, dateFromInvoice);
  if (opposite) {
    return {
      autoAction: 'invoice_detected:possible_duplicate',
      logMsg: `[invoice-processor] Email ${email.id} matches opposite-kind billing notice on expense ${opposite.id} — not booked, left for review`,
    };
  }
  const closedPeriod = await findClosedPeriod(trx, invoiceDate);
  if (closedPeriod) {
    return {
      autoAction: 'invoice_detected:closed_period',
      logMsg: `[invoice-processor] Email ${email.id} resolved to ${closedPeriod.status} period ${closedPeriod.period_month} — not booked, left for review`,
    };
  }
  return null;
}

// The invoice date is part of the identity: a vendor that reuses an invoice
// number for the same amount on a later date is a new expense, not a copy.
async function findDuplicateExpense(conn, vendorName, invoiceNumber, amount, invoiceDate) {
  return conn('expenses')
    .where({ vendor_name: String(vendorName).slice(0, 200), expense_date: invoiceDate, description: expenseDescription(vendorName, invoiceNumber) })
    // expenses.amount is decimal(12,2): let Postgres round the new amount
    // exactly as the insert will, rather than a float approximation in JS.
    .whereRaw('amount = round(?::numeric, 2)', [String(amount)])
    .first('id');
}

// A receipt whose amount comes from the classifier (no PDF total) is booked
// only when the classifier says the email confirms money was paid. Failed
// or declined payments, payouts, renewal reminders and unpaid bills all
// print an amount too; a phrase list on the subject could not tell them
// apart reliably (Codex rounds 2-5 on #5932). Fail closed: a missing or
// unknown status is not "paid" (json mode does not force the field).
const PAID = 'paid';

// The same email delivered twice (to two inboxes, or re-sent): an expense
// already linked to an email from the same sender, received in the same
// second, with the same subject and the same body, for the same amount.
// Nothing weaker counts: separate receipts can share a sender, a second and
// an amount, and a missed copy only costs a review, while a wrong match
// silently drops a real expense. Emails with attachments are never matched
// here (two PDF invoices can share one email template); they rely on the
// invoice-number check. The description (vendor + invoice number) must also
// match, so a different invoice number never matches.
// One way around the HTML, the description and the second (2026-12-24): when the identical text prints the payment's
// own number, that number says it is one payment. A vendor that writes to two of our inboxes puts different link codes
// in each HTML copy, the copies can land a second apart, and the classifier can read the number in one and miss it in
// the other. Two real payments print two numbers, so their texts differ and both are booked. The number must look like
// one ("CLOUD K7Q2ZD", "ch_...", or six digits): "unknown", "0000", a masked number or another
// payment's number ("Original transaction ID") proves nothing. Two copies whose own invoice
// numbers were both read and differ are never one expense: an expense without one takes the first number a copy brings.
const PAYMENT_NUMBER = '(?<!(original|parent|related|previous|refunded) )\\m(payment|transaction|receipt) (id|number|no|no[.]|#) *[:#] *'
  + '(cloud [a-z0-9]{6}\\M|ch_[a-z0-9]{10,}|(?!x{2})(?=([a-z0-9_-]*[0-9]){6})[a-z0-9_-]*[1-9][a-z0-9_-]*(?=$|[^a-z0-9_*•-]))';
const NO_NUMBER = ' Invoice — via email';
async function findSameNoticeExpense(conn, emailId, amount, description, invoiceNumber) {
  const me = await conn('emails').where({ id: emailId }).first('from_address', 'received_at', 'subject', 'has_attachments');
  if (!me?.from_address || !me?.received_at || !me?.subject || me.has_attachments) return null;
  return conn('expenses as x')
    .join('emails as e', 'e.expense_id', 'x.id')
    .where('e.from_address', me.from_address)
    .where('e.subject', me.subject)
    .whereRaw('coalesce(e.has_attachments, false) = false')
    .whereNot('e.id', emailId)
    // Each body compared on its own: a concatenation could equate two emails
    // that split the same characters differently between text and HTML.
    .whereRaw("md5(coalesce(e.body_text, '')) = (select md5(coalesce(body_text, '')) from emails where id = ?)", [emailId])
    // Same second, not the same instant: Gmail keeps milliseconds.
    .whereRaw(`((e.body_text ~* ? AND e.received_at BETWEEN ?::timestamptz - interval '10 minutes' AND ?::timestamptz + interval '10 minutes'
        AND (?::boolean OR x.description = ? OR x.description LIKE ?))
      OR (date_trunc('second', e.received_at) = date_trunc('second', ?::timestamptz) AND x.description = ?
        AND md5(coalesce(e.body_html, '')) = (select md5(coalesce(body_html, '')) from emails where id = ?)))`,
    [PAYMENT_NUMBER, me.received_at, me.received_at, !invoiceNumber, description, `%${NO_NUMBER}`, me.received_at, description, emailId])
    // The snippet too: with both bodies empty it is what the classifier read.
    .whereRaw("md5(coalesce(e.snippet, '')) = (select md5(coalesce(snippet, '')) from emails where id = ?)", [emailId])
    .whereRaw('x.amount = round(?::numeric, 2)', [String(amount)])
    .first('x.id', 'x.description');
}

// expenses.amount is decimal(12,2). The value is returned as given, so
// Postgres does the cent rounding exactly as before; a value that would
// round past 9,999,999,999.99 is refused (JS cent rounding is not used: it
// drifts, 1.005 -> 1.00).
function inColumnRange(n) {
  return Number.isFinite(n) && n < 9999999999.995 ? n : null;
}

// The expense date: the parsed invoice's date, else the classifier's, else
// today (ET). dateFromInvoice is false for the today fallback, so it never
// drives a duplicate match.
// - The classifier's date counts only as a real YYYY-MM-DD calendar date:
//   new Date() turns 20260231 into 1970 and "February 31, 2026" into March 3.
// - A date taxPeriodFor cannot place (e.g. year 0012) falls back to today,
//   date and tax period together, instead of throwing before the email
//   outcome is recorded (Codex r20 on #4884).
function receiptDate(parsedInvoice, classifierDate, emailReceivedAt = null) {
  // The classifier is asked for YYYY-MM-DD; anything else (a number, a
  // written date new Date() would roll over) counts as no date.
  const usableClassifierDate = typeof classifierDate === 'string'
    ? validCalendarDate(classifierDate.trim(), { allowTimeSuffix: true })
    : null;
  const raw = parsedInvoice?.invoice_date || usableClassifierDate;
  const parsed = raw ? new Date(raw) : null;
  const candidate = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString().split('T')[0] : null;
  if (candidate && taxPeriodFor(candidate)) {
    return { invoiceDate: candidate, dateFromInvoice: true };
  }
  const received = emailReceivedAt ? new Date(emailReceivedAt) : null;
  const receivedDate = received && !Number.isNaN(received.getTime()) ? etDateString(received) : null;
  const fallbackDate = receivedDate && taxPeriodFor(receivedDate) ? receivedDate : etDateString();
  return { invoiceDate: fallbackDate, dateFromInvoice: false };
}

// The classifier returns the amount as printed ("$10.06", "1,234.50 USD").
// parseFloat read "$10.06" as NaN, so every such receipt was skipped as
// "no_amount" (2026-10-05: 96 receipts, about $1,476, mostly Twilio, OpenAI,
// Google). Accept one money figure with an optional $ and USD and thousands
// commas; anything else is no amount.
function classifierAmount(value) {
  if (typeof value === 'number') return inColumnRange(value);
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(?:USD\s*)?\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\s*(?:USD)?$/i);
  if (!m) return null;
  return inColumnRange(Number(m[1].replace(/,/g, '') + (m[2] || '')));
}

function finishBookExpense(outcome, email) {
  if (outcome?.created) observeEmailExpense(email);
  logger[outcome.level](outcome.msg);
}

// Booking phase: the AI category suggestion (outside any transaction), then
// the duplicate check and the insert under one advisory lock. Logs carry ids
// only: the vendor name can be a person's display name.
async function bookExpense(email, { vendorName, vendorSource, expenseCategory, parsedInvoice, amount, invoiceNumber, invoiceDate, dateFromInvoice, taxYear, quarter }) {
  try {
    const { autoCategorizeExpense, categoryDeductibleAmount } = require('../expense-categorizer');
    // ONLY a deterministic vendor-domain mapping auto-sets the tax category.
    // AI categorization here would run on UNTRUSTED emailed invoice text
    // (prompt-injectable, and its pick flows straight into the P&L / tax
    // export), so its result is stored as a SUGGESTION only — the expense
    // lands UNCATEGORIZED for the operator to confirm via the Expenses tab's
    // (operator-triggered) auto-categorize. Full deductible amount until then.
    const categoryRow = await db('expense_categories').whereILike('name', `%${expenseCategory}%`).first();

    let aiSuggestionNote = '';
    if (!categoryRow) {
      try {
        const ai = await autoCategorizeExpense(vendorName, (parsedInvoice ? parsedInvoice.line_items.map(l => (typeof l.description === 'string' ? l.description : '')).filter(Boolean).join('; ') : '') || email.subject, amount);
        if (ai?.categoryName) aiSuggestionNote = ` AI-suggested category: ${ai.categoryName} (unconfirmed).`;
      } catch (err) {
        logger.warn(`[invoice-processor] AI categorization failed for ${email.id}: ${err.message}`);
      }
    }

    // Server-owned partial-deduction policy — only for a DETERMINISTIC
    // (vendor-domain) category match. Uncategorized stays fully deductible
    // until the operator confirms a category.
    let deductibleAmount = amount;
    if (categoryRow?.name) {
      const partial = categoryDeductibleAmount(categoryRow.name, amount);
      if (partial !== null) deductibleAmount = partial;
    }

    // Duplicate check and insert run under one advisory lock per vendor +
    // invoice number, so two copies of a receipt processed at the same
    // time cannot both insert. The AI suggestion above stays outside the
    // transaction: no lock is held across a model call.
    const key = duplicateKey(vendorName, invoiceNumber, vendorSource, dateFromInvoice);
    const outcome = await db.transaction(async (trx) => {
      // A reprocessed email (reclassify, replay) that already booked an
      // expense keeps it: no second row, no orphaned first one.
      const current = await trx('emails').where({ id: email.id }).forUpdate().first('expense_id', 'auto_action');
      // Only a link to a row that still exists counts: an expense an admin
      // deleted leaves a stale id, and that email books again.
      if (current?.expense_id && await trx('expenses').where({ id: current.expense_id }).first('id')) {
        return { level: 'info', msg: `[invoice-processor] Email ${email.id} already booked expense ${current.expense_id}` };
      }
      // Sticky review holds: once automated ingestion parks an email for human
      // review (amount mismatch, possible duplicate, or closed period), replays
      // must never silently release the hold or book an expense.
      if (REVIEW_HOLD_ACTIONS.has(current?.auto_action)) {
        return { level: 'info', msg: `[invoice-processor] Email ${email.id} retains review hold (${current.auto_action})` };
      }
      const clearStaleLink = current?.expense_id ? { expense_id: null } : {};
      if (hasSettledAmountMismatch(parsedInvoice, amount)) {
        await trx('emails').where({ id: email.id }).update({ auto_action: 'invoice_detected:amount_mismatch', ...clearStaleLink, updated_at: new Date() });
        return { level: 'warn', msg: `[invoice-processor] Email ${email.id} settled receipt amount_paid differs from total — not booked, left for review` };
      }
      await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`expense-notice:${String(email.from_address || '').toLowerCase()}`]);
      const matched = await findExactDuplicateMatch(trx, { email, vendorName, invoiceNumber, amount, invoiceDate, key });
      if (matched) {
        await trx('emails').where({ id: email.id }).update({ expense_id: matched.id, auto_action: `expense_duplicate:${amount}`, updated_at: new Date() });
        return { level: 'info', msg: `[invoice-processor] Email ${email.id} is a duplicate of expense ${matched.id}` };
      }
      const hold = await findReviewHoldReason(trx, { email, amount, invoiceDate, dateFromInvoice });
      if (hold) {
        await trx('emails').where({ id: email.id }).update({ auto_action: hold.autoAction, ...clearStaleLink, updated_at: new Date() });
        return { level: 'warn', msg: hold.logMsg };
      }
      const [created] = await trx('expenses').insert({
        // Column limits (description varchar 300, vendor_name varchar 200): the
        // vendor name and the classifier's own invoice number are not bounded
        // upstream, so clip here rather than fail the insert.
        description: expenseDescription(vendorName, invoiceNumber),
        amount,
        tax_deductible_amount: deductibleAmount,
        category_id: categoryRow?.id || null,
        vendor_name: String(vendorName).slice(0, 200),
        expense_date: invoiceDate,
        tax_year: taxYear,
        quarter,
        payment_method: 'invoice',
        notes: `Auto-imported from email. Subject: "${email.subject}". Pending review.${aiSuggestionNote}`,
      }).returning('*');
      await trx('emails').where({ id: email.id }).update({ expense_id: created.id, auto_action: `expense_created:${amount}`, updated_at: new Date() });
      return { created: true, level: 'info', msg: `[invoice-processor] Expense ${created.id} created from email ${email.id}` };
    });

    finishBookExpense(outcome, email);
  } catch (err) {
    logger.error(`[invoice-processor] Expense creation failed: ${err.message}`);
    await db('emails').where({ id: email.id }).whereRaw(REVIEW_HOLD_LIST_SQL).update({
      auto_action: `invoice_detected:${amount}:expense_failed`,
      updated_at: new Date(),
    });
  }
}

const INVOICE_PDF_PROMPT = `Extract invoice details from this PDF. Respond ONLY in JSON:
{
  "invoice_number": "string",
  "invoice_date": "YYYY-MM-DD (US vendor invoices use MM/DD/YYYY — e.g. 12/02/2026 is 2026-12-02, not 2026-02-12)",
  "due_date": "YYYY-MM-DD or null",
  "vendor_name": "string",
  "subtotal": number,
  "tax": number,
  "total": number,
  "amount_paid": "number or null — actual dollar amount paid on a paid receipt after applied credits/balance (e.g. Stripe 'Amount paid'); null on unpaid invoices",
  "amount_due": "number or null — remaining balance due printed on the invoice/receipt (use 0 when a paid receipt explicitly shows $0.00 due or Paid in full with no balance due; null if not shown)",
  "payment_terms": "NET 30, etc.",
  "purchase_order": "the customer PO / PO # printed on the invoice, exactly as printed, or null when none is printed (never guess)",
  "branch_name": "SiteOne or vendor branch/store name printed on the invoice, or null (never guess)",
  "branch_number": "branch/store number printed on the invoice, or null",
  "line_items": [
    { "item_number": "the vendor's item number / SKU for the line, exactly as printed, or null (never guess)", "description": "string", "quantity": number, "unit_price": number, "total": number, "uom": "the line's unit of measure exactly as printed (EA, CS, ...) or null", "product_name": "if identifiable" }
  ]
}`;

// A SiteOne billing email for a day with several invoices: one PDF holding
// them all, one shape per invoice.
const COMBINED_INVOICE_PDF_PROMPT = `This PDF holds SEVERAL separate invoices, one after another. Extract every one on its own: never merge two, never skip one, and never move a line from one to another. Respond ONLY in JSON:
{ "invoices": [ one object per invoice ] }
Each object is what this describes for a single invoice:
${INVOICE_PDF_PROMPT}`;
const INVOICE_MAX_TOKENS = 2048;
const COMBINED_INVOICE_MAX_TOKENS = 8192;

const isPdfAttachment = (a) => a.mime_type === 'application/pdf' || a.filename?.toLowerCase().endsWith('.pdf');

// Downloads the attachment, marks it an invoice and asks the model `prompt`.
// { parseResponse, raw }: raw is the reply's JSON, or null (already ledgered
// as rejected). Throws when the file isn't a real PDF or a call fails.
async function readInvoicePdf(email, pdfAttachment, prompt, maxTokens) {
  const attachmentData = await gmailClient.getAttachment(email.gmail_id, pdfAttachment.gmail_attachment_id);

  // Verify real PDF by magic bytes (%PDF) — filename/MIME can be spoofed
  if (
    !Buffer.isBuffer(attachmentData) ||
    attachmentData.length < 4 ||
    attachmentData.slice(0, 4).toString('ascii') !== '%PDF'
  ) {
    logger.warn(`[invoice-processor] Attachment ${pdfAttachment.id} claimed PDF but magic bytes mismatched — skipping parse`);
    throw new Error('Attachment is not a valid PDF');
  }

  await db('email_attachments').where({ id: pdfAttachment.id }).update({
    is_invoice: true,
  });

  const parseResponse = await ledgerCall('anthropic', MODELS.ROUTINE, () => anthropic.messages.create({
    model: MODELS.ROUTINE,
    ...anthropicEffortConfig(MODELS.ROUTINE, MODELS.ROUTINE_EFFORT),
    max_tokens: anthropicMaxTokens(MODELS.ROUTINE, maxTokens),
    messages: [{
      role: 'user',
      content: [
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: attachmentData.toString('base64') },
        },
        {
          type: 'text',
          text: prompt,
        },
      ],
    }],
  }), { laneId: 'invoice_pdf' });

  // A refusal's text is the model's explanation, never invoice data.
  const refused = parseResponse?.stop_reason === 'refusal';
  const raw = refused ? null : parseClaudeJson(anthropicText(parseResponse));
  if (!raw) ledgerCallRejected(parseResponse, refused ? 'refusal' : 'invalid_json');
  return { parseResponse, raw };
}

// A combined PDF is stored as { invoices: [...] } for the stock sweep
// (purchase-receipts/siteone-invoices.js), which checks each invoice and
// alerts on one it can't use. No expense is ever booked from it: the card
// import already carries these amounts.
async function processCombinedInvoices(email, pdfAttachment) {
  try {
    if (pdfAttachment) {
      const { parseResponse, raw } = await readInvoicePdf(email, pdfAttachment, COMBINED_INVOICE_PDF_PROMPT, COMBINED_INVOICE_MAX_TOKENS);
      const invoices = Array.isArray(raw?.invoices) ? raw.invoices.map((one) => readParsedInvoice(one).invoice) : [];
      if (invoices.length && invoices.every(Boolean)) {
        await db('email_attachments').where({ id: pdfAttachment.id }).update({ extracted_data: JSON.stringify({ invoices }) });
      } else if (raw) ledgerCallRejected(parseResponse, 'schema_invalid');
    }
  } catch (err) {
    logger.warn(`[invoice-processor] Combined PDF parsing failed for ${email.id}: ${err.message}`);
  }
  await db('emails').where({ id: email.id }).whereNull('expense_id').whereRaw(REVIEW_HOLD_LIST_SQL).update({
    auto_action: 'invoice_detected:several_invoices',
    updated_at: new Date(),
  });
}

// True when the sender did not authenticate, so nothing may be booked.
async function heldAsUnauthenticated(email) {
  // GATE_EMAIL_AUTH_STRICT: a From header is typed by the sender, and the
  // vendor mapping below (vendor name, tax category, deduction policy) trusts
  // it. Book automatically only when Gmail's own Authentication-Results shows
  // the mail authenticated as the From domain; otherwise leave it for a human
  // (auto_action marks the email, nothing is written to expenses). Checked
  // before the PDF is sent to the model so a forged mail costs nothing.
  if (!emailAuthStrictLive()) return false;
  const { hasAlignedAuth } = require('./inbox-hygiene');
  const { domainFromAddress } = require('./spam-blocker');
  if (hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address))) return false;
  // A reclassified email that already booked an expense keeps its booking
  // outcome: do not overwrite it. The expense row must still exist; an admin-
  // deleted one leaves a stale id and the email is unbooked.
  if (email.expense_id && await db('expenses').where({ id: email.expense_id }).first('id')) {
    logger.warn(`[invoice-processor] Email ${email.id} already booked expense ${email.expense_id} but its sender did not authenticate as the From domain — booking left as is`);
    return true;
  }
  // A confirmed-stale link (its expense is gone) is cleared with the marker,
  // guarded on the id read above so a link made meanwhile is not overwritten.
  const where = email.expense_id ? { id: email.id, expense_id: email.expense_id } : { id: email.id };
  await db('emails').where(where).whereRaw(REVIEW_HOLD_LIST_SQL).update({
    auto_action: 'invoice_detected:unauthenticated',
    ...(email.expense_id ? { expense_id: null } : {}),
    updated_at: new Date(),
  });
  logger.warn(`[invoice-processor] Email ${email.id} classified vendor_invoice but its sender did not authenticate as the From domain — not booked, left for review`);
  return true;
}

// The invoice the PDF holds: a fresh read when it works, else the stored one.
async function readSingleInvoice(email, pdfAttachment) {
  let parsedInvoice = readStoredAttachmentInvoice(pdfAttachment);

  // If PDF exists, download and parse with Claude Vision
  if (!pdfAttachment) return parsedInvoice;
  try {
    const { parseResponse, raw } = await readInvoicePdf(email, pdfAttachment, INVOICE_PDF_PROMPT, INVOICE_MAX_TOKENS);
    const read = raw ? readParsedInvoice(raw) : { invoice: null, degraded: false };
    if (read.degraded) ledgerCallRejected(parseResponse, 'schema_invalid');
    if (read.invoice) {
      parsedInvoice = preservePriorMismatchFields(parsedInvoice, read.invoice);
      await db('email_attachments').where({ id: pdfAttachment.id }).update({
        extracted_data: JSON.stringify(parsedInvoice),
      });
    }
  } catch (err) {
    logger.warn(`[invoice-processor] PDF parsing failed for ${email.id}: ${err.message}`);
  }
  return parsedInvoice;
}

// Vendor name: the domain mapping (deterministic), else the name printed on
// the invoice, else the classifier's, else the sender's display name (an
// HTML-only receipt has no parsed invoice), else "Unknown Vendor". Only a label:
// the tax category below still comes from the domain mapping alone.
function vendorLabel(vendor, parsedInvoice, extracted, email) {
  return [
    [vendor?.vendor_name, 'mapping'],
    [nameOrNull(parsedInvoice?.vendor_name), 'invoice'],
    [nameOrNull(extracted?.vendor_name), 'classifier'],
    [nameOrNull(email.from_name), 'sender'],
  ].find(([name]) => name) || ['Unknown Vendor', 'unknown'];
}

async function processVendorInvoice(email, classification) {
  if (await heldAsUnauthenticated(email)) return;
  const attachments = await db('email_attachments').where({ email_id: email.id });
  const pdfAttachment = attachments.find(isPdfAttachment);
  // Required here, like inbox-hygiene above, which it loads.
  const { isCombinedInvoiceEmail } = require('../purchase-receipts/siteone-invoices');
  if (isCombinedInvoiceEmail(email)) {
    await processCombinedInvoices(email, pdfAttachment);
    return;
  }
  const vendor = await vendorForSender(email.from_address);
  const expenseCategory = realCategoryName(vendor?.expense_category) || 'Uncategorized';

  const parsedInvoice = await readSingleInvoice(email, pdfAttachment);

  const [vendorName, vendorSource] = vendorLabel(vendor, parsedInvoice, classification.extracted, email);

  // Create expense record
  // `??`, not `||`: a parsed total of 0 (a zero-total invoice or credit memo)
  // is the extraction's answer, not a missing one — `||` fell through to the
  // classifier's amount and created an expense for it (Codex r18 on #4884).
  const amount = parsedInvoice?.total ?? (classifierAmount(classification.extracted?.invoice_amount) || 0);
  // The paid check follows where the AMOUNT came from: a parsed PDF with no
  // total also falls back to the classifier.
  const amountFromClassifier = parsedInvoice?.total == null;
  const invoiceNumber = printedInvoiceNumber(parsedInvoice?.invoice_number) || printedInvoiceNumber(classification.extracted?.invoice_number);
  const { invoiceDate, dateFromInvoice } = receiptDate(parsedInvoice, classification.extracted?.invoice_date, email.received_at);
  const { tax_year: taxYear, quarter } = taxPeriodFor(invoiceDate);

  const paymentStatus = classification.extracted?.payment_status;
  if (amount > 0 && amountFromClassifier && String(paymentStatus || '').trim().toLowerCase() !== PAID) {
    await db('emails').where({ id: email.id }).whereRaw(REVIEW_HOLD_LIST_SQL).update({
      auto_action: 'invoice_detected:not_paid',
      updated_at: new Date(),
    });
  } else if (amount > 0) {
    await bookExpense(email, {
      vendorName, vendorSource, expenseCategory, parsedInvoice, amount, invoiceNumber, invoiceDate,
      dateFromInvoice, taxYear, quarter,
    });
  } else {
    await db('emails').where({ id: email.id }).whereRaw(REVIEW_HOLD_LIST_SQL).update({
      auto_action: 'invoice_detected:no_amount',
      updated_at: new Date(),
    });
  }
}

module.exports = {
  processVendorInvoice,
  isUsableInvoiceTotal,
  readParsedInvoice,
  senderDomainCandidates,
  senderVendorKeys,
  classifierAmount,
  billingNoticeKind,
  hasSettledAmountMismatch,
  toRoundedCents,
  receiptDate,
};
