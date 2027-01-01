/**
 * The Invoices page for a technician who handles billing (owner 2026-12-30: "Yes, they can."), one customer on their route at a
 * time: what their copy of an invoice carries, and what is checked again when they create, change, send or schedule one, or change
 * its files or reminders. Account credit and payment plans: tech-credit-plans.js.
 * The routes mount billingAccess first (tech-billing.js: the switch, and the customer is on their route).
 */
const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { billingTech, techHandlesBilling, onTheirRoute, fenceTechRoute, refusePayerInvoice, refuseTechPayment, whileOnRoute, alertTechBilling, money } = require('./tech-billing');
const { formatETDate, formatETTime } = require('../utils/datetime-et');
const { ACCEPT_MINT_NOTE_RE, customerVisibleInvoiceNotes, isAcceptMintNote } = require('./invoice-notes');
const { invoiceHeldForChemicalReview, isStaleClaimReviewHold, invoiceWithdrawnFromCustomer, invoiceAmountDue } = require('./invoice-helpers');

const { freshInvoiceEmailAddress } = require('./invoice-email');

const digits = (phone) => String(phone || '').replace(/\D/g, '');
const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

// No pay link, office notes, Stripe ids, or who else pays. The bill's own lines, and when it went out and was opened or paid.
const INVOICE_KEYS = [
  'id', 'customer_id', 'invoice_number', 'title', 'status', 'total', 'credit_applied', 'amount_paid', 'service_date', 'due_date',
  'created_at', 'updated_at', 'archived_at', 'sent_at', 'sms_sent_at', 'email_sent_at', 'viewed_at', 'view_count', 'last_reminder_at',
  'sms_reminder_count', 'scheduled_send_at', 'scheduled_send_attempts', 'paid_at', 'payment_method', 'card_brand', 'card_last_four',
  'receipt_sent_at', 'tax_rate', 'annual_prepay_status', 'annual_prepay_term_end', 'first_name', 'last_name', 'phone', 'email', 'waveguard_tier', 'card_on_file', 'property_type',
];
// What the page's form reads and sends back for a line. The server keeps SERVER_LINE_KEYS itself, so a technician is not sent them; a
// line with anything else on it cannot be saved without losing it, so that invoice is the office's to edit.
const LINE_KEYS = ['description', 'quantity', 'unit_price', 'amount', 'category', 'client_id', '_kind', 'name', 'property_id', 'service_key', 'service_category',
  'discount_id', 'discount_for', 'discount_type', 'discount_amount', 'discount_dollars', 'discount_percentage', 'discount_key', 'discount_face_value',
  'document_discount', 'document_scope_service_key', 'document_scope_service_category', 'document_scope_strict', 'use_stored_discount',
  'stored_discount_source', 'stacking_regime', 'stack_group', 'stack_sort_kind', 'stack_sort_value', 'stack_sort_cap',
  'custom_discount_amount', 'custom_discount_percentage', 'is_waveguard_tier_discount'];
const SERVER_LINE_KEYS = ['property_address', 'membership_dues_month', 'off_booking'];
const PREPAY_KEYS = ['termStart', 'coverageMonths', 'planLabel', 'prepayAmount', 'coverageServiceType', 'coverageVisitCount', 'coverageCadence'];
const EDITABLE = ['draft', 'scheduled', 'sent', 'viewed', 'overdue'];
const linesOf = (value) => (typeof value === 'string' ? JSON.parse(value) : value) || [];

const canEdit = (invoice) => EDITABLE.includes(invoice.status) && !invoice.stripe_payment_intent_id && !invoice.annual_prepay_term_id
  && linesOf(invoice.line_items).every((line) => Object.keys(line).every((key) => LINE_KEYS.includes(key) || SERVER_LINE_KEYS.includes(key)));

// Nothing paid on it, and not a bill that was made for the year: that one is voided (tech-annual-prepay.js refuses the same).
const canUndoYear = (invoice) => EDITABLE.includes(invoice.status) && !invoice.stripe_payment_intent_id && ![invoice.credit_applied, invoice.amount_paid].some(Number)
  && !linesOf(invoice.line_items).some(({ category }) => ['Annual prepay', 'deposit_credit'].includes(category));

