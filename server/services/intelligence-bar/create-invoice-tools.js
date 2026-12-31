/**
 * Intelligence Bar — create a DRAFT invoice
 * server/services/intelligence-bar/create-invoice-tools.js
 *
 * Owner ruling 2026-10-12 ("yes to all recommendations", Stage 3 purpose-built cards): a card that replays a
 * screen's own handler.
 *
 *   create_invoice — the Invoices page "Create invoice" (POST /admin/invoices), run through admin-invoices.js
 *                    createInvoiceFromBar: the same handler, in process, so the mint lock, the accepted-estimate
 *                    setup-fee reconcile and every refusal are the route's own. When the operator names a
 *                    completed visit and one amount, it runs the visit convenience route instead
 *                    (POST /admin/invoices/from-service, createInvoiceFromServiceFromBar).
 *
 * It creates a DRAFT only. It never sends (no text, email or call), never charges a card and never records a
 * payment. The card says so and says to use send_invoice to send it afterwards.
 *
 * A customer whose invoices go to a third-party payer (Bill-To; owner 2026-12-30: "the ask bar should be able to draft a
 * bill to whoever pays it for a customer"): the draft is addressed to that payer, as the page's is. The card names the
 * payer, its terms, billing email and PO, says when an earlier bill may already cover the job (earlier-bills.js), and the
 * payer is pinned and re-checked under its row lock. Pay-on-receipt payers only: a NET payer's bill can join a
 * payer statement, so that one is refused.
 *
 * What the card does not take (the Invoices page keeps them): discounts, a custom email message, attachments,
 * scheduled sending, a deposit credit. A visit
 * invoice that would consume an estimate deposit or a granted retention offer is left to the page too (the card
 * could not show that total), and the visit route is handed refuseDepositCredit so it refuses instead.
 * A service record that is not completed, or that has no scheduled visit (no mint lock to serialize invoice writers on), is
 * left to the page too. An invoice total over what the decimal(10,2) columns hold, or a tax rate past four decimals, is refused.
 *
 * Always a confirm card (write-gates.js two-step), admin only, never owner-direct, platform path only (needs
 * GATE_IB_PLATFORM).
 *
 *   unconfirmed -> a PREVIEW: nothing is written. Its `_version` pins what the card showed (customer, every line,
 *                  notes, dates, the tax rate, the server-computed subtotal, tax and total, the linked visit and
 *                  the invoices that already bill it).
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then runs the handler with
 *                  exactly the carded body (the due date included) and the approved scope (the total, the customer,
 *                  the visit link, the invoices already on the visit, no payer, no retention offer). The handler
 *                  creates the invoice in one transaction; under the shared scheduled-mint lock chain (mint lock,
 *                  customer share, visit row) and share locks on the payer rows it re-checks that scope (recheckApprovedScope) before it mints, and rolls back if
 *                  the scope or the total it computed differs from the card's (409).
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { etDateString, addETDays, etCalendarDayOf } = require('../../utils/datetime-et');
const { findEarlierBills, earlierBillLines, earlierBillsPin } = require('./earlier-bills');

// The tool exists only on the platform path (GATE_IB_PLATFORM), read at call time.
function onPlatformPath() {
  return require('../../config/feature-gates').gateEnvValue('GATE_IB_PLATFORM') === true;
}

const MAX_LINES = 25;
const MAX_QUANTITY = 10000;
const MAX_AMOUNT = 1000000;
const TITLE_LIMIT = 200;
const DESCRIPTION_LIMIT = 200;
const NOTES_LIMIT = 1000;
const DEFAULT_DUE_DAYS = 30;
// invoices.subtotal, tax_amount and total are decimal(10,2): the most one can store is $99,999,999.99.
const INVOICE_MAX_CENTS = 9999999999;
const OVER_CAPACITY = 'the amount is more than an invoice can hold';

const CREATE_INVOICE_TOOLS = [
  {
    name: 'create_invoice',
    description: `Create ONE new DRAFT invoice for a customer: the Invoices page "Create invoice" button. The first call returns a PREVIEW and writes nothing: the customer, every line with its amount, the tax, the total, the due date and the linked visit. The operator approves on the confirmation card; the confirmed run re-checks all of it and refuses if anything changed, and refuses if the total the server computes is not the total on the card.
It creates a DRAFT only. Nothing is sent to the customer (no text, email or call), no card is charged and no payment is recorded. To send it, use send_invoice afterwards.
When someone else pays this customer's bills (their Bill-To payer, such as a property manager), the draft is addressed to that payer and the card names it: call this with the CUSTOMER whose home was serviced, not the payer. That draft is sent from the Invoices page, not with send_invoice. The Invoices page can edit or void the draft.
Two ways to call it:
1. Lines: customer_id, a title, and line_items (each a description, a quantity and a unit_price above 0; at most 25 lines). Optional: notes, due_date (YYYY-MM-DD; default 30 days from today, or today for a payer who pays on receipt), service_date (YYYY-MM-DD), tax_rate (a fraction such as 0.07; only a commercial customer is taxed, and a residential customer is never taxed), service_record_id (links a completed visit of this customer).
2. From a completed visit the operator names: customer_id, service_record_id and amount (above 0), optional description. No line_items, title, notes or dates. Tax follows the customer's rules.
Refused with the reason: no customer, an amount of 0 or less, no lines, more than 25 lines, a visit that is not this customer's, not completed, or without a scheduled visit (use the Invoices page), an invoice total over $99,999,999.99, a tax rate with more than four decimals, a payer on NET terms (those bills can join a payer statement; use the Invoices page), and a visit invoice that would use an estimate deposit or a retention offer (use the Invoices page). Discounts, custom email text, attachments and scheduled sending are not offered here. Admin only.
Use for: "create an invoice for this customer", "invoice them $150 for the extra visit", "bill this customer", "make a draft invoice", "draft a bill to the property manager for this customer", "bill whoever pays for them", "invoice this completed visit for $120".`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string', format: 'uuid', description: 'The customer to invoice (from query_customers / get_customer_detail)' },
        title: { type: 'string', description: 'The invoice title, for example "Mosquito treatment" (lines mode)' },
        line_items: {
          type: 'array',
          description: 'The invoice lines (lines mode): at most 25',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string', description: 'What the line bills' },
              quantity: { type: 'number', description: 'How many (default 1)' },
              unit_price: { type: 'number', description: 'Price of one, in dollars, above 0' },
            },
            required: ['description', 'unit_price'],
          },
        },
        notes: { type: 'string', description: 'Optional invoice notes (lines mode)' },
        due_date: { type: 'string', description: 'Optional due date YYYY-MM-DD (lines mode); default 30 days from today, or today for a payer who pays on receipt' },
        service_date: { type: 'string', description: 'Optional service date YYYY-MM-DD (lines mode)' },
        tax_rate: { type: 'number', description: 'Optional tax rate as a fraction, for example 0.07 (lines mode); commercial customers only' },
        service_record_id: { type: 'string', format: 'uuid', description: 'A completed visit of this customer: links it (lines mode) or bills it (visit mode, with amount)' },
        amount: { type: 'number', description: 'Visit mode: the amount to bill for the completed visit, in dollars, above 0' },
        description: { type: 'string', description: 'Visit mode: optional line description (default: the visit’s service type)' },
      },
      required: ['customer_id'],
    },
    _sideEffects: true,
  },
];

const money = (value) => `$${(Math.round((Number(value) || 0) * 100) / 100).toFixed(2)}`;
const cents = (value) => Math.round((Number(value) || 0) * 100);
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toPage = (error, reason) => refusal(`${error} Create it from the Invoices page.`, 'needs_invoices_page', { reason });
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const personName = (c) => [c?.first_name, c?.last_name].filter(Boolean).join(' ') || c?.company_name || null;
const customerPin = (customer, name) => `${name || ''}|${customer.city || ''}`;
// send_invoice refuses a payer's invoice, so a payer's draft is sent from the page.
const howToSend = (billedTo) => (billedTo ? 'Send it from the Invoices page.' : 'To send it, use send_invoice afterwards.');
const billedToText = (billedTo) => (billedTo ? `, billed to ${billedTo}` : '');
const invoicePin = (i) => `${i.id}:${i.status}:${i.total}:${i.covered}`;

// A real calendar day written YYYY-MM-DD.
function validDay(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = new Date(`${text}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text ? text : null;
}
// A dollar amount with at most two decimals, above 0.
function dollars(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null;
  return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? Math.round(n * 100) / 100 : null;
}
const dayOf = (value) => (value ? (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : etCalendarDayOf(value)) : null);

// What the call asks for, checked and normalised: { mode, ... } or a refusal (an object with `error`).
const present = (value) => value !== undefined && value !== null && value !== '';

function readTarget(input) {
  const rawCustomer = String(input?.customer_id || '').trim();
  if (!rawCustomer) return refusal('A customer is required: name the customer to invoice', 'invalid_target');
  if (!UUID_RE.test(rawCustomer)) return refusal('A valid customer_id is required', 'invalid_target');
  const rawRecord = String(input?.service_record_id || '').trim();
  if (rawRecord && !UUID_RE.test(rawRecord)) return refusal('A valid service_record_id is required', 'invalid_target');
  return { customerId: rawCustomer.toLowerCase(), serviceRecordId: rawRecord ? rawRecord.toLowerCase() : null };
}

function readVisitInput(input, target) {
  if (input.line_items !== undefined && input.line_items !== null) return refusal('Give either line_items or one visit amount, not both', 'invalid_input');
  if (!target.serviceRecordId) return refusal('Billing a visit needs its service_record_id', 'invalid_input');
  const extras = ['title', 'notes', 'due_date', 'service_date', 'tax_rate'].filter((k) => present(input[k]));
  if (extras.length) return refusal(`Billing a visit takes only the visit, the amount and a description; leave out ${extras.join(', ')}`, 'invalid_input');
  const amount = dollars(input.amount);
  if (amount === null) return refusal('The amount must be above $0 with at most two decimals', 'invalid_amount');
  if (cents(amount) > INVOICE_MAX_CENTS) return refusal(OVER_CAPACITY, 'invalid_amount');
  const description = clean(input.description);
  if (description.length > DESCRIPTION_LIMIT) return refusal(`The description is limited to ${DESCRIPTION_LIMIT} characters`, 'invalid_input');
  return { mode: 'from_visit', ...target, amount, description };
}

function readLine(raw, at) {
  const description = clean(raw?.description);
  if (!description) return refusal(`${at} needs a description`, 'invalid_input');
  if (description.length > DESCRIPTION_LIMIT) return refusal(`${at}: the description is limited to ${DESCRIPTION_LIMIT} characters`, 'invalid_input');
  const quantity = present(raw?.quantity) ? Number(raw.quantity) : 1;
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) return refusal(`${at}: the quantity must be above 0`, 'invalid_amount');
  const unitPrice = dollars(raw?.unit_price);
  if (unitPrice === null) return refusal(`${at}: the unit price must be above $0 with at most two decimals`, 'invalid_amount');
  const amount = Math.round(quantity * unitPrice * 100) / 100;
  if (!(amount > 0)) return refusal(`${at}: the line amount must be above $0`, 'invalid_amount');
  if (cents(amount) > INVOICE_MAX_CENTS) return refusal(`${at}: ${OVER_CAPACITY}`, 'invalid_amount');
  return { description, quantity, unit_price: unitPrice, amount };
}

function readLines(rawLines) {
  if (!Array.isArray(rawLines) || !rawLines.length) return refusal('At least one line is required', 'invalid_input');
  if (rawLines.length > MAX_LINES) return refusal(`An invoice from the bar has at most ${MAX_LINES} lines; use the Invoices page for more`, 'too_many_lines');
  const lines = [];
  for (const [i, raw] of rawLines.entries()) {
    const line = readLine(raw, `Line ${i + 1}`);
    if (line.error) return line;
    lines.push(line);
  }
  return { lines };
}

// An optional YYYY-MM-DD field: { day } (null when absent) or a refusal.
function readDay(value, name) {
  if (!present(value)) return { day: null };
  const day = validDay(value);
  return day ? { day } : refusal(`${name} must be a real date written YYYY-MM-DD`, 'invalid_input');
}

// An optional tax rate, a fraction with at most the four decimals invoices.tax_rate (decimal(5,4)) stores.
function readTaxRate(value) {
  if (!present(value)) return { taxRate: undefined };
  const rate = Number(value);
  const valid = Number.isFinite(rate) && rate >= 0 && rate <= 1 && Math.abs(rate * 10000 - Math.round(rate * 10000)) < 1e-6;
  return valid ? { taxRate: Math.round(rate * 10000) / 10000 } : refusal('tax_rate is a fraction between 0 and 1 with at most four decimals, for example 0.07', 'invalid_input');
}

function readLinesInput(input, target) {
  if (present(input.description)) return refusal('description belongs to billing a visit with an amount; put each line’s text in line_items', 'invalid_input');
  if (!present(input.line_items)) return refusal('Give line_items, or a service_record_id with an amount', 'invalid_input');
  const read = readLines(input.line_items);
  if (read.error) return read;
  const title = clean(input.title);
  if (title.length > TITLE_LIMIT) return refusal(`The title is limited to ${TITLE_LIMIT} characters`, 'invalid_input');
  if (!title && !target.serviceRecordId) return refusal('A title is required', 'invalid_input');
  const notes = String(input.notes ?? '').trim();
  if (notes.length > NOTES_LIMIT) return refusal(`The notes are limited to ${NOTES_LIMIT} characters`, 'invalid_input');
  const due = readDay(input.due_date, 'due_date');
  const service = due.error ? due : readDay(input.service_date, 'service_date');
  const tax = service.error ? service : readTaxRate(input.tax_rate);
  const failed = [due, service, tax].find((r) => r.error);
  if (failed) return failed;
  return { mode: 'lines', ...target, lines: read.lines, title, notes, dueDate: due.day, serviceDate: service.day, taxRate: tax.taxRate };
}

function readInput(input) {
  const target = readTarget(input);
  if (target.error) return target;
  return present(input?.amount) ? readVisitInput(input, target) : readLinesInput(input || {}, target);
}

async function loadCustomer(customerId) {
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
  return customer || null;
}

// Invoices that bill the visit: those stamped with its service record AND those linked only through its scheduled visit
// (scheduled-visit mints write scheduled_service_id alone).
async function liveInvoicesOnVisit(conn, serviceRecordId, scheduledServiceId) {
  const existing = await conn('invoices')
    .where(function billsThisVisit() {
      this.where({ service_record_id: serviceRecordId });
      if (scheduledServiceId) this.orWhere({ scheduled_service_id: scheduledServiceId });
    })
    .whereNotIn('status', ['void', 'canceled', 'cancelled'])
    .select('id', 'invoice_number', 'status', 'total', 'amount_paid', 'credit_applied');
  const covered = (r) => cents(r.amount_paid || 0) + cents(r.credit_applied || 0);
  return existing.map((r) => ({ id: r.id, number: r.invoice_number, status: r.status, total: cents(r.total), covered: covered(r) })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

// What the card shows and pins of the service record, and what the transaction re-reads under a row lock.
const recordPin = (sr) => `${sr.service_type || ''}|${dayOf(sr.service_date) || ''}|${sr.status || ''}|${sr.scheduled_service_id || ''}`;

// The title InvoiceService.create generates for a record-linked invoice with no title (service type and month, ET). Mirrors
// create(): the card shows it and the lines body carries it, so the stored title is the carded one.
function generatedTitle(serviceType, serviceDate) {
  const when = typeof serviceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate) ? new Date(`${serviceDate}T12:00:00`) : new Date(serviceDate);
  return `${serviceType} — ${when.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' })}`;
}

// The completed visit the invoice links or bills: it must be this customer's own, completed, and tied to a scheduled visit
// (the mint lock every invoice writer takes is keyed on it; a record without one has no lock to serialize against).
async function loadVisit(customerId, serviceRecordId) {
  if (!serviceRecordId) return { visit: null };
  const sr = await db('service_records').where({ id: serviceRecordId, customer_id: customerId })
    .first('id', 'customer_id', 'service_type', 'service_date', 'status', 'scheduled_service_id');
  if (!sr) return { refusal: refusal('That visit is not one of this customer’s service records, so nothing was offered.', 'record_unavailable') };
  if (sr.status !== 'completed') return { refusal: refusal(`That visit is ${sr.status || 'not completed'}, not completed, so nothing was offered.`, 'visit_not_completed') };
  if (!sr.scheduled_service_id) return { refusal: toPage('That service record has no scheduled visit, so a second invoice for it could not be guarded.', 'unscheduled_record') };
  return {
    visit: {
      id: sr.id, service_type: sr.service_type || null, date: dayOf(sr.service_date), raw_date: sr.service_date, pin: recordPin(sr),
      scheduled_service_id: sr.scheduled_service_id,
      invoices: await liveInvoicesOnVisit(db, serviceRecordId, sr.scheduled_service_id),
    },
  };
}

// Everything of the payer the draft will carry or be priced by: a change in any of it is drift.
const payerPin = (payer) => (payer ? digest([String(payer.payerId), payer.paymentTerms, payer.taxExempt, payer.poNumber, payer.snapshot]) : null);
const payerPins = (card) => (card ? { payer: card.pin, payer_needs_po: card.needsPo, earlier_bills: earlierBillsPin(card.bills) } : {});
const payerName = (payer) => {
  const { display_name: name, company_name: company } = payer.snapshot || {};
  return [name || company, name && company && name !== company ? `(${company})` : ''].filter(Boolean).join(' ');
};

// Who the draft is billed to: { payer } (null when the customer pays), or { refusal } for what only the page can bill (a
// payer on a statement, and what a visit invoice would consume beyond the card).
async function readBillTo(customer, visit, mode, conn = db) {
  try {
    const Payer = require('../payer');
    const resolved = await Payer.resolveForInvoice({
      database: conn, customerId: customer.id, customer, scheduledServiceId: visit?.scheduled_service_id || null, throwOnError: true,
    });
    const payer = resolved.payerId ? resolved : null;
    if (payer && Payer.isNetPaymentTerm(payer.paymentTerms)) {
      return { refusal: toPage(`${payerName(payer) || 'The payer'} pays this customer’s bills on ${payer.paymentTerms.replace('net', 'NET ')} terms. NET bills can join a payer statement, so the bar does not draft them.`, 'payer_on_statement') };
    }
    if (payer && !payerName(payer)) return { refusal: toPage('The payer who pays this customer’s bills has no name on file.', 'payer_billed') };
    if (mode === 'from_visit' && await conn('retention_offers').where({ customer_id: customer.id, status: 'granted' }).first('id')) {
      return { refusal: toPage('A retention offer is granted for this customer and could discount this visit invoice, which the card cannot show.', 'retention_offer') };
    }
    return { payer };
  } catch (err) {
    logger.warn(`[intelligence-bar:create-invoice] link check failed (${err.code || err.name || 'error'})`);
    return { refusal: refusal('The bar could not check who this invoice is billed to, so nothing was offered. Create it from the Invoices page.', 'unverified') };
  }
}

// What the card says of the payer, and the bills that may already cover this job. Null when the customer pays.
async function payerCard(payer, customer, { visitInvoiceIds, scheduledServiceId = null }, conn = db) {
  if (!payer) return null;
  const row = await conn('payers').where({ id: payer.payerId }).first('requires_po');
  const bills = await findEarlierBills(conn, { customer, payerId: payer.payerId, scheduledServiceId, exceptInvoiceIds: visitInvoiceIds });
  return { name: payerName(payer), email: payer.snapshot?.ap_email || null, po: payer.poNumber || null, needsPo: row?.requires_po === true && !payer.poNumber, taxExempt: payer.taxExempt, bills, pin: payerPin(payer) };
}

// The totals the server will store, from the service's own mirror of create().
async function serverTotals({ customer, subtotal, visit, title, taxRate }) {
  try {
    return await require('../invoice').previewInvoiceTotals({
      customerId: customer.id, customer, amount: subtotal, serviceRecordId: visit?.id || null, title: title || null, taxRate,
    });
  } catch (err) {
    logger.warn(`[intelligence-bar:create-invoice] totals preview failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

function payerEffects(payer, name) {
  return [
    { kind: 'billing', text: `The bill goes to ${payer.name}, not to ${name}. They pay on receipt.${payer.email ? ` Billing email on file: ${payer.email}.` : ' They have no billing email on file.'}` },
    ...(payer.po ? [{ kind: 'billing', text: `PO number on the bill: ${payer.po}.` }] : []),
    ...(payer.needsPo ? [{ kind: 'billing', text: `${payer.name} usually needs a PO number, and none is on file for this bill.` }] : []),
    ...(payer.taxExempt ? [{ kind: 'billing', text: `${payer.name} is tax exempt, so no tax is added.` }] : []),
    ...earlierBillLines(payer.bills),
  ];
}

function planEffects({ name, city, mode, totals, dueDate, visit, payer }) {
  const who = `${name}${city ? ` (${city})` : ''}`;
  return [
    ...(payer ? payerEffects(payer, name) : []),
    { kind: 'billing', text: `Creates a DRAFT invoice for ${who}: ${money(totals.total)} (${money(totals.subtotal)} plus ${money(totals.tax_amount)} tax)${dueDate ? `, due ${dueDate}` : ', due 30 days after it is created'}.` },
    { kind: 'comms', text: `It is only a draft: nothing is sent. No text, email or call goes to the customer or anyone else. ${howToSend(payer?.name)}` },
    { kind: 'billing', text: 'No card is charged and no payment is recorded.' },
    { kind: 'operational', text: visit
      ? `${mode === 'from_visit' ? 'It bills' : 'It links'} the ${visit.service_type || 'service'} visit of ${visit.date || 'no date'}; the visit itself is not changed.`
      : 'It is not linked to a visit.' },
    ...(visit && visit.invoices.length
      ? [{ kind: 'billing', text: `Check before approving: ${visit.invoices.map((i) => `${i.number} (${i.status}, ${money(i.total / 100)}${i.covered > 0 ? `, ${money(i.covered / 100)} already paid or credited` : ''})`).join(', ')} already ${visit.invoices.length === 1 ? 'bills' : 'bill'} this visit.` }]
      : []),
    { kind: 'billing', text: 'The Invoices page can edit the draft or void it.' },
  ];
}

// Everything the card approves: a change in any of it is drift.
function versionOf({ customer, name, mode, body, visit, totals, payer, dueDate }) {
  return {
    mode,
    customer_id: customer.id,
    customer: customerPin(customer, name),
    body: digest(body),
    visit: visit ? `${visit.id}:${visit.pin}` : null,
    visit_invoices: visit ? visit.invoices.map(invoicePin) : [],
    subtotal: cents(totals.subtotal),
    tax_rate: totals.tax_rate === undefined || totals.tax_rate === null ? null : Number(totals.tax_rate),
    tax: cents(totals.tax_amount),
    total: cents(totals.total),
    ...(payer ? { ...payerPins(payer), payer_due: dueDate } : {}),
  };
}

// The exact body the handler receives. Lines mode always carries an explicit title (the operator's, or the one create()
// would generate from the visit) and an explicit due date, so the stored invoice has the carded ones.
function bodyOf(read, customer, { title, dueDate }) {
  if (read.mode === 'from_visit') {
    return { serviceRecordId: read.serviceRecordId, amount: read.amount, ...(read.description ? { description: read.description } : {}) };
  }
  return {
    customerId: customer.id,
    ...(read.serviceRecordId ? { serviceRecordId: read.serviceRecordId } : {}),
    ...(title ? { title } : {}),
    lineItems: read.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unit_price, amount: l.amount })),
    notes: read.notes || null,
    dueDate,
    ...(read.serviceDate ? { serviceDate: read.serviceDate } : {}),
    ...(read.taxRate !== undefined ? { taxRate: read.taxRate } : {}),
  };
}

// The scope the create transaction re-checks under its locks (recheckApprovedScope). Never shown.
function approvedOf({ read, customer, name, visit, totals, payer, payerId, dueDate }) {
  return {
    expectedTotalCents: cents(totals.total),
    customerId: customer.id,
    customerPin: customerPin(customer, name),
    mode: read.mode,
    serviceRecordId: visit ? visit.id : null,
    scheduledServiceId: visit ? visit.scheduled_service_id : null,
    recordPin: visit ? visit.pin : null,
    visitInvoices: visit ? visit.invoices.map(invoicePin) : [],
    ...(payer ? { payerId, payerPins: payerPins(payer), payerDueDate: dueDate } : {}),
  };
}

// The subtotal, the server's tax and total, and the title the invoice will carry; or a refusal.
async function priceOf(read, customer, visit) {
  const fromVisit = read.mode === 'from_visit';
  const subtotal = fromVisit ? read.amount : Math.round(read.lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
  if (!(subtotal > 0)) return refusal('The invoice total must be above $0', 'invalid_amount');
  if (cents(subtotal) > INVOICE_MAX_CENTS) return refusal(`The invoice total: ${OVER_CAPACITY}`, 'invalid_amount');
  const title = read.title || (visit ? generatedTitle(visit.service_type, (!fromVisit && read.serviceDate) || visit.raw_date) : '');
  const totals = await serverTotals({ customer, subtotal, visit, title: fromVisit ? null : title, taxRate: fromVisit ? undefined : read.taxRate });
  if (!totals) return refusal('The bar could not work out the tax and total, so nothing was offered. Create it from the Invoices page.', 'unverified');
  if (cents(totals.total) > INVOICE_MAX_CENTS || cents(totals.tax_amount) > INVOICE_MAX_CENTS) return refusal(`The invoice total with tax: ${OVER_CAPACITY}`, 'invalid_amount');
  return { totals, title };
}

function previewOf(plan) {
  const { read, customer, name, visit, totals, title, dueDate, body, payer, billedTo } = plan;
  const fromVisit = read.mode === 'from_visit';
  const lines = fromVisit
    ? [{ description: read.description || visit.service_type || 'Service', quantity: 1, unit_price: read.amount, amount: read.amount }]
    : read.lines;
  return {
    preview: true,
    tool: 'create_invoice',
    mode: read.mode,
    customer_id: customer.id,
    customer_name: name,
    customer_city: customer.city || null,
    billed_to: billedTo,
    title: title || null,
    lines: lines.map((l) => `${l.description}: ${l.quantity} x ${money(l.unit_price)} = ${money(l.amount)}`),
    subtotal: money(totals.subtotal),
    tax_rate: totals.tax_rate ?? null,
    tax: money(totals.tax_amount),
    total: money(totals.total),
    due_date: dueDate,
    service_date: fromVisit ? (visit.date || null) : (read.serviceDate || visit?.date || null),
    notes: fromVisit ? null : (read.notes || null),
    linked_visit: visit ? `${visit.service_type || 'Service'} ${visit.date || ''}`.trim() : null,
    status: 'draft',
    effects: planEffects({ name, city: customer.city, mode: read.mode, totals, dueDate, visit, payer }),
    sends_to_customer: false,
    charges_card: false,
    _version: versionOf({ customer, name, mode: read.mode, body, visit, totals, payer, dueDate }),
    _body: body,
    _expectedTotalCents: cents(totals.total),
    _approved: approvedOf(plan),
    note: `PREVIEW ONLY — nothing was created. Confirm creates exactly this draft; if anything changed it refuses. The draft is not sent. ${howToSend(billedTo)}`,
  };
}

// The operator's date; else today for a payer (they pay on receipt), 30 days out for a customer (a visit invoice leaves
// that default to the server, so the card says "30 days after it is created").
function dueDateOf(read, payer) {
  if (read.dueDate) return read.dueDate;
  if (payer) return etDateString(new Date());
  return read.mode === 'from_visit' ? null : etDateString(addETDays(new Date(), DEFAULT_DUE_DAYS));
}

async function buildPlan(input) {
  const read = readInput(input);
  if (read.error) return read;
  const customer = await loadCustomer(read.customerId);
  if (!customer) return refusal('Customer not found', 'customer_not_found');
  const { visit, refusal: visitRefusal } = await loadVisit(customer.id, read.serviceRecordId);
  if (visitRefusal) return visitRefusal;
  const billTo = await readBillTo(customer, visit, read.mode);
  if (billTo.refusal) return billTo.refusal;
  const payer = await payerCard(billTo.payer, customer, { visitInvoiceIds: (visit?.invoices || []).map((i) => i.id), scheduledServiceId: visit?.scheduled_service_id });
  const priced = await priceOf(read, customer, visit);
  if (priced.error) return priced;
  const dueDate = dueDateOf(read, payer);
  const body = bodyOf(read, customer, { title: priced.title, dueDate });
  return previewOf({ read, customer, name: personName(customer) || customer.id, visit, totals: priced.totals, title: priced.title, dueDate, body, payer, payerId: billTo.payer?.payerId, billedTo: payer?.name });
}

// The re-derived plan when it still matches the card's pin, or the refusal.
async function verifiedPlan(input, pinned) {
  if (!pinned) return { refusal: refusal('Use the confirmation card to approve this invoice.', 'approval_required') };
  const plan = await buildPlan(input);
  if (plan.error) return { refusal: { error: `Nothing was created: ${plan.error}`, code: plan.code, preview_changed: true, ...(plan.reason ? { reason: plan.reason } : {}) } };
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return { refusal: { error: 'The invoice details changed after the card was shown, so nothing was created. Ask again for a fresh confirmation card.', code: 'preview_changed', preview_changed: true } };
  }
  return { plan };
}

const scopeChanged = (why) => Object.assign(new Error(`${why}, so nothing was created. Ask again for a fresh confirmation card.`),
  { isOperational: true, statusCode: 409, code: 'IB_SCOPE_CHANGED' });

// The shared scheduled-mint lock chain every scheduled-price writer takes, in its one order: mint advisory lock, customer
// FOR SHARE, visit row FOR UPDATE. The visit lock also stops a payer-only edit of the visit (it takes the visit row) from
// committing between the Bill-To read and create()'s own payer resolution. Null when the invoice links no visit.
async function lockApprovedVisit(conn, approved) {
  if (!approved.scheduledServiceId) return null;
  let locked;
  try {
    locked = await require('../scheduled-invoice-mint').acquireScheduledMintLockChain(conn, {
      scheduledServiceId: approved.scheduledServiceId, customerId: approved.customerId, visitColumns: ['id', 'customer_id', 'payer_id'], customerLock: 'share',
    });
  } catch (err) {
    // The visit was cancelled or otherwise stopped being billable while this create waited for the lock.
    if (err?.status) throw scopeChanged(`The visit changed after the card was shown (${err.message})`);
    throw err;
  }
  if (!locked || String(locked.customer_id) !== String(approved.customerId)) throw scopeChanged('The visit changed after the card was shown');
  return locked;
}

// The service record as the card showed it (type, date, status, scheduled link), read FOR SHARE so a correction waits for this
// commit, and the invoices already on the visit.
async function recheckApprovedRecord(conn, approved) {
  const sr = await conn('service_records').where({ id: approved.serviceRecordId, customer_id: approved.customerId }).forShare()
    .first('service_type', 'service_date', 'status', 'scheduled_service_id');
  if (!sr || recordPin(sr) !== approved.recordPin) throw scopeChanged('The visit changed after the card was shown');
  const live = (await liveInvoicesOnVisit(conn, approved.serviceRecordId, approved.scheduledServiceId)).map(invoicePin);
  if (JSON.stringify(live) !== JSON.stringify(approved.visitInvoices)) throw scopeChanged('An invoice on this visit changed after the card was shown');
}

// Hold the payer rows this Bill-To resolves through (the visit's own and the customer default, active or not) FOR SHARE
// before reading them, as create() does for a linked create: a payer activation locks the payer row FOR UPDATE and waits for
// this commit, so the answer the card showed is still true when create() resolves the payer again to insert the invoice.
async function recheckApprovedBillTo(conn, approved, customer, lockedVisit) {
  const payerIds = [...new Set([lockedVisit?.payer_id, customer.payer_id].filter(Boolean).map(String))].sort();
  if (payerIds.length) await conn('payers').whereIn('id', payerIds).orderBy('id').forShare().select('id');
  const { refusal: refused, payer } = await readBillTo(customer, { scheduled_service_id: approved.scheduledServiceId || null }, approved.mode, conn);
  if (refused) throw scopeChanged(`${refused.error.replace(/ Create it from the Invoices page\.$/, '')} (it changed after the card was shown)`);
  const card = await payerCard(payer, customer, { visitInvoiceIds: approved.visitInvoices.map((pin) => pin.split(':')[0]), scheduledServiceId: approved.scheduledServiceId }, conn);
  if (JSON.stringify(payerPins(card)) !== JSON.stringify(approved.payerPins || {})) {
    throw scopeChanged('Who pays this bill, their billing details, or the earlier bills for this job changed after the card was shown');
  }
}

// The row the handler just created, before it commits: billed to the payer the card named (or to nobody else when it named
// none), and on no statement. create()'s own payer read falls back to the customer when it fails; this catches that.
function assertCreatedBillTo(created, approved) {
  if (String(created?.payer_id ?? '') !== String(approved.payerId ?? '') || created?.payer_statement_id) {
    throw scopeChanged('The invoice would not have gone to who the card named');
  }
}

// Two cards for the same payer bill, confirmed at once: the second waits here, then reads the first one's draft among the
// earlier bills and refuses. The visit's mint lock comes first, as the lines route already holds it (one order everywhere).
async function lockPayerDrafts(conn, approved) {
  if (approved.scheduledServiceId) await require('../scheduled-invoice-mint').acquireScheduledInvoiceMintLock(conn, approved.scheduledServiceId);
  await conn.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`ib.payer_draft:${approved.payerId}`]);
}

// Run by the create handler INSIDE the create transaction, before it mints: the scope the card was approved under must still
// hold. A payer assigned, an invoice committed on the visit, a retention offer granted, or the customer or the visit record
// changed while the create waited for the locks is a 409 (IB_SCOPE_CHANGED) and the transaction rolls back.
async function recheckApprovedScope(conn, approved) {
  // A non-bar caller's own lock, taken before the card's lock chain (setup-fee-bill-button.js: the customer row
  // FOR UPDATE, so the chain's FOR SHARE on it is never an upgrade).
  if (typeof approved.callerPreLock === 'function') await approved.callerPreLock(conn);
  if (approved.payerId) await lockPayerDrafts(conn, approved);
  const lockedVisit = await lockApprovedVisit(conn, approved);
  const customer = await conn('customers').where({ id: approved.customerId }).whereNull('deleted_at').forShare().first();
  if (!customer || customerPin(customer, personName(customer) || customer.id) !== approved.customerPin) throw scopeChanged('The customer changed after the card was shown');
  if (approved.serviceRecordId) await recheckApprovedRecord(conn, approved);
  await recheckApprovedBillTo(conn, approved, customer, lockedVisit);
  // A non-bar caller's own check (setup-fee-bill-button.js), under the same locks; it throws to refuse.
  if (typeof approved.callerRecheck === 'function') await approved.callerRecheck(conn);
}

function callerHooksFromInput(input) {
  return {
    ...(typeof input._callerPreLock === 'function' ? { callerPreLock: input._callerPreLock } : {}),
    ...(typeof input._callerRecheck === 'function' ? { callerRecheck: input._callerRecheck } : {}),
    ...(typeof input._callerPostCreate === 'function' ? { callerPostCreate: input._callerPostCreate } : {}),
    ...(input._deferSetupFeeReconcile === true ? { deferSetupFeeReconcile: true } : {}),
  };
}

async function commitCreate(input) {
  const { plan, refusal: refused } = await verifiedPlan(input, input._verified_invoice_create_version);
  if (refused) return refused;
  const base = { customer_id: plan.customer_id, customer_name: plan.customer_name, billed_to: plan.billed_to };
  const invoices = require('../../routes/admin-invoices');
  const run = plan.mode === 'from_visit' ? invoices.createInvoiceFromServiceFromBar : invoices.createInvoiceFromBar;
  let result;
  try {
    result = await run({ body: plan._body, approved: { ...plan._approved, ...callerHooksFromInput(input) } });
  } catch (err) {
    // A 409 from the visit route (a deposit would apply, the price moved) is thrown before anything is created.
    if (err?.status === 409) {
      return { ...base, failed: true, code: 'create_refused', error: `The invoice was not created: ${err.message}` };
    }
    // The handler threw after the card was approved. The create may or may not have committed: never invite a retry.
    logger.error(`[intelligence-bar:create-invoice] handler failed (${err.code || err.name || 'error'})`);
    return { ...base, outcome_unknown: true, code: 'execution_interrupted',
      error: 'The invoice creation was interrupted — it may or may not have happened. Check the customer’s invoices before trying again.' };
  }
  const { status, json } = result;
  if (status !== 201) {
    const message = String(json?.error || 'the Invoices page refused it');
    const drift = ['IB_TOTAL_MISMATCH', 'IB_SCOPE_CHANGED'].includes(json?.code);
    return { ...base, failed: true, code: drift ? 'preview_changed' : status === 404 ? 'not_found' : 'create_refused',
      error: `The invoice was not created: ${message}`, ...(drift ? { preview_changed: true } : {}) };
  }
  if (!json?.id || json.status !== 'draft') {
    return { ...base, outcome_unknown: true, code: 'create_unverified',
      error: 'The Invoices page answered, but the result does not read as a draft invoice. Check the customer’s invoices before trying again.' };
  }
  logger.info(`[intelligence-bar:create-invoice] created draft invoice ${json.id}`);
  return {
    ...base, success: true, status: 'draft', invoice_id: json.id, invoice_number: json.invoice_number || null,
    // The draft's edit time as created, so a later step can prove it acts on this exact draft.
    invoice_version: json.updated_at ? new Date(json.updated_at).getTime() : null,
    amount: money(json.total), due_date: dayOf(json.due_date), sent_to_customer: false,
    note: `${['Draft invoice', json.invoice_number].filter(Boolean).join(' ')} for ${money(json.total)} is created${billedToText(plan.billed_to)}. Nothing was sent and no card was charged. ${howToSend(plan.billed_to)}`,
  };
}

// ── card lines (authorization-contract.js) ──────────────────────

function cardLines(toolName, preview) {
  if (toolName !== 'create_invoice' || !preview || preview.preview !== true) return [];
  return [
    { kind: 'billing', text: `Create a draft invoice for ${preview.customer_name}${preview.customer_city ? ` (${preview.customer_city})` : ''}${billedToText(preview.billed_to)}: ${preview.total}${preview.title ? `, "${preview.title}"` : ''}` },
    ...(preview.lines || []).map((text) => ({ kind: 'billing', text: `Line: ${text}` })),
    ...(preview.notes ? [{ kind: 'billing', text: `Notes on the invoice: ${preview.notes}` }] : []),
    { kind: 'billing', text: `Subtotal ${preview.subtotal}, tax ${preview.tax}, total ${preview.total}` },
    { kind: 'billing', text: `Due: ${preview.due_date || '30 days after it is created'}${preview.service_date ? `; service date ${preview.service_date}` : ''}` },
    ...(preview.effects || []).map(({ kind, text }) => ({ kind, text })),
  ];
}

async function executeCreateInvoiceTool(toolName, input = {}, actionContext = {}) {
  if (!CREATE_INVOICE_TOOLS.some((t) => t.name === toolName)) return { error: `Unknown tool: ${toolName}` };
  // Admin only, like the requireAdmin create routes; the registry refuses a technician too. The confirmed
  // run needs a positive admin flag (fail closed).
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) {
    return refusal('Creating invoices is limited to admin accounts', 'permission_denied');
  }
  if (!onPlatformPath()) return refusal('Creating an invoice from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commitCreate(input) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:create-invoice] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { outcome_unknown: true, code: 'execution_interrupted', error: 'The invoice creation was interrupted — it may or may not have happened. Check the customer’s invoices before trying again.' }
      : { error: 'Could not prepare the invoice' };
  }
}

module.exports = {
  CREATE_INVOICE_TOOLS,
  executeCreateInvoiceTool,
  recheckApprovedScope,
  assertCreatedBillTo,
  onPlatformPath,
  cardLines,
  // The card's own plan and commit, for a confirmed step outside the bar (setup-fee-bill-button.js: the bell's Bill and
  // send). The caller owns the admin check and its own gate; the plan pin and every lock are this card's.
  // It texts the customer, so a customer whose bills go to a payer is refused there.
  planDraftInvoice: async (input) => {
    const plan = await buildPlan(input);
    return plan.billed_to ? toPage(`This customer’s invoices go to a third-party payer (${plan.billed_to}).`, 'payer_billed') : plan;
  },
  commitDraftInvoice: commitCreate,
};
