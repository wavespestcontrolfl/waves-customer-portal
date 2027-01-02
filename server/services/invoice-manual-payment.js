/**
 * Manual (off-Stripe) invoice settlement — the ONE path that marks an invoice
 * paid for cash / check / Zelle / Venmo / PayPal / other money that landed
 * outside the gateway. Extracted 1:1 from POST /admin/invoices/:id/record-
 * payment (2026-09-02) so a non-route caller — the Zelle payment-notice
 * reconciler — settles through exactly the same guards, transaction, ledger
 * row, side effects and receipt pipeline as the operator's Add-payment tap.
 *
 * Contract (unchanged from the route):
 *   recordManualPayment(invoiceId, { method, reference, note, recordedBy,
 *                                    sendReceipt = true, via = 'both',
 *                                    expectedAmountCents, requireSelfPay,
 *                                    automated })
 *     → { invoice, receipt }   receipt = { email, sms } | null
 *
 * amountCents (optional, the Invoices page, owner 2026-10-29): the cents the office received. Under the invoice row lock the amount is
 * compared with what is still owed (invoiceAmountDue of the LOCKED row): equal = the whole balance, today's paid flip, unchanged;
 * more = refused; less = a PART PAYMENT (only behind GATE_PARTIAL_PAYMENTS, and only for a person at the Invoices page). A part payment
 * inserts the same off-gateway payments row, adds the amount to invoices.amount_paid, leaves the status alone, stamps
 * payment_recorded_at (the "money is on this invoice" signal every void/edit/settle guard already reads), writes the recorded and the
 * completion markers Undo works from, and retires an open Stripe session exactly as a full payment does. It skips the paid flip, the
 * receipt, the reminder stop, the review ask, the closeout, the pause clear, the prepay activation and the plan completion: reminders
 * continue for the remainder. The paid flip of a part-paid invoice resets amount_paid to 0 (the column holds money received on an
 * invoice that is still open), books the REMAINDER as the payments row, and the receipt reads the whole bill.
 * Refused for a part: gate off; Auto Pay customer (fail closed); an active payment plan; an annual prepay invoice; a payer-billed
 * invoice; any caller carrying expectedAmountCents / settlementFence / requireSelfPay / automated (the Zelle paths).
 * ONE exception, the Intelligence Bar's record_payment card (owner 2026-10-29): `barApprovedPart: true`, an internal argument only the bar
 * shim sets (admin-invoices.js cardPinsOf, from the card's own approval; never read from a request body). It needs GATE_PARTIAL_PAYMENTS AND
 * GATE_IB_RECORD_PAYMENT_PARTIAL, the card's settlementFence and requireSelfPay, never `automated`, and expectedAmountCents must equal
 * owedCentsSeen (the amount owed the card showed): the under-lock amount fence then compares the live amount owed with the card's, not with
 * the part. Every other part refusal above applies to it unchanged.
 * owedCentsSeen (required with amountCents): the amount owed the page showed. It must still be what is owed, before the lock and on
 * the locked row, so a double click, a retry after a lost response, or a payment someone else recorded meanwhile is refused (409)
 * instead of booking the same part payment twice.
 *
 * expectedAmountCents (optional, the Zelle notice reconciler): the amount the
 * caller is settling FOR. Checked under the invoice row lock right before the
 * paid flip — if the amount due moved since the caller looked (an edit, a
 * credit), nothing is written and a 409 says so, so the ledger can never
 * record a different sum than the money that arrived.
 *
 * The card also supplies a settlementFence (below), carrying `closeoutTarget` (the visit id its card said the payment's closeout would
 * complete, or 'none') and `closeoutVisit` (that visit's facts as the card showed them: service type, scheduled date, status, edit time):
 * written as a pin inside the settlement transaction and handed to the closeout as its approved target and visit, so a visit that became
 * closable after the card, or was edited, rescheduled, reclassified or cancelled since, is left open (the closeout re-asserts the facts
 * under the visit's lock), on the first run and on every retry. The payment stays recorded; the result carries `closeout`. It throws its own 409 refusals (`drift: true`); the fence is handed the LOCKED
 * invoice row as its second argument when it runs under the lock.
 *
 * requireSelfPay (optional, both Zelle notice paths): the caller matched the
 * invoice as an OPEN SELF-PAY invoice (no payer, no statement, live payer
 * resolution empty) before calling. Re-run those predicates on the LOCKED row
 * inside the transaction — a concurrent payer reassignment between the
 * caller's check and the paid flip would otherwise settle another billing
 * party's invoice with the homeowner's transfer. Refuses with a 409 and
 * writes nothing.
 *
 * automated (optional, the Zelle reconciler's auto-settlement): nobody tapped
 * a button, so the receipt is NOT sent inline — a receipt_delivery_jobs row
 * is inserted IN the settlement transaction (the automatic receipt queue,
 * receipt-delivery-queue.js, is the one mechanism that honors
 * the payment_receipt opt-out, the SMS send window and the
 * retry ladder) and drained after commit. The job commits with the
 * payment or not at all. `receipt` then reads { queued: true }. Operator
 * paths leave it false and send inline.
 *
 * settlementFence (optional, both Zelle paths): async (db|trx) => boolean.
 * Run TWICE: on the pre-lock read before any Stripe session is retired (a
 * worker that no longer owns its claim must not destroy the customer's
 * checkout), and under the invoice row lock right before the paid flip on
 * the payment connection — there the callers SELECT … FOR UPDATE their
 * notice claim (id + status + claim_token) so the row stays locked through
 * the commit and a swept-and-RECLAIMED worker can never commit a second
 * invoice for one transfer. false → 409, nothing written.
 *
 * checkoutTender (optional, the dispatch checkout's Cash / Check sheet with GATE_CHECKOUT_TENDER_RECEIPT on, owner 2026-11-18): a
 * receipt nobody tapped for. It goes through the automatic receipt queue, as for `automated`: the job row is inserted IN the
 * settlement transaction, and the queue honors the customer's payment_receipt opt-out, the billing email choice, the text channel
 * choice, the send window and the retries. Staff recorded the payment, so the job is not customer-initiated and its text keeps the
 * send window. `receipt` then reads { queued: true }. The caller fences the amount with amountCents + owedCentsSeen (the figure the
 * sheet showed), so the receipt never confirms a sum the technician did not take. The receipt is queued ONLY when this payment
 * is the invoice's only money (checkoutTenderIsSoleMoney, on the locked row): receipts read earlier money in more than one way
 * (the text reads the amount due, the receipt page the newest payment row tagged to the invoice), so a part payment, applied
 * credit, an estimate deposit or another tagged payment row (a visit prepayment applied to it) could make it name a sum the
 * technician did not take. Nor is it queued when the invoice already holds a receipt job (the enqueue dedupes on invoice_id: a
 * reopened invoice; that job belongs to the earlier payment). `receipt` then reads { manual: true }: the tender sheet says no
 * receipt went out for this payment (the paid-visit receipt check flags it too).
 *
 * Refusals throw an Error carrying `statusCode` (400 / 404 / 409) and
 * `isOperational`; the lost-race 409 also carries `currentStatus`. Anything
 * else (DB outage, a sentinel thrown inside the transaction) is rethrown
 * untouched so the route surfaces it as a 500 exactly as before.
 *
 * Refuses to overwrite an already-paid invoice (use refund flow first) and
 * refuses to mark a void invoice paid. Stripe-paid invoices keep their
 * card_brand/card_last_four; manual payments leave those NULL so timeline
 * rendering can distinguish. Venmo and PayPal are named tenders (2026-08-29)
 * so revenue reports can tell them apart from 'other' — still off-gateway
 * settlements (no webhook, no Stripe object); recorded after the money lands.
 */