function techInvoice(invoice, { payerBilled, readOnly, editable }) {
  const { customer, active_payment_plan: plan, scheduled_send_error: sendError } = invoice;
  return {
    ...pick(customer, ['first_name', 'last_name', 'phone', 'email', 'waveguard_tier', 'card_on_file', 'property_type']),
    ...pick(invoice, INVOICE_KEYS),
    // How a third party paid is not theirs to see, as on the customer's page.
    ...(payerBilled ? { payment_method: null, card_brand: null, card_last_four: null } : {}),
    line_items: linesOf(invoice.line_items).map((line) => pick(line, LINE_KEYS)),
    active_payment_plan: plan ? pick(plan, ['id', 'payment_amount', 'payment_frequency']) : null,
    // Billed to a third party, or not known: yes or no, never who.
    payer_billed: payerBilled,
    read_only: readOnly,
    can_edit: !plan && editable,
    // What the customer reads on the bill and in its email: invoices.notes is printed on both, it is no private note. The one that
    // ties a bill to its estimate is a record for our own code, so neither of them is shown it.
    notes: customerVisibleInvoiceNotes(invoice.notes), notes_locked: isAcceptMintNote(invoice.notes), email_message: invoice.email_message,
    // What the prepaid year's form opens with.
    annual_prepay: invoice.annual_prepay ? { ...pick(invoice.annual_prepay, PREPAY_KEYS), removable: canUndoYear(invoice) } : null,
    suggested_coverage: invoice.suggested_coverage,
    review_hold: isStaleClaimReviewHold(invoice),
    chemical_review_hold: invoiceHeldForChemicalReview(invoice),
    ...(sendError ? { scheduled_send_error: 'Ask the office.' } : {}),
  };
}

// One customer's invoices, with the live answer to who pays each: asked once for all of them, and again for a visit billed
// together, where any one of its services can have a payer.
async function techInvoices(req, invoices) {
  // Every action proves a visit, so a customer they only added has none to act on yet.
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ customer_id: invoices[0]?.customer_id || null })).first('id');
  const { ownedIds, unverifiable } = await require('./invoice-payer-ownership').liveInvoiceOwnership(invoices[0]?.customer_id, invoices, db, { byCandidatePayer: true });
  const editable = await editableIds(db, invoices);
  const rows = [];
  for (const invoice of invoices) {
    const billed = unverifiable || ownedIds.has(String(invoice.id)) || invoiceWithdrawnFromCustomer(invoice)
      || (invoice.visit_completion_packet_id ? await require('./visit-completion-packets').invoicePayerOwnedNow(invoice.id) : false);
    rows.push(techInvoice(invoice, { payerBilled: billed, readOnly: !visit, editable: editable.has(invoice.id) }));
  }
  return rows;
}

// The list is one customer's, on their route: every invoice of a business is the office's to browse.
async function techInvoiceList(req, res, next) {
  try {
    if (!isTechnicianRequest(req)) return next();
    // One id, given once: the customer checked here is the customer the list reads.
    const { customerId, customer_id: alias, ...filters } = req.query;
    if (alias !== undefined || typeof customerId !== 'string' || !(await onTheirRoute(req, customerId))) return res.status(404).json({ error: 'Not found' });
    req.query = { ...filters, customerId };
    return next();
  } catch (err) { return next(err); }
}

// The open invoice on that page (?full=1), or not found. The visit checkout asks without it and gets its own smaller copy, whose
// total is what is left to pay.
const wantsFullInvoice = (req) => isTechnicianRequest(req) && req.query.full === '1';
async function answerFullInvoice(req, res, invoice) {
  if (!techHandlesBilling(req) || !await onTheirRoute(req, invoice.customer_id)) return res.status(404).json({ error: 'Not found' });
  return res.json((await techInvoices(req, [invoice]))[0]);
}

// Not theirs to act on: a bill somebody else pays, one held for the office, or a customer no longer on their route. Their visit
// stays read-locked until `trx` ends.
async function refuseNotTheirs(trx, tech, invoice, act) {
  await refusePayerInvoice(trx, tech, invoice, act);
  await fenceTechRoute(trx, tech, invoice.customer_id, { share: true });
}
const proveTheirs = async (conn, tech, invoice, act) => {
  try {
    await conn.transaction((trx) => refuseNotTheirs(trx, tech, invoice, act));
    return null;
  } catch (err) { return err.code && !err.isOperational ? 'Could not check this invoice. Try again.' : err.message; }
};
const refused = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });
const invoiceRow = (id, conn = db) => conn('invoices').where({ id }).first();

