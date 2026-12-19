/**
 * Shared read-only batch loaders for GET /api/admin/schedule (day view).
 * Started once before per-stop enrichment and awaited inside each stop's
 * existing try/catch so a DB error triggers each field's own fail-safe default
 * without masquerading as empty/$0.
 */
const { etDateString } = require('../../utils/datetime-et');
const { loadBatchLastServices } = require('../../utils/last-line-service');
const { loadBatchHasCompletedVisit } = require('../../utils/service-normalizer');
const { resolveBillingLane, loadBatchMonthlyDuesEvidence } = require('../billing-lane');
const {
  customerOnAutopayFromMethods,
  loadBatchStripePaymentMethods,
} = require('../autopay-eligibility');
const {
  openInvoiceFacts,
  zeroOpenInvoiceFacts,
  loadOpenSelfPayCandidateCustomerIds,
} = require('../visit-context/balance');

async function loadWalletMethodsForGap(db, customerId, preloadedPaymentMethodsPromise) {
  if (preloadedPaymentMethodsPromise && customerId) {
    const byCustomer = typeof preloadedPaymentMethodsPromise === 'function'
      ? await preloadedPaymentMethodsPromise()
      : await preloadedPaymentMethodsPromise;
    return byCustomer.get(String(customerId)) || [];
  }
  return db('payment_methods')
    .where({ customer_id: customerId, processor: 'stripe' })
    .whereNotNull('stripe_payment_method_id')
    .select('method_type', 'ach_status', 'exp_month', 'exp_year');
}

async function loadBatchPrepaidApplied(db, services, checkoutInvoicesPromise) {
  const checkoutByService = await checkoutInvoicesPromise;
  const targets = (services || []).filter((s) => (
    s.customer_id
    && checkoutByService.has(String(s.id))
    && s.prepaid_amount != null
    && Number(s.prepaid_amount) > 0
  ));
  const applied = new Set();
  if (!targets.length) return applied;
  const rows = await db('payments')
    .whereIn('customer_id', [...new Set(targets.map((s) => s.customer_id))])
    .where({ status: 'paid' })
    .whereRaw("metadata::jsonb ->> 'source' = ?", ['scheduled_service_prepaid'])
    .whereRaw(
      "metadata::jsonb ->> 'scheduled_service_id' = ANY(?::text[])",
      [[...new Set(targets.map((s) => String(s.id)))]],
    )
    .select(
      'customer_id',
      db.raw("metadata::jsonb ->> 'invoice_id' AS invoice_id"),
      db.raw("metadata::jsonb ->> 'scheduled_service_id' AS scheduled_service_id"),
    );
  for (const r of rows || []) {
    applied.add(`${r.customer_id}:${r.invoice_id}:${r.scheduled_service_id}`);
  }
  return applied;
}

function monthlyMembershipCustomerIds(services) {
  return [...new Set(
    (services || [])
      .filter((s) => s?.customer_id && resolveBillingLane({
        billing_mode: s.billing_mode,
        waveguard_tier: s.waveguard_tier,
        monthly_rate: s.monthly_rate,
      }).mode === 'monthly_membership')
      .map((s) => s.customer_id),
  )];
}

