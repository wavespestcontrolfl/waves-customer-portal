'use strict';

const logger = require('../logger');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { excludeHeld } = require('../visit-hold');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { lockTechDays } = require('./tech-day-lock');

function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
}

/**
 * When a move takes a visit off a tech-day and leaves only one active stop
 * behind, clear that solo survivor's leftover route_order so future stops on
 * that day order by arrival window instead of behind an old number.
 * Savepoint-confined and best-effort so it never aborts a committed move.
 */
async function clearLoneSourceDayRouteOrder(conn, { date, technicianId } = {}) {
  const day = dateOnly(date);
  if (!conn?.isTransaction || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !technicianId) return null;
  try {
    return await conn.transaction(async (sp) => {
      if (!await lockTechDays(sp, [{ techId: technicianId, date: day }], { wait: false })) return null;
      const query = sp('scheduled_services')
        .where({ scheduled_date: day, technician_id: technicianId })
        .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES)
        .where(bookedVisitOrLiveHold);
      excludeHeld(query, 'scheduled_services');
      const rows = await query.select('id', 'route_order').limit(2);
      if (rows.length !== 1 || rows[0].route_order == null) return null;
      await sp('scheduled_services')
        .where({ id: rows[0].id, scheduled_date: day, technician_id: technicianId })
        .whereNotNull('route_order')
        .update({ route_order: null });
      return rows[0].id;
    });
  } catch (err) {
    logger.warn(`[lone-route-order] failed to clear solo route_order on ${day}: ${err.message}`);
    return null;
  }
}

module.exports = { clearLoneSourceDayRouteOrder };