// Refuses (409) a technician who may not `act` on this invoice as it is now. In a transaction their visit stays held until it ends.
async function proveOrRefuse(conn, tech, invoice, act) {
  const refusal = await proveTheirs(conn, tech, invoice, act);
  if (refusal) throw refused(refusal);
}
async function checkTheirInvoice(req, act) {
  const tech = billingTech(req);
  if (!tech) return undefined;
  return proveOrRefuse(db, tech, await invoiceRow(req.params.id), act);
}

// In front of a read that only serves such an action, and of an upload.
const mayActOnInvoice = (act) => (req, res, next) => checkTheirInvoice(req, act).then(() => next(), next);

// A payment, before the customer's own open payment is touched. It is judged again as it is recorded.
const mayRecordPayment = async (req, _res, next) => {
  try {
    const tech = billingTech(req);
    if (tech) await refuseTechPayment(tech, await invoiceRow(req.params.id));
    return next();
  } catch (err) { return next(err); }
};

// The check, on locks kept until `trx` ends: who pays the invoice first, then the invoice, the order every payer change takes.
async function holdTheirs(trx, tech, invoiceId, act) {
  const held = await require('./invoice').lockInvoiceOwnershipRows(trx, invoiceId);
  // Moved to another customer or visit before its row was locked: what is held is no longer what says who pays it.
  const locked = await trx('invoices').where({ id: invoiceId, ...held }).forUpdate().first();
  if (!locked) throw refused('This invoice changed. Open it again.');
  await proveOrRefuse(trx, tech, locked, act);
  return locked;
}

// For a writer with its own transaction: it runs this there, before it locks the invoice, and gets the locked row. Nothing for
// the office.
function lockedInvoiceCheck(req, act) {
  const tech = billingTech(req);
  return tech ? (trx, invoiceId) => holdTheirs(trx, tech, invoiceId, act) : undefined;
}

// Runs a change to a technician's invoice on `trx`, with who pays it and the invoice locked, so a hold or a payer that comes
// meanwhile waits. Anyone else's just runs.
async function onTheirInvoice(req, act, run) {
  const tech = billingTech(req);
  if (!tech) return run();
  return db.transaction(async (trx) => {
    await holdTheirs(trx, tech, req.params.id, act);
    return run(trx);
  });
}

// One bell for each thing they did. It is already done, so a bell that fails is logged and never fails the request.
async function ring(req, { invoiceId, ...what }) {
  try {
    await alertTechBilling(req, { ...what, ...(invoiceId ? { invoice: await invoiceRow(invoiceId) } : {}), eventId: randomUUID() });
  } catch (err) { logger.error(`[tech-invoices] bell not rung for ${req.params.id}: ${err.message}`); }
}

const LEG_KEYS = ['ok', 'error', 'code', 'skipped', 'deduped', 'scheduled', 'deliveryOutcome', 'recipient', 'cc'];
const ANSWER_KEYS = ['ok', 'code', 'error', 'delivery', 'already_delivered', 'queued_delivery', 'in_progress', 'settled_zero_due', 'covered_by_credit', 'voided'];
const techSendAnswer = (body) => ({
  ...pick(body, ANSWER_KEYS),
  ...(body.sms ? { sms: pick(body.sms, LEG_KEYS) } : {}),
  ...(body.email ? { email: pick(body.email, LEG_KEYS) } : {}),
});

const SEND_BODY = ['firstDelivery', 'resend', 'invoiceRecipientEmail', 'invoiceRecipientName', 'saveBillingRecipient', 'invoiceCcEmail'];

// A send asks for money. With none left to ask for, or account credit about to pay it all, the office's send settles the invoice
// and closes its visit: not theirs.
async function refuseSend(conn, tech, invoice) {
  const refusal = await proveTheirs(conn, tech, invoice, 'send');
  if (refusal) return refusal;
  // The message asks for the whole bill.
  if (await conn('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id')) return 'This invoice is on a payment plan. Cancel the plan first.';
  const covered = invoiceAmountDue(invoice) <= 0 || await require('./customer-credit').autoApplyWouldCover(invoice, conn);
  return covered ? 'Nothing is left to pay on this invoice. Ask the office.' : null;
}

// The customer's phone, email and billing recipient, as one value.
const reachedAt = async (conn, customerId) => JSON.stringify(await conn('customers as c').where('c.id', customerId)
  .first('c.phone', 'c.email', conn.raw('(SELECT md5(n::text) FROM notification_prefs n WHERE n.customer_id = c.id) AS prefs')));

