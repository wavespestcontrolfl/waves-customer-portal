/**
 * Shared read-only batch loaders for GET /api/admin/schedule (day view).
 * Started once before per-stop enrichment and awaited inside each stop's
 * existing try/catch so a DB error triggers each field's own fail-safe default
 * without masquerading as empty/$0.
 */
const { loadBatchLastServices } = require('../../utils/last-line-service');
const { loadBatchHasCompletedVisit } = require('../../utils/service-normalizer');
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

function startDayViewBatches(db, services, loadCheckoutInvoices) {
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
  for (const p of [
    lastServicesBatchPromise, completedVisitsBatchPromise, checkoutInvoicesBatchPromise,
    prepaidAppliedBatchPromise, paymentMethodsBatchPromise, openInvoiceCandidatesPromise,
  ]) {
    p.catch(() => {});
  }
  return {
    lastServicesBatchPromise, completedVisitsBatchPromise, checkoutInvoicesBatchPromise,
    prepaidAppliedBatchPromise, paymentMethodsBatchPromise, openInvoiceCandidatesPromise,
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
  startDayViewBatches,
  resolveBatchStopAutopay,
  resolveBatchStopOpenInvoices,
};
