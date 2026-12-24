// Shared by claim, finalization, and provider-boundary checks.
const crypto = require('crypto');
const SEND_CLAIMABLE_STATUSES = ['draft', 'scheduled', 'sent', 'viewed', 'overdue'];
const SEND_FINALIZABLE_STATUSES = [...SEND_CLAIMABLE_STATUSES, 'sending'];

/**
 * Pure invoice helpers — no DB, no Stripe SDK, no Twilio.
 *
 * Encodes the audit invariants the unit tests pin:
 *   - INVOICE_UPDATE_ALLOWED_FIELDS: status (and other money columns)
 *     must NEVER be writable through the generic PUT /admin/invoices/:id
 *     endpoint. State transitions go through the explicit /void,
 *     /charge-card, /record-payment, /archive, /unarchive routes.
 *   - assertInvoiceVoidable: paid / processing invoices stay non-
 *     voidable so an admin click can't erase revenue.
 *
 * Imported by services/invoice.js and the audit unit tests.
 */

const INVOICE_UPDATE_ALLOWED_FIELDS = Object.freeze([
  'title', 'notes', 'email_message', 'due_date', 'line_items', 'tax_rate',
]);

const INVOICE_UNCOLLECTIBLE_STATUSES = Object.freeze([
  'paid',
  'prepaid',
  'processing',
  'void',
  'refunded',
  'canceled',
  'cancelled',
]);

// A visit in one of these states never ran and never will — an invoice
// still pointing at it must NOT take money (settlement, credit, prepaid
// stamps). The cancel paths void such invoices post-commit; a writer that
// wins the race against that void would otherwise leave money attached to
// a visit that never happens. Checked by the writers UNDER their row lock,
// so a cancel that commits first is always seen (#3878 r2/r5 windows).
// 'completed' is deliberately absent (normal billing) and so is
// 'rescheduled' (a pending reschedule REQUEST parks the same row).
const VISIT_NEVER_RAN_STATUSES = Object.freeze(['cancelled', 'canceled', 'no_show', 'skipped']);

// Read the linked visit's status under the caller's transaction (FOR UPDATE
// — same lock the settlement paths already take on the visit) and return
// the terminal status when the invoice must refuse money, else null.
//
// NOWAIT (Codex #3882 r3 P2, same reasoning as click-estimate-mint's
// lineage lock): the callers hold the invoice lock here, while the schedule
// edit's re-service conversion holds the visit and then waits on the same
// invoice (admin-schedule voidConversionInvoicesRestoringCredits). Both
// orders exist in the repo, so no ordering closes every cycle; what removes
// the deadlock is never WAITING on the visit while holding the invoice. A
// held visit row means staff is editing that very visit right now — PG
// answers 55P03 immediately and the caller's transaction rolls back whole;
// the operator retries once the edit lands.
async function lockVisitForSettlement(trx, scheduledServiceId, columns) {
  try {
    return await trx('scheduled_services').where({ id: scheduledServiceId }).forUpdate().noWait().first(...columns);
  } catch (err) {
    if (err?.code !== '55P03') throw err;
    const busy = new Error("This invoice's visit is being edited right now — nothing was recorded. Retry in a moment.");
    busy.statusCode = 409; busy.isOperational = true; busy.code = 'visit_busy';
    throw busy;
  }
}

// The pure half of visitRefusesSettlement: the visit status when it never ran, else null.
function neverRanVisitStatus(rawStatus) {
  const status = invoiceStatusKey(rawStatus);
  return VISIT_NEVER_RAN_STATUSES.includes(status) ? status : null;
}

async function visitRefusesSettlement(trx, scheduledServiceId) {
  if (!scheduledServiceId) return null;
  const visit = await lockVisitForSettlement(trx, scheduledServiceId, ['id', 'status']);
  return neverRanVisitStatus(visit?.status);
}

function invoiceStatusKey(status) {
  return String(status || '').trim().toLowerCase();
}

/**
 * The amount a customer must actually pay for an invoice: its total minus any
 * account credit already applied (credit_applied) and any partial payment
 * already received (amount_paid, owner 2026-10-29). Computed in integer cents
 * to avoid float drift, clamped at 0. This is the canonical "charge base" —
 * every Stripe/Terminal/autopay charge path and the webhook amount-verification
 * must price from THIS, not raw invoice.total, or a credit-applied or
 * part-paid invoice over-collects (admin apply-credit forbids partials for
 * exactly this reason). Callers must select amount_paid beside credit_applied:
 * a missing column reads as 0.
 */