// In front of the office's send: only the page's own fields, the invoice as it is now, and the proof the sender runs again as it
// claims the invoice and before each message. A dispute hold is not theirs to pass, a send never closes a visit, and what cannot go
// out now is not queued for later.
async function techInvoiceSend(req, res, next) {
  try {
    const tech = billingTech(req);
    if (!tech) return next();
    const invoice = await invoiceRow(req.params.id);
    const refusal = await refuseSend(db, tech, invoice);
    if (refusal) return res.status(409).json({ ok: false, error: refusal });
    req.body = pick(req.body, SEND_BODY);
    req.techSentTo = invoice.customer_id;
    const reached = await reachedAt(db, invoice.customer_id);
    // Held first, so an office change under way is seen and not written over.
    req.techStillReached = async (trx) => {
      await trx('notification_prefs').where({ customer_id: invoice.customer_id }).forUpdate().first('customer_id');
      return await reachedAt(trx, invoice.customer_id) === reached;
    };
    const typed = req.body.invoiceRecipientEmail || req.body.invoiceCcEmail;
    const { phone } = JSON.parse(reached);
    req.techSend = {
      holdExempt: null, noLaterSend: true,
      // Where each message must be going as it is handed over: a lookup that fails on the way never sends it somewhere else. An
      // address typed for this one send is its own.
      expectedRecipients: { phone: digits(phone), ...(req.body.invoiceRecipientEmail ? {} : { email: await freshInvoiceEmailAddress(db, invoice.customer_id) }) },
      expectedVersion: {
        updatedAtMs: invoice.updated_at?.getTime(), closeoutTarget: 'none', everyLeg: true, neverSettles: true,
        verifyOwner: async (row, conn) => (await reachedAt(conn, row.customer_id) === reached
          ? refuseSend(conn, tech, { ...row, scheduled_send_error: row.claimed_send_error ?? row.scheduled_send_error })
          : 'The customer\'s phone or email just changed. Open the invoice again.'),
      },
    };
    const send = res.json.bind(res);
    res.json = (answer) => {
      // Somebody else's send got there first: not this tap's.
      const already = answer.already_delivered || Boolean(answer.sms?.alreadyDelivered || answer.email?.alreadyDelivered);
      const body = already ? { ...answer, already_delivered: true } : answer;
      if (!already && (body.sms?.ok || body.email?.ok)) void ring(req, { invoice, what: 'sent invoice', did: typed ? 'sent the pay link, with an email address they typed in' : 'sent the customer the pay link' });
      // The visit was called off before either message left: nothing went out, and the sender voided the invoice.
      else if (body.voided) void ring(req, { invoice, what: 'voided invoice', did: 'tapped Send, but its visit was called off: nothing sent, voided' });
      return send(techSendAnswer(body));
    };
    return next();
  } catch (err) { return next(err); }
}

// Creating, changing and scheduling, in front of the office's handlers: only the form's own fields. `req.techHold` is asked inside
// the save, on its locks, so what it refuses was never saved; the bell rings once the handler has answered that it was.
const CREATE_BODY = ['customerId', 'serviceRecordId', 'serviceDate', 'lineItems', 'notes', 'emailMessage', 'dueDate', 'expected_discount_stacking'];
const EDIT_BODY = ['notes', 'email_message', 'due_date', 'line_items', 'expected_discount_stacking'];
const SAVED_KEYS = ['id', 'customer_id', 'invoice_number', 'status', 'total', 'due_date', 'scheduled_send_at'];

function answerSaved(req, res, { what, did }) {
  const send = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 300) return send(body);
    const invoice = body.invoice || body;
    void ring(req, { invoice, what, did: did(invoice) });
    return send(body.invoice ? { ok: true, invoice: pick(invoice, SAVED_KEYS) } : pick(invoice, SAVED_KEYS));
  };
}

const CHANGED = 'This invoice changed. Open it again.';
const refuseNothingDue = ({ total }) => { if (total !== undefined && !(Number(total) > 0)) throw refused('This leaves nothing to pay. Ask the office.'); };