const db = require('../models/db');
const logger = require('./logger');
const InvoiceService = require('./invoice');
const PaymentPlans = require('./payment-plans');
const { guardOpenPaymentIntentForPrepaid } = require('./prepaid-pi-guard');
const { etDateString } = require('../utils/datetime-et');
const { recordAuditEvent } = require('./audit-log');
const { assertInvoiceCollectible, INVOICE_UNCOLLECTIBLE_STATUSES, invoiceAmountDue, invoiceDepositCreditCents, visitRefusesSettlement, lockVisitForSettlement } = require('./invoice-helpers');
const { partialPaymentsLive, ibRecordPaymentPartialLive } = require('../config/feature-gates');
const { customerOnAutopay } = require('./autopay-eligibility');
const { recordAutomaticCheck } = require('./check-deposit-auto');

// Append the operator note to the invoice notes (don't clobber existing notes). Built from the LOCKED row's notes inside the
// settlement transaction, so a note saved between the unlocked read and the lock is kept, not overwritten.
function appendOperatorNote(existing, { method, reference, note }) {
  if (!note) return existing || null;
  // ET wall-clock date (the one convention — utils/datetime-et), not UTC.
  const line = `[${etDateString()}] ${method.toUpperCase()}${reference ? ` ${reference}` : ''}: ${note}`;
  return existing ? `${existing}\n${line}` : line;
}

const VALID_PAYMENT_METHODS = ['cash', 'check', 'zelle', 'venmo', 'paypal', 'other'];
// The audit_log action recordManualPayment writes with every settlement, and the invoice columns the paid flip overwrites (their
// pre-payment values ride the marker so Undo can put them back exactly). Read by invoice-manual-payment-undo.js.
const MANUAL_PAYMENT_RECORDED_ACTION = 'invoice.manual_payment_recorded';
// Written when every post-commit effect below has finished (reminder stop, pause clear, review ask, closeout, receipt). Undo refuses until it
// exists, so it can never reverse a payment while those effects are still running against the paid snapshot.
const MANUAL_PAYMENT_EFFECTS_DONE_ACTION = 'invoice.manual_payment_effects_done';
// amount_paid rides the list because the paid flip resets it to 0 (money received on a still-open invoice is the paid payment's now): Undo of
// the final payment of a part-paid invoice puts the earlier parts back from the marker.
const PAID_FIELDS = ['status', 'notes', 'paid_at', 'payment_method', 'payment_reference', 'payment_recorded_by', 'payment_recorded_at', 'amount_paid'];
// A part payment changes only these invoice columns besides amount_paid (the status and the tender stay as they were); their prior values
// ride its marker so Undo of the part can put them back.
const PART_FIELDS = ['notes', 'payment_recorded_by', 'payment_recorded_at'];
const VALID_RECEIPT_CHANNELS = ['email', 'sms', 'both'];

function refusal(statusCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isOperational = true;
  Object.assign(err, extra);
  return err;
}

// ── Retire an open Stripe collection session before an off-Stripe settlement ──
// Once the invoice is paid/prepaid, assertInvoiceCollectible blocks NEW
// PaymentIntents / Terminal handoffs, but an already-minted PI (the pay page
// mints one on load) could still be confirmed from a still-open tab and
// charge the card a second time. The ONE mechanism for this is
// services/prepaid-pi-guard.js (also run by mark-prepaid in admin-schedule
// and the completion-side application in admin-dispatch — codex #3610 r6
// P1: no parallel retire logic here). This wrapper only maps its verdict to
// the { status, error } the routes send as-is; null means clear. Shared by
// apply-credit (route) and recordManualPayment.
async function retireOpenPaymentIntentBeforeSettlement(invoice, { action }) {
  const openPiId = invoice.stripe_payment_intent_id || null;
  if (!openPiId) return null;
  const verdict = await guardOpenPaymentIntentForPrepaid(invoice);
  if (verdict.ok) return null;
  if (verdict.reason === 'payment_in_flight') {
    return { status: 409, error: `A payment is already in flight (${verdict.piStatus}); wait for it to settle or refund it before ${action}` };
  }
  return { status: 409, error: `Open payment session ${openPiId} could not be verified (${verdict.detail || 'payment service unavailable'}); resolve it before ${action}` };
}

// A card dispute not settled for this invoice yet: a won dispute puts the invoice back to the paid state of the disputed payment and
// zeroes amount_paid, which would swallow a part received meanwhile. Undecided (no dispute_final), or won while this invoice is still
// open (the combined closure marks the payment won before it restores each invoice; a crash can stop in between). Lost lets parts in.
// The shapes the dispute handlers persist: markPaymentDisputed sets status 'disputed' (+ dispute_invoice_id), a closure adds dispute_final.
const unsettledDispute = (conn, invoice) => conn('payments')
  .whereRaw("(metadata->>'dispute_invoice_id' = CAST(? AS text) OR metadata->>'invoice_id' = CAST(? AS text))", [invoice.id, invoice.id])
  .whereRaw("((status = 'disputed' AND metadata->>'dispute_final' IS NULL) OR metadata->>'dispute_final' IN ('won', 'warning_closed'))")
  .first('id');

// A payment row for this invoice, received, on its way or disputed: a card charge's row can name it only by the dispute.
const paymentRowOnInvoice = (conn, id) => conn('payments')
  .whereIn('status', ['paid', 'processing', 'disputed'])
  .whereRaw("(metadata::jsonb ->> 'invoice_id' = ? OR metadata::jsonb ->> 'dispute_invoice_id' = ? OR metadata::jsonb ->> 'waves_invoice_id' = ?)", [id, id, id])
  .first('id');

// The bill of a prepaid year, whichever side the link is kept on.
async function onPrepayTerm(conn, invoice) {
  const { resolveInvoiceTermId } = require('./invoice-prepay');
  return await resolveInvoiceTermId(invoice, conn, { strict: true })
    || ((await conn.schema.hasTable('annual_prepay_terms')) && await conn('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id'));
}