function invoiceAmountDue(invoice) {
  const totalCents = Math.round((Number(invoice && invoice.total) || 0) * 100);
  const creditCents = Math.round((Number(invoice && invoice.credit_applied) || 0) * 100);
  const paidCents = Math.round((Number(invoice && invoice.amount_paid) || 0) * 100);
  return Math.max(0, totalCents - creditCents - paidCents) / 100;
}

// Estimate-deposit credit an invoice carries, in cents: the absolute amounts of
// its ledger-backed `deposit_credit` line items (the application record
// create() writes; voidInvoice's restore sums the same lines). Deposit credit
// is prior payment, not a discount, and has no column of its own.
function invoiceDepositCreditCents(invoice) {
  let items = [];
  try {
    const raw = invoice && invoice.line_items;
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    items = Array.isArray(arr) ? arr : [];
  } catch { items = []; }
  return items
    .filter((item) => item?.category === 'deposit_credit')
    .reduce((sum, line) => sum + Math.abs(Math.round(Number(line.amount ?? line.unit_price ?? 0) * 100)), 0);
}

// What the invoice itself bills, in cents, before any card surcharge: the
// expression InvoiceService.create() stores as `total` (and the draft-edit
// recompute, calculateUpdateFinancials, repeats): max(0, subtotal - discount +
// tax - applied deposit credit). A settled total can never honestly be lower.
function invoicePrincipalCents(invoice) {
  const netCents = Math.round(((Number(invoice && invoice.subtotal) || 0)
    - (Number(invoice && invoice.discount_amount) || 0) + (Number(invoice && invoice.tax_amount) || 0)) * 100);
  return Math.max(0, netCents - invoiceDepositCreditCents(invoice));
}

function isInvoiceCollectibleStatus(status) {
  return !INVOICE_UNCOLLECTIBLE_STATUSES.includes(invoiceStatusKey(status));
}

// A combined-visit packet invoice whose Bill-To moved to a third-party payer
// AFTER the homeowner already held a pay link (sent / viewed / overdue) cannot
// be recalled: withdrawPacketInvoiceForPayer leaves the status collectible and
// payer_id NULL, and records the withdrawal ONLY in this stamp
// (`payer_billed:<payerId>[:hold]`, cleared by reconcileWithdrawnPacketInvoices
// when ownership returns to self-pay).
//
// Collectibility is therefore not a property of `status` alone. Rather than ask
// every money seam to re-derive it — the public pay routes, the saved-card
// charges, admin manual payment, credit application — the one gate they all
// already share reads the stamp here. That keeps the invariant in a single
// place instead of a convention each new collection path has to remember.
const PACKET_WITHDRAWN_SEND_ERROR = /^payer_billed:/;
// An unpaid invoice held for office billing review because its visit completed
// a chemical area add-on with no recorded product application (owner 2026-11-26).
// Enforced across follow-up reminders, automated collection, and pay-link delivery
// until the office reviews and explicitly sends or edits/clears the hold.
const CHEMICAL_ADDON_HOLD_SEND_ERROR = /^chemical_addon_review:/;

function chemicalAddonHoldStamp(serviceId) {
  return `chemical_addon_review:${serviceId}`;
}

// The stale-send recovery parks an ambiguous claim here: status `scheduled`
// with a NULL scheduled_send_at (so no worker picks it up) and this text as
// the operator's evidence. A withdrawal has to preserve that state — the row
// may already have reached the customer — instead of turning it into a fresh
// draft the release would re-queue.
// Every writer that CLEARS scheduled_send_error must keep a `payer_billed:`
// withdrawal stamp: the stamp is the only record that a combined-visit
// invoice's Bill-To moved to a third-party payer while the homeowner already
// held its pay link, and clearing it makes the invoice collectible from the
// homeowner again (Codex #4311 r29 P0). Use in place of `scheduled_send_error:
// null`; a row with no stamp still ends up NULL.
/**
 * The freshest ownership verdict, as a sendCustomerMessage preDispatchCheck:
 * the canonical sender runs it immediately before provider preparation, which
 * is the last point a dunning rail can abort without holding a lock across
 * provider I/O (Codex #4311 r42 P1). Fail closed — an unreadable row blocks
 * the send, because "cannot tell" and "self-pay" are not the same answer.
 */
