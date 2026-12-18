'use strict';

const { etDateString } = require('../utils/datetime-et');
const { invoiceAmountDue } = require('./invoice-helpers');

function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

function centsToDollars(cents) {
  return (cents / 100).toFixed(2);
}

/**
 * Plans the invoice update and payments ledger insert when applying a recorded
 * scheduled_service prepayment (cash/check/Zelle/card-at-visit).
 *
 * Invariant: NEVER reduces `invoices.total`.
 * - Full prepayment (remainingDueCents <= 0): flips status to `paid`, sets
 *   `paid_at`, and resets `amount_paid` to `0` (matching manual payment, Stripe,
 *   Invoice PDF, and admin-schedule prepaid-receipt conventions).
 * - Partial prepayment (remainingDueCents > 0): leaves `invoices.total` and
 *   `status` untouched and records `amount_paid = prepaidCredit` so
 *   `invoiceAmountDue(invoice)` equals the unpaid remainder across every rail.
 */
function planScheduledServicePrepayment(lockedInvoice, svc, { prepaidCents, nowSql, stamp = etDateString() }) {
  const amountDueCents = toCents(invoiceAmountDue(lockedInvoice));
  const creditCents = Math.min(prepaidCents, amountDueCents);
  const remainingDueCents = Math.max(0, amountDueCents - creditCents);
  const prepaidCredit = centsToDollars(creditCents);
  const paidByPrepayment = remainingDueCents <= 0;
  const noteLine = `[${stamp}] Prepaid amount applied after tax: $${prepaidCredit}`;
  const nextNotes = lockedInvoice.notes ? `${lockedInvoice.notes}\n${noteLine}` : noteLine;

  const invoiceUpdate = {
    status: paidByPrepayment ? 'paid' : lockedInvoice.status,
    paid_at: paidByPrepayment ? nowSql : lockedInvoice.paid_at,
    amount_paid: paidByPrepayment ? 0 : Number(prepaidCredit),
    // Clear any previously canceled/abandoned Stripe PI binding so revenue and
    // P&L queries never double-count a preserved invoice total as Stripe cash.
    stripe_payment_intent_id: null,
    processor: null,
    notes: nextNotes,
    payment_method: svc.prepaid_method || lockedInvoice.payment_method || null,
    payment_reference: svc.prepaid_note || lockedInvoice.payment_reference || null,
    payment_recorded_at: svc.prepaid_at || nowSql,
    updated_at: nowSql,
  };

  const paymentInsert = {
    customer_id: svc.customer_id,
    amount: prepaidCredit,
    status: 'paid',
    description: `Prepaid credit applied to invoice ${lockedInvoice.invoice_number}`,
    payment_date: stamp,
    metadata: JSON.stringify({
      invoice_id: lockedInvoice.id,
      scheduled_service_id: svc.id,
      source: 'scheduled_service_prepaid',
      method: svc.prepaid_method || null,
      note: svc.prepaid_note || null,
      total_preserved: true,
      ...(paidByPrepayment ? {} : { partial_payment: true }),
    }),
  };

  return {
    creditCents,
    remainingDueCents,
    prepaidCredit,
    paidByPrepayment,
    invoiceUpdate,
    paymentInsert,
  };
}

const SETTLED_INVOICE_STATUSES = new Set(['paid', 'prepaid', 'void', 'refunded', 'canceled', 'cancelled']);

function completionInvoiceTotalDue(invoice) {
  if (!invoice || invoice.total == null) return null;
  if (SETTLED_INVOICE_STATUSES.has(String(invoice.status || '').trim().toLowerCase())) return 0;
  return invoiceAmountDue(invoice);
}

async function guardOpenPaymentIntentBeforePrepaid(dbConn, invoice, svc, logTag = '[schedule]') {
  if (!invoice || ['paid', 'prepaid'].includes(invoice.status) || toCents(invoice.amount_paid) > 0) {
    return { skip: true, ok: true, piId: null };
  }
  const existing = await dbConn('payments')
    .where({ customer_id: svc.customer_id, status: 'paid' })
    .whereRaw("metadata::jsonb ->> 'source' = ?", ['scheduled_service_prepaid'])
    .whereRaw("metadata::jsonb ->> 'invoice_id' = ?", [invoice.id])
    .whereRaw("metadata::jsonb ->> 'scheduled_service_id' = ?", [svc.id])
    .first('id');
  if (existing) return { skip: true, ok: true, piId: null };
  const existingPiId = invoice.stripe_payment_intent_id || null;
  if (!existingPiId) return { skip: false, ok: true, piId: null };
  const { guardOpenPaymentIntentForPrepaid } = require('./prepaid-pi-guard');
  const guard = await guardOpenPaymentIntentForPrepaid(invoice);
  if (!guard.ok) {
    require('./logger').error(
      `${logTag} Prepaid credit NOT applied to invoice ${invoice.invoice_number} for service ${svc?.id}: open PaymentIntent (${guard.reason})`,
    );
    return { skip: false, ok: false, piId: existingPiId, reason: guard.reason };
  }
  return { skip: false, ok: true, piId: guard.piId };
}

const NON_COLLECTIBLE_FOR_PREPAID = new Set([
  'paid', 'prepaid', 'processing', 'void', 'refunded', 'canceled', 'cancelled',
]);
const RECONCILIATION_CONFLICT_CODES = new Set([
  'STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'DEPOSIT_RECONCILIATION_REQUIRED',
]);

// Verifies inside the invoice row lock that the invoice is still collectible
// (not processing/settled/void), no saved-card charge attempt is pending or
// ambiguous, and no unresolved card dispute sits on this invoice.
async function assertPrepaymentSafeUnderLock(trx, lockedInvoice) {
  if (!lockedInvoice?.id) return;
  const status = String(lockedInvoice.status || '').trim().toLowerCase();
  if (NON_COLLECTIBLE_FOR_PREPAID.has(status)) {
    const err = new Error(`Invoice is ${status} and cannot accept a prepayment right now.`);
    err.status = 409;
    err.statusCode = 409;
    err.code = 'INVOICE_NOT_COLLECTIBLE';
    throw err;
  }
  const { assertNoInvoiceChargeReconciliationPending } = require('./stripe');
  try {
    await assertNoInvoiceChargeReconciliationPending(lockedInvoice.id, trx);
  } catch (err) {
    if (RECONCILIATION_CONFLICT_CODES.has(err?.code)) {
      err.status = 409;
      err.statusCode = 409;
    }
    throw err;
  }
  const openDispute = await trx('payments')
    .whereRaw("(metadata->>'dispute_invoice_id' = CAST(? AS text) OR metadata->>'invoice_id' = CAST(? AS text))", [lockedInvoice.id, lockedInvoice.id])
    .whereRaw("((status = 'disputed' AND metadata->>'dispute_final' IS NULL) OR metadata->>'dispute_final' IN ('won', 'warning_closed'))")
    .first('id');
  if (openDispute) {
    const err = new Error('This invoice has an unsettled card dispute — resolve it before applying a prepayment.');
    err.status = 409;
    err.statusCode = 409;
    err.code = 'INVOICE_DISPUTE_OPEN';
    throw err;
  }
}

module.exports = {
  planScheduledServicePrepayment,
  completionInvoiceTotalDue,
  guardOpenPaymentIntentBeforePrepaid,
  assertPrepaymentSafeUnderLock,
};
