/**
 * purchase-receipts/siteone-invoices.js — SiteOne invoice emails -> invoice
 * lines for the stock sweep (sweep.js records them).
 *
 * The same SiteOne invoice PDF arrives twice: the store's "SiteOne
 * Confirmation : Invoice #N" (from *@siteone.com) and the billing copy
 * ("...Your Invoice From SiteOne...", from siteoneus@billtrust.com). Its
 * lines are read by the existing vendor-invoice pipeline
 * (email/invoice-processor.js), an AI extraction stored on
 * email_attachments.extracted_data. That extraction only proposes lines: an
 * invoice moves stock only when its numbers reconcile — every line's
 * quantity x unit price is its total, the lines sum to the subtotal, the
 * subtotal plus tax is the total — and its invoice number is the one the
 * email itself names (the store email's subject, the billing email's body).
 * Any other invoice holds each line that would move stock as 'unverified'.
 * A line also moves stock only when its unit of measure is EA (each), or BG
 * (bag) on a title that names one bag (sweep.js's siteOneHold): the
 * pipeline extracts it (`uom`), or the description carries it ("UOM:EA").
 * A quantity of cases would reconcile just as well and still read as one
 * container per case, so a missing or other unit is held 'unverified' too.
 * A day with several invoices comes as ONE billing email ("Your Invoices
 * From SiteOne"), one PDF holding them all. The pipeline stores each invoice
 * apart ({ invoices: [...] }), and each is read on its own here: the PDF must
 * hold exactly the invoices the email lists, and each one's total must be the
 * amount the email prints beside its number. A PDF that can't be told apart is
 * 'unreadable' for every invoice in it. Combined emails from before
 * COMBINED_SINCE are never read: they were counted by hand.
 * An invoice never read into lines within EXTRACTION_GRACE_MS gets one
 * 'unreadable' placeholder line. PURCHASE_RECEIPT_SINCE applies to the
 * invoice, not to each copy: the billing copy lands hours after the store's,
 * so a copy of an invoice whose other copy came before the cutoff is already
 * in the physical count (copyReceivedBefore). Matching and sizing are the Amazon lane's
 * (receipt-processor.js); SiteOne descriptions carry the container size
 * ("... 78 fl oz. Bottle (QGCY) UOM:EA").
 */
const db = require('../../models/db');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { addETDays, etDateString, validCalendarDate } = require('../../utils/datetime-et');

const VENDOR = 'siteone';
const STORE_DOMAIN = '@siteone.com';
const BILLING_FROM = 'siteoneus@billtrust.com';
const INVOICE_NUMBER_RE = /\b\d{9}-\d{3}\b/g;
const EMAIL_AMOUNT_RE = /([-(]?)\$\s*(-?[\d,]+\.\d{2})\b/g; // a credit: $-5.00, -$5.00 or ($5.00)
// Combined billing emails count from here on; the earlier ones are in the physical counts.
const COMBINED_SINCE = new Date('2026-12-24T12:00:00Z');
const ITEM_NUMBER_MAX = 50;
const MONEY_TOLERANCE = 0.02;
const EXTRACTION_GRACE_MS = 2 * 60 * 60 * 1000;
const EMAIL_COLUMNS = ['id', 'gmail_id', 'from_address', 'subject', 'body_text', 'body_html', 'received_at', 'authentication_results'];

function isSiteOneInvoiceEmail(email) {
  const from = String(email?.from_address || '').trim().toLowerCase();
  const subject = String(email?.subject || '');
  return (from.endsWith(STORE_DOMAIN) && /^siteone confirmation\s*:\s*invoice\s*#/i.test(subject))
    || (from === BILLING_FROM && /your invoices? from siteone/i.test(subject));
}

// Literal sender predicate matching emails_siteone_received_at_idx so Postgres
// proves the partial index at plan time instead of scanning the full emails table.
const SITEONE_SENDER_SQL = "(LOWER(from_address) LIKE '%@siteone.com' OR LOWER(from_address) = 'siteoneus@billtrust.com')";

// Candidate invoice emails received at or after `floor`; isSiteOneInvoiceEmail
// is the exact test.
function findSiteOneInvoiceEmails(floor, conn = db) {
  return conn('emails').select(EMAIL_COLUMNS)
    .whereRaw(SITEONE_SENDER_SQL)
    .where((either) => either
      .where((store) => store.whereRaw("LOWER(from_address) LIKE '%@siteone.com'").whereRaw('subject ILIKE ?', ['SiteOne Confirmation%Invoice%']))
      .orWhere((billing) => billing.whereRaw("LOWER(from_address) = 'siteoneus@billtrust.com'").where((subject) => subject
        .whereRaw('subject ILIKE ?', ['%Your Invoice From SiteOne%'])
        .orWhere((combined) => combined.whereRaw('subject ILIKE ?', ['%Your Invoices From SiteOne%']).where('received_at', '>=', COMBINED_SINCE)))))
    .where('received_at', '>=', floor)
    .whereRaw("COALESCE(auto_action, '') NOT IN ('backfill_skipped', 'stale_email_skipped')")
    .orderBy('received_at', 'asc');
}

// Another emailed copy of this invoice received before `since` — then the
// physical count at the cutoff already includes the purchase. So does a
// combined copy from before COMBINED_SINCE, however late another copy comes.
// The number's
// text narrows the candidates; each must be an authenticated SiteOne invoice
// email naming exactly this invoice number.
async function copyReceivedBefore(number, since, conn = db) {
  const candidates = await conn('emails').select(EMAIL_COLUMNS).where('received_at', '<', new Date(Math.max(new Date(since), COMBINED_SINCE)))
    .whereRaw(SITEONE_SENDER_SQL)
    .where((either) => either
      .where((store) => store.whereRaw("LOWER(from_address) LIKE '%@siteone.com'").whereRaw('subject LIKE ?', [`%${number}%`]))
      .orWhere((billing) => billing.whereRaw("LOWER(from_address) = 'siteoneus@billtrust.com'")
        .where((body) => body.whereRaw('body_html LIKE ?', [`%${number}%`]).orWhereRaw('body_text LIKE ?', [`%${number}%`]))));
  const counted = (email) => new Date(email.received_at) < new Date(since) || isCombinedInvoiceEmail(email);
  return candidates.some((email) => isSiteOneInvoiceEmail(email) && counted(email) && emailInvoices(email).some((named) => named.number === number)
    && hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address)));
}