// Why this invoice cannot take a part payment right now, or null. `conn` is the pool (before the lock) or the transaction holding the invoice
// lock. Auto Pay reads fail closed: an unreadable answer refuses. The messages are for the office, in plain English.
async function partPaymentRefusal(conn, invoice) {
  if (invoice.payer_id || invoice.payer_statement_id) {
    return 'This invoice is billed to a payer, so a part payment cannot be recorded on it.';
  }
  const plan = await conn('payment_plans').where({ invoice_id: invoice.id, status: 'active' }).first('id');
  if (plan) return 'This invoice has a payment plan, so a part payment cannot be recorded on it.';
  if (await unsettledDispute(conn, invoice)) return 'This invoice has a card dispute that is not settled yet, so a part payment cannot be recorded until it is.';
  if (await onPrepayTerm(conn, invoice)) return 'This is an annual prepay invoice, so a part payment cannot be recorded on it.';
  try {
    const customer = await conn('customers').where({ id: invoice.customer_id }).first();
    if (!customer || await customerOnAutopay(customer, { db: conn, failClosed: true })) {
      return 'This customer is on Auto Pay, so a part payment cannot be recorded on this invoice yet.';
    }
  } catch (err) {
    logger.warn(`[invoice-manual-payment] Auto Pay check failed for invoice ${invoice.id}: ${err.message}`);
    return 'Auto Pay could not be checked for this customer, so a part payment cannot be recorded right now.';
  }
  return null;
}

function owedChangedMessage(nowCents) {
  return `The amount owed on this invoice changed to $${(nowCents / 100).toFixed(2)} since the page loaded (another payment or an edit). Reload the invoice and check it before you record a payment. Nothing was recorded.`;
}

// Whether a checkout tender is the invoice's only money (see checkoutTender above), read on the LOCKED row and in the settlement
// transaction, after this payment's ledger row is inserted (paymentId, excluded). Only money rows count (paid, refunded,
// processing: the statuses the receipt reader considers); a declined card attempt's failed row is no money. Card details left
// on the invoice (card_brand / card_last_four: a disputed card payment reopens the invoice and keeps them) are earlier card
// history the receipt text, PDF and page would print as the payment method, so they count too.
// A technician's Ask Waves card asks it before the payment, without a paymentId.
async function checkoutTenderIsSoleMoney(trx, locked, paymentId = null) {
  if (Number(locked.amount_paid) > 0 || Number(locked.credit_applied) > 0 || invoiceDepositCreditCents(locked) > 0) return false;
  if (locked.card_brand || locked.card_last_four) return false;
  const other = await trx('payments').where({ customer_id: locked.customer_id })
    .whereIn('status', ['paid', 'refunded', 'processing'])
    .whereRaw("metadata::jsonb ->> 'invoice_id' = ?", [String(locked.id)])
    .whereNot({ id: paymentId })
    .first('id');
  return !other;
}

async function lockInvoiceOwnerCustomerFirst(trx, invoice) {
  // Preserve the repo-wide lock hierarchy:
  // pay.combined.customer (advisory) -> customers FOR UPDATE -> invoices FOR UPDATE.
  // Acquiring pay.combined.customer BEFORE customers aligns with Bill-To edits
  // (admin-customers.js), customer merges (customer-dedupe.js), and /setup (stripe.js),
  // while locking customers before releaseCombinedSessionBeforeCollection (which
  // re-acquires pay.combined.customer re-entrantly and writes invoices) aligns with
  // apply-credit (admin-invoices.js).
  let ownerId = invoice.customer_id ? String(invoice.customer_id) : null;
  let custRow = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (ownerId && typeof trx.raw === 'function') {
      const payCombined = require('./pay-combined');
      if (typeof payCombined.lockCombinedCustomers === 'function') {
        await payCombined.lockCombinedCustomers(trx, [ownerId]);
      }
    }
    custRow = ownerId
      ? await trx('customers').where({ id: ownerId }).forUpdate().first('id', 'payer_id')
      : null;
    const currentRow = await trx('invoices').where({ id: invoice.id }).first('customer_id');
    const freshOwnerId = currentRow?.customer_id ? String(currentRow.customer_id) : null;
    if (!freshOwnerId || freshOwnerId === ownerId) {
      return { ownerId: freshOwnerId || ownerId, customer: custRow };
    }
    ownerId = freshOwnerId;
  }
  const ownerErr = new Error('The invoice ownership kept changing — try again');
  ownerErr.statusCode = 409;
  throw ownerErr;
}

function resolveSelfPayCustInLock(locked, prelocked) {
  const lockedOwnerId = locked.customer_id ? String(locked.customer_id) : null;
  if (!lockedOwnerId) return null;
  if (prelocked && prelocked.ownerId === lockedOwnerId) return prelocked.customer;
  const ownerErr = new Error('Invoice customer changed while recording payment — reload and try again');
  ownerErr.statusCode = 409;
  throw ownerErr;
}

function buildManualPaymentLedgerRow(row, locked, opts) {
  const ref = opts.trimmedReference ? ` (${opts.trimmedReference})` : '';
  const paymentRow = {
    customer_id: row.customer_id,
    amount: invoiceAmountDue(locked),
    status: 'paid',
    description: `Invoice ${row.invoice_number} — ${opts.method}${ref}`,
    payment_date: opts.paymentDate || etDateString(),
  };
  if (row.payer_id) paymentRow.payer_id = row.payer_id;
  const partBefore = Number(locked.amount_paid);
  const meta = { invoice_id: row.id };
  if (opts.checkDepositId) meta.check_deposit_id = opts.checkDepositId;
  if (opts.settledEventAt) meta.settled_event_at = opts.settledEventAt.toISOString();
  if (partBefore > 0) { meta.completes_part_payments = true; meta.amount_paid_before = partBefore; }
  if (row.payer_id) meta.payer_id = row.payer_id;
  paymentRow.metadata = JSON.stringify(meta);
  return paymentRow;
}

async function maybeEnqueueSettledReceipt(trx, locked, paymentId, opts) {
  if (!opts.queueReceipt) return false;
  if (opts.checkoutTender && !(await checkoutTenderIsSoleMoney(trx, locked, paymentId))) return false;
  const enqueued = await require('./receipt-delivery-queue').enqueueReceiptDelivery({
    invoiceId: locked.id,
    source: opts.automated ? 'zelle_notice_reconciler' : 'dispatch_checkout',
    customerInitiated: Boolean(opts.automated),
    database: trx,
  });
  return Boolean(opts.automated) || enqueued?.enqueued === true;
}