function duesMonthKeysForDates(now, dateStrings) {
  const keys = [etDateString(now).slice(0, 7)];
  for (const raw of dateStrings || []) {
    const trimmed = String(raw || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) continue;
    const parsed = new Date(`${trimmed}T12:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) keys.push(etDateString(parsed).slice(0, 7));
  }
  return [...new Set(keys)];
}

async function resolveBatchStopMonthlyDues(s, { laneMode, autopayActive, now, visitDateStr, duesBatchPromise }) {
  if (laneMode !== 'monthly_membership') {
    return { duesPaidThisMonth: null, visitMonthDuesCollected: false };
  }
  let duesPaidThisMonth = null;
  let visitMonthDuesCollected = false;
  try {
    const batch = await duesBatchPromise;
    duesPaidThisMonth = batch.resolve(s.customer_id, now, { openInvoiceCovers: false });
  } catch { duesPaidThisMonth = null; }
  if (!autopayActive) {
    try {
      const batch = await duesBatchPromise;
      visitMonthDuesCollected = batch.resolve(s.customer_id, new Date(`${visitDateStr}T12:00:00Z`), { excludeScheduledServiceId: s.id });
    } catch { visitMonthDuesCollected = false; }
  }
  return { duesPaidThisMonth, visitMonthDuesCollected };
}

function startDayViewBatches(db, services, loadCheckoutInvoices, { now = new Date(), dateStr = null } = {}) {
  const uniqueCustomerIds = [...new Set(services.map((s) => s.customer_id).filter(Boolean))];
  const lastServicesBatchPromise = loadBatchLastServices(db, services);
  const completedVisitsBatchPromise = lastServicesBatchPromise.then((batch) => {
    const withoutRecord = uniqueCustomerIds.filter((id) => !batch.customersWithCompletedRecord.has(String(id)));
    return loadBatchHasCompletedVisit(db, withoutRecord);
  });
  const checkoutInvoicesBatchPromise = loadCheckoutInvoices(services.map((s) => s.id));
  const prepaidAppliedBatchPromise = loadBatchPrepaidApplied(db, services, checkoutInvoicesBatchPromise);
  const paymentMethodsBatchPromise = loadBatchStripePaymentMethods(db, uniqueCustomerIds);
  const openInvoiceCandidatesPromise = loadOpenSelfPayCandidateCustomerIds(uniqueCustomerIds, { db });
  const monthlyIds = monthlyMembershipCustomerIds(services);
  const duesMonthKeys = duesMonthKeysForDates(now, dateStr ? [dateStr] : []);
  const monthlyDuesBatchPromise = loadBatchMonthlyDuesEvidence(db, monthlyIds, duesMonthKeys);
  for (const p of [
    lastServicesBatchPromise, completedVisitsBatchPromise, checkoutInvoicesBatchPromise,
    prepaidAppliedBatchPromise, paymentMethodsBatchPromise, openInvoiceCandidatesPromise,
    monthlyDuesBatchPromise,
  ]) {
    p.catch(() => {});
  }
  return {
    lastServicesBatchPromise, completedVisitsBatchPromise, checkoutInvoicesBatchPromise,
    prepaidAppliedBatchPromise, paymentMethodsBatchPromise, openInvoiceCandidatesPromise,
    monthlyDuesBatchPromise,
  };
}

async function resolveBatchStopAutopay(s, paymentMethodsBatchPromise) {
  try {
    const paymentMethodsByCustomer = await paymentMethodsBatchPromise;
    return customerOnAutopayFromMethods({
      id: s.customer_id,
      autopay_enabled: s.autopay_enabled,
      autopay_paused_until: s.autopay_paused_until,
      autopay_payment_method_id: s.autopay_payment_method_id,
      ach_status: s.ach_status,
    }, paymentMethodsByCustomer.get(String(s.customer_id)) || []);
  } catch { return false; }
}

async function resolveBatchStopOpenInvoices(customerId, openInvoiceCandidatesPromise) {
  try {
    const openCandidates = await openInvoiceCandidatesPromise;
    return customerId && openCandidates.has(String(customerId))
      ? await openInvoiceFacts(customerId)
      : zeroOpenInvoiceFacts();
  } catch {
    return { balance: null, count: null, overdue: false, complete: false, unavailable: true };
  }
}

module.exports = {
  loadWalletMethodsForGap,
  loadBatchPrepaidApplied,
  monthlyMembershipCustomerIds,
  duesMonthKeysForDates,
  resolveBatchStopMonthlyDues,
  startDayViewBatches,
  resolveBatchStopAutopay,
  resolveBatchStopOpenInvoices,
};
