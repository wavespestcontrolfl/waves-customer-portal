'use strict';

// Detects provably obsolete SMS/email call_commitments so the refresh loops
// auto-dismiss them cleanly (closing their open bell) instead of re-ringing
// indefinitely on pre-churn inbound scheduling asks for a currently inactive
// customer (`active === false` with a strict post-commitment churn DATE and
// zero upcoming active or pending-rescheduled visits).
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');

// Pure visit-scheduling asks only (never quotes/estimates, billing/complaints,
// technician_follow_up issues, or staff promises).
const INACTIVE_OBSOLETE_KINDS = new Set([
  'schedule_visit',
  'send_appointment_confirmation',
  'send_reschedule_link',
]);
// 'rescheduled' is a pending rebooking request in Waves — never terminal, even past-dated.
const TERMINAL_VISIT_STATUSES = ['cancelled', 'canceled', 'completed', 'no_show', 'skipped'];
const TERMINAL_REQUEST_STATUSES = ['resolved', 'closed', 'cancelled', 'canceled'];

function sourceDateOf(row) {
  const raw = row?.sms_context?.source_at || row?.created_at || null;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isInboundRequestRow(row, direction) {
  return Boolean(row && row.sms_context?.basis === 'request' && direction === 'inbound');
}

async function hasUpcomingOrRescheduledVisits(conn, customerId, today) {
  const row = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where((q) => q
      .where((u) => u.where((d) => d.where('scheduled_date', '>=', today).orWhereNotNull('held_at'))
        .where((sq) => sq.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES)))
      .orWhere({ status: 'rescheduled' }))
    .first('id');
  return Boolean(row);
}

// Streamlined portal reschedules (routes/schedule.js) keep the visit pending/confirmed
// and persist an open schedule_change row in service_requests; check it regardless of date.
async function hasOpenScheduleChangeRequest(conn, customerId) {
  const row = await conn('service_requests')
    .where({ customer_id: customerId, category: 'schedule_change' })
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_REQUEST_STATUSES))
    .first('id');
  return Boolean(row);
}

// A past no_show visit with a confirmed, unresolved customer_noshow entry in
// reschedule_log still awaits rebooking under services/not-closed-out.js.
async function hasUnresolvedConfirmedMiss(conn, customerId) {
  const row = await conn('reschedule_log as rl')
    .leftJoin('scheduled_services as ss', 'ss.id', 'rl.scheduled_service_id')
    .where({ 'rl.reason_code': 'customer_noshow' })
    .whereNotNull('rl.miss_confirmed_at')
    .whereNull('rl.resolved_at')
    .where((q) => q.where('rl.customer_id', customerId).orWhere('ss.customer_id', customerId))
    .first('rl.id');
  return Boolean(row);
}

// Dispatch commits status='no_show' + job_status_history before writing or
// confirming reschedule_log; keep the scheduling request open while a manual
// no_show mark has no later resolved customer_noshow entry.
async function hasUnresolvedManualNoShow(conn, customerId) {
  const row = await conn('scheduled_services as ss')
    .join('job_status_history as jsh', 'jsh.job_id', 'ss.id')
    .where({ 'ss.customer_id': customerId, 'ss.status': 'no_show', 'jsh.to_status': 'no_show' })
    .whereNotNull('jsh.transitioned_by')
    .whereNotExists(function resolvedAfterMark() {
      this.select(1)
        .from('reschedule_log as rl')
        .whereRaw('rl.scheduled_service_id = ss.id')
        .where({ 'rl.reason_code': 'customer_noshow' })
        .whereNotNull('rl.resolved_at')
        .whereRaw('rl.resolved_at >= jsh.transitioned_at');
    })
    .first('ss.id');
  return Boolean(row);
}

async function hasActiveSchedulingWork(conn, customerId, today) {
  if (await hasUpcomingOrRescheduledVisits(conn, customerId, today)) return true;
  if (await hasOpenScheduleChangeRequest(conn, customerId)) return true;
  if (await hasUnresolvedConfirmedMiss(conn, customerId)) return true;
  return hasUnresolvedManualNoShow(conn, customerId);
}

function hasPostCommitmentChurn(customer, sourceDate) {
  if (!sourceDate) return false;
  const churnDay = dateOnlyString(customer?.churned_at);
  return validDateOnly(churnDay) && churnDay > etDateString(sourceDate);
}

async function loadCustomerActivity(conn, customer, customerId) {
  if (customer && Object.prototype.hasOwnProperty.call(customer, 'active')) return customer;
  if (!customerId) return null;
  return conn('customers')
    .where({ id: customerId })
    .whereNull('deleted_at')
    .first('id', 'active', 'churned_at');
}

function isOpenUnreviewedWaves(row) {
  return Boolean(row && row.status === 'open' && row.party === 'waves' && row.human_state == null);
}

function resolveCommitmentCustomerId(row, customer, customerId) {
  return customer?.id || customerId || row.email_customer_id || row.sms_context?.customer_id || null;
}

