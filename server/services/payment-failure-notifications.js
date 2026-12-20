const db = require('../models/db');
const logger = require('./logger');
const { triggerNotification } = require('./notification-triggers');
const { isUuid, validBilledMonth, ledgerInvoiceId, rowBilledMonth, isFailedAllocationSettled } = require('./payment-failed-allocation');

const TABLE = 'stripe_payment_notification_log';
const SETTLED_STATUSES = ['paid', 'refunded', 'disputed'];

// The combined allocation the PaymentIntent was minted with, as payload
// fields: allocationInvoiceIds (UUID-checked), or allocationUnreadable when the
// metadata is present but malformed (the alert then never auto-retires; a
// person closes it). {} for a single-invoice PaymentIntent.
function queuedAllocation(metadata) {
  if (!metadata?.combined_allocation) return {};
  try {
    const entries = require('./pay-combined').parseCombinedAllocation(metadata) || [];
    const ids = entries.map((e) => String(e.invoiceId));
    if (!ids.length || !ids.every((id) => isUuid(id))) return { allocationUnreadable: true };
    return { allocationInvoiceIds: ids };
  } catch {
    return { allocationUnreadable: true };
  }
}

async function enqueuePaymentFailureNotification(paymentIntent, friendlyFailure, eventId) {
  const charge = paymentIntent.latest_charge;
  const attemptId = (typeof charge === 'object' ? charge?.id : charge) || eventId || 'no_charge';
  const billedMonth = validBilledMonth(paymentIntent.metadata?.billed_month);
  // Only the durable insert belongs in the webhook: no recipient lookup or push.
  return db(TABLE).insert({
    payment_intent_id: paymentIntent.id,
    outcome: 'failed',
    attempt_id: attemptId,
    pending_payload: {
      amount: (paymentIntent.amount || 0) / 100,
      customerId: paymentIntent.metadata?.waves_customer_id || null,
      // The invoice this PaymentIntent was created for. A pay-page attempt can
      // fail before any payments row exists, and a retry rebinds the invoice
      // to a NEW PaymentIntent before this job runs: then neither the invoice
      // binding nor a ledger row names it, and only this metadata still does.
      invoiceId: isUuid(String(paymentIntent.metadata?.waves_invoice_id || '')) ? String(paymentIntent.metadata.waves_invoice_id) : null,
      // A combined attempt covered several invoices, and a synchronous failure
      // may leave no ledger row per invoice: keep the attempt's own allocation
      // so the alert only retires when every invoice in it is paid.
      ...queuedAllocation(paymentIntent.metadata),
      // Invoice-less monthly Auto Pay dues: keep the month of obligation so
      // delayed pushes suppress and open bells auto-close once the month settles.
      ...(billedMonth ? { billedMonth } : {}),
      ...(Number.isFinite(paymentIntent.created) ? { attemptCreatedAt: new Date(paymentIntent.created * 1000).toISOString() } : {}),
      reason: friendlyFailure,
    },
  }).onConflict(['payment_intent_id', 'outcome', 'attempt_id']).ignore();
}

// The invoice the alert is about: the one bound to the failed PaymentIntent, else
// the one the failed attempt's ledger row names (a retry on a new card rebinds
// the invoice), so the alert carries invoiceId and a later payment can close
// it. A ledger id that is not a UUID is ignored (comparing it to invoices.id
// would throw and the job would rotate forever).
async function resolveAlertInvoiceId(trx, invoice, ledgerRow, queuedInvoiceId = null) {
  if (invoice.id) return invoice.id; // read from invoices, so already a valid id
  // Then the PaymentIntent's own metadata (queued at failure time), then the
  // failed attempt's ledger row; each must name an invoice that exists.
  for (const id of [isUuid(String(queuedInvoiceId || '')) ? String(queuedInvoiceId) : null, ledgerInvoiceId(ledgerRow)]) {
    if (!id) continue;
    const row = await trx('invoices').where({ id }).first('id');
    if (row?.id) return row.id;
  }
  return null;
}

// The queued allocation fields, carried onto the alert's payload so the paid
// hook and the repair sweep judge the same allocation the dispatch did.
function allocationOf(payload) {
  if (payload?.allocationUnreadable) return { allocationUnreadable: true };
  return Array.isArray(payload?.allocationInvoiceIds) ? { allocationInvoiceIds: payload.allocationInvoiceIds } : {};
}

async function resolveAttemptContext(trx, piId, ledgerRow, payload) {
  const invoice = await trx('invoices').where({ stripe_payment_intent_id: piId }).first() || {};
  const invoiceId = await resolveAlertInvoiceId(trx, invoice, ledgerRow, payload?.invoiceId);
  const customerId = [invoice.customer_id, ledgerRow.customer_id, payload?.customerId].find(Boolean) || null;
  const billedMonth = validBilledMonth(payload?.billedMonth) || rowBilledMonth(ledgerRow);
  const allocation = allocationOf(payload);
  return {
    invoiceId,
    customerId,
    billedMonth,
    allocation,
    attemptCreatedAt: payload?.attemptCreatedAt ? { attemptCreatedAt: payload.attemptCreatedAt } : {},
    attempt: { paymentIntentId: piId, invoiceId, customerId, billedMonth, ...allocation },
  };
}