// Canonical full-payment transition inside a caller-held invoice row lock.
// Shared by recordManualPayment (single invoice) and check-deposits (atomic multi-invoice batch).
async function settleLockedInvoiceInTransaction(trx, locked, opts) {
  const ref = opts.trimmedReference || '';
  const recordedBy = opts.recordedBy || 'admin';
  const techId = opts.recordedByTechnicianId || null;
  const patch = {
    status: 'paid',
    amount_paid: 0,
    paid_at: opts.paidAt || trx.fn.now(),
    payment_method: opts.method,
    payment_reference: ref || null,
    payment_recorded_by: recordedBy,
    payment_recorded_at: trx.fn.now(),
    stripe_payment_intent_id: null,
    processor: null,
    updated_at: trx.fn.now(),
  };
  if (opts.appendNoteToInvoice !== false) {
    patch.notes = appendOperatorNote(locked.notes, { method: opts.method, reference: ref, note: opts.trimmedNote || '' });
  }
  const [row] = await trx('invoices').where({ id: locked.id }).whereNotIn('status', INVOICE_UNCOLLECTIBLE_STATUSES).update(patch).returning('*');
  if (!row) return null;

  const pinFn = opts.recordCloseoutPinFn || require('./invoice-issued-closeout').recordApprovedPaidCloseoutTarget;
  await pinFn(locked.id, opts.approvedCloseoutTarget, { conn: trx, actorTechnicianId: techId, approvedVisit: opts.approvedCloseoutVisit });

  // A bill marked paid by check waits for its bank deposit by itself (check-deposit-auto.js). The Record check window brings its own id.
  const checkDepositId = opts.checkDepositId || await recordAutomaticCheck(trx, {
    method: opts.method, invoice: locked, amount: invoiceAmountDue(locked), reference: ref, recordedByTechnicianId: techId,
  });
  const paymentRow = buildManualPaymentLedgerRow(row, locked, { ...opts, checkDepositId });
  const [{ id: paymentId }] = await trx('payments').insert(paymentRow).returning('id');

  const auditMeta = {
    paymentId,
    method: opts.method,
    amount: paymentRow.amount,
    automated: Boolean(opts.automated),
    recordedBy,
    previous: Object.fromEntries(PAID_FIELDS.map((field) => [field, locked[field] ?? null])),
  };
  if (checkDepositId) auditMeta.checkDepositId = checkDepositId;
  await recordAuditEvent({
    actor_type: techId ? 'admin' : 'system',
    actor_id: techId,
    action: MANUAL_PAYMENT_RECORDED_ACTION,
    resource_type: 'invoices',
    resource_id: row.id,
    metadata: auditMeta,
    critical: true,
    trx,
  });

  await PaymentPlans.completeActivePlansForInvoice(row.id, trx);
  const receiptQueued = await maybeEnqueueSettledReceipt(trx, locked, paymentId, opts);
  return { invoice: row, paymentId, settledAmount: paymentRow.amount, receiptQueued };
}

async function enrollPaidInvoiceReviewWithAlert(updatedInvoice) {
  if (updatedInvoice.status !== 'paid') return;
  try {
    const outcome = await require('./review-request').enrollForPaidInvoice(updatedInvoice, { source: 'record_payment' });
    if (outcome && outcome.recorded === false) {
      logger.error(`[admin-invoices:record-payment] review enrollment for invoice ${updatedInvoice.id} is UNRECORDED — no retry marker exists`);
      await require('./dispatch-alerts').createAlert({
        type: 'visit_closeout_review',
        severity: 'warn',
        payload: {
          reason: 'review_enrollment_unrecorded',
          source: 'record_payment',
          invoiceIds: [updatedInvoice.id],
          detail: 'This manually settled invoice owes a review ask that could not be recorded — re-run the enrollment or ask manually.',
        },
      }).catch((alertErr) => logger.error(`[admin-invoices:record-payment] could not raise the unrecorded-enrollment alert: ${alertErr.message}`));
    }
  } catch (err) {
    logger.warn(`[admin-invoices:record-payment] review enrollment failed: ${err.message}`);
  }
}

function classifyReceiptClaim(claim) {
  if (claim.inFlight && !claim.byOperator) return { queued: true, canSend: false, error: null };
  if (claim.inFlight) return { queued: false, canSend: false, error: 'another receipt send for this invoice is in progress — resend from the Invoices page' };
  // A receipt that may have arrived is never repeated by itself. Staff can send it again from the invoice.
  if (claim.alreadySent || claim.mayHaveArrived) return { queued: false, alreadySent: true, mayHaveArrived: claim.mayHaveArrived, canSend: false, error: null };
  if (claim.error) return { queued: false, canSend: false, error: `receipt claim failed: ${claim.error}` };
  return { queued: false, canSend: true, error: null };
}

// The receipt text's result. A provider timeout is 'uncertain': the text may have arrived, so it must not read as a failure
// that invites a second one. A text the provider accepted is sent, even when the bookkeeping after it failed.
async function sendReceiptText(id, hasEmailLeg) {
  const { smsDelivery } = require('./invoice-receipt-resend');
  let answer = null;
  let thrown = null;
  try {
    answer = await InvoiceService.sendReceipt(id, { force: true, recordActivity: false, hasEmailLeg, operatorInitiated: true });
  } catch (err) {
    thrown = err;
  }
  const delivery = smsDelivery(answer, thrown);
  if (delivery === 'sent') return { ok: true };
  const error = thrown?.message || answer?.reason || answer?.code || 'not-sent';
  return delivery === 'unknown' ? { ok: false, error, deliveryOutcome: 'uncertain' } : { ok: false, error };
}

async function sendInlineReceiptChannels(id, claim, via, database) {
  const { sendReceiptEmail } = require('./invoice-email');
  const { recordOperatorReceiptDelivered, releaseOperatorReceiptClaim } = require('./receipt-delivery-queue');
  const emailLeg = via === 'email' || via === 'both';
  const smsLeg = via === 'sms' || via === 'both';
  let emailResult = null;
  let smsResult = null;
  let emailDelivered = false;
  let smsDelivered = false;
  try {
    if (emailLeg) {
      emailResult = await sendReceiptEmail(id).catch((err) => ({ ok: false, error: err.message }));
      emailDelivered = emailResult.ok === true;
      if (emailDelivered) await recordOperatorReceiptDelivered(claim, 'email');
    }
    if (smsLeg) {
      smsResult = await sendReceiptText(id, emailLeg);
      smsDelivered = smsResult.ok;
      if (smsDelivered) await recordOperatorReceiptDelivered(claim, 'sms');
    }
    if (emailDelivered || smsDelivered) await database('invoices').where({ id }).update({ receipt_sent_at: database.fn.now() });
  } finally {
    // A leg that may have arrived is never handed back to the automatic retry.
    const holdForReconciliation = [emailResult, smsResult].some((leg) => leg?.deliveryOutcome === 'uncertain');
    await releaseOperatorReceiptClaim(claim, { emailDelivered, smsDelivered, smsResult, emailResult, holdForReconciliation });
  }
  return { emailResult, smsResult };
}

async function deliverInlineManualReceipt(id, updatedInvoice, via, database) {
  const { claimReceiptJobForOperatorSend } = require('./receipt-delivery-queue');
  const claim = await claimReceiptJobForOperatorSend(id, { sawUnsent: !updatedInvoice.receipt_sent_at }).catch((err) => ({ error: err.message }));
  const state = classifyReceiptClaim(claim);
  if (!state.canSend) {
    return { ...state, emailResult: state.error ? { ok: false, error: state.error } : null, smsResult: null };
  }
  const { emailResult, smsResult } = await sendInlineReceiptChannels(id, claim, via, database);
  const channels = [];
  if (emailResult && emailResult.ok) channels.push('email');
  if (smsResult && smsResult.ok) channels.push('sms');
  if (channels.length) {
    await database('activity_log').insert({
      customer_id: updatedInvoice.customer_id,
      action: 'invoice_receipt_sent',
      description: `Receipt sent for invoice ${updatedInvoice.invoice_number} (${channels.join(' + ')}) — auto after manual payment`,
    }).catch((err) => logger.warn(`[admin-invoices:record-payment] activity_log insert failed: ${err.message}`));
  }
  return { queued: false, emailResult, smsResult };
}