// Inside a dismissal transaction (lockRows: true), acquire nonblocking row locks
// on scheduling records inside a savepoint. Because the caller already holds the
// customer row lock while the rebooker locks a visit before inserting reschedule_log
// (which takes a customer FK lock), NOWAIT defers cleanly on 55P03 instead of
// deadlocking against a concurrent visit move.
async function tryLockSchedulingRecords(trx, customerId) {
  try {
    await trx.transaction(async (sub) => {
      const visits = await sub('scheduled_services')
        .where({ customer_id: customerId }).forUpdate().noWait().select('id');
      await sub('service_requests')
        .where({ customer_id: customerId, category: 'schedule_change' }).forUpdate().noWait().select('id');
      const visitIds = visits.map((v) => v.id);
      await sub('reschedule_log')
        .where({ reason_code: 'customer_noshow' }).whereNull('resolved_at')
        .where((q) => {
          q.where('customer_id', customerId);
          if (visitIds.length) q.orWhereIn('scheduled_service_id', visitIds);
        })
        .forUpdate().noWait().select('id');
    });
    return true;
  } catch (err) {
    if (err && (err.code === '55P03' || /could not obtain lock/i.test(err.message || ''))) return false;
    throw err;
  }
}

async function evaluateObsoleteCommitment(conn, opts = {}) {
  const { row, customer, customerId, direction } = opts;
  const now = opts.now || new Date();
  if (!isOpenUnreviewedWaves(row) || !isInboundRequestRow(row, direction)) return null;
  if (!INACTIVE_OBSOLETE_KINDS.has(row.kind)) return null;
  const cid = resolveCommitmentCustomerId(row, customer, customerId);
  if (!cid || typeof conn !== 'function') return null;
  const cust = await loadCustomerActivity(conn, customer, cid);
  if (!cust || cust.active !== false) return null;
  if (!hasPostCommitmentChurn(cust, sourceDateOf(row))) return null;
  if (opts.lockRows && !(await tryLockSchedulingRecords(conn, cid))) {
    return { deferred: true };
  }
  if (await hasActiveSchedulingWork(conn, cid, etDateString(now))) return null;
  return {
    kind: 'obsolete_inactive_customer',
    basis: 'customer_inactive_no_upcoming_visits',
    resolution: 'Customer account became inactive after the request with no upcoming visits',
  };
}

function buildObsoleteFulfillment(reason, now) {
  return {
    kind: reason.kind,
    basis: reason.basis,
    closed_by: 'commitment_obsolete_guard',
    closed_at: now.toISOString(),
  };
}

// Check EVERY open admin alert that foldCustomerAlerts could select (by
// customerId, dedupeKey, or commitmentId) for another owner's open promise.
// Caller must hold lockCustomerAlert(trx, customerId) first to match NotificationService lock order.
async function hasMixedOwnerOpenAlert(trx, commitmentId, customerId, helpers) {
  const key = helpers.smsCustomerAlertKey(customerId);
  const openAlerts = await trx('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw(`(metadata->>'customerId' = ? OR metadata->>'dedupeKey' = ? OR ${helpers.CUSTOMER_ALERT_LISTS_SQL})`,
      [customerId, key, [commitmentId], [commitmentId]])
    .forUpdate().select('id', 'metadata');
  const listedIds = [...new Set(openAlerts.flatMap((a) => helpers.listedOn(helpers.alertMeta(a))))];
  if (!listedIds.length) return false;
  const openListed = await helpers.alertPromises(trx, { ids: listedIds });
  return openListed.some((item) => item.id !== commitmentId && item.owner_id !== customerId);
}

async function dismissObsoleteSmsCommitment(conn, { row, message, now }, helpers) {
  const precheck = await evaluateObsoleteCommitment(conn, {
    row, customerId: message.customer_id, direction: message.direction, now,
  });
  if (!precheck) return null;
  let result = null;
  await conn.transaction(async (trx) => {
    const locked = await helpers.lockLiveCommitment(trx, row, message);
    if (!locked) return;
    const confirmed = await evaluateObsoleteCommitment(trx, {
      row: locked.live, customer: locked.customer, direction: locked.source.direction, now, lockRows: true,
    });
    if (!confirmed) return;
    if (confirmed.deferred) {
      result = 'deferred';
      return;
    }
    // Acquire the customer alert advisory lock BEFORE reading/locking notification
    // rows so lock order matches NotificationService and never deadlocks.
    await helpers.lockCustomerAlert(trx, locked.source.customer_id);
    // Defer this refresh when any open alert this fold could touch still carries
    // another customer's open promise (e.g. after a merge undo).
    if (await hasMixedOwnerOpenAlert(trx, row.id, locked.source.customer_id, helpers)) {
      result = 'deferred';
      return;
    }
    const folded = await helpers.foldCustomerAlerts(trx, { customerId: locked.source.customer_id, ids: [row.id] });
    const proof = buildObsoleteFulfillment(confirmed, now);
    await trx('call_commitments').where({ id: row.id }).update({
      status: 'dismissed',
      fulfilled_at: null,
      sms_context: { ...locked.live.sms_context, customer_id: locked.source.customer_id },
      fulfillment: trx.raw("?::jsonb || CASE WHEN fulfillment IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('prior', fulfillment) END", [JSON.stringify(proof)]),
      updated_at: now,
    });
    await helpers.closeSmsCommitmentAlerts(trx, { commitmentId: row.id, smsLogId: locked.source.id, now, folded },
      require('./notification-service')._private.doneColumns({
        by: 'sms-commitments',
        resolution: confirmed.resolution,
        at: now,
        keepExisting: true,
        conn: trx,
      }));
    result = 'dismissed';
  });
  return result;
}

module.exports = {
  INACTIVE_OBSOLETE_KINDS,
  TERMINAL_VISIT_STATUSES,
  evaluateObsoleteCommitment,
  buildObsoleteFulfillment,
  dismissObsoleteSmsCommitment,
};