// The form's lines, each with only the form's fields, and something charged for, as the form itself asks. A line keeps a visit's own
// id, which pay and job costs go by, only if it is that line on the stored bill. Its price is no longer what was booked, so
// `off_booking`: a technician charges a saved card for the booked visit only (technician-visit-scope.js).
function formLines(value, stored = []) {
  const lines = linesOf(value);
  const named = (line) => typeof line?.description === 'string' && line.description.trim() !== '' && Number(line.quantity ?? 1) > 0;
  const known = ({ client_id: lineId }) => !/^(discount_)?scheduled_/.test(lineId) || stored.some((line) => line.client_id === lineId);
  if (!Array.isArray(lines) || !lines.every(named) || !lines.some((line) => line._kind !== 'discount' && Number(line.unit_price) > 0)) throw refused('Add at least one line item.');
  if (!lines.every(known)) throw refused(CHANGED);
  return lines.map((line) => ({ ...pick(line, LINE_KEYS), off_booking: true }));
}

// A line may name a home the technician may see: their customer's main one, or one on their route. Asked inside the save.
async function refuseOtherHomes(trx, req, customerId, lines, refusal) {
  const named = lines.map((line) => line.property_id).filter(Boolean);
  if (!named.length) return;
  const homes = await require('./customers/tech-customer-home').homesOnRoute(req, customerId, await trx('customer_properties').where({ customer_id: customerId, active: true }), trx, { lock: true });
  if (!named.every((id) => homes.some((home) => home.id === id))) throw refused(refusal);
}
const OTHER_HOME = 'That home is not on your route. Ask the office.';

// Which of these invoices they may edit. An annual prepay is the office's, and some older ones do not say so themselves.
async function editableIds(conn, invoices) {
  const prepaid = await conn('annual_prepay_terms').whereIn('prepay_invoice_id', invoices.map(({ id }) => id)).pluck('prepay_invoice_id');
  return new Set(invoices.filter((invoice) => canEdit(invoice) && !prepaid.includes(invoice.id)).map(({ id }) => id));
}

// A note that names an accepted estimate says its charges are on this bill: only our own code and the office write or change one.
const namesEstimate = (notes) => ACCEPT_MINT_NOTE_RE.test(notes) || Boolean(require('./setup-fee-alert-reconcile').acceptedEstimateIdFromNotes(notes));
const ESTIMATE_NOTE = 'That note ties this bill to an estimate. Ask the office to change it.';

async function techInvoiceCreate(req, res, next) {
  try {
    const tech = billingTech(req);
    if (!tech) return next();
    const { customerId, serviceRecordId, notes } = req.body;
    if (serviceRecordId && !await db('service_records').where({ id: serviceRecordId, customer_id: customerId }).first('id')) return res.status(404).json({ error: 'Not found' });
    if (namesEstimate(notes)) throw refused(ESTIMATE_NOTE);
    const lineItems = formLines(req.body.lineItems);
    req.body = { ...pick(req.body, CREATE_BODY), lineItems };
    req.techHold = async (trx, { id, total }) => {
      await holdTheirs(trx, tech, id, 'create');
      refuseNothingDue({ total });
      await refuseOtherHomes(trx, req, customerId, lineItems, OTHER_HOME);
    };
    answerSaved(req, res, { what: 'created invoice', did: ({ total }) => `billed ${money(total)}` });
    return next();
  } catch (err) { return next(err); }
}

async function techInvoiceEdit(req, res, next) {
  try {
    const tech = billingTech(req);
    if (!tech) return next();
    const { id } = req.params;
    const { edit_version: opened } = req.body;
    req.body = pick(req.body, EDIT_BODY);
    const stored = await invoiceRow(id);
    // That note is not on their form, so the form sends none.
    if (isAcceptMintNote(stored.notes) && !req.body.notes) delete req.body.notes;
    const { notes = stored.notes } = req.body;
    if (notes !== stored.notes && [notes, stored.notes].some(namesEstimate)) throw refused(ESTIMATE_NOTE);
    if (req.body.line_items !== undefined) req.body.line_items = formLines(req.body.line_items, linesOf(stored.line_items));
    req.techHold = async (trx, change) => {
      await holdTheirs(trx, tech, id, 'edit');
      const now = await invoiceRow(id, trx);
      if (!(await editableIds(trx, [now])).has(id)) throw refused('This invoice is the office\'s to edit.');
      // What their form was opened on, and what was judged above, is what is being changed: one left open does not undo what the
      // office changed since.
      if ([opened, stored.updated_at.toISOString()].some((version) => version !== now.updated_at.toISOString())) throw refused(CHANGED);
      refuseNothingDue(change);
      await refuseOtherHomes(trx, req, now.customer_id, linesOf(now.line_items), 'This invoice charges for a home off your route. Ask the office to edit it.');
      await refuseOtherHomes(trx, req, now.customer_id, req.body.line_items || [], OTHER_HOME);
    };
    answerSaved(req, res, { what: 'changed invoice', did: ({ total }) => `made changes (${money(total)})` });
    return next();
  } catch (err) { return next(err); }
}

