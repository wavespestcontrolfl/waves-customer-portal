'use strict';

/**
 * Week-wide bounded read-only batch loaders for GET /api/admin/schedule/week.
 * Replaces 7 sequential day queries + per-stop N+1 reads with one 7-day query
 * and bounded (<=4) batches. Shared batches settle to `{ ok, value | error }`
 * so a rejected loader never triggers unhandledRejection or aborts siblings.
 */
const { runBoundedPool } = require('../../utils/bounded-pool');
const { addDateOnlyDays, dateOnlyString, dateOnlyWeekday } = require('../../utils/date-only');
const { loadBatchStripePaymentMethods, customerOnAutopayFromMethods } = require('../autopay-eligibility');
const { openInvoiceFacts, zeroOpenInvoiceFacts, loadOpenSelfPayCandidateCustomerIds } = require('../visit-context/balance');
const { loadBatchMonthlyDuesEvidence } = require('../billing-lane');
const {
  loadBatchPrepaidApplied,
  monthlyMembershipCustomerIds,
  duesMonthKeysForDates,
} = require('./day-view-batches');
const { effectivePoolConcurrency } = require('./dispatch-day-batches');

const WEEK_POOL_CONCURRENCY = 4;
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const UNAVAILABLE_OPEN_INVOICES = Object.freeze({ balance: null, count: null, overdue: false, complete: false, unavailable: true });

async function settledCall(fn) {
  try { return { ok: true, value: await fn() }; } catch (error) { return { ok: false, error }; }
}
const settledOr = (res, fallback) => (res.ok ? res.value : fallback);

function buildWeekCalendarDays(startDate) {
  return Array.from({ length: 7 }, (_, i) => {
    const dateStr = addDateOnlyDays(startDate, i);
    const dayNum = parseInt(String(dateStr).split('-')[2], 10);
    return { dateStr, dayOfWeek: WEEKDAY_SHORT[dateOnlyWeekday(dateStr)], dayNum };
  });
}

function bucketWeekServicesByDate(allRows, calendarDays) {
  const byDate = new Map(calendarDays.map((day) => [day.dateStr, []]));
  const allServices = [];
  for (const raw of allRows || []) {
    const { scheduled_date_ymd: ymd, ...row } = raw;
    const bucket = byDate.get(dateOnlyString(ymd));
    if (bucket) { bucket.push(row); allServices.push(row); }
  }
  return { byDate, allServices };
}

function buildProfileMemoKey(s) {
  if (!s || (!s.service_id && !s.service_key_snapshot)) return null;
  return JSON.stringify([s.service_id != null ? String(s.service_id) : null, s.service_key_snapshot != null ? String(s.service_key_snapshot) : null, s.service_type != null ? String(s.service_type) : null, s.is_recurring ?? null, s.recurring_pattern != null ? String(s.recurring_pattern) : null]);
}

async function resolveCompletionProfilesBatched(rows, resolveProfile, logger, conn) {
  const memo = new Map();
  const tasks = (rows || []).map((service) => async () => {
    const key = buildProfileMemoKey(service);
    if (key && memo.has(key)) return memo.get(key);
    const pending = resolveProfile(service).then(
      (completionProfile) => ({ completionProfile, completionProfileLookupFailed: false }),
      (e) => {
        if (key && memo.get(key) === pending) memo.delete(key);
        if (logger) logger.warn(`[schedule] completion profile lookup failed for ${service.id}: ${e.message}`);
        return { completionProfile: null, completionProfileLookupFailed: true };
      },
    );
    if (key) memo.set(key, pending);
    return pending;
  });
  return runBoundedPool(effectivePoolConcurrency(conn), tasks);
}

async function loadWeekAddonCatalog(db, addonsByServiceId, traceGateOn) {
  const empty = { weekKeyByCatalogId: new Map(), weekPointerByKey: new Map(), weekPointerLookupFailed: false };
  if (!traceGateOn) return empty;
  const addonCatalogIds = [...new Set([...(addonsByServiceId?.values() || [])].flat().map((a) => a.serviceId).filter(Boolean))];
  if (!addonCatalogIds.length) return empty;
  const catalogRows = await db('services').whereIn('id', addonCatalogIds).select('id', 'service_key').catch(() => []);
  const weekKeyByCatalogId = new Map(catalogRows.map((r) => [String(r.id), r.service_key]));
  const addonKeys = [...new Set([...weekKeyByCatalogId.values()].filter(Boolean))];
  if (!addonKeys.length) return { weekKeyByCatalogId, weekPointerByKey: new Map(), weekPointerLookupFailed: false };
  let weekPointerLookupFailed = false;
  const profileRows = await db('service_completion_profiles')
    .whereIn('service_key', addonKeys).where({ active: true }).select('service_key', 'project_type')
    .catch(() => { weekPointerLookupFailed = true; return []; });
  return { weekKeyByCatalogId, weekPointerByKey: new Map(profileRows.map((r) => [r.service_key, r.project_type])), weekPointerLookupFailed };
}

function makeWeekOpenInvoiceResolver(db, openCandidatesResult) {
  const memo = new Map();
  return async function resolveWeekOpenInvoices(customerId) {
    if (!openCandidatesResult.ok) return { ...UNAVAILABLE_OPEN_INVOICES };
    if (!customerId) return zeroOpenInvoiceFacts();
    const key = String(customerId);
    if (!openCandidatesResult.value.has(key)) return zeroOpenInvoiceFacts();
    if (!memo.has(key)) memo.set(key, settledCall(() => openInvoiceFacts(customerId, { db })));
    const res = await memo.get(key);
    return res.ok ? res.value : { ...UNAVAILABLE_OPEN_INVOICES };
  };
}