function selfPayAtDispatch(invoiceId, database) {
  return async () => {
    try {
      const live = await database('invoices').where({ id: invoiceId }).first('payer_id', 'scheduled_send_error');
      if (!live) return { ok: false, code: 'INVOICE_UNREADABLE', reason: 'invoice could not be re-read before dispatch' };
      if (live.payer_id || invoiceWithdrawnFromCustomer(live)) {
        return { ok: false, code: 'INVOICE_PAYER_BILLED', reason: 'invoice is billed to a third-party payer' };
      }
      if (invoiceHeldForChemicalReview(live)) {
        return { ok: false, code: 'INVOICE_CHEMICAL_ADDON_HOLD', reason: 'invoice is held for office chemical add-on review' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, code: 'INVOICE_UNREADABLE', reason: err.message };
    }
  };
}

function preserveWithdrawalStamp(database) {
  return database.raw(
    "CASE WHEN scheduled_send_error LIKE 'payer_billed:%' OR scheduled_send_error LIKE 'chemical_addon_review:%' THEN scheduled_send_error ELSE NULL END",
  );
}

// A bill's first delivery never carries a due date before the day it goes out (owner 2026-11-06,
// "fix"). The mint already refuses one (utils/invoice-due-base-day.js: never before today), but a
// bill that waits as a draft or a scheduled send (a review hold, a parked send, an annual prepay
// sent days after its term started) kept its old day and reached the customer already past due,
// so the overdue and collections surfaces counted it late from its first day. This is the due_date
// value for the UPDATE that claims or stamps a first delivery: Postgres reads every column in it
// from the row as it was before the UPDATE, so only a draft, scheduled or claimed row with no
// delivery stamp and a due date before `today` moves, to `today`. A delivered row (a resend), a
// due date on or after today and a NULL due date keep their value. The reminder start does not
// change: a due day on or before the send day already counts from the send (invoice-followups.js
// newSequenceAnchor). A send that fails after its claim leaves the new day on the undelivered
// draft; its next delivery moves it again.
function firstDeliveryDueDate(database, today) {
  return database.raw(
    "CASE WHEN status IN ('draft', 'scheduled', 'sending') AND sent_at IS NULL AND sms_sent_at IS NULL"
      + " AND email_sent_at IS NULL AND due_date < ?::date THEN ?::date ELSE due_date END",
    [today, today],
  );
}

// The same rule on a row already read, for a caller that must show or confirm the due date a first delivery will
// carry BEFORE its claim (a held WDO send's preview and fingerprint): the date firstDeliveryDueDate would write.
function firstDeliveryDueDateOf(invoice, today) {
  const due = invoice?.due_date ? require('../utils/date-only').dateOnlyString(invoice.due_date) : null;
  const undelivered = ['draft', 'scheduled', 'sending'].includes(String(invoice?.status || ''))
    && !invoice.sent_at && !invoice.sms_sent_at && !invoice.email_sent_at;
  return undelivered && due && due < today ? today : due;
}

// The accepted-Text/pending-Email marker on scheduled_send_error (matched everywhere by
// prefix): the queue's sender treats the Text leg as delivered and sends only the Email.
// A combined-visit invoice whose link rides the visit summary text is scheduled under it
// from the start (visit-completion-packets.js).
const BILLING_EMAIL_PENDING_AFTER_CHANNEL_ACCEPTED = 'BILLING_EMAIL_PENDING_AFTER_CHANNEL_ACCEPTED';
// The same marker for an invoice whose Text leg is carried by the visit summary text: the
// suffix says the Email is then the customer's only guaranteed path to the link, so a failed
// Email is retried (the queue's own attempt cap) instead of finalizing the invoice as sent.
const SUMMARY_TEXT_CARRIED_ERROR = `${BILLING_EMAIL_PENDING_AFTER_CHANNEL_ACCEPTED}:visit_summary`;
// The planned state that precedes it: the Text leg belongs to the visit summary text, which has
// not been accepted yet. The queue's sender never texts the invoice and does NOT count the Text
// leg as delivered (no BILLING_EMAIL_PENDING... prefix on purpose); it is promoted to the
// carried marker above only when the summary's link-bearing text is accepted.
const SUMMARY_TEXT_PLANNED_ERROR = 'SUMMARY_TEXT_PLANNED';

// The scheduled-send queue's own send claim is told apart from an operator's by its token: the
// column is a uuid, so the queue's tokens are version-8 uuids (the version nibble is '8'), which
// nothing else generates. The visit summary needs the difference: a planned invoice claimed by the
// queue sends email only (the summary text still carries the link), while any other claim on the
// invoice may text it.
function newQueueSendClaimToken() {
  return require('crypto').randomUUID().replace(/^(.{14})./, '$18');
}
function isQueueSendClaimToken(token) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-/i.test(String(token || ''));
}