const techInvoiceSchedule = (req, res, next) => {
  if (!billingTech(req)) return next();
  req.body = pick(req.body, ['scheduledFor']);
  answerSaved(req, res, { what: 'scheduled invoice', did: ({ scheduled_send_at: at, total }) => `set ${money(total)} to send ${formatETDate(new Date(at))} at ${formatETTime(new Date(at))}` });
  return next();
};
// The schedule itself, on the locked invoice. It is not theirs when nothing would be left to ask for, as with a send.
// When its time comes it is the business's send, like one the office set: the sender checks again who pays, a dispute, a hold and
// what is still owed, and it goes out whoever the customer's technician is by then. The admins heard of it when it was set.
const scheduleTheirs = (req, update) => onTheirInvoice(req, 'schedule', async (trx) => {
  const refusal = trx && await refuseSend(trx, billingTech(req), await invoiceRow(req.params.id, trx));
  if (refusal) throw refused(refusal);
  return update(trx || db);
});

// Whose customer it is, everything that says who pays it, what was paid and where the receipt goes, as one row: none once they are off the technician's route.
const receiptStanding = (tech, id) => db('invoices as i').join('customers as c', 'c.id', 'i.customer_id').where('i.id', id)
  .whereNull('c.deleted_at').whereExists(technicianCurrentVisitFilter(tech, db('scheduled_services').whereRaw('scheduled_services.customer_id = i.customer_id').select(db.raw('1'))))
  .select('i.customer_id', 'i.scheduled_service_id', 'i.service_record_id', 'i.visit_completion_packet_id', 'i.payer_id', 'i.payer_statement_id', 'i.scheduled_send_error', 'c.payer_id as customer_payer',
    'i.status', 'i.total', 'i.credit_applied', 'i.amount_paid', 'i.paid_at', 'c.email', 'c.phone',
    db.raw("(SELECT md5(string_agg(concat_ws(':', p.id, p.status, p.amount, p.refund_amount), ',' ORDER BY p.id)) FROM payments p WHERE p.customer_id = i.customer_id) AS paid"),
    db.raw('(SELECT md5(n::text) FROM notification_prefs n WHERE n.customer_id = i.customer_id) AS sent_to'),
    db.raw("(SELECT md5(string_agg(s.id::text || COALESCE(s.payer_id::text, '-') || s.self_pay_override::text, ',' ORDER BY s.id)) FROM scheduled_services s WHERE s.customer_id = i.customer_id) AS visit_payers"),
    db.raw('(SELECT r.scheduled_service_id FROM service_records r WHERE r.id = i.service_record_id) AS record_visit'),
    db.raw("(SELECT md5(string_agg(m.scheduled_service_id::text, ',' ORDER BY m.scheduled_service_id)) FROM visit_completion_packet_items m WHERE m.packet_id = i.visit_completion_packet_id) AS billed_together"),
    db.raw(`(SELECT md5(string_agg(p.id::text || p.active::text, ',' ORDER BY p.id)) FROM payers p
      WHERE p.id = c.payer_id OR p.id IN (SELECT payer_id FROM scheduled_services WHERE customer_id = i.customer_id)) AS payers_active`));

