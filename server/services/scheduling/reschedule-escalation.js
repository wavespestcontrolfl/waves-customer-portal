'use strict';

const logger = require('../logger');
const RULES = require('../../config/reschedule-rules');
const { DAY_MOVE_SQL } = require('../auto-dispatch/move-limit');

const AUTO_ESCALATION_INITIATORS = Object.freeze(['auto_dispatch']);

function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
}

/**
 * Only automatic moves of an already-placed visit to another date count toward
 * the manual-review escalation threshold (matching DAY_MOVE_SQL / owner
 * 2026-11-22 ruling). Same-day hour shifts, unplaced first placements, and
 * office/customer moves do not.
 */
function isAutoDayMove({ initiatedBy, originalDate, newDate, originalWindow } = {}) {
  if (!AUTO_ESCALATION_INITIATORS.includes(initiatedBy) || !originalWindow) return false;
  const fromDay = dateOnly(originalDate);
  const toDay = dateOnly(newDate);
  return Boolean(fromDay && toDay && fromDay !== toDay);
}

/**
 * Check whether an automatic day move reached the reschedule threshold and
 * flag the latest auto day-move log row for manual review. Best-effort caller.
 */
async function recordAutoRescheduleEscalation(conn, {
  serviceId,
  customerId,
  initiatedBy,
  originalDate,
  newDate,
  originalWindow,
  logContext = '',
} = {}) {
  if (!isAutoDayMove({ initiatedBy, originalDate, newDate, originalWindow })) return false;
  const countRow = await conn('reschedule_log')
    .where({ scheduled_service_id: serviceId })
    .whereIn('initiated_by', AUTO_ESCALATION_INITIATORS)
    .whereRaw(DAY_MOVE_SQL)
    .count('* as count')
    .first();
  const count = parseInt(countRow?.count, 10) || 0;
  if (count < RULES.escalation.max_auto_reschedules_per_service) return false;
  const suffix = logContext ? ` (${logContext})` : '';
  const cust = customerId ? ` (customer ${customerId})` : '';
  logger.warn(`[rebooker] service ${serviceId}${cust} has been auto-moved to another day ${count} times${suffix} — needs manual review`);
  const latest = await conn('reschedule_log')
    .where({ scheduled_service_id: serviceId })
    .whereIn('initiated_by', AUTO_ESCALATION_INITIATORS)
    .whereRaw(DAY_MOVE_SQL)
    .orderBy('created_at', 'desc')
    .first('id');
  if (latest) {
    await conn('reschedule_log').where({ id: latest.id }).update({ escalated: true });
  }
  return true;
}

module.exports = {
  AUTO_ESCALATION_INITIATORS,
  isAutoDayMove,
  recordAutoRescheduleEscalation,
};