const STALE_SEND_PARK_ERROR = 'Recovered from stale sending claim — delivery unverified; check whether the customer received it, then resend or re-schedule manually';

// The stale-claim review hold, read back from the park above: a row parked
// there is `scheduled` with a NULL scheduled_send_at (out of the due query)
// and this exact text in scheduled_send_error. Matched by prefix off the ONE
// constant above (never a second re-typed string) so the write and the read
// can't drift apart. An automatic claimant (no operatorInitiated) must
// honor this hold; only a deliberate operator Resend is the way off it —
// gated in claimInvoiceForSend.
function isStaleClaimReviewHold(invoice) {
  return !!invoice
    && invoice.status === 'scheduled'
    && invoice.scheduled_send_at == null
    && typeof invoice.scheduled_send_error === 'string'
    && invoice.scheduled_send_error.startsWith(STALE_SEND_PARK_ERROR);
}

function staleClaimReviewHoldError(invoiceId) {
  const e = new Error(`Invoice ${invoiceId} is not sendable — parked under a stale-claim review hold (delivery unverified); an operator must review and resend`);
  e.code = 'stale_claim_review_hold';
  return e;
}

function invoiceWithdrawnFromCustomer(invoice) {
  return !!invoice
    && typeof invoice === 'object'
    && PACKET_WITHDRAWN_SEND_ERROR.test(String(invoice.scheduled_send_error || ''));
}

function invoiceHeldForChemicalReview(invoice) {
  return !!invoice
    && typeof invoice === 'object'
    && CHEMICAL_ADDON_HOLD_SEND_ERROR.test(String(invoice.scheduled_send_error || ''));
}

/**
 * Does the refunded Stripe payment still OWN this invoice? (B03 — the
 * single-invoice twin of the combined refund path's codex r36 P1 guard.)
 *
 * A dispute-created reopen clears the invoice's PaymentIntent, and a
 * REPLACEMENT payment can then pay it, leaving the invoice row pointing at the
 * replacement. A full refund of the ORIGINAL (reinstated) charge must not
 * terminalize that invoice, hand back credit the replacement still consumes,
 * or cancel prepay coverage the replacement is paying for.
 *
 * The invoice row is the authority, and the CHARGE is the stronger pointer.
 * When the invoice carries a stripe_charge_id and the refunded payment has a
 * charge id, they must be equal: the reconcile route stamps
 * invoices.stripe_charge_id for a charge-only payment and deliberately leaves
 * any older PaymentIntent on the row, so a replacement charge can sit beside
 * the ORIGINAL payment's stale PI — matching on that PI would hand the
 * replacement-paid invoice back to the original. Every settle write restamps
 * the charge pointer (to the new charge, or to null), so a non-null one is
 * always the current owner. Only when the charges cannot be compared (the
 * invoice has none yet — a refund arriving before settlement — or the payment
 * has none) does the PaymentIntent decide. An invoice pointing at neither
 * (including one whose pointers a dispute reopen cleared) is not owned by
 * this payment. A payment with no Stripe identity at all has nothing to
 * compare, so it keeps the legacy answer.
 */
function refundedPaymentOwnsInvoice(invoice, { paymentIntentId, chargeId } = {}) {
  if (!invoice) return false;
  const pi = paymentIntentId ? String(paymentIntentId) : null;
  const charge = chargeId ? String(chargeId) : null;
  if (!pi && !charge) return true;
  const invoicePi = invoice.stripe_payment_intent_id ? String(invoice.stripe_payment_intent_id) : null;
  const invoiceCharge = invoice.stripe_charge_id ? String(invoice.stripe_charge_id) : null;
  if (charge && invoiceCharge) return invoiceCharge === charge;
  return !!pi && invoicePi === pi;
}

