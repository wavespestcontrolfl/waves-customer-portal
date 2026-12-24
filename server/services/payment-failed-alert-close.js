// A payment_failed admin bell is about an invoice that was not collected. When
// the invoice becomes paid, the bell is obsolete, whichever PaymentIntent paid
// it (a customer who retries with a new card pays through a NEW PaymentIntent;
// payment-failure-notifications.js only suppresses when the SAME one settles).
//
// Called from completeActivePlansForInvoice (payment-plans.js), the one helper
// every paid/prepaid transition already runs on its way out, after its own
// locked read proved the invoice is paid/prepaid. Best-effort by contract: the
// close runs in a SAVEPOINT on the caller's connection, so a failure here rolls
// back only the close and is logged; it never fails or rolls back the payment.
//
// Two bells are closed here (TRIGGER_KEYS): payment_failed (a charge that was
// declined) and bill_payment_error (a customer's checkout on the pay page
// failed, e.g. "Bank payment error"). Both are about an invoice that was not
// collected, and both are obsolete once it is paid. A bill_payment_error bell
// is judged on payload.invoiceId alone; a payment_failed bell on its whole
// allocation, as before.
//
// A bell closes only when its whole allocation is settled (see
// payment-failed-allocation.js): a combined PaymentIntent's bell stays open
// until every invoice it covered is paid. A bell matches the invoice by EITHER key:
//   - metadata.payload.invoiceId = the invoice (alerts raised after the stamp
//     fix in payment-failure-notifications.js carry it), or
//   - metadata.payload.paymentIntentId = the stripe_payment_intent_id of a
//     payments row whose metadata.invoice_id is the invoice (the failed
//     attempt's own ledger row; covers alerts raised before the stamp fix).
const db = require('../models/db');
const logger = require('./logger');
const { KEY_PREFIX: PARKED_PREFIX } = require('./autopay-sca-parked');
const { isUuid, parseJson, validBilledMonth, loadAttemptLedgerRows, extractAllocationInvoiceIds, classifySettledFailedAttempt } = require('./payment-failed-allocation');

const RESOLUTION = 'The invoice was paid';
const MONTHLY_RESOLUTION = 'Monthly dues were paid';
const SUPERSEDE_RESOLUTION = 'Superseded by a newer failed payment alert on the same invoice';
const TRIGGER_KEYS = ['payment_failed', 'bill_payment_error'];
const TRIGGER_KEYS_SQL = "metadata->>'triggerKey' IN (?, ?)";
// The repair sweep also closes the parked Auto Pay alert (autopay-sca-parked.js, owner 2026-12-24) once its month is
// paid, only when its stuck charge was cancelled at Stripe. While that charge could still go through, another payment
// for the month means the customer can be charged twice, so the alert stays a person's to close.
const PARKED_SQL = `category = 'billing' AND left(COALESCE(metadata->>'dedupeKey', ''), ${PARKED_PREFIX.length}) = '${PARKED_PREFIX}'
  AND metadata->>'intent_outcome' = 'cancelled'`;

function attemptFromBell(row) {
  const meta = parseJson(row?.metadata);
  const payload = meta.payload || {};
  if (meta.triggerKey === 'bill_payment_error') {
    return { invoiceId: payload.invoiceId };
  }
  if (String(meta.dedupeKey || '').startsWith(PARKED_PREFIX)) {
    return { paymentIntentId: meta.stripe_payment_intent_id, customerId: meta.customer_id };
  }
  return {
    paymentIntentId: payload.paymentIntentId,
    invoiceId: payload.invoiceId,
    allocationInvoiceIds: payload.allocationInvoiceIds,
    allocationUnreadable: payload.allocationUnreadable,
    customerId: payload.customerId || null,
    billedMonth: payload.billedMonth || null,
  };
}

// Which of these open bells are obsolete for the expected settlement kind
// ('invoice' or 'monthly'). A bill_payment_error bell is about payload.invoiceId
// alone (its PaymentIntent may be a combined one); a payment_failed bell judges
// its whole allocation or monthly-dues obligation.
async function settledBellIds(conn, rows, expectedKind = null) {
  const closable = [];
  for (const row of rows || []) {
    const kind = await classifySettledFailedAttempt(conn, attemptFromBell(row));
    if (kind && (!expectedKind || kind === expectedKind)) closable.push(row.id);
  }
  return closable;
}

