'use strict';

/**
 * Bounded read-only batch loaders for GET /api/admin/dispatch/:date?.
 * Replaces 6 per-stop N+1 queries (property_preferences, loadLastServices,
 * job_status_history, invoices, payment_methods, projects) with bounded (<=4)
 * batch reads and per-request completion-profile deduplication.
 */
const { runBoundedPool } = require('../../utils/bounded-pool');
const { loadBatchLastServices } = require('../../utils/last-line-service');
const { loadBatchStripePaymentMethods, customerOnAutopayFromMethods } = require('../autopay-eligibility');

const DISPATCH_POOL_CONCURRENCY = 4;

function effectivePoolConcurrency(conn, cap = DISPATCH_POOL_CONCURRENCY) {
  const target = conn?.connection || conn;
  return target && (target.isTransaction || target.client?.transacting) ? 1 : cap;
}

async function settledCall(fn) {
  try { return { ok: true, value: await fn() }; } catch (error) { return { ok: false, error }; }
}
const settledOr = (res, fallback) => (res.ok ? res.value : fallback);

function buildProfileMemoKey(s) {
  if (!s || (!s.service_id && !s.service_key_snapshot)) return null;
  return JSON.stringify([
    s.service_id != null ? String(s.service_id) : null,
    s.service_key_snapshot != null ? String(s.service_key_snapshot) : null,
    s.service_type != null ? String(s.service_type) : null,
    s.is_recurring ?? null,
    s.recurring_pattern != null ? String(s.recurring_pattern) : null,
  ]);
}

async function loadBatchPropertyPrefs(db, customerIds) {
  const map = new Map();
  if (!customerIds.length) return map;
  const rows = await db('property_preferences').whereIn('customer_id', customerIds);
  for (const row of rows || []) map.set(String(row.customer_id), row);
  return map;
}

async function loadBatchStatusLogs(db, serviceIds) {
  const map = new Map();
  if (!serviceIds.length) return map;
  const rows = await db('job_status_history')
    .whereIn('job_id', serviceIds)
    .orderBy('transitioned_at', 'asc')
    .orderBy('id', 'asc')
    .select('job_id', 'to_status as status', 'transitioned_at as at', 'notes');
  for (const { job_id: jobId, ...entry } of rows || []) {
    const key = String(jobId);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  }
  return map;
}

async function loadBatchDispatchInvoices(db, serviceIds) {
  const map = new Map();
  if (!serviceIds.length) return map;
  const rows = await db('invoices')
    .whereIn('scheduled_service_id', serviceIds)
    .whereNot('status', 'void')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .select('scheduled_service_id', 'id', 'status', 'total', 'token');
  for (const { scheduled_service_id: svcId, ...invoice } of rows || []) {
    const key = String(svcId);
    if (!map.has(key)) map.set(key, invoice);
  }
  return map;
}

async function loadBatchDispatchProjects(db, serviceIds) {
  const map = new Map();
  if (!serviceIds.length) return map;
  const rows = await db('projects')
    .whereIn('scheduled_service_id', serviceIds)
    .orderByRaw(`
      CASE status
        WHEN 'draft' THEN 1
        WHEN 'sent' THEN 2
        WHEN 'closed' THEN 3
        ELSE 4
      END
    `)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .select('scheduled_service_id', 'id', 'status', 'project_type', 'title', 'report_token', 'service_record_id', 'portal_visible');
  for (const { scheduled_service_id: svcId, ...project } of rows || []) {
    const key = String(svcId);
    if (!map.has(key)) map.set(key, project);
  }
  return map;
}

function makeMemoizedProfileResolver(resolveProfile) {
  const memo = new Map();
  return async function resolveCachedProfile(service) {
    const key = buildProfileMemoKey(service);
    if (key && memo.has(key)) return memo.get(key);
    const pending = resolveProfile(service).then(
      (profile) => ({ profile, failed: false }),
      () => {
        if (key && memo.get(key) === pending) memo.delete(key);
        return { profile: null, failed: true };
      },
    );
    if (key) memo.set(key, pending);
    return pending;
  };
}

function resolveDispatchAutopay(service, paymentMethodsResult) {
  if (!paymentMethodsResult.ok) return false;
  const methods = paymentMethodsResult.value.get(String(service.customer_id)) || [];
  return customerOnAutopayFromMethods({
    id: service.customer_id,
    autopay_enabled: service.autopay_enabled,
    autopay_paused_until: service.autopay_paused_until,
    autopay_payment_method_id: service.autopay_payment_method_id,
    ach_status: service.ach_status,
  }, methods);
}

async function loadDispatchDayBatches(db, orderedServices) {
  const services = Array.isArray(orderedServices) ? orderedServices : [];
  if (!services.length) {
    return {
      prefsByCustomer: new Map(),
      lastServicesBatch: { resolve: async () => ({ lastService: null, lastLineService: null }) },
      statusLogsByJob: new Map(),
      checkoutInvoicesByService: new Map(),
      paymentMethodsResult: { ok: true, value: new Map() },
      projectsByService: new Map(),
    };
  }
  const serviceIds = services.map((s) => s.id);
  const customerIds = [...new Set(services.map((s) => s.customer_id).filter(Boolean))];
  const cap = effectivePoolConcurrency(db);

  const [prefsByCustomer, lastServicesBatch, statusLogsByJob, invoicesResult, paymentMethodsResult, projectsResult] = await runBoundedPool(cap, [
    () => loadBatchPropertyPrefs(db, customerIds),
    () => loadBatchLastServices(db, services),
    () => loadBatchStatusLogs(db, serviceIds),
    () => settledCall(() => loadBatchDispatchInvoices(db, serviceIds)),
    () => settledCall(() => loadBatchStripePaymentMethods(db, customerIds)),
    () => settledCall(() => loadBatchDispatchProjects(db, serviceIds)),
  ]);

  return {
    prefsByCustomer,
    lastServicesBatch,
    statusLogsByJob,
    checkoutInvoicesByService: settledOr(invoicesResult, new Map()),
    paymentMethodsResult,
    projectsByService: settledOr(projectsResult, new Map()),
  };
}

module.exports = {
  DISPATCH_POOL_CONCURRENCY,
  effectivePoolConcurrency,
  loadBatchPropertyPrefs,
  loadBatchStatusLogs,
  loadBatchDispatchInvoices,
  loadBatchDispatchProjects,
  makeMemoizedProfileResolver,
  resolveDispatchAutopay,
  loadDispatchDayBatches,
};