// The one amount printed in an invoice's own table row, or null (none, or more than one).
function rowAmount(row) {
  const printed = [...row.matchAll(EMAIL_AMOUNT_RE)];
  return printed.length === 1 ? Number(printed[0][2].replace(/,/g, '')) * (printed[0][1] ? -1 : 1) : null;
}

// The invoices the email itself names, each once, in its order: the store
// email's subject, or the billing email's body (a table of invoice number, PO
// and amount). amount: the dollars printed in that invoice's own HTML row, or
// null; the plain text has no rows, so it only names numbers.
const ROW_EDGE_RE = /<\/?t(?:r|able)\b[^>]*>/i;

function emailInvoices(email) {
  const fromSubject = String(email.subject || '').match(/invoice\s*#\s*(\d{9}-\d{3})/i);
  if (fromSubject) return [{ number: fromSubject[1], amount: null }];
  const amounts = new Map([...String(email.body_text || '').matchAll(INVOICE_NUMBER_RE)].map(([number]) => [number, null]));
  for (const row of String(email.body_html || '').split(ROW_EDGE_RE)) {
    const text = row.replace(/<[^>]+>/g, ' ');
    const numbers = [...new Set(text.match(INVOICE_NUMBER_RE))];
    for (const number of numbers) amounts.set(number, amounts.get(number) ?? (numbers.length === 1 ? rowAmount(text) : null));
  }
  return [...amounts].map(([number, amount]) => ({ number, amount }));
}

// One PDF holding several invoices: the subject says so, or the body lists more
// than one. The subject alone is enough, so a body cut short never makes it
// read (or booked) as a single invoice.
const isCombinedInvoiceEmail = (email) => isSiteOneInvoiceEmail(email)
  && (/your invoices from siteone/i.test(String(email.subject || '')) || emailInvoices(email).length > 1);

const moneyClose = (a, b) => Math.abs(Number(a) - Number(b)) <= MONEY_TOLERANCE;

// A real number: the extraction's own number, or numeric text — never a
// null or blank coerced to 0, which would reconcile against nothing.
function realNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return typeof value === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : null;
}

