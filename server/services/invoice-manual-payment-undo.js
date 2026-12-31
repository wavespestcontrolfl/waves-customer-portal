/**
 * Undo a manual (off-Stripe) invoice payment — the ONE writer, the counterpart of recordManualPayment
 * (invoice-manual-payment.js). Shared by POST /admin/invoices/:id/undo-payment and, later, an Intelligence Bar tool.
 *
 *   undoManualPayment(invoiceId, { reason, paymentId, undoneBy, undoneByTechnicianId })
 *     paymentId = the payment the caller was shown (describeManualPaymentUndo's payment.id); a different payment on the invoice now → 409
 *     → { invoice, payment: { id, amount, method }, remindersRearmed, correction }
 *     correction = the text the office may send the customer, who was already told of the payment (payment-undo-correction.js), or null
 *   describeManualPaymentUndo(invoiceId)
 *     → { eligible, code, message, payment } — the same rules, read without a lock, for the Invoices page
 *
 * Owner rule (2026-12-28, replaces the same-day rule of 2026-10-29): a wrongly recorded payment can be undone on a later day and after a
 * receipt or reminder went out, with a typed reason and an admin notification every time (the route rings it). Money that really arrived
 * (the bank matched the check or the Zelle transfer) is refunded, never undone. Every manual tender counts (cash, check, zelle, venmo, paypal, other). The Zelle reconciler's settlements
 * (`automated`) and Stripe payments are never undone here.
 *
 * What it works from: recordManualPayment writes a marker (audit_log, MANUAL_PAYMENT_RECORDED_ACTION) in the payment's own
 * transaction. It names the payments row that backs the payment, whether a person or the reconciler recorded it, and every
 * invoice column the paid flip overwrote. A payment recorded before the marker existed has none and is refused.
 *
 * A payment is undoable only after recordManualPayment wrote its completion marker (MANUAL_PAYMENT_EFFECTS_DONE_ACTION, the last thing it does,
 * after the reminder stop, pause clear, review ask, closeout and receipt). A crash or a lost marker leaves a payment un-undoable here.
 *
 * A PART payment (GATE_PARTIAL_PAYMENTS; the invoice stays open with invoices.amount_paid > 0) is undone by the same writer and the same
 * rules, from the marker with `partial: true`: it subtracts exactly that payment's amount from amount_paid (refused if it would go below 0),
 * cancels that payments row, restores the notes and recorded-at/by it overwrote, and re-arms nothing (a part payment stopped nothing).
 * It is refused once the customer opened a payment page for the remainder (a live session was priced for the smaller amount) or a payment
 * plan was set up. Undoing the FINAL payment of a part-paid invoice restores amount_paid from the marker (the paid flip reset it to 0).
 * Only the latest part can be undone: undoing it moves the invoice's edit time past the earlier part's payment, so that one is refused.
 *
 * Every rule runs again under the invoice row lock, in the order the payment writer locks (the per-customer combined-session
 * lock, the receipt-claim lock, then the invoice). The payment writer's effects and what Undo does about each:
 *   paid flip + operator note            reversed exactly from the marker
 *   automatic check record               voided while it still waits for the bank; refused once a deposit matched it
 *   payments row                         kept as history, status 'canceled' + the undo note (every revenue reader counts 'paid')
 *   follow-up sequence completed         re-armed after commit (resumeSequenceIfSystemResumable + scheduleForInvoice)
 *   payment-failed admin bells closed    reopened
 *   receipt (inline or queued)           a queued one is dropped, a sent one's stamps are cleared, one being sent right now refuses. Undo and
 *                                        every receipt claim take the per-invoice claim lock (lockInvoiceReceiptClaim), and a claiming
 *                                        sender re-reads 'paid' under it (requirePaid)
 *   review ask enrolled                  refused when one exists
 *   visit closed out                     refused when one was
 *   billing pause auto-cleared           refused when it was
 *   annual prepay term activated         refused when the invoice is a term's prepay invoice
 *   payment plan completed               refused when the payment closed one
 *   retired Stripe session               not restorable; the pay page opens a new one on demand
 */
