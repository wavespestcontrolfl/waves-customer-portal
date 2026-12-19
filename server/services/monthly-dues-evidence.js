'use strict';

/**
 * Shared monthly-dues payment & invoice evidence predicates and batch loader.
 * Single source of truth for both single-customer monthlyDuesCollected() reads
 * and schedule Day/Week batched reads so coverage predicates can never drift.
 */
const { etDateString } = require('../utils/datetime-et');
const { runBoundedPool, effectivePoolConcurrency } = require('../utils/bounded-pool');

const MEMBERSHIP_DUES_LINE_KEY = 'membership_dues_month';
const PAID_DUES_PAYMENT_STATUSES = ['paid', 'processing'];
const PAID_DUES_INVOICE_STATUSES = ['paid', 'prepaid', 'processing'];

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function applyCollectedDuesPaymentFilter(query, monthKeys, { statuses = PAID_DUES_PAYMENT_STATUSES } = {}) {
  const keys = Array.isArray(monthKeys) ? monthKeys : [monthKeys];
  const single = keys.length === 1;
  const placeholders = keys.map(() => '?').join(', ');
  return query
    .whereIn('status', statuses)
    .where(function billedTargetMonths() {
      if (single) {
        this.whereRaw("metadata->>'billed_month' = ?", [keys[0]])
          .orWhere(function legacyMarkerMatch() {
            this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
              .andWhereRaw("to_char(payment_date, 'YYYY-MM') = ?", [keys[0]])
              .andWhere('description', 'like', '%WaveGuard Monthly%');
          });
      } else {
        this.whereRaw(`metadata->>'billed_month' IN (${placeholders})`, keys)
          .orWhere(function legacyMarkerMatch() {
            this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
              .andWhereRaw(`to_char(payment_date, 'YYYY-MM') IN (${placeholders})`, keys)
              .andWhere('description', 'like', '%WaveGuard Monthly%');
          });
      }
    });
}

function applyStampedDuesInvoiceFilter(query, monthKeys, {
  excludeScheduledServiceId = null,
  excludeInvoiceId = null,
  openInvoiceCovers = true,
  processingOnly = false,
  settledOnly = false,
} = {}) {
  // Lazy require: invoice.js requires billing-lane.js.
  const { CANCELLED_SERVICE_RESOLVED_STATUSES } = require('./invoice');
  const keys = Array.isArray(monthKeys) ? monthKeys : [monthKeys];
  if (keys.length === 1) {
    query.whereRaw('line_items::jsonb @> ?::jsonb', [JSON.stringify([{ [MEMBERSHIP_DUES_LINE_KEY]: keys[0] }])]);
  } else {
    query.where(function stampedAnyMonth() {
      keys.forEach((mk, idx) => {
        const payload = JSON.stringify([{ [MEMBERSHIP_DUES_LINE_KEY]: mk }]);
        if (idx === 0) this.whereRaw('line_items::jsonb @> ?::jsonb', [payload]);
        else this.orWhereRaw('line_items::jsonb @> ?::jsonb', [payload]);
      });
    });
  }
  const placeholders = (list) => list.map(() => '?').join(', ');
  if (openInvoiceCovers) {
    query.whereRaw(`status NOT IN (${placeholders(CANCELLED_SERVICE_RESOLVED_STATUSES)})`, CANCELLED_SERVICE_RESOLVED_STATUSES);
  } else {
    const paid = processingOnly
      ? ['processing']
      : (settledOnly ? ['paid', 'prepaid'] : ['paid', 'prepaid', 'processing']);
    query.whereRaw(`status IN (${placeholders(paid)})`, paid);
  }
  // A PAYER-billed invoice is a third party's obligation, never the customer's
  // own monthly dues. Raw, like the status predicate, for thin test doubles.
  query.whereRaw('payer_id IS NULL');
  if (excludeScheduledServiceId) {
    query.where(function otherVisits() {
      this.whereNull('scheduled_service_id').orWhereNot('scheduled_service_id', excludeScheduledServiceId);
    });
  }
  if (excludeInvoiceId) query.whereNot({ id: excludeInvoiceId });
  return query;
}

function paymentMatchesDuesMonth(row, monthKey, { statuses = PAID_DUES_PAYMENT_STATUSES } = {}) {
  if (!row || !statuses.includes(row.status)) return false;
  let billedMonth = null;
  if (Object.prototype.hasOwnProperty.call(row, 'billed_month')) {
    billedMonth = row.billed_month;
  } else {
    const meta = safeParseJson(row.metadata);
    if (meta && typeof meta === 'object') billedMonth = meta.billed_month;
  }
  if (billedMonth != null) {
    return String(billedMonth) === monthKey;
  }
  const ym = row.payment_month_ym != null ? String(row.payment_month_ym) : '';
  return ym === monthKey && String(row.description || '').includes('WaveGuard Monthly');
}