// null when the extraction's lines reconcile with themselves and it names the
// email's own invoice number; otherwise which check failed. Every amount
// must be a real number (an absent tax is 0).
function verificationProblem(extracted, invoiceNumber) {
  if (extracted.invoice_number !== invoiceNumber) return 'invoice_number';
  const lines = extracted.line_items.map((line) => [realNumber(line.quantity), realNumber(line.unit_price), realNumber(line.total)]);
  const subtotal = realNumber(extracted.subtotal);
  const total = realNumber(extracted.total);
  const tax = extracted.tax == null ? 0 : realNumber(extracted.tax);
  if (subtotal == null || total == null || tax == null || lines.some((amounts) => amounts.includes(null))) return 'missing_amounts';
  if (!lines.every(([quantity, unitPrice, lineTotal]) => moneyClose(quantity * unitPrice, lineTotal))) return 'line_math';
  if (!moneyClose(lines.reduce((sum, [, , lineTotal]) => sum + lineTotal, 0), subtotal)) return 'subtotal';
  if (!moneyClose(subtotal + tax, total)) return 'total';
  return null;
}

// One invoice's own data in a stored extraction, or null when the PDF holds
// several and this one isn't there exactly once.
function invoiceData(stored, number) {
  if (!Array.isArray(stored?.invoices)) return stored || null;
  const own = stored.invoices.filter((invoice) => invoice?.invoice_number === number);
  return own.length === 1 ? own[0] : null;
}

// A combined PDF was told apart: exactly the invoices the email lists, two or
// more (one means the email's list was cut short).
function splitMatchesEmail(stored, named) {
  return named.length > 1 && Array.isArray(stored.invoices) && stored.invoices.length === named.length
    && named.every(({ number }) => invoiceData(stored, number));
}