// Codex round-23 P1: ONE definition of "a collectible invoice the HOMEOWNER owes" shared by the SMS context
// (outstanding balance, open invoice, Zelle-target list, invoice-status facts), the settlement / obligation
// checks and the drafter's invoice-status map. Status must be one a customer can still be asked to pay
// (sent / viewed / overdue — see the note below on partially_paid), the invoice must not be payer-billed (payer_id) or WITHDRAWN to a
// payer (stamp only), and `hasCollectibleAmountDue` adds a positive amount due (total minus applied credit).
// Codex round-36 P1: EXACTLY the statuses /api/billing/balance (the customer portal) sums as owed. A partially_paid
// invoice is NOT among them (a billing product decision this module does not change), so the SMS grounding balance
// agrees with the portal and treats a partially_paid invoice with an amount due as an UNCOUNTED obligation instead
// (isUncountedPartialDueInvoice): settlement claims fail closed on it, unpaid claims bind through the invoice status.
const OWN_COLLECTIBLE_INVOICE_STATUSES = Object.freeze(['sent', 'viewed', 'overdue']);
const PARTIALLY_PAID_STATUS = 'partially_paid';
// Codex round-49 P1: a statement-accrued child (payer_statement_id, payer_id NULL) is the payer's - the pay page and the portal's Pay
// Now list treat it so - never the homeowner's debt.
const isStampedPayerInvoice = (invoice) => !!(invoice.payer_id || invoice.payer_statement_id);
function isUncountedPartialDueInvoice(invoice) {
  return !!invoice
    && !isStampedPayerInvoice(invoice)
    && invoiceStatusKey(invoice.status) === PARTIALLY_PAID_STATUS
    && !invoiceWithdrawnFromCustomer(invoice)
    && !invoiceHeldForChemicalReview(invoice)
    && invoiceAmountDue(invoice) > 0;
}
function isCollectibleOwnInvoice(invoice) {
  return !!invoice
    && !isStampedPayerInvoice(invoice)
    && OWN_COLLECTIBLE_INVOICE_STATUSES.includes(invoiceStatusKey(invoice.status))
    && !invoiceWithdrawnFromCustomer(invoice)
    && !invoiceHeldForChemicalReview(invoice);
}
function hasCollectibleAmountDue(invoice) {
  return isCollectibleOwnInvoice(invoice) && invoiceAmountDue(invoice) > 0;
}

// Takes the invoice ROW — the only shape that can see the withdrawal stamp.
// There is deliberately no status-string overload (Codex #4311 r27 P2,
// AGENTS.md: no compatibility shims for callers this repo controls): a second
// internal contract that silently skips the withdrawal check would let the
// payer-owned collection bug back in the first time a new seam followed the
// old shape. Every call site in this repo passes the row; anything else is a
// programming error and fails loudly rather than collecting.
function assertInvoiceCollectible(invoice) {
  if (!invoice || typeof invoice !== 'object') {
    throw new Error('assertInvoiceCollectible requires the invoice row (a status string cannot show a payer withdrawal)');
  }
  const row = invoice;
  const status = invoiceStatusKey(row.status);
  if (status === 'paid') {
    throw new Error('Invoice already paid');
  }
  if (status === 'prepaid') {
    throw new Error('Invoice is already prepaid');
  }
  if (status === 'processing') {
    throw new Error('Bank payment is already processing');
  }
  if (status === 'void') {
    throw new Error('Invoice is void and cannot be paid');
  }
  if (status === 'refunded') {
    throw new Error('Invoice has been refunded and cannot be paid');
  }
  if (status === 'canceled' || status === 'cancelled') {
    throw new Error('Invoice is canceled and cannot be paid');
  }
  // Checked last so a terminal status still reports its own, more accurate
  // reason (a withdrawal never stamps a terminal row, but a row that settled
  // between the withdrawal and this read can carry both).
  assertInvoiceNotWithdrawnFromCustomer(row);
  assertInvoiceNotHeldForChemicalReview(row);
}

// The withdrawal half of assertInvoiceCollectible on its own, for the seams
// that deliberately let a terminal status through (the /confirm rails accept
// an already-`paid` row so a replayed PaymentIntent returns its recorded
// payment idempotently). Those call sites gate assertInvoiceCollectible on a
// terminal-status list, which is exactly the set a withdrawn invoice is NOT
// in — `sent`/`viewed`/`overdue` with a NULL payer_id — so the row-aware gate
// never ran for them. Call this AFTER the terminal-status handling so a
// settled row still reports its own reason first.
function assertInvoiceNotWithdrawnFromCustomer(invoice) {
  if (invoiceWithdrawnFromCustomer(invoice)) {
    throw new Error('This visit is now billed to a third-party payer and is no longer payable here');
  }
}

function assertInvoiceNotHeldForChemicalReview(invoice) {
  if (invoiceHeldForChemicalReview(invoice)) {
    const err = new Error('This invoice is held for office billing review of a chemical area add-on');
    err.code = 'INVOICE_CHEMICAL_ADDON_HOLD';
    throw err;
  }
}