const db = require('../models/db');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');
const { undoManualPaymentLive } = require('../config/feature-gates');
const { PAYMENT_UNDONE_ACTION } = require('./receipt-round');
const { customerToldSince, correctionDraft } = require('./payment-undo-correction');
const { lockInvoiceReceiptClaim } = require('./receipt-delivery-queue');
const { receiptSendInProgress } = require('./receipt-send-lock');
const { INVOICE_UNCOLLECTIBLE_STATUSES } = require('./invoice-helpers');
const { voidAutomaticCheck } = require('./check-deposit-auto');
const {
  VALID_PAYMENT_METHODS, MANUAL_PAYMENT_RECORDED_ACTION, MANUAL_PAYMENT_EFFECTS_DONE_ACTION, PAID_FIELDS, PART_FIELDS, refusal,
} = require('./invoice-manual-payment');

const UNDO_NOTE_KEY = 'manualPaymentUndo';
const RECEIPT_SENDING = 'The receipt is being sent right now. Try again in a minute.';

// Things that must NOT have happened since the payment (:since) or must not exist at all. One row from the query = refused.
// Each probe names the side effect of recordManualPayment, or of what followed it, that Undo cannot take back.
const AFTER_PAYMENT_PROBES = [
  // This payment's own check, already matched to a bank deposit: the money really arrived. An automatic check still waiting for the bank
  // does not block: the writer voids it (voidAutomaticCheck).
  {
    code: 'check_deposit_linked',
    message: 'The bank already received this check, so it cannot be undone. Refund it instead.',
    sql: `SELECT 1 FROM check_deposit_invoices l JOIN check_deposits cd ON cd.id = l.check_deposit_id
          WHERE l.invoice_id = :invoiceId AND cd.status = 'deposited'
            AND CAST(cd.id AS text) = (SELECT metadata->>'check_deposit_id' FROM payments WHERE id = :paymentId)`,
  },
  // A check from the Record check window (it may cover several invoices), or an automatic check already voided.
  {
    code: 'check_deposit_linked',
    message: 'This check was entered with Record check, so it cannot be undone here.',
    sql: `SELECT 1 FROM check_deposit_invoices l JOIN check_deposits cd ON cd.id = l.check_deposit_id
          WHERE l.invoice_id = :invoiceId AND (cd.source <> 'invoice_payment'
            OR (cd.status <> 'received' AND CAST(cd.id AS text) = (SELECT metadata->>'check_deposit_id' FROM payments WHERE id = :paymentId)))`,
  },
  // The bank's Zelle transfer was matched to this invoice (zelle-recorded-link.js): the money really arrived.
  {
    code: 'zelle_received',
    message: 'The bank already received this Zelle payment, so it cannot be undone. Refund it instead.',
    sql: "SELECT 1 FROM inbound_payment_notices WHERE matched_invoice_id = :invoiceId AND status IN ('processing', 'auto_applied', 'applied')",
  },
  { code: 'receipt_sending', message: RECEIPT_SENDING, sql: "SELECT 1 FROM receipt_delivery_jobs WHERE invoice_id = :invoiceId AND status = 'running'" },
  {
    code: 'review_ask',
    message: 'A review request was already started by this payment, so it cannot be undone here.',
    sql: `SELECT 1 FROM review_requests WHERE customer_id = :customerId AND created_at >= :since
          UNION ALL SELECT 1 FROM review_sequences WHERE customer_id = :customerId AND created_at >= :since`,
  },
  {
    code: 'visit_closed',
    message: 'This payment already closed out its visit, so it cannot be undone here.',
    sql: `SELECT 1 FROM audit_log WHERE created_at >= :since AND metadata->>'invoiceId' = CAST(:invoiceId AS text) AND metadata->>'trigger' = 'paid'
            AND (action = 'visit.completed_on_invoice_issued' OR (action = 'visit.completion_on_invoice_issued_refused' AND metadata->>'code' = 'error'))
          UNION ALL SELECT 1 FROM service_completion_attempts WHERE invoice_id = :invoiceId AND created_at >= :since`,
  },
  {
    code: 'billing_pause_cleared',
    message: 'This payment already cleared a billing pause on the customer, so it cannot be undone here.',
    sql: `SELECT 1 FROM audit_log WHERE action = 'customer.billing_pause_cleared' AND resource_id = :customerId AND created_at >= :since
            AND metadata->>'source' = 'admin_record_payment'`,
  },
  {
    code: 'later_payment',
    message: 'Another payment or credit was recorded on this invoice after this one, so it cannot be undone here.',
    // Only money after this payment: rows written later, whose status is not failed or canceled (a saved-card attempt that was declined
    // BEFORE the office recorded this payment carries the same description prefix but moved no money).
    sql: `SELECT 1 FROM payments WHERE customer_id = :customerId AND id <> :paymentId AND starts_with(description, :descriptionPrefix)
            AND created_at > :since AND status NOT IN ('failed', 'canceled')
          UNION ALL SELECT 1 FROM customer_credit_ledger WHERE invoice_id = :invoiceId AND created_at >= :since
          UNION ALL SELECT 1 FROM stripe_orphan_charges WHERE invoice_id = :invoiceId AND created_at >= :since`,
  },
  {
    code: 'synced',
    message: 'This payment was already sent to an ad or accounting system, so it cannot be undone here.',
    sql: `SELECT 1 FROM google_ads_conversion_uploads WHERE invoice_id = :invoiceId AND created_at >= :since
          UNION ALL SELECT 1 FROM meta_conversion_uploads WHERE invoice_id = :invoiceId AND created_at >= :since`,
  },
  {
    code: 'annual_prepay',
    message: 'This is an annual prepay invoice. Its term was activated by the payment, so it cannot be undone here.',
    sql: 'SELECT 1 FROM annual_prepay_terms WHERE prepay_invoice_id = :invoiceId',
  },
  {
    code: 'payment_plan',
    message: 'This payment closed a payment plan, so it cannot be undone here.',
    sql: "SELECT 1 FROM payment_plans WHERE invoice_id = :invoiceId AND status = 'completed' AND completed_at >= :since",
  },
  {
    code: 'reminders_paused',
    message: 'Reminders for this invoice were paused before the payment, so it cannot be undone here. Ask for help.',
    sql: 'SELECT 1 FROM invoice_followup_sequences WHERE invoice_id = :invoiceId AND (paused_reason IS NOT NULL OR paused_by_admin_id IS NOT NULL)',
  },
  // GATE_WDO_REPORT_HOLD: once the 60s sweep (or staff release) starts sending or has delivered the held
  // FDACS-13645 report for this invoice, the legal deliverable is out — the payment cannot be undone here.
  {
    code: 'wdo_report_released',
    message: 'The WDO report held for this invoice was already released or is being sent, so this payment cannot be undone here.',
    sql: "SELECT 1 FROM projects WHERE invoice_id = :invoiceId AND (report_hold_status IN ('releasing', 'released') OR report_hold_released_at IS NOT NULL)",
  },
];