async function invoiceExtraction(emailId, conn) {
  const attachment = await conn('email_attachments').where({ email_id: emailId, is_invoice: true })
    .whereNotNull('extracted_data').first('extracted_data');
  const data = attachment?.extracted_data;
  if (typeof data !== 'string') return data || null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<null | {pending: true} | {number, problem, lines, taxed?, purchaseOrder?, branchName?, branchNumber?, purchasedOn?}>}
 *   number (parameter): which of the email's invoices to read; the first when absent.
 *   null: the email names no such invoice (nothing to key it by).
 *   pending: not read into lines yet, still inside the grace window.
 *   problem: null (use the lines), 'unreadable' (never read, or read with
 *   no usable lines or a quantity that isn't a number), or the failed check.
 *   purchaseOrder: the PO printed on the invoice, or null.
 *   branchName: the SiteOne branch/store name printed on the invoice, or null.
 *   branchNumber: the SiteOne branch/store number printed on the invoice, or null.
 *   purchasedOn: the day printed on the invoice (YYYY-MM-DD), or null.
 *   taxed: the invoice prints a sales tax. Without one, its unit prices may include it.
 *   lines: [{ title, quantity, lineNo, uom, itemNumber, unitPrice, amount }] — unitPrice and amount (the line's own total) are
 *   before tax, or null; lineNo is the invoice line's
 *   own position, so both copies of an invoice key the same line the same
 *   way; uom is the line's unit of measure, upper-cased, or null;
 *   itemNumber is SiteOne's item number as printed, or null.
 */
async function readSiteOneInvoice(email, now = Date.now(), conn = db, wanted = null) {
  const named = emailInvoices(email);
  const own = named.find((invoice) => !wanted || invoice.number === wanted);
  if (!own) return null;
  const { number } = own;
  const stored = await invoiceExtraction(email.id, conn);
  if (!stored) {
    return now - new Date(email.received_at).getTime() < EXTRACTION_GRACE_MS ? { pending: true } : { number, problem: 'unreadable', lines: [] };
  }
  const combined = isCombinedInvoiceEmail(email);
  const extracted = !combined || splitMatchesEmail(stored, named) ? invoiceData(stored, number) : null;
  const items = extracted?.line_items;
  // A blank or null quantity would read as 0 and look like a backordered line.
  if (!Array.isArray(items) || !items.length || !items.every((line) => realNumber(line?.quantity) != null)) {
    return { number, problem: 'unreadable', lines: [] };
  }
  const problem = verificationProblem(extracted, number) || (combined ? emailAmountProblem(own, extracted) : null);
  const lines = items.map((line, index) => ({
    title: String(line.description || ''), quantity: Number(line.quantity), lineNo: index + 1, uom: lineUom(line), itemNumber: lineItemNumber(line),
    unitPrice: realNumber(line.unit_price), amount: realNumber(line.total),
  }));
  return {
    number,
    problem,
    lines,
    taxed: Boolean(realNumber(extracted.tax)),
    purchaseOrder: extractedPurchaseOrder(extracted),
    branchName: extractedBranchName(extracted),
    branchNumber: extractedBranchNumber(extracted),
    purchasedOn: extractedInvoiceDay(extracted, email.received_at),
  };
}

// Attribution metadata (PO, branch, day) of a queued SiteOne line (one handed to the inventory agent
// that posts later through logQueuedLine). The stored extraction can be replaced after the line was
// queued, so these fields count only when that invoice still verifies, carries the line's own
// invoice number, and shows the same line (position, title and quantity) the line was queued from.
async function queuedLineAttribution(line, conn = db) {
  const empty = { purchaseOrder: null, branchName: null, branchNumber: null, purchasedOn: null };
  const email = line && line.email_id ? await conn('emails').where({ id: line.email_id }).first() : null;
  const invoice = email ? await readSiteOneInvoice(email, Date.now(), conn, line.order_number) : null;
  if (!invoice || invoice.pending || invoice.problem || invoice.number !== line.order_number) return empty;
  const same = invoice.lines.find((l) => l.lineNo === Number(line.line_no));
  if (!same || same.title !== String(line.raw_title || '') || same.quantity !== Number(line.quantity)) return empty;
  // The same unit-of-measure rule the sweep holds a line by (a case, or no unit, is unverified).
  // Required lazily: sweep.js requires this module.
  if (require('./sweep').siteOneHold(invoice.problem, same) !== undefined) return empty;
  return {
    purchaseOrder: invoice.purchaseOrder || null,
    branchName: invoice.branchName || null,
    branchNumber: invoice.branchNumber || null,
    purchasedOn: invoice.purchasedOn,
  };
}

// The PO printed on the invoice (the extraction's optional purchase_order), or
// null: a blank or non-string value never reaches the receipt lane.
function extractedPurchaseOrder(extracted) {
  const po = typeof extracted.purchase_order === 'string' ? extracted.purchase_order.trim() : '';
  return po || null;
}

// The day printed on the invoice, or null when it cannot be right: after the day the email reached us, or more than a
// week before it (a December invoice was once read as February).
const INVOICE_DAY_MAX_AGE_DAYS = 7;

function extractedInvoiceDay(extracted, receivedAt) {
  const day = validCalendarDate(extracted.invoice_date);
  const received = new Date(receivedAt);
  return day && day <= etDateString(received) && day >= etDateString(addETDays(received, -INVOICE_DAY_MAX_AGE_DAYS)) ? day : null;
}

const BRANCH_NAME_MAX = 120;
const BRANCH_NUMBER_MAX = 32;
const BRANCH_PLACEHOLDER_RE = /^(unknown|n\/?a|null|none|string)$/i;

function extractedBranchName(extracted) {
  const name = typeof extracted?.branch_name === 'string' ? extracted.branch_name.trim() : '';
  return name && name.length <= BRANCH_NAME_MAX && !BRANCH_PLACEHOLDER_RE.test(name) ? name : null;
}

function extractedBranchNumber(extracted) {
  const raw = extracted?.branch_number;
  const num = typeof raw === 'string'
    ? raw.trim()
    : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw).trim() : '');
  return num && num.length <= BRANCH_NUMBER_MAX && !BRANCH_PLACEHOLDER_RE.test(num) ? num : null;
}


// When several invoices share the PDF, each total must also be the amount the email prints beside its number.
function emailAmountProblem(own, extracted) {
  return own.amount != null && Math.round(own.amount * 100) === Math.round(extracted.total * 100) ? null : 'email_amount';
}

// SiteOne's item number as printed ("M326", "82100005"), or null.
function lineItemNumber(line) {
  const printed = ['string', 'number'].includes(typeof line.item_number) ? String(line.item_number).trim() : '';
  return /\d/.test(printed) && printed.length <= ITEM_NUMBER_MAX ? printed : null;
}

// The extracted unit of measure, else the "UOM:EA" a description carries.
function lineUom(line) {
  const uom = line.uom || (String(line.description || '').match(/\buom:\s*([a-z]+)/i) || [])[1];
  return uom ? String(uom).trim().toUpperCase() : null;
}

module.exports = {
  VENDOR, isSiteOneInvoiceEmail, findSiteOneInvoiceEmails, copyReceivedBefore, readSiteOneInvoice, verificationProblem, emailInvoices,
  isCombinedInvoiceEmail, invoiceData,
  queuedLineAttribution,
};