function formatReceiptOutcome(opts, delivery) {
  if (!opts.sendReceipt) return null;
  if (opts.queueReceipt && !opts.receiptQueued) return { manual: true };
  if (delivery.queued) return { queued: true };
  if (delivery.alreadySent) return { alreadySent: true, mayHaveArrived: delivery.mayHaveArrived };
  return { email: delivery.emailResult, sms: delivery.smsResult };
}

// Canonical post-commit side effects after a full off-gateway settlement commits.
// Shared by recordManualPayment and check-deposits (which passes sendReceipt=false).
async function runManualPaymentPostCommitEffects(updatedInvoice, opts) {
  const id = updatedInvoice.id;
  const database = opts.database || db;
  const techId = opts.recordedByTechnicianId || null;
  await require('./invoice-followups').stopOnPayment(id).catch((err) => logger.warn(`[admin-invoices:record-payment] stopOnPayment failed: ${err.message}`));
  if (!updatedInvoice.payer_id) {
    const pauseSettledAt = opts.settledAt !== undefined ? opts.settledAt : new Date();
    await require('./billing-pause').maybeResumeBillingPauseOnPayment(updatedInvoice.customer_id, {
      paymentIntentId: null, source: 'admin_record_payment', settledAt: pauseSettledAt,
    }).catch((pauseErr) => logger.warn(`[admin-invoices:record-payment] billing-pause auto-clear failed: ${pauseErr.message}`));
  }
  await enrollPaidInvoiceReviewWithAlert(updatedInvoice);
  await require('./annual-prepay-renewals').syncTermForInvoicePayment(updatedInvoice)
    .catch((err) => logger.warn(`[admin-invoices:record-payment] annual prepay activation failed: ${err.message}`));

  const ref = opts.trimmedReference ? ` · ref ${opts.trimmedReference}` : '';
  const desc = opts.activityDescription
    || `Manual payment recorded for ${updatedInvoice.invoice_number} ($${opts.settledAmount.toFixed(2)} via ${opts.method}${ref}) — ${opts.recordedBy || 'admin'}`;
  await database('activity_log').insert({ customer_id: updatedInvoice.customer_id, action: 'invoice_payment_recorded', description: desc })
    .catch((err) => logger.warn(`[admin-invoices:record-payment] activity_log insert failed: ${err.message}`));

  let delivery = { queued: false, emailResult: null, smsResult: null };
  if (opts.receiptQueued) {
    require('./receipt-delivery-queue').scheduleReceiptDeliveryDrain({ delayMs: 3000, limit: 5 });
    delivery.queued = true;
  } else if (opts.sendReceipt && !opts.queueReceipt) {
    delivery = await deliverInlineManualReceipt(id, updatedInvoice, opts.via || 'both', database);
  }

  const closeout = await require('./invoice-issued-closeout').closeOutVisitForIssuedInvoice({
    invoiceId: id, trigger: 'paid', actorTechnicianId: techId,
    approvedTarget: opts.approvedCloseoutTarget, approvedVisit: opts.approvedCloseoutVisit,
  }).catch((err) => { logger.warn(`[admin-invoices:record-payment] closeout failed: ${err.message}`); return null; });

  const doneMeta = { paymentId: opts.settledPaymentId };
  if (opts.checkDepositId) doneMeta.checkDepositId = opts.checkDepositId;
  await recordAuditEvent({
    actor_type: techId ? 'admin' : 'system', actor_id: techId,
    action: MANUAL_PAYMENT_EFFECTS_DONE_ACTION, resource_type: 'invoices', resource_id: id, metadata: doneMeta,
  });
  return { receipt: formatReceiptOutcome(opts, delivery), closeout };
}