function assertInvoiceNotWithdrawnOrHeld(invoice, { allowChemicalReviewReconcile = false } = {}) {
  assertInvoiceNotWithdrawnFromCustomer(invoice);
  if (!allowChemicalReviewReconcile) assertInvoiceNotHeldForChemicalReview(invoice);
}

function assertInvoiceVoidable(currentStatus) {
  if (currentStatus === 'paid') {
    const err = new Error('Cannot void a paid invoice — issue a refund instead');
    // Codex round-3 audit P0 follow-up: tagged so a caller with its OWN
    // "genuinely unsettled" requirement (e.g. voidInvoice's
    // requireUnsettled option, termite-annual-renewal-charge.js's grace
    // lapse) can classify this refusal as a DURABLE settlement without
    // string-matching the message — purely additive; every existing
    // caller is unaffected.
    err.code = 'INVOICE_ALREADY_PAID';
    throw err;
  }
  // 'prepaid' IS voidable: the void path returns the applied account credit to
  // the customer's balance (restoreAccountCreditForVoidedInvoice), so it is no
  // longer stranded. (Cash-backed prepayments book a payment row at issuance and
  // are caught by the in-flight/paid guards above and the void path's own
  // payment_recorded_at check.)
  if (currentStatus === 'processing') {
    const err = new Error('Cannot void an invoice with a payment in flight — wait for it to settle, then refund if needed');
    err.code = 'INVOICE_PAYMENT_IN_FLIGHT';
    throw err;
  }
  // 'sending' is a live send claim: the provider call may still be in
  // flight, and its finalize accepts draft/scheduled/sending rows — voiding
  // here (and possibly unvoiding to draft) would let that in-flight send
  // deliver the stale pre-void message and flip the restored draft back to
  // sent. The claim clears in seconds; refuse and retry (Codex #3493 r10).
  if (currentStatus === 'sending') {
    const err = new Error('Cannot void this invoice — a send is already in progress; wait a moment and retry');
    err.code = 'INVOICE_SEND_IN_PROGRESS';
    throw err;
  }
}

/**
 * The " (Visa ending 4242)" clause customer-facing payment texts append after
 * an amount. One formatter for every sender (receipt SMS, combined completion
 * receipt, decline notice) so the card always reads the same; empty string
 * when either part is missing so templates can interpolate it unconditionally.
 */
function formatCardLine(brand, last4) {
  if (!brand || !last4) return '';
  const b = String(brand);
  return ` (${b.charAt(0).toUpperCase() + b.slice(1)} ending ${last4})`;
}

// A collection-fence throw that means "money may already be moving or owed
// reconciliation on this invoice" (an in-flight or ambiguous saved-card
// attempt, an orphan charge, a received deposit awaiting settlement) — as
// opposed to an unexpected failure (a DB error), which proves nothing either
// way. Customer-dunning callers exclude/skip on the former and HOLD on the
// latter, so the two must be told apart. Codes are the ones
// stripe.assertNoInvoiceChargeReconciliationPending and
// estimate-deposits.assertInvoiceDepositSettlementReady throw.
const COLLECTION_PENDING_FENCE_CODES = Object.freeze([
  'STRIPE_CHARGE_IN_PROGRESS',
  'STRIPE_AMBIGUOUS_OUTCOME',
  'STRIPE_CHARGED_DB_FAILED',
  'DEPOSIT_RECONCILIATION_REQUIRED',
]);
function isCollectionPendingFenceError(err) {
  if (!err) return false;
  return COLLECTION_PENDING_FENCE_CODES.includes(err.code) || err.reconciliationRequired === true;
}