function resolveWeekAutopayFromResult(service, paymentMethodsResult) {
  if (!paymentMethodsResult.ok) return false;
  const methods = paymentMethodsResult.value.get(String(service.customer_id)) || [];
  return customerOnAutopayFromMethods({
    id: service.customer_id, autopay_enabled: service.autopay_enabled, autopay_paused_until: service.autopay_paused_until,
    autopay_payment_method_id: service.autopay_payment_method_id, ach_status: service.ach_status,
  }, methods);
}

function emptyWeekBatches(absentTechs) {
  return {
    addonsByServiceId: new Map(), projectCompletionContextByServiceId: new Map(), deferredPrepayCustomerIds: null,
    checkoutInvoicesResult: { ok: true, value: new Map() }, prepaidAppliedSet: new Set(),
    paymentMethodsResult: { ok: true, value: new Map() }, resolveOpenInvoices: async () => zeroOpenInvoiceFacts(),
    weekKeyByCatalogId: new Map(), weekPointerByKey: new Map(), weekPointerLookupFailed: false,
    absentTechs, paymentMethodsLoaderForGap: () => new Map(),
    monthlyDuesResult: { ok: true, value: { resolve: () => false } },
    monthlyDuesPromise: Promise.resolve({ resolve: () => false }),
  };
}

async function loadWeekViewBatches(opts) {
  const { db, services, forTech, traceGateOn, dateFrom, dateTo, weekDates, now = new Date() } = opts;
  const allServices = Array.isArray(services) ? services : [];
  if (!allServices.length) {
    return emptyWeekBatches(settledOr(await settledCall(() => opts.absentTechDays(db, { dateFrom, dateTo })), null));
  }
  const allServiceIds = allServices.map((s) => s.id);
  const uniqueCustomerIds = [...new Set(allServices.map((s) => s.customer_id).filter(Boolean))];
  const monthlyCustomerIds = monthlyMembershipCustomerIds(allServices);
  const duesMonthKeys = duesMonthKeysForDates(now, weekDates || [dateFrom, dateTo]);
  const cap = effectivePoolConcurrency(db, WEEK_POOL_CONCURRENCY);
  const [addonsResult, deferredPrepayResult, checkoutInvoicesResult, paymentMethodsResult, openCandidatesResult, absentResult] = await runBoundedPool(cap, [
    () => settledCall(() => opts.loadAddonsByServiceId(allServiceIds, { forTech })),
    () => settledCall(() => opts.deferredPrepayHoldCustomerIds(db, uniqueCustomerIds)),
    () => settledCall(() => opts.loadBatchCheckoutInvoices(allServiceIds)),
    () => settledCall(() => loadBatchStripePaymentMethods(db, uniqueCustomerIds)),
    () => settledCall(() => loadOpenSelfPayCandidateCustomerIds(uniqueCustomerIds, { db })),
    () => settledCall(() => opts.absentTechDays(db, { dateFrom, dateTo })),
  ]);
  const addonsByServiceId = settledOr(addonsResult, new Map());
  // Separate phase so nested pools (projectCompletionContext & monthlyDues) never compete inside Phase 1.
  const projectCompletionContextByServiceId = await opts.loadProjectCompletionContextByServiceId(allServices);
  const monthlyDuesResult = await settledCall(() => loadBatchMonthlyDuesEvidence(db, monthlyCustomerIds, duesMonthKeys));
  const [prepaidResult, addonCatalogResult] = await runBoundedPool(cap, [
    () => (checkoutInvoicesResult.ok
      ? settledCall(() => loadBatchPrepaidApplied(db, allServices, Promise.resolve(checkoutInvoicesResult.value)))
      : Promise.resolve({ ok: true, value: new Set() })),
    () => settledCall(() => loadWeekAddonCatalog(db, addonsByServiceId, traceGateOn)),
  ]);
  const addonCatalog = settledOr(addonCatalogResult, { weekKeyByCatalogId: new Map(), weekPointerByKey: new Map(), weekPointerLookupFailed: false });
  const monthlyDuesPromise = monthlyDuesResult.ok
    ? Promise.resolve(monthlyDuesResult.value)
    : Promise.reject(monthlyDuesResult.error);
  monthlyDuesPromise.catch(() => {});
  return {
    addonsByServiceId, projectCompletionContextByServiceId,
    deferredPrepayCustomerIds: settledOr(deferredPrepayResult, null),
    checkoutInvoicesResult, prepaidAppliedSet: settledOr(prepaidResult, new Set()),
    paymentMethodsResult, resolveOpenInvoices: makeWeekOpenInvoiceResolver(db, openCandidatesResult),
    weekKeyByCatalogId: addonCatalog.weekKeyByCatalogId, weekPointerByKey: addonCatalog.weekPointerByKey, weekPointerLookupFailed: addonCatalog.weekPointerLookupFailed,
    absentTechs: settledOr(absentResult, null),
    monthlyDuesResult,
    monthlyDuesPromise,
    paymentMethodsLoaderForGap: () => { if (!paymentMethodsResult.ok) throw paymentMethodsResult.error; return paymentMethodsResult.value; },
  };
}

module.exports = {
  WEEK_POOL_CONCURRENCY, UNAVAILABLE_OPEN_INVOICES, effectivePoolConcurrency,
  buildWeekCalendarDays, bucketWeekServicesByDate, buildProfileMemoKey,
  resolveCompletionProfilesBatched, loadWeekAddonCatalog,
  makeWeekOpenInvoiceResolver, resolveWeekAutopayFromResult, loadWeekViewBatches,
};