// Is what this one bell asks for already paid? For a reader about to act on it before the sweep closes it.
async function failedPaymentSettled(row, conn = db) {
  return (await classifySettledFailedAttempt(conn, attemptFromBell(row))) !== null;
}

async function closeRows(invoiceId, conn) {
  const { doneColumns, openToCloser } = require('./notification-service')._private;
  const id = String(invoiceId);
  // Candidates: open bells that name this invoice by either key. Text
  // comparisons only (no uuid cast), so a malformed stored id cannot throw.
  const candidates = await openToCloser(conn('notifications')
    .where({ recipient_type: 'admin', category: 'payment' })
    .whereRaw(TRIGGER_KEYS_SQL, TRIGGER_KEYS), 'payments')
    .where(function aboutThisInvoice() {
      this.whereRaw("metadata->'payload'->>'invoiceId' = ?", [id])
        .orWhereRaw(
          `metadata->'payload'->>'paymentIntentId' IN (
            SELECT p.stripe_payment_intent_id FROM payments p
            WHERE p.metadata->>'invoice_id' = ? AND p.stripe_payment_intent_id IS NOT NULL)`,
          [id],
        );
    })
    .select('id', 'metadata');
  // A combined attempt's one bell covers several invoices: close it only when
  // its whole allocation is settled, not when just this invoice is.
  const closable = await settledBellIds(conn, candidates, 'invoice');
  if (!closable.length) return 0;
  return openToCloser(conn('notifications').whereIn('id', closable), 'payments')
    .update(doneColumns({ by: 'payments', resolution: RESOLUTION, keepExisting: true, conn }));
}

async function closeMonthlyRows(customerId, billedMonth, conn) {
  const { doneColumns, openToCloser } = require('./notification-service')._private;
  const cid = String(customerId);
  const candidates = await openToCloser(conn('notifications')
    .where({ recipient_type: 'admin', category: 'payment' })
    .whereRaw("metadata->>'triggerKey' = ?", ['payment_failed']), 'payments')
    .whereRaw("COALESCE(metadata->'payload'->>'invoiceId', '') = ''")
    .where(function aboutThisMonthlyObligation() {
      this.where(function byCustomerPayload() {
        this.whereRaw("metadata->'payload'->>'customerId' = ?", [cid])
          .whereRaw("(metadata->'payload'->>'billedMonth' = ? OR COALESCE(metadata->'payload'->>'billedMonth', '') = '')", [billedMonth]);
      }).orWhereRaw(
        `metadata->'payload'->>'paymentIntentId' IN (
          SELECT p.stripe_payment_intent_id FROM payments p
          WHERE p.customer_id::text = ? AND p.stripe_payment_intent_id IS NOT NULL
            AND (p.metadata->>'billed_month' = ?
              OR (p.metadata->>'billed_month' IS NULL AND p.description LIKE '%WaveGuard Monthly%')))`,
        [cid, billedMonth],
      );
    })
    .select('id', 'metadata');
  const closable = await settledBellIds(conn, candidates, 'monthly');
  if (!closable.length) return 0;
  return openToCloser(conn('notifications').whereIn('id', closable), 'payments')
    .update(doneColumns({ by: 'payments', resolution: MONTHLY_RESOLUTION, keepExisting: true, conn }));
}

// `conn` is a transaction (a savepoint is opened on it) or the pool. Returns
// the number of bells closed; 0 on any failure.
async function closePaymentFailedAlertsForPaidInvoice(invoiceId, conn = db) {
  if (!invoiceId) return 0;
  try {
    return await conn.transaction((trx) => closeRows(invoiceId, trx));
  } catch (err) {
    logger.warn(`[payment-failed-alert-close] invoice ${invoiceId}: ${err.message}`);
    return 0;
  }
}

// Best-effort close for invoice-less monthly Auto Pay payment_failed bells
// once that customer's billed_month dues are collected (retry, Charge Now,
// async ACH settlement, or completion-minted dues invoice paid).
async function closePaymentFailedAlertsForMonthlyDues({ customerId, billedMonth, paymentIntent } = {}, conn = db) {
  const piMeta = paymentIntent?.metadata || {};
  const cid = customerId || piMeta.waves_customer_id;
  const month = validBilledMonth(billedMonth || piMeta.billed_month);
  if (!cid || !month) return 0;
  try {
    return await conn.transaction((trx) => closeMonthlyRows(cid, month, trx));
  } catch (err) {
    logger.warn(`[payment-failed-alert-close] monthly dues ${cid}/${month}: ${err.message}`);
    return 0;
  }
}