async function recordManualPayment(id, {
  method,
  reference,
  note,
  recordedBy = 'admin',
  sendReceipt = true,
  via = 'both',
  expectedAmountCents = null,
  amountCents = null,
  // The amount owed the Invoices page showed when the office typed amountCents (required with it).
  owedCentsSeen = null,
  requireSelfPay = false,
  automated = false,
  settlementFence = null,
  // Set ONLY by the Intelligence Bar shim (admin-invoices.js cardPinsOf, from the card's internal approval, never from a request body):
  // this call is a part payment the operator approved on the bar's card (see the rule at the part-payment check below).
  barApprovedPart = false,
  // Staff user id behind an operator-recorded payment (audit attribution
  // for the invoice-issued closeout); null for automated settlements.
  recordedByTechnicianId = null,
  // The dispatch checkout's Cash / Check tender (see checkoutTender above): its receipt goes through the automatic receipt queue.
  checkoutTender = false,
  billingTech, // a technician's own payment (tech-billing.js): their route is proved again under lock before this commits
} = {}) {
  // A receipt nobody tapped for (the Zelle reconciler, or the dispatch checkout) goes through the automatic receipt queue.
  const queueReceipt = sendReceipt && (automated || checkoutTender);
  // Whether the settlement transaction inserted that job (a part-paid checkout tender does not; see checkoutTender above).
  let receiptQueued = false;
  if (expectedAmountCents != null && !(Number.isSafeInteger(expectedAmountCents) && expectedAmountCents > 0)) {
    throw refusal(400, 'expectedAmountCents must be a positive integer number of cents');
  }
  if (amountCents != null && !(Number.isSafeInteger(amountCents) && amountCents > 0)) {
    throw refusal(400, 'amount must be a positive amount of money');
  }
  if (amountCents != null && !(Number.isSafeInteger(owedCentsSeen) && owedCentsSeen > 0)) {
    throw refusal(400, 'Reload the invoice and enter the payment again. Nothing was recorded.');
  }
  if (!method || !VALID_PAYMENT_METHODS.includes(method)) {
    throw refusal(400, `method must be one of: ${VALID_PAYMENT_METHODS.join(', ')}`);
  }
  if (sendReceipt && !VALID_RECEIPT_CHANNELS.includes(via)) {
    throw refusal(400, "via must be 'email', 'sms', or 'both'");
  }
  // The visit the Intelligence Bar card said this payment would close out ('none' = none); undefined for the Invoices page.
  const approvedCloseoutTarget = settlementFence?.closeoutTarget;
  const approvedCloseoutVisit = settlementFence?.closeoutVisit;
  const trimmedReference = typeof reference === 'string' ? reference.trim().slice(0, 200) : '';
  const trimmedNote = typeof note === 'string' ? note.trim().slice(0, 400) : '';

  const invoice = await db('invoices').where({ id }).first();
  if (!invoice) throw refusal(404, 'Invoice not found');
  // Phase 2: an accrued invoice is collected ONLY via its consolidated
  // statement — never mark an individual accrued invoice paid here (it would
  // settle once manually and again when the statement settles).
  if (invoice.payer_statement_id) {
    throw refusal(400, 'Invoice is billed on the payer’s monthly statement — record the payment against the statement, not the individual invoice');
  }
  // Terminal or in-flight invoices can never be manually marked paid.
  // This shares the same transition guard as Stripe collection paths.
  try {
    assertInvoiceCollectible(invoice);
  } catch (err) {
    throw refusal(invoice.status === 'processing' ? 409 : 400, err.message);
  }
  // Refuse to mark a $0 invoice paid — surfaces upstream creation bugs
  // instead of silently producing "$0.00 PAID" rows that misreport revenue.
  if (parseFloat(invoice.total || 0) <= 0) {
    throw refusal(400, 'Invoice has no amount to collect (total is $0)');
  }

  // The amount the office entered, against what is still owed (the pre-lock read; the locked row decides below). More than owed is
  // refused; the whole balance is today's full path, fenced to that figure; less is a part payment.
  let partCents = null;
  if (amountCents != null) {
    const owedCents = Math.round(invoiceAmountDue(invoice) * 100);
    // A repeat of the same submit (a double click, a retry after a lost response) or a payment someone else recorded meanwhile meets
    // a different amount owed than the page showed: refused, so one payment is never booked twice. Checked again on the locked row.
    if (owedCentsSeen !== owedCents) throw refusal(409, owedChangedMessage(owedCents));
    if (amountCents > owedCents) {
      throw refusal(400, `That is more than the $${(owedCents / 100).toFixed(2)} still owed on this invoice. Nothing was recorded.`);
    }
    if (amountCents === owedCents) {
      if (expectedAmountCents == null) expectedAmountCents = amountCents;
    } else {
      if (!partialPaymentsLive()) throw refusal(400, 'Part payments are not turned on. Record the whole amount owed, or ask for help.');
      if (barApprovedPart) {
        // The Intelligence Bar card (owner 2026-10-29), behind its own gate too. The card carries its fence and the self-pay re-proof, and the
        // figure it priced from (expectedAmountCents) must be the amount owed it showed (owedCentsSeen, already matched above), so the
        // under-lock re-checks compare against the card's amount owed, never the part. Nothing automated ever takes this door.
        if (!ibRecordPaymentPartialLive()) throw refusal(400, 'Part payments from the Intelligence Bar are not turned on. Record the whole amount owed, or use the Invoices page.');
        if (automated || !settlementFence || !requireSelfPay || expectedAmountCents !== owedCentsSeen) {
          throw refusal(400, 'A part payment can only be entered by hand on the Invoices page, or approved on the Intelligence Bar card.');
        }
      } else if (automated || expectedAmountCents != null || settlementFence || requireSelfPay) {
        // Person-entered only: the Zelle reconciler and notice Apply carry a figure or a fence of their own.
        throw refusal(400, 'A part payment can only be entered by hand on the Invoices page.');
      }
      const refused = await partPaymentRefusal(db, invoice);
      if (refused) throw refusal(409, `${refused} Nothing was recorded.`);
      partCents = amountCents;
      // The live payer re-resolution (rowIsSelfPayDue), run now and again on the locked row like the Zelle paths.
      requireSelfPay = true;
    }
  }
  // A part-paid invoice never settles from a Zelle notice by itself: the office records what is left by hand.
  if (automated && Number(invoice.amount_paid) > 0) {
    throw refusal(409, 'This invoice has a part payment, so a Zelle notice cannot settle it by itself. The office records the rest by hand. Nothing was recorded.');
  }

  // Combined pay-page session release BEFORE accepting a manual payment
  // (codex #3427 r29 P0): this invoice may ride a combined PI a browser
  // can still confirm directly — recording cash/check now and letting
  // that capture land later double-charges the customer. Unconfirmed →
  // cancel + unstamp (fail closed); already canceled → finish the stamp
  // cleanup; anything in flight refuses (the collectible guard above
  // already blocks 'processing' invoices, this covers seam races).

  // Standalone pay-page PaymentIntent (codex #3610 P1): the combined-session
  // release inside the transaction below leaves a NON-combined PI untouched,
  // yet the pay page mints one on load and steers customers to Zelle beside
  // it. Cancel it before the paid flip so a still-open tab can't confirm it
  // after the transfer is recorded; refuse while money is in flight. Runs
  // pre-lock (Stripe call), same as apply-credit; the trx's collectible
  // guard covers the seam.
  // Zelle-caller predicates FIRST, on the pre-lock read: a stale or raced
  // automated match must refuse here, BEFORE the customer's live Stripe
  // session is retired below — never cancel a valid checkout for a
  // settlement that then records nothing. The under-lock re-checks below
  // remain the race fences.
  // Whole-balance match only: a partially paid invoice (amount_paid > 0) must not auto-match a notice (the partial-payment writer enforces it).
  if (expectedAmountCents != null) {
    const actualCents = Math.round(invoiceAmountDue(invoice) * 100);
    if (actualCents !== expectedAmountCents) {
      throw refusal(409, `Invoice amount due is $${(actualCents / 100).toFixed(2)}, not the $${(expectedAmountCents / 100).toFixed(2)} being recorded — nothing was recorded`, { amountMismatch: { expectedCents: expectedAmountCents, actualCents } });
    }
  }
  if (requireSelfPay) {
    const { rowIsSelfPayDue } = require('./open-balance');
    if (invoice.payer_id || invoice.payer_statement_id || !(await rowIsSelfPayDue(invoice.customer_id, invoice))) {
      throw refusal(409, 'Invoice is no longer an open self-pay invoice (a payer or statement was assigned) — nothing was recorded', { drift: true });
    }
  }
  if (settlementFence && !(await settlementFence(db))) {
    throw refusal(409, 'The settlement claim was lost before the payment could be recorded (the notice was reclaimed, or the bank changed or withdrew the payment) — nothing was recorded');
  }
  const triagedPiId = invoice.stripe_payment_intent_id || null;
  const openPi = await retireOpenPaymentIntentBeforeSettlement(invoice, { action: 'recording a manual payment' });
  if (openPi) throw refusal(openPi.status, openPi.error);

  // Atomic transition. Two concurrent double-clicks both pass the
  // precheck above, but Postgres serializes UPDATEs against the same
  // row so only one of these statements actually changes anything;
  // the loser gets an empty .returning('*') and bails out before any
  // side effects (receipt send, activity row) run a second time.
  //
  // The payments-ledger insert rides the SAME transaction as the status
  // flip: the ledger row is load-bearing for every revenue rollup, and a
  // best-effort insert after commit left collected cash permanently
  // missing on a transient DB failure — with no alert and no sweep (the
  // dashboard gap-fallback only rescues Stripe-PI invoices). Either both
  // commit or the operator gets a retryable error and nothing changed.
  // The cash this call booked (the part, or the remainder of a part-paid invoice): the paid flip resets amount_paid, so the row read after it
  // no longer says what was owed.
  let settledAmount = null, settledPaymentId = null;
  const updatedInvoice = await db.transaction(async (trx) => {
    const prelocked = await lockInvoiceOwnerCustomerFirst(trx, invoice);
    if (prelocked?.ownerId) invoice.customer_id = prelocked.ownerId;
    // Combined-session reservation INSIDE the collection transaction
    // (codex #3427 r30 P0, serialized r31 P0): the helper takes the
    // per-customer combined lock, re-reads the invoice under it, and
    // releases any combined session — the lock holds through this
    // commit, so /setup cannot stamp a confirmable combined PI between
    // the check and the paid flip. Throws are 409-shaped; the caller
    // surfaces them.
    await require('./pay-combined').releaseCombinedSessionBeforeCollection(trx, invoice, { context: 'recording a manual payment' });
    // Seam re-check under the row lock (codex #3610 r2 P1, mirrors
    // apply-credit): /setup could have minted a NEW standalone PI between
    // the pre-lock triage above and this lock. The combined release only
    // handles combined PIs, so a fresh standalone stamp means a live client
    // secret we never retired — refuse; the operator retries and the new PI
    // gets triaged. A cleared stamp (null) is fine: nothing is live.
    const locked = await trx('invoices').where({ id }).forUpdate().first();
    if (!locked) return null;
    const lockedPiId = locked.stripe_payment_intent_id || null;
    if (lockedPiId && lockedPiId !== triagedPiId) return { racedNewPaymentIntent: lockedPiId };
    // The collectibility gate re-run UNDER THE LOCK (audit P0): the unlocked
    // read at the top of this function can be overtaken by a Bill-To
    // assignment that stamps the withdrawal, and only `status` is re-checked
    // at the paid flip below. The self-pay fence does not cover it either —
    // that resolver reads this invoice's own representative service, while the
    // payer may sit on another billed member of the same packet, and it is
    // skipped entirely when the caller does not require self-pay.
    try {
      assertInvoiceCollectible(locked);
    } catch (err) {
      return { noLongerCollectible: err.message };
    }
    // Saved-card claim fence (ADMIN-BUG-R20): every OTHER collection rail
    // (pay-combined, pay-v2, Terminal, the webhook branches, void/unvoid)
    // asks assertNoInvoiceChargeReconciliationPending before moving or
    // accepting money. A card charge whose process died right after the
    // Stripe call leaves the invoice 'sent' with the claim row still
    // 'claimed'/submitted — without this check a manual settlement here
    // would collect the invoice a SECOND time (once by card, quarantined
    // into stripe_orphan_charges when the webhook lands, once by
    // cash/check/Zelle/credit). Run under the SAME row lock as the paid
    // flip so a claim that lands between the pre-lock read and here is
    // still caught.
    try {
      await require('./stripe').assertNoInvoiceChargeReconciliationPending(id, trx);
    } catch (err) {
      if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(err.code)) {
        return { chargeReconciliationPending: err.message };
      }
      throw err;
    }
    // Amount fence under the same lock as the paid flip: the caller settles
    // a specific sum; the ledger row below records invoiceAmountDue(row), so
    // the two must agree NOW, not when the caller last looked.
    // Whole-balance match only: a partially paid invoice (amount_paid > 0) must not auto-match a notice (the partial-payment writer enforces it).
    if (expectedAmountCents != null) {
      const actualCents = Math.round(invoiceAmountDue(locked) * 100);
      if (actualCents !== expectedAmountCents) return { amountMismatch: { expectedCents: expectedAmountCents, actualCents } };
    }
    // Self-pay fence under the same lock: the row's own payer columns plus
    // the live payer re-resolution (rowIsSelfPayDue, fail-closed). A payer
    // assigned after the caller's eligibility check makes this refuse. The
    // resolution rides THIS trx: the Zelle callers hold their notice trx on
    // one connection and this trx on the other (DB_POOL_MAX floor is 2), so
    // a third acquire here would wait on itself.
    if (requireSelfPay) {
      // The customer row was already locked BEFORE releaseCombinedSessionBeforeCollection
      // (customer -> pay.combined.customer -> invoice -> visit -> payer). Verify ownership
      // did not move underneath us, then lock visit (NOWAIT) and referenced payers.
      const cust = resolveSelfPayCustInLock(locked, prelocked);
      const visit = locked.scheduled_service_id
        ? await lockVisitForSettlement(trx, locked.scheduled_service_id, ['id', 'payer_id'])
        : null;
      const payerIds = [...new Set([cust?.payer_id, visit?.payer_id].filter(Boolean))];
      if (payerIds.length) await trx('payers').whereIn('id', payerIds).orderBy('id', 'asc').forUpdate().select('id');
      const { rowIsSelfPayDue } = require('./open-balance');
      const selfPay = !locked.payer_id && !locked.payer_statement_id && await rowIsSelfPayDue(locked.customer_id, locked, { database: trx });
      if (!selfPay) return { notSelfPay: true };
    }
    // The reconciler never settles a part-paid invoice (re-read on the locked row, like the pre-lock check).
    if (automated && Number(locked.amount_paid) > 0) return { partPaidNotice: true };
    // A part payment, decided on the LOCKED row: still less than what is owed, and nothing that makes it unsafe appeared since the pre-lock read.
    if (partCents != null) {
      const lockedOwedCents = Math.round(invoiceAmountDue(locked) * 100);
      if (lockedOwedCents !== owedCentsSeen) return { owedChanged: { nowCents: lockedOwedCents } };
      if (partCents >= lockedOwedCents) return { amountMismatch: { expectedCents: partCents, actualCents: lockedOwedCents } };
      const refused = await partPaymentRefusal(trx, locked);
      if (refused) return { partRefused: refused };
    }
    // Visit fence under the same lock (after the invoice → customer → visit
    // → payer order above; the visit row is re-locked, never taken earlier):
    // an invoice whose visit is cancelled / no-show / skipped takes no
    // money. The cancel voids it post-commit; a payment that raced that
    // void would otherwise sit on a visit that never happens (#3878 r2).
    {
      const neverRan = await visitRefusesSettlement(trx, locked.scheduled_service_id);
      if (neverRan) return { visitNeverRan: neverRan };
    }
    if (settlementFence && !(await settlementFence(trx, locked))) return { fenceLost: true };
    if (partCents != null) {
      const partAmount = partCents / 100;
      const [partRow] = await trx('invoices')
        .where({ id })
        .whereNotIn('status', INVOICE_UNCOLLECTIBLE_STATUSES)
        .update({
          amount_paid: trx.raw('ROUND(COALESCE(amount_paid, 0) + ?::numeric, 2)', [partAmount]),
          // The status and the tender stay as they were. payment_recorded_at is the "money is on this invoice" signal the void, edit and
          // settle guards read (and the instant Undo matches its marker against); the retired session leaves no stale stamp.
          payment_recorded_by: recordedBy,
          payment_recorded_at: trx.fn.now(),
          stripe_payment_intent_id: null,
          processor: null,
          notes: appendOperatorNote(locked.notes, { method, reference: trimmedReference, note: trimmedNote }),
          updated_at: trx.fn.now(),
        })
        .returning('*');
      if (!partRow) return null;
      const [{ id: partPaymentId }] = await trx('payments').insert({
        customer_id: partRow.customer_id,
        amount: partAmount,
        status: 'paid',
        description: `Invoice ${partRow.invoice_number} — ${method} (part payment)${trimmedReference ? ` (${trimmedReference})` : ''}`,
        payment_date: etDateString(),
        // Linked to the invoice so every "is there money on this invoice" read (void, edit, prepay and refund guards) sees it.
        // A part paid by check waits for a bank deposit of the part.
        metadata: JSON.stringify({ invoice_id: partRow.id, partial_payment: true, check_deposit_id: await recordAutomaticCheck(trx, { method, invoice: locked, amount: partAmount, reference: trimmedReference, recordedByTechnicianId }) }),
      }).returning('id');
      settledPaymentId = partPaymentId;
      settledAmount = partAmount;
      await recordAuditEvent({
        actor_type: recordedByTechnicianId ? 'admin' : 'system',
        actor_id: recordedByTechnicianId,
        action: MANUAL_PAYMENT_RECORDED_ACTION,
        resource_type: 'invoices',
        resource_id: id,
        metadata: {
          paymentId: partPaymentId,
          method,
          amount: partAmount,
          partial: true,
          automated: false,
          recordedBy,
          previous: Object.fromEntries(PART_FIELDS.map((field) => [field, locked[field] ?? null])),
        },
        critical: true,
        trx,
      });
      return partRow;
    }
    const settled = await settleLockedInvoiceInTransaction(trx, locked, {
      method,
      trimmedReference,
      trimmedNote,
      recordedBy,
      recordedByTechnicianId,
      automated,
      checkoutTender,
      queueReceipt,
      approvedCloseoutTarget,
      approvedCloseoutVisit,
    });
    await require('./tech-billing').fenceTechPayment(trx, billingTech, locked);
    if (!settled) return null;
    ({ paymentId: settledPaymentId, settledAmount, receiptQueued } = settled);
    return settled.invoice;
  });

  if (updatedInvoice?.racedNewPaymentIntent) {
    throw refusal(409, 'A new payment session started for this invoice — retry recording the payment');
  }
  if (updatedInvoice?.amountMismatch) {
    const { expectedCents, actualCents } = updatedInvoice.amountMismatch;
    throw refusal(409, `Invoice amount due is $${(actualCents / 100).toFixed(2)}, not the $${(expectedCents / 100).toFixed(2)} being recorded — nothing was recorded`, { amountMismatch: updatedInvoice.amountMismatch });
  }
  if (updatedInvoice?.owedChanged) {
    throw refusal(409, owedChangedMessage(updatedInvoice.owedChanged.nowCents));
  }
  if (updatedInvoice?.partRefused) {
    throw refusal(409, `${updatedInvoice.partRefused} Nothing was recorded.`);
  }
  if (updatedInvoice?.partPaidNotice) {
    throw refusal(409, 'This invoice has a part payment, so a Zelle notice cannot settle it by itself. The office records the rest by hand. Nothing was recorded.');
  }
  if (updatedInvoice?.fenceLost) {
    throw refusal(409, 'The settlement claim was lost before the payment could be recorded (the notice was reclaimed, or the bank changed or withdrew the payment) — nothing was recorded');
  }
  if (updatedInvoice?.visitNeverRan) {
    throw refusal(409, `This invoice's visit is ${updatedInvoice.visitNeverRan.replace('_', '-')} — nothing was recorded. Void or reissue the invoice, or record the money as account credit.`, { visitNeverRan: updatedInvoice.visitNeverRan });
  }
  if (updatedInvoice?.noLongerCollectible) {
    throw refusal(409, `${updatedInvoice.noLongerCollectible} — nothing was recorded`);
  }
  if (updatedInvoice?.chargeReconciliationPending) {
    throw refusal(409, `${updatedInvoice.chargeReconciliationPending} — resolve it before recording another payment`);
  }
  if (updatedInvoice?.notSelfPay) {
    throw refusal(409, 'Invoice is no longer an open self-pay invoice (a payer or statement was assigned) — nothing was recorded', { drift: true });
  }
  if (!updatedInvoice) {
    // Lost the race to a concurrent caller (or another path marked it
    // paid in between). Re-fetch so the caller can return a useful 409 body.
    const current = await db('invoices').where({ id }).first();
    throw refusal(409, 'Invoice status changed before payment could be recorded', { currentStatus: current?.status });
  }
  require('./tech-billing').noteCommitted(billingTech, { ...updatedInvoice, settledAmount, settledPaymentId });

  if (partCents != null) {
    // A part payment ends here: no receipt, no reminder stop (reminders continue for the remainder), no review ask, closeout, pause clear,
    // prepay activation or plan completion. The completion marker tells Undo that nothing else is still running against this payment.
    const remainingCents = Math.round(invoiceAmountDue(updatedInvoice) * 100);
    await db('activity_log').insert({
      customer_id: updatedInvoice.customer_id,
      admin_user_id: recordedByTechnicianId,
      action: 'invoice_part_payment_recorded',
      description: `Part payment recorded for ${updatedInvoice.invoice_number} ($${settledAmount.toFixed(2)} via ${method}`
        + `${trimmedReference ? ` · ref ${trimmedReference}` : ''}; $${(remainingCents / 100).toFixed(2)} still owed) — ${recordedBy}`,
    }).catch((err) => logger.warn(`[admin-invoices:record-payment] activity_log insert failed: ${err.message}`));
    await recordAuditEvent({
      actor_type: recordedByTechnicianId ? 'admin' : 'system',
      actor_id: recordedByTechnicianId,
      action: MANUAL_PAYMENT_EFFECTS_DONE_ACTION,
      resource_type: 'invoices',
      resource_id: id,
      metadata: { paymentId: settledPaymentId },
    });
    return {
      invoice: await db('invoices').where({ id }).first(),
      receipt: null,
      closeout: null,
      partial: { amount: settledAmount, remaining: remainingCents / 100 },
    };
  }

  const { receipt, closeout } = await runManualPaymentPostCommitEffects(updatedInvoice, {
    method,
    settledAmount,
    settledPaymentId,
    trimmedReference,
    recordedBy,
    recordedByTechnicianId,
    sendReceipt,
    queueReceipt,
    receiptQueued,
    via,
    approvedCloseoutTarget,
    approvedCloseoutVisit,
  });

  const final = await db('invoices').where({ id }).first();
  return { invoice: final, receipt, closeout, settledAmount };
}

module.exports = {
  VALID_PAYMENT_METHODS,
  MANUAL_PAYMENT_RECORDED_ACTION,
  MANUAL_PAYMENT_EFFECTS_DONE_ACTION,
  PAID_FIELDS,
  PART_FIELDS,
  refusal,
  recordManualPayment,
  checkoutTenderIsSoleMoney,
  settleLockedInvoiceInTransaction,
  runManualPaymentPostCommitEffects,
  enrollPaidInvoiceReviewWithAlert,
  partPaymentRefusal,
  unsettledDispute,
  paymentRowOnInvoice,
  onPrepayTerm,
  retireOpenPaymentIntentBeforeSettlement,
};