async function dispatchPendingNotification(trx, key) {
  const job = await trx(TABLE).where(key).whereNotNull('pending_payload')
    .forUpdate().skipLocked().first();
  if (!job) return 'skipped';

  const piId = job.payment_intent_id;
  const payload = job.pending_payload;
  const ledgerRow = await trx('payments').where({ stripe_payment_intent_id: piId }).first() || {};
  let settled = SETTLED_STATUSES.includes(ledgerRow.status);
  let ctx = null;
  if (!settled) {
    ctx = await resolveAttemptContext(trx, piId, ledgerRow, payload);
    // The customer may have paid the whole allocation (or recovered the monthly
    // dues via retry / Charge Now / dues invoice) through a NEW PaymentIntent
    // before this job ran: the alert would be stale on arrival, so suppress it.
    settled = await isFailedAllocationSettled(trx, ctx.attempt);
  }
  if (!settled) {
    const deliveredSubscriptionIds = payload.deliveredSubscriptionIds || [];
    const customer = (ctx.customerId ? await trx('customers').where({ id: ctx.customerId }).first() : null) || {};
    const customerName = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim()
      || customer.phone || 'customer';
    let recheckError = null;
    const shouldContinue = async () => {
      try {
        // READ COMMITTED sees success/refund/dispute committed during fan-out.
        const settledRow = await trx('payments').where({ stripe_payment_intent_id: piId })
          .whereIn('status', SETTLED_STATUSES).first('id');
        settled = settled || Boolean(settledRow)
          || await isFailedAllocationSettled(trx, ctx.attempt);
        return !settled && !recheckError;
      } catch (error) {
        // The trigger's beforePush error fallback is fail-open; return false
        // explicitly and retain the queued job for a healthy retry instead.
        recheckError = error;
        return false;
      }
    };
    const dedupeKey = `payment-failed:${piId}:${job.attempt_id}`;
    const result = await triggerNotification('payment_failed', {
      amount: payload.amount,
      customerName,
      customerId: ctx.customerId,
      reason: payload.reason,
      invoiceId: ctx.invoiceId,
      ...ctx.allocation,
      ...(!ctx.invoiceId && ctx.billedMonth ? { billedMonth: ctx.billedMonth } : {}),
      paymentIntentId: piId,
      attemptId: job.attempt_id,
      ...ctx.attemptCreatedAt,
    }, {
      dedupeKey,
      shouldContinue,
      beforePush: shouldContinue,
      deliveredSubscriptionIds,
      pushOnDedupe: true,
    });
    if (recheckError) throw recheckError;
    const { bellWritten, push, suppressed, policySilenced, retryable, error, prefsUnavailable } = result || {};
    await require('./payment-failed-alert-close').supersedeOlderPaymentFailedAlertsForInvoice({
      bellWritten: Boolean(bellWritten),
      invoiceId: ctx.invoiceId,
      keepDedupeKey: dedupeKey,
      allocation: ctx.allocation,
    });
    const { sent, deliveredSubscriptionIds: acceptedIds = [] } = push || {};
    const terminalSuppression = [settled, suppressed, policySilenced].some(Boolean);
    if ([retryable, error, prefsUnavailable].some(Boolean) && !terminalSuppression) {
      // A durable bell or accepted push is progress, but another channel still
      // needs a retry. Commit accepted subscription IDs with the pending job.
      await trx(TABLE).where(key).update({
        pending_payload: { ...payload, deliveredSubscriptionIds: [...new Set([...deliveredSubscriptionIds, ...acceptedIds])] },
        notified_at: trx.fn.now(),
      });
      return 'failed';
    }
    if (![terminalSuppression, bellWritten, sent > 0].some(Boolean)) {
      throw new Error('Payment failure notification was not delivered');
    }
  }
  await trx(TABLE).where(key).update({ pending_payload: null, notified_at: trx.fn.now() });
  return 'processed';
}

async function processPendingPaymentFailureNotifications({ limit = 10 } = {}) {
  // Select a bounded batch once, then lock each key separately. A failed job
  // stays pending without being immediately selected again ahead of its peers.
  const candidates = await db(TABLE).where({ outcome: 'failed' }).whereNotNull('pending_payload')
    .orderBy('notified_at', 'asc').limit(limit)
    .select('payment_intent_id', 'outcome', 'attempt_id');
  const stats = { processed: 0, failed: 0, skipped: 0 };
  for (const key of candidates) {
    try {
      const outcome = await db.transaction((trx) => dispatchPendingNotification(trx, key));
      stats[outcome] += 1;
    } catch (error) {
      stats.failed += 1;
      logger.error('[payment-failure-notifications] dispatch failed', {
        paymentIntentId: key.payment_intent_id, attemptId: key.attempt_id, error: error.message,
      });
      try {
        // Move failed jobs behind untouched jobs; a full batch of poison jobs
        // must not starve newer notifications on every subsequent sweep.
        await db(TABLE).where(key).whereNotNull('pending_payload')
          .update({ notified_at: db.fn.now() });
      } catch (rotationError) {
        logger.error('[payment-failure-notifications] retry rotation failed', {
          paymentIntentId: key.payment_intent_id, error: rotationError.message,
        });
      }
    }
  }
  return stats;
}

module.exports = { enqueuePaymentFailureNotification, processPendingPaymentFailureNotifications };