// Repair sweep (scheduler, every 15 minutes). The hook above runs inside the
// payment transaction, so two races can leave an obsolete bell open with no
// later hook to close it: the failure bell is inserted after the paying
// transaction's closer ran (dispatch read the invoice before that payment
// committed), or two transactions settle the last invoices of one combined
// attempt at once and each sees the other's invoice as unpaid. The sweep
// re-judges bells from COMMITTED state outside any payment transaction, so
// both races settle within a few ticks. It also closes bells about invoices
// paid through a path that does not call the hook, monthly Auto Pay bells
// whose dues settled via retry/Charge Now/dues invoice, and bells open from
// before this change. Candidates use openToCloser like the hook (a row a person
// marked Done is taken over, so their Reopen cannot bring it back). Each run
// reads one bounded page in id order from a durable cursor and wraps at the
// end, so every candidate is reached however many stay legitimately unpaid.
// Best-effort: returns the number closed, 0 on failure.
const SWEEP_PAGE = 200;
const SWEEP_CURSOR_KEY = 'payment_failed_alert_sweep_cursor';

async function sweepSettledPaymentFailedAlerts({ conn = db, page = SWEEP_PAGE } = {}) {
  try {
    const { doneColumns, openToCloser } = require('./notification-service')._private;
    const cursorRow = await conn('system_settings').where({ key: SWEEP_CURSOR_KEY }).first('value');
    const afterId = /^[0-9a-f-]{36}$/i.test(cursorRow?.value || '') ? cursorRow.value : null;
    const candidates = await openToCloser(conn('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw(`((category = 'payment' AND ${TRIGGER_KEYS_SQL}) OR (${PARKED_SQL}))`, TRIGGER_KEYS), 'payments')
      .modify((q) => { if (afterId) q.where('id', '>', afterId); })
      .orderBy('id', 'asc')
      .limit(page)
      .select('id', 'metadata');
    const nextCursor = (candidates || []).length === page ? candidates[candidates.length - 1].id : null;
    await conn('system_settings').insert({ key: SWEEP_CURSOR_KEY, value: nextCursor, category: 'notifications' })
      .onConflict('key').merge({ value: nextCursor, updated_at: conn.fn.now() });
    const invoiceClosable = [];
    const monthlyClosable = [];
    for (const row of candidates || []) {
      const kind = await classifySettledFailedAttempt(conn, attemptFromBell(row));
      if (kind === 'monthly') monthlyClosable.push(row.id);
      else if (kind === 'invoice') invoiceClosable.push(row.id);
    }
    let closed = 0;
    if (invoiceClosable.length) {
      closed += await openToCloser(conn('notifications').whereIn('id', invoiceClosable), 'payments')
        .update(doneColumns({ by: 'payments', resolution: RESOLUTION, keepExisting: true, conn }));
    }
    if (monthlyClosable.length) {
      closed += await openToCloser(conn('notifications').whereIn('id', monthlyClosable), 'payments')
        .update(doneColumns({ by: 'payments', resolution: MONTHLY_RESOLUTION, keepExisting: true, conn }));
    }
    return closed;
  } catch (err) {
    logger.warn(`[payment-failed-alert-close] repair sweep failed: ${err.message}`);
    return 0;
  }
}

function hasCombinedAllocationMeta(allocation) {
  return Boolean(allocation && (allocation.allocationUnreadable || (allocation.allocationInvoiceIds || []).length > 0));
}

function parseStampMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function singleInvoiceAttemptMeta(conn, row, invoiceId) {
  const attempt = attemptFromBell(row);
  if (attempt.allocationUnreadable) return null;
  if (Array.isArray(attempt.allocationInvoiceIds) && !attempt.allocationInvoiceIds.every((id) => isUuid(String(id)))) return null;
  const ledgerRows = await loadAttemptLedgerRows(conn, attempt.paymentIntentId || null);
  const ids = extractAllocationInvoiceIds(attempt, ledgerRows);
  if (ids.length !== 1 || ids[0] !== String(invoiceId)) return null;
  const payload = parseJson(row?.metadata).payload || {};
  const ledgerMs = ledgerRows.map((r) => parseStampMs(r?.created_at)).filter((ms) => ms != null);
  const attemptMs = parseStampMs(payload.attemptCreatedAt)
    ?? (ledgerMs.length ? Math.min(...ledgerMs) : null)
    ?? parseStampMs(row?.created_at);
  return { attemptMs, createdMs: parseStampMs(row?.created_at) ?? 0, id: String(row.id) };
}

function isStrictlyEarlierAttempt(cand, kept) {
  if (cand.attemptMs != null && kept.attemptMs != null && cand.attemptMs !== kept.attemptMs) {
    return cand.attemptMs < kept.attemptMs;
  }
  if (cand.createdMs !== kept.createdMs) return cand.createdMs < kept.createdMs;
  return cand.id < kept.id;
}

async function earlierSingleInvoiceBellIds(conn, rows, invoiceId, keptMeta) {
  const closable = [];
  for (const row of rows || []) {
    const candMeta = await singleInvoiceAttemptMeta(conn, row, invoiceId);
    if (candMeta && isStrictlyEarlierAttempt(candMeta, keptMeta)) closable.push(row.id);
  }
  return closable;
}

// Best-effort supersede for older open single-invoice payment_failed bells when
// a newer failed attempt rings on the same invoice (prevents duplicate open rows
// on back-to-back card retries while never touching combined multi-invoice bells,
// whether marked in payload.allocationInvoiceIds or identified via payments ledger).
// Compares immutable attempt timestamps (payload.attemptCreatedAt / payments.created_at)
// so a delayed older job retry can never supersede a newer payment failure attempt.
async function supersedeOlderPaymentFailedAlertsForInvoice(opts) {
  const { bellWritten = true, invoiceId, keepDedupeKey, allocation, conn } = opts || {};
  if (!bellWritten || !invoiceId || !keepDedupeKey || hasCombinedAllocationMeta(allocation)) return 0;
  const dbConn = conn || db;
  try {
    const { doneColumns, openToCloser } = require('./notification-service')._private;
    const kept = await dbConn('notifications')
      .where({ recipient_type: 'admin', category: 'payment' })
      .whereRaw("metadata->>'triggerKey' = ?", ['payment_failed'])
      .whereRaw("metadata->>'dedupeKey' = ?", [String(keepDedupeKey)])
      .whereNull('done_at')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .first('id', 'created_at', 'metadata');
    const keptMeta = kept ? await singleInvoiceAttemptMeta(dbConn, kept, invoiceId) : null;
    if (!keptMeta) return 0;
    const candidates = await openToCloser(dbConn('notifications')
      .where({ recipient_type: 'admin', category: 'payment' })
      .whereRaw("metadata->>'triggerKey' = ?", ['payment_failed'])
      .whereRaw("metadata->'payload'->>'invoiceId' = ?", [String(invoiceId)])
      .whereRaw("COALESCE(metadata->>'dedupeKey', '') <> ?", [String(keepDedupeKey)])
      .whereRaw("jsonb_typeof(metadata->'payload'->'allocationInvoiceIds') IS DISTINCT FROM 'array'")
      .whereRaw("COALESCE(metadata->'payload'->>'allocationUnreadable', '') <> 'true'"), 'supersede')
      .select('id', 'created_at', 'metadata');
    const closable = await earlierSingleInvoiceBellIds(dbConn, candidates, invoiceId, keptMeta);
    if (!closable.length) return 0;
    return await openToCloser(dbConn('notifications').whereIn('id', closable), 'supersede')
      .update(doneColumns({ by: 'supersede', resolution: SUPERSEDE_RESOLUTION, keepExisting: true, conn: dbConn }));
  } catch (err) {
    logger.warn(`[payment-failed-alert-close] supersede invoice ${invoiceId}: ${err.message}`);
    return 0;
  }
}

module.exports = {
  failedPaymentSettled,
  closePaymentFailedAlertsForPaidInvoice,
  closePaymentFailedAlertsForMonthlyDues,
  supersedeOlderPaymentFailedAlertsForInvoice,
  sweepSettledPaymentFailedAlerts,
  RESOLUTION,
  MONTHLY_RESOLUTION,
  SUPERSEDE_RESOLUTION,
  TRIGGER_KEYS,
};