// The same for a receipt: `expect` is asked again under the receipt's own claim and before each message.
function techReceiptProof(req) {
  const tech = billingTech(req);
  if (!tech) return {};
  let standing;
  let going;
  const theirs = async ({ ownClaimToken }) => {
    // The first answer is the one both messages are held to.
    const now = JSON.stringify(await receiptStanding(tech, req.params.id));
    if (now !== (standing ??= now)) return null;
    const invoice = await invoiceRow(req.params.id);
    going ??= { ...await require('./intelligence-bar/closeout-repair-tools').receiptRecipients(invoice.id, db, { resend: true, ownClaimToken }), email: await freshInvoiceEmailAddress(db, invoice.customer_id) };
    const refusal = await proveTheirs(db, tech, invoice, 'send a receipt for');
    return refusal ? null : { theirs: true };
  };
  // A receipt takes a while to draw, so as each message is handed over nothing in that row may have moved. It is read on the
  // send lock's own session: the handoff already holds a pooled connection.
  const matches = async (facts, query) => {
    const there = { email: () => String(facts.to).trim().toLowerCase() === going.email, sms: () => digits(facts.to) === digits(going.phone), app: () => true }[facts.channel];
    if (!there?.() || Number(facts.amount).toFixed(2) !== Number(going.amount).toFixed(2)) return false;
    const { sql, bindings } = receiptStanding(tech, req.params.id).toSQL().toNative();
    const { rows } = await query(sql, bindings);
    return rows.length === 1 && JSON.stringify(rows) === standing;
  };
  return { expect: { approved: { theirs: true }, rederive: theirs, matches } };
}

// What the technician is told of a receipt. The admins hear of one that went out by either way.
async function techReceiptAnswer(req, answer) {
  if (answer?.sms?.ok || answer?.email?.ok) await ring(req, { invoiceId: req.params.id, what: 'sent receipt', did: 'sent the customer the receipt' });
  return techSendAnswer(answer);
}

// Reminders: paused while they run, resumed while paused. Ones the office stopped, or that finished, are not theirs to start.
const REMINDERS = {
  pause: { from: ['active', 'autopay_hold'], to: 'paused', did: 'paused the reminders' },
  resume: { from: ['paused', 'autopay_hold'], to: 'active', did: 'turned the reminders back on' },
};
const techReminders = (control) => async (req, res, next) => {
  try {
    if (!isTechnicianRequest(req)) return next();
    const { from, to, did } = REMINDERS[control];
    const seq = await db('invoice_followup_sequences').where({ invoice_id: req.params.id }).first();
    const changed = { error: 'These reminders changed. Open the invoice again.' };
    if (!from.includes(seq?.status)) return res.status(409).json(changed);
    const approved = { sequenceId: seq.id, status: seq.status, stepIndex: seq.step_index };
    const { pauseSequence, resumeSequence } = require('./invoice-followups');
    const reason = String(req.body?.reason || '').trim().slice(0, 200);
    const out = await onTheirInvoice(req, 'change the reminders of', async (trx) => {
      const result = control === 'pause'
        ? await pauseSequence(req.params.id, { reason, adminId: req.technicianId, approved, conn: trx })
        : await resumeSequence(req.params.id, trx, { approved });
      if (result?.previewChanged) return result;
      // Auto Pay still collects it, or every reminder has gone out: nothing changes.
      const { status } = await trx('invoice_followup_sequences').where({ id: seq.id }).first('status');
      if (status !== to) throw refused('The reminders stay off for this invoice. Ask the office.');
      return result;
    });
    if (out?.previewChanged) return res.status(409).json(changed);
    await ring(req, { invoiceId: req.params.id, what: 'invoice reminders', did });
    return res.json({ ok: true });
  } catch (err) { return next(err); }
};

// What the reminders panel shows, without what the office wrote as the reason.
const remindersForCaller = (req, body) => (isTechnicianRequest(req) ? {
  ...body,
  sequence: body.sequence && pick(body.sequence, ['id', 'status', 'step_index', 'touches_sent', 'next_touch_at', 'last_touch_at', 'autopay_failures_observed']),
  customerSchedule: body.customerSchedule && pick(body.customerSchedule, ['customerId', 'controllable', 'status', 'stepIndex', 'stepLabel', 'invoiceCount', 'nextTouchAt']),
} : body);

// Every overdue bill of one customer at once, on their own page (combined reminders).
async function onTheirCustomer(req, control, run) {
  const customerId = req.params.id;
  const answer = await whileOnRoute(billingTech(req), customerId, run);
  if (answer.status === 200 && REMINDERS[control]) await ring(req, { customerId, what: 'reminders', did: REMINDERS[control].did });
  return answer;
}

module.exports = { ring, linesOf, namesEstimate, ESTIMATE_NOTE, techInvoiceCreate, techInvoiceEdit, techInvoiceSchedule, scheduleTheirs, onTheirCustomer, techInvoices, techInvoiceList, wantsFullInvoice, answerFullInvoice, mayActOnInvoice, mayRecordPayment, lockedInvoiceCheck, onTheirInvoice, techInvoiceSend, techReceiptAnswer, techReceiptProof, techReminders, remindersForCaller };
