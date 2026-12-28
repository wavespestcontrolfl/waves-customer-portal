'use strict';

/**
 * A visit the call pipeline just booked that adds a long drive to its technician's day gets a review card
 * (owner 2026-12-26). The time the customer agreed to on the phone is kept: nothing is moved and nobody is
 * messaged. Best effort: a failed read files no card and never touches the booking.
 */
const db = require('../models/db');
const logger = require('./logger');
const { buildTriageItem } = require('./call-routing-gates');
const { checkBookingDrive } = require('./scheduling/booking-drive-check');
const { loadDayStopPoints } = require('./scheduling/day-stop-points');
const { dateOnlyString } = require('../utils/date-only');

/** @returns {Promise<boolean>} whether the visit adds a long drive */
async function flagLongDriveBooking({ callLogId, visit, extraction }) {
  try {
    if (!visit?.technician_id || !visit.window_start) return false;
    const date = dateOnlyString(visit.scheduled_date);
    const booked = (await loadDayStopPoints(db, { dateFrom: date, dateTo: date })).find((stop) => stop.id === String(visit.id));
    if (!booked?.point) return false;
    const check = await checkBookingDrive({
      technicianId: visit.technician_id, date, windowStart: visit.window_start,
      durationMinutes: Number(visit.estimated_duration_minutes) || 60, serviceType: visit.service_type,
      ...booked.point, excludeServiceIds: [visit.id],
    });
    if (!check.warning) return false;
    await db('triage_items').insert(buildTriageItem({
      callLogId, flag: 'booking_long_drive', extraction: extraction || undefined, severity: 'advisory',
      extraPayload: {
        scheduled_service_id: visit.id, scheduled_date: date, service: visit.service_type,
        technician_name: check.technician.name, drive_warning: check.warning, closer_times: check.closer,
      },
    })).onConflict(db.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')")).ignore();
    return true;
  } catch (err) {
    logger.warn(`[call-proc] long-drive check failed for visit ${visit?.id}: ${err.message}`);
    return false;
  }
}

module.exports = { flagLongDriveBooking };