// Only for a part payment: a plan set up after it was sized from the remainder, which undoing would leave short.
const PART_PAYMENT_PLAN_PROBE = {
  code: 'payment_plan_active',
  message: 'A payment plan was set up for this invoice after the part payment, so it cannot be undone here.',
  sql: "SELECT 1 FROM payment_plans WHERE invoice_id = :invoiceId AND status = 'active'",
};

const ms = (value) => (value ? new Date(value).getTime() : null);

// The marker belonging to the payment now on the invoice: the one whose created_at is the same transaction instant as
// payment_recorded_at. An older marker (a payment already undone, or replaced) never matches. Newest first, a few deep: after the
// latest part of a part-paid invoice is undone, payment_recorded_at is the earlier part's instant again.
async function markerFor(conn, invoice) {
  const recorded = ms(invoice.payment_recorded_at);
  if (recorded == null) return null;
  const markers = await conn('audit_log')
    .where({ action: MANUAL_PAYMENT_RECORDED_ACTION, resource_type: 'invoices', resource_id: invoice.id })
    .orderBy('created_at', 'desc')
    .limit(10)
    .select('created_at', 'metadata');
  const match = markers.find((marker) => ms(marker.created_at) === recorded);
  return match ? match.metadata : null;
}

// True when something other than a receipt touched the invoice after the payment (an edit, or a later part payment that was undone). The
// visit summary text stamps the receipt and the edit time in one write (visit-completion-summary.js), so that moment is not an edit.
function changedSincePayment(invoice, sinceMs) {
  const updated = ms(invoice.updated_at);
  return updated > sinceMs && updated !== ms(invoice.receipt_sms_sent_at) && updated !== ms(invoice.receipt_sent_at);
}