// A digest of what a send would put in front of the customer: the gross total,
// the credit applied, the amount due and the line items. The Intelligence Bar pins
// it on its confirm card (with the row's updated_at) and claimInvoiceForSend
// refuses a claim whose row no longer matches, so an edit or a partial credit
// between the card and the claim cannot change the pay-link balance or the lines
// while the gross total stays equal.
function approvedInvoiceVersionDigest(invoice) {
  let lines = invoice && invoice.line_items;
  if (typeof lines === 'string') { try { lines = JSON.parse(lines); } catch { /* keep raw */ } }
  const payload = {
    total_cents: Math.round((Number(invoice && invoice.total) || 0) * 100),
    credit_cents: Math.round((Number(invoice && invoice.credit_applied) || 0) * 100),
    due_cents: Math.round(invoiceAmountDue(invoice) * 100),
    lines: lines === undefined ? null : lines,
    // The operator's own words that reach the customer: the email's personal message and the notes on the invoice / PDF.
    email_message: (invoice && invoice.email_message) || null,
    notes: (invoice && invoice.notes) || null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

// The invoice's attached files, as the send reads them (the delivery email points to them): oldest first.
async function loadInvoiceAttachmentRows(database, invoiceId) {
  return database('invoice_attachments').where({ invoice_id: invoiceId })
    .orderBy('created_at', 'asc').orderBy('id', 'asc').select('id', 'file_name', 'file_size_bytes', 'updated_at');
}
// One string for a set of attachments: id, name, size and edit time of each ('none' for no files).
function attachmentsFingerprint(rows) {
  if (!rows || !rows.length) return 'none';
  return rows.map((row) => [row.id, row.file_name, row.file_size_bytes, row.updated_at ? new Date(row.updated_at).getTime() : null].join('|')).join(';');
}
const digestOfFingerprint = (fingerprint) => crypto.createHash('sha256').update(String(fingerprint)).digest('hex').slice(0, 32);
const attachmentsFingerprintDigest = (rows) => digestOfFingerprint(attachmentsFingerprint(rows));

// An opaque digest of a set of lead ids (order-free), so an approval can pin the set without carrying the ids.
function leadSetDigest(ids) {
  return crypto.createHash('md5').update([...ids].map(String).sort().join(',')).digest('hex');
}

// The text of an invoice SMS as the Intelligence Bar pins it: the template that rendered and its body with the pay link replaced
// by a fixed token (the real short link is minted at send, so it cannot be known on the card). One function for the card, the
// claim and the text leg's handoff, so all three compare the same thing.
const INVOICE_SMS_PAY_LINK_TOKEN = '[pay link]';
function invoiceSmsDigest(rendered, payUrl) {
  if (!rendered || !rendered.body) return 'none';
  // The rendered text drops the link's https:// (sms-link-policy), so the link is looked for the way the text carries it.
  const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
  const normalized = payUrl
    ? String(rendered.body).split(String(payUrl)).join(INVOICE_SMS_PAY_LINK_TOKEN).split(stripSmsUrlScheme(String(payUrl))).join(INVOICE_SMS_PAY_LINK_TOKEN)
    : String(rendered.body);
  return crypto.createHash('sha256').update(`${rendered.renderedTemplateKey || ''}\n${normalized}`).digest('hex').slice(0, 32);
}

// ── attachment upload reservations (Intelligence Bar send fence) ──
// An upload writes to storage BEFORE it takes the invoice row lock to insert, so a send can claim, deliver and finalize in
// between. The upload therefore writes a durable reservation (an audit row on the invoice, no new column) before its first
// storage write. The Intelligence Bar's send claim refuses while a reservation is live, and the upload's insert refuses when the
// invoice's send episode moved since the reservation. A reservation ends with a release row, or expires.
const ATTACHMENT_UPLOAD_RESERVED = 'invoice.attachment_upload_reserved';
const ATTACHMENT_UPLOAD_RELEASED = 'invoice.attachment_upload_released';
const ATTACHMENT_UPLOAD_TTL_MS = 10 * 60 * 1000;

// The invoice's send episode: its delivery stamps. A delivery moves it; a claim that delivered nothing does not.
function invoiceDeliveryEpoch(invoice) {
  const at = (value) => (value ? new Date(value).getTime() : '');
  return [at(invoice && invoice.sent_at), at(invoice && invoice.sms_sent_at), at(invoice && invoice.email_sent_at)].join('|');
}

// Writes the reservation on the caller's handle (the upload's short transaction, invoice row locked).
async function reserveAttachmentUpload(database, invoice, { uploadedByTechId = null } = {}) {
  const reservationId = crypto.randomUUID();
  const metadata = {
    invoiceId: String(invoice.id), reservationId, epoch: invoiceDeliveryEpoch(invoice),
    expiresAtMs: Date.now() + ATTACHMENT_UPLOAD_TTL_MS, uploadedByTechId: uploadedByTechId || null,
  };
  await require('./audit-log').recordAuditEvent({
    actor_type: 'system', action: ATTACHMENT_UPLOAD_RESERVED, resource_type: 'invoices', resource_id: invoice.id, metadata, critical: true, trx: database,
  });
  return metadata;
}

async function releaseAttachmentUpload(database, reservation) {
  if (!reservation) return;
  await require('./audit-log').recordAuditEvent({
    actor_type: 'system', action: ATTACHMENT_UPLOAD_RELEASED, resource_type: 'invoices', resource_id: reservation.invoiceId,
    metadata: { invoiceId: reservation.invoiceId, reservationId: reservation.reservationId }, critical: true, trx: database,
  });
}

// True when a reservation for this invoice is unreleased and not expired.
async function attachmentUploadInFlight(database, invoiceId) {
  const row = await database('audit_log as r')
    .where({ 'r.resource_type': 'invoices', 'r.resource_id': invoiceId, 'r.action': ATTACHMENT_UPLOAD_RESERVED })
    .where('r.created_at', '>', new Date(Date.now() - ATTACHMENT_UPLOAD_TTL_MS))
    .whereNotExists(function released() {
      this.select(database.raw('1')).from('audit_log as d')
        .whereRaw('d.resource_id = r.resource_id')
        .where('d.action', ATTACHMENT_UPLOAD_RELEASED)
        .whereRaw("d.metadata->>'reservationId' = r.metadata->>'reservationId'");
    })
    .first('r.id');
  return Boolean(row);
}

// A visit booked by address only (customer_id NULL) has no customer to complete or bill:
// service_records.customer_id and invoices.customer_id are NOT NULL, so every writer refuses
// it up front with this ONE typed 409 instead of failing later on the constraint as a 500.
const VISIT_NO_CUSTOMER_CODE = 'visit_has_no_customer';
const VISIT_NO_CUSTOMER_MESSAGE = 'This visit has no customer yet. Link a customer before completing it.';
function visitHasNoCustomerError() {
  return Object.assign(new Error(VISIT_NO_CUSTOMER_MESSAGE), {
    status: 409, statusCode: 409, isOperational: true, code: VISIT_NO_CUSTOMER_CODE,
  });
}

module.exports = {
  VISIT_NO_CUSTOMER_CODE,
  VISIT_NO_CUSTOMER_MESSAGE,
  visitHasNoCustomerError,
  SEND_CLAIMABLE_STATUSES,
  SEND_FINALIZABLE_STATUSES,
  INVOICE_UPDATE_ALLOWED_FIELDS,
  STALE_SEND_PARK_ERROR,
  BILLING_EMAIL_PENDING_AFTER_CHANNEL_ACCEPTED,
  SUMMARY_TEXT_CARRIED_ERROR,
  SUMMARY_TEXT_PLANNED_ERROR,
  newQueueSendClaimToken,
  isQueueSendClaimToken,
  isStaleClaimReviewHold,
  staleClaimReviewHoldError,
  preserveWithdrawalStamp,
  firstDeliveryDueDate,
  firstDeliveryDueDateOf,
  selfPayAtDispatch,
  INVOICE_UNCOLLECTIBLE_STATUSES,
  VISIT_NEVER_RAN_STATUSES,
  visitRefusesSettlement,
  neverRanVisitStatus,
  lockVisitForSettlement,
  assertInvoiceCollectible,
  assertInvoiceNotWithdrawnFromCustomer,
  assertInvoiceNotHeldForChemicalReview,
  assertInvoiceNotWithdrawnOrHeld,
  assertInvoiceVoidable,
  isInvoiceCollectibleStatus,
  invoiceWithdrawnFromCustomer,
  invoiceHeldForChemicalReview,
  chemicalAddonHoldStamp,
  refundedPaymentOwnsInvoice,
  OWN_COLLECTIBLE_INVOICE_STATUSES,
  PARTIALLY_PAID_STATUS,
  isUncountedPartialDueInvoice,
  isCollectibleOwnInvoice,
  hasCollectibleAmountDue,
  invoiceAmountDue,
  approvedInvoiceVersionDigest,
  loadInvoiceAttachmentRows,
  attachmentsFingerprint,
  attachmentsFingerprintDigest,
  digestOfFingerprint,
  leadSetDigest,
  INVOICE_SMS_PAY_LINK_TOKEN,
  invoiceSmsDigest,
  invoiceDeliveryEpoch,
  reserveAttachmentUpload,
  releaseAttachmentUpload,
  attachmentUploadInFlight,
  invoiceDepositCreditCents,
  invoicePrincipalCents,
  formatCardLine,
  COLLECTION_PENDING_FENCE_CODES,
  isCollectionPendingFenceError,
};