function invoiceCoversDuesMonth(row, monthKey, {
  excludeScheduledServiceId = null,
  openInvoiceCovers = true,
} = {}) {
  if (!row || row.payer_id != null || row.status == null) return false;
  const { CANCELLED_SERVICE_RESOLVED_STATUSES } = require('./invoice');
  if (openInvoiceCovers) {
    if (CANCELLED_SERVICE_RESOLVED_STATUSES.includes(row.status)) return false;
  } else if (!PAID_DUES_INVOICE_STATUSES.includes(row.status)) {
    return false;
  }
  if (excludeScheduledServiceId != null
    && row.scheduled_service_id != null
    && String(row.scheduled_service_id) === String(excludeScheduledServiceId)) {
    return false;
  }
  const items = safeParseJson(row.line_items);
  return Array.isArray(items)
    && items.some((li) => li && typeof li === 'object' && li[MEMBERSHIP_DUES_LINE_KEY] === monthKey);
}

function resolveMonthlyDuesCollectedFromEvidence(evidence, monthKey, {
  excludeScheduledServiceId = null,
  openInvoiceCovers = true,
} = {}) {
  const payments = evidence?.payments || [];
  if (payments.some((row) => paymentMatchesDuesMonth(row, monthKey))) return true;
  const invoices = evidence?.invoices || [];
  return invoices.some((row) => invoiceCoversDuesMonth(row, monthKey, { excludeScheduledServiceId, openInvoiceCovers }));
}

function indexEvidenceRows(byCustomer, rows, field) {
  for (const row of rows || []) {
    const key = String(row.customer_id);
    if (!byCustomer.has(key)) byCustomer.set(key, { payments: [], invoices: [] });
    byCustomer.get(key)[field].push(row);
  }
}

async function settledRead(fn) {
  try { return { ok: true, value: await fn() }; } catch (error) { return { ok: false, error }; }
}

async function loadBatchMonthlyDuesEvidence(dbConn, customerIds, monthKeys) {
  const uniqueCustomerIds = [...new Set((customerIds || []).filter(Boolean))];
  const uniqueMonthKeys = [...new Set((monthKeys || []).map((k) => String(k || '').trim()).filter((k) => /^\d{4}-\d{2}$/.test(k)))];
  const loadedCustomerSet = new Set(uniqueCustomerIds.map(String));
  const loadedMonthSet = new Set(uniqueMonthKeys);
  const byCustomer = new Map();
  let invoiceReadError = null;

  if (uniqueCustomerIds.length && uniqueMonthKeys.length) {
    const [paymentRes, invoiceRes] = await runBoundedPool(effectivePoolConcurrency(dbConn, 2), [
      () => settledRead(() => applyCollectedDuesPaymentFilter(
        dbConn('payments').whereIn('customer_id', uniqueCustomerIds),
        uniqueMonthKeys,
      ).select(
        'id', 'customer_id', 'status', 'description',
        dbConn.raw("metadata->>'billed_month' as billed_month"),
        dbConn.raw("to_char(payment_date, 'YYYY-MM') as payment_month_ym"),
      )),
      () => settledRead(() => applyStampedDuesInvoiceFilter(
        dbConn('invoices').whereIn('customer_id', uniqueCustomerIds),
        uniqueMonthKeys,
        { openInvoiceCovers: true },
      ).select('id', 'customer_id', 'status', 'scheduled_service_id', 'payer_id', 'line_items')),
    ]);
    if (!paymentRes.ok) throw paymentRes.error;
    indexEvidenceRows(byCustomer, paymentRes.value, 'payments');
    if (invoiceRes.ok) indexEvidenceRows(byCustomer, invoiceRes.value, 'invoices');
    else invoiceReadError = invoiceRes.error;
  }

  return {
    resolve(customerId, now = new Date(), { excludeScheduledServiceId = null, openInvoiceCovers = true } = {}) {
      const monthKey = etDateString(now).slice(0, 7);
      if (!loadedMonthSet.has(monthKey)) {
        throw new Error(`Monthly dues batch did not load month ${monthKey}`);
      }
      if (!customerId) return false;
      if (!loadedCustomerSet.has(String(customerId))) {
        throw new Error(`Monthly dues batch did not load customer ${customerId}`);
      }
      const evidence = byCustomer.get(String(customerId));
      if ((evidence?.payments || []).some((row) => paymentMatchesDuesMonth(row, monthKey))) return true;
      if (invoiceReadError) throw invoiceReadError;
      return resolveMonthlyDuesCollectedFromEvidence(
        evidence,
        monthKey,
        { excludeScheduledServiceId, openInvoiceCovers },
      );
    },
  };
}

module.exports = {
  MEMBERSHIP_DUES_LINE_KEY,
  PAID_DUES_PAYMENT_STATUSES,
  PAID_DUES_INVOICE_STATUSES,
  applyCollectedDuesPaymentFilter,
  applyStampedDuesInvoiceFilter,
  paymentMatchesDuesMonth,
  invoiceCoversDuesMonth,
  resolveMonthlyDuesCollectedFromEvidence,
  loadBatchMonthlyDuesEvidence,
};