// The full payment's receipt goes with it: one still queued is never sent for the reopened invoice, and the stamps of one already sent are
// cleared, so the payment that replaces it gets its own (receipt-round.js). Only a receipt being sent meanwhile stops the Undo: a job that
// started, or a person's send of an already delivered receipt, which holds no job row, only its send lock.
async function withdrawReceipt(trx, invoiceId) {
  await trx('receipt_delivery_jobs').where({ invoice_id: invoiceId }).whereNot({ status: 'running' }).del();
  if (await trx('receipt_delivery_jobs').where({ invoice_id: invoiceId }).first('id') || await receiptSendInProgress(trx, invoiceId)) throw refusal(409, RECEIPT_SENDING, { code: 'receipt_sending' });
  return { receipt_sent_at: null, receipt_sms_sent_at: null };
}

// Why this invoice's payment cannot be undone, or null. `conn` is the pool (describe) or the transaction holding the invoice lock
// (the writer). Returns { refusal: { code, message } | null, marker, payment }.
async function manualPaymentUndoRefusal(conn, invoice) {
  const notEligible = (code, message) => ({ refusal: { code, message }, marker: null, payment: null });
  const manualOnly = 'Only an invoice paid by cash, check, Zelle, Venmo, PayPal or another off-card tender recorded by the office can be undone.';
  // A part payment: the invoice is still open and holds money received (amount_paid). Anything else is the full-payment case.
  const isPart = invoice.status !== 'paid' && Number(invoice.amount_paid) > 0;
  if (isPart) {
    if (INVOICE_UNCOLLECTIBLE_STATUSES.includes(invoice.status) || invoice.stripe_charge_id || invoice.processor) {
      return notEligible('not_manual_paid', manualOnly);
    }
    // The remainder was priced for a payment page the customer opened after the part payment: undoing now would leave a session for less
    // than what is owed.
    if (invoice.stripe_payment_intent_id) {
      return notEligible('payment_session', 'The customer opened a payment page for this invoice after the part payment, so it cannot be undone here.');
    }
    // A saved-card charge for the rest that is submitted or unresolved keeps its own claim row even when a crash rolled the invoice
    // write back: if it settles after this Undo, the settle books the invoice paid without the part. Read only, never released here.
    try {
      await require('./stripe').assertNoInvoiceChargeReconciliationPending(invoice.id, conn, { readOnly: true });
    } catch (err) {
      if (!['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(err.code)) throw err;
      return notEligible('card_charge_pending', 'A card charge for the rest of this invoice is still being settled, so the part payment cannot be undone now. Try again later.');
    }
  } else if (invoice.status !== 'paid' || !VALID_PAYMENT_METHODS.includes(invoice.payment_method)
    || invoice.stripe_payment_intent_id || invoice.stripe_charge_id || invoice.processor) {
    return notEligible('not_manual_paid', manualOnly);
  }
  const marker = await markerFor(conn, invoice);
  if (!marker || marker.automated || Boolean(marker.partial) !== isPart) return notEligible('not_recorded_by_office', manualOnly);
  // recordManualPayment releases its transaction before it stops reminders, clears a billing pause and enrolls a review. Until its
  // completion marker for THIS payment exists those effects may still be running, so a reversal now would be followed by them.
  const effectsDone = await conn('audit_log')
    .where({ action: MANUAL_PAYMENT_EFFECTS_DONE_ACTION, resource_type: 'invoices', resource_id: invoice.id })
    .whereRaw("metadata->>'paymentId' = ?", [String(marker.paymentId)])
    .first('id');
  if (!effectsDone) return notEligible('still_finishing', 'This payment is still finishing; try again in a minute.');
  const sinceMs = ms(invoice.payment_recorded_at);
  if (changedSincePayment(invoice, sinceMs)) {
    return notEligible('invoice_changed', 'This invoice was changed after the payment was recorded, so it cannot be undone here.');
  }
  // The ledger row the marker names: still paid, never refunded, an off-gateway row written by this same transaction.
  const payment = await conn('payments')
    .where({ id: marker.paymentId, customer_id: invoice.customer_id, status: 'paid' })
    .whereNull('processor').whereNull('stripe_payment_intent_id').whereNull('refunded_at')
    .whereRaw('COALESCE(refund_amount, 0) = 0')
    .first();
  if (!payment || ms(payment.created_at) !== sinceMs
    || (isPart && Math.round(Number(invoice.amount_paid) * 100) < Math.round(Number(payment.amount) * 100))) {
    return notEligible('payment_row', 'The payment record for this invoice changed after it was recorded, so it cannot be undone here.');
  }
  const bindings = {
    invoiceId: invoice.id,
    customerId: invoice.customer_id,
    paymentId: payment.id,
    since: new Date(sinceMs),
    descriptionPrefix: `Invoice ${invoice.invoice_number} — `,
  };
  for (const probe of isPart ? [...AFTER_PAYMENT_PROBES, PART_PAYMENT_PLAN_PROBE] : AFTER_PAYMENT_PROBES) {
    const { rows } = await conn.raw(probe.sql, bindings);
    if (rows.length) return notEligible(probe.code, probe.message);
  }
  return { refusal: null, marker, payment, isPart };
}

// What a payment itself would set off that the probes above then refuse to take back.
const SET_OFF_BY_PAYMENT_PROBES = [
  { sql: "SELECT 1 FROM payment_plans WHERE invoice_id = :invoiceId AND status = 'active'" },
  { sql: 'SELECT 1 FROM projects WHERE invoice_id = :invoiceId AND report_hold_status IS NOT NULL' },
  { sql: 'SELECT 1 FROM customers WHERE id = :customerId AND service_paused_at IS NOT NULL' },
];

// True when a payment recorded now on this still open invoice could not be undone: every probe above that already answers, what the payment
// would set off, a visit already completed (the payment may start the review ask) and one the payment would close, now or once its report is sent (noHold). A photo of a check never
// records such a payment by itself (admin-invoices.js).
async function paymentWouldBePermanent(conn, invoice) {
  if (invoice.service_record_id || invoice.visit_completion_packet_id) return true;
  const visit = invoice.scheduled_service_id && await conn('scheduled_services').where({ id: invoice.scheduled_service_id }).first('status');
  if (visit?.status === 'completed') return true;
  const bindings = {
    invoiceId: invoice.id, customerId: invoice.customer_id, paymentId: null, since: new Date(), descriptionPrefix: `Invoice ${invoice.invoice_number} — `,
  };
  for (const probe of [...AFTER_PAYMENT_PROBES, ...SET_OFF_BY_PAYMENT_PROBES]) {
    const { rows } = await conn.raw(probe.sql, bindings);
    if (rows.length) return true;
  }
  return Boolean(await require('./invoice-issued-closeout').issuedCloseoutTarget({ ...invoice, status: 'paid', paid_at: new Date() }, { conn, noHold: true }));
}

// The Invoices page asks this before it offers the action: the same rules the writer re-runs under the lock.
async function describeManualPaymentUndo(invoiceId) {
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  if (!invoice) throw refusal(404, 'Invoice not found');
  const { refusal: refused, payment, marker, isPart } = await manualPaymentUndoRefusal(db, invoice);
  if (refused) return { eligible: false, ...refused };
  return {
    eligible: true,
    payment: {
      id: payment.id,
      amount: Number(payment.amount),
      method: isPart ? marker.method : invoice.payment_method,
      recordedAt: invoice.payment_recorded_at,
      part: isPart,
    },
  };
}

// Payment-failed admin bells the payment's settlement closed ("The invoice was paid"): the invoice is unpaid again, so they reopen. The
// closer's own link resolution picks them (payment-failed-allocation.js: payload.invoiceId, payload.allocationInvoiceIds, and
// payload.paymentIntentId through the ledger's metadata.invoice_id, which also covers legacy bells and combined allocations whose
// representative invoice is another one). Only a bell closed since the payment: one a person closed earlier keeps its earlier done_at
// (or a resolution of their own) and is left.
async function reopenPaymentFailedBells(trx, invoiceId, since) {
  const { RESOLUTION, MONTHLY_RESOLUTION, TRIGGER_KEYS } = require('./payment-failed-alert-close');
  const { parseJson, failedAllocationInvoiceIds, monthlyDuesContextOf, isFailedAllocationSettled } = require('./payment-failed-allocation');
  const { duesMonthOfLineItems } = require('./billing-lane');
  const undoneInvoice = await trx('invoices').where({ id: invoiceId }).first('customer_id', 'payer_id', 'line_items');
  const undoneDuesMonth = undoneInvoice && !undoneInvoice.payer_id
    ? duesMonthOfLineItems(undoneInvoice.line_items)
    : null;
  const closed = await trx('notifications')
    .where({ recipient_type: 'admin', category: 'payment', done_by: 'payments' })
    .whereIn('resolution', [RESOLUTION, MONTHLY_RESOLUTION])
    .whereRaw("metadata->>'triggerKey' IN (?, ?)", TRIGGER_KEYS)
    .where('done_at', '>=', since)
    .select('id', 'metadata');
  const reopen = [];
  for (const bell of closed) {
    const meta = parseJson(bell.metadata);
    const { paymentIntentId, invoiceId: bellInvoiceId, allocationInvoiceIds, customerId, billedMonth } = meta.payload || {};
    // A bill_payment_error bell closes on payload.invoiceId alone (payment-failed-alert-close.js), so it reopens on that alone.
    if (meta.triggerKey === 'bill_payment_error') {
      if (bellInvoiceId != null && String(bellInvoiceId) === String(invoiceId)) reopen.push(bell.id);
      continue;
    }
    const allocation = await failedAllocationInvoiceIds(trx, { paymentIntentId, invoiceId: bellInvoiceId, allocationInvoiceIds });
    if (allocation.includes(String(invoiceId))) {
      reopen.push(bell.id);
      continue;
    }
    if (undoneDuesMonth && undoneInvoice?.customer_id && !allocation.length) {
      const ledgerRows = paymentIntentId
        ? await trx('payments').where({ stripe_payment_intent_id: String(paymentIntentId) }).select('customer_id', 'payment_date', 'description', 'metadata')
        : [];
      const ctx = monthlyDuesContextOf({ customerId, billedMonth }, ledgerRows);
      if (ctx.billedMonth === undoneDuesMonth && ctx.customerId === String(undoneInvoice.customer_id)
        && !(await isFailedAllocationSettled(trx, { paymentIntentId, customerId: ctx.customerId, billedMonth: ctx.billedMonth }))) {
        reopen.push(bell.id);
      }
    }
  }
  if (!reopen.length) return 0;
  return trx('notifications').whereIn('id', reopen).update({ done_at: null, done_by: null, resolution: null });
}

// How long a payment recorded from a photo of the check keeps its receipt back, and a technician may undo it.
const UNDO_WINDOW_MS = 60 * 1000;

// A technician undoes only the payment they just recorded themselves, before its receipt goes out. Anything else is the office's.
async function refuseOthersPayment(trx, tech, locked, payment) {
  if (!tech) return;
  const own = await trx('audit_log')
    .where({ action: MANUAL_PAYMENT_RECORDED_ACTION, resource_type: 'invoices', resource_id: locked.id, actor_id: tech.technicianId })
    .whereRaw("metadata->>'paymentId' = ?", [String(payment.id)])
    .whereRaw("created_at > clock_timestamp() - ? * interval '1 millisecond'", [UNDO_WINDOW_MS])
    .first('id');
  if (!own) throw refusal(409, 'It is too late to undo this here. Ask the office.', { code: 'office_only' });
  await require('./tech-billing').fenceTechRoute(trx, tech, locked.customer_id);
}

async function undoManualPayment(invoiceId, { reason, paymentId, undoneBy = 'admin', undoneByTechnicianId = null, billingTech } = {}) {
  if (!undoManualPaymentLive()) throw refusal(403, 'Undo payment is not turned on');
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 400) : '';
  if (!cleanReason) throw refusal(400, 'A reason is required to undo a payment');
  if (!paymentId) throw refusal(400, 'The payment to undo is required');
  const unlocked = await db('invoices').where({ id: invoiceId }).first('id', 'customer_id');
  if (!unlocked) throw refusal(404, 'Invoice not found');

  const done = await db.transaction(async (trx) => {
    // The payment writer's lock order: the per-customer combined-session lock (re-read until the owner is stable), then the invoice.
    await require('./pay-combined').lockCombinedCustomerStable(trx, invoiceId, unlocked.customer_id);
    // Between them the receipt-claim lock: a receipt claim committed before this point is seen, a later one waits (receipt-delivery-queue.js).
    await lockInvoiceReceiptClaim(trx, invoiceId);
    const locked = await trx('invoices').where({ id: invoiceId }).forUpdate().first();
    if (!locked) throw refusal(404, 'Invoice not found');
    // Then any project bound to it (armReportHold's lock order), so the 60s WDO sweep cannot start sending the held report meanwhile.
    await require('./project-report-hold').findWdoReportHoldStateForInvoice(trx, invoiceId, { lock: true });
    const { refusal: refused, marker, payment, isPart } = await manualPaymentUndoRefusal(trx, locked);
    if (refused) throw refusal(409, refused.message, { code: refused.code });
    // The caller confirmed the payment it was shown. Another operator may have undone it and recorded a different one since.
    if (String(payment.id) !== String(paymentId)) throw refusal(409, 'This invoice\'s payment changed since you opened this. Close and try again.', { code: 'payment_changed' });

    await refuseOthersPayment(trx, billingTech, locked, payment);
    await voidAutomaticCheck(trx, payment);
    const undone = {
      at: new Date().toISOString(), by: undoneBy, reason: cleanReason, method: isPart ? marker.method : locked.payment_method, amount: Number(payment.amount),
      ...(isPart ? { part: true } : { receiptSentAt: locked.receipt_sent_at, receiptTextedAt: locked.receipt_sms_sent_at }),
    };
    let restored;
    if (isPart) {
      // Subtract exactly this payment from the money received; the status and the tender were never touched by the part.
      const remainingPaidCents = Math.round(Number(locked.amount_paid) * 100) - Math.round(Number(payment.amount) * 100);
      if (remainingPaidCents < 0) throw refusal(409, 'The payment record for this invoice changed after it was recorded, so it cannot be undone here.', { code: 'payment_row' });
      [restored] = await trx('invoices').where({ id: invoiceId, status: locked.status })
        .update({
          ...Object.fromEntries(PART_FIELDS.map((field) => [field, marker.previous?.[field] ?? null])),
          amount_paid: remainingPaidCents / 100, updated_at: trx.fn.now(),
        })
        .returning('*');
    } else {
      // A marker written before partial payments has no amount_paid: the column is NOT NULL and was 0.
      [restored] = await trx('invoices').where({ id: invoiceId, status: 'paid' })
        .update({
          ...Object.fromEntries(PAID_FIELDS.map((field) => [field, marker.previous?.[field] ?? (field === 'amount_paid' ? 0 : null)])),
          ...(await withdrawReceipt(trx, invoiceId)),
          updated_at: trx.fn.now(),
        })
        .returning('*');
    }
    if (!restored) throw refusal(409, 'Invoice status changed before the payment could be undone');
    // History stays: the ledger row is kept as 'canceled' (the status Stripe-canceled payments already carry) with what happened.
    await trx('payments').where({ id: payment.id }).update({
      status: 'canceled',
      metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ [UNDO_NOTE_KEY]: undone })]),
      updated_at: trx.fn.now(),
    });
    // A part payment closed no bell; the full payment's settlement did.
    if (!isPart) await reopenPaymentFailedBells(trx, invoiceId, new Date(ms(locked.payment_recorded_at)));
    await trx('activity_log').insert({
      customer_id: locked.customer_id,
      admin_user_id: undoneByTechnicianId,
      action: 'invoice_payment_undone',
      description: `${isPart ? 'Part payment' : 'Manual payment'} undone for ${locked.invoice_number} ($${undone.amount.toFixed(2)} via ${undone.method}) — ${undoneBy} — ${cleanReason.slice(0, 120)}`,
      metadata: JSON.stringify({ invoice_id: invoiceId, payment_id: payment.id, ...undone }),
    });
    await recordAuditEvent({
      actor_type: undoneByTechnicianId ? 'admin' : 'system',
      actor_id: undoneByTechnicianId,
      action: PAYMENT_UNDONE_ACTION,
      resource_type: 'invoices',
      resource_id: invoiceId,
      metadata: { paymentId: payment.id, ...undone },
      critical: true,
      trx,
    });
    return { restored, payment, undone, isPart, told: await customerToldSince(trx, locked, new Date(ms(locked.payment_recorded_at))) };
  });

  // Reminders resume on the normal schedule. After commit: resumeSequence reads the invoice and stops on a terminal one, so it must see
  // the restored status. A completed row re-arms at its stored step (a step already sent never fires again); an office stop stays stopped.
  // A part payment stopped nothing, so there is nothing to re-arm (remindersRearmed stays true: nothing is waiting).
  let remindersRearmed = true;
  if (!done.isPart) {
    try {
      const FollowUps = require('./invoice-followups');
      await FollowUps.resumeSequenceIfSystemResumable(invoiceId);
      await FollowUps.scheduleForInvoice(invoiceId);
    } catch (err) {
      remindersRearmed = false;
      logger.warn(`[invoice-manual-payment-undo] reminder re-arm failed for invoice ${invoiceId}: ${err.message}`);
    }
  }
  return {
    invoice: await db('invoices').where({ id: invoiceId }).first().catch(() => null) || done.restored, // the Undo is committed: its bell still has to ring
    payment: { id: done.payment.id, amount: done.undone.amount, method: done.undone.method },
    remindersRearmed, correction: await correctionDraft({ invoice: done.restored, amount: done.undone.amount, told: done.told }),
  };
}

module.exports = { UNDO_WINDOW_MS, undoManualPayment, describeManualPaymentUndo, paymentWouldBePermanent, manualPaymentUndoRefusal, reopenPaymentFailedBells };
