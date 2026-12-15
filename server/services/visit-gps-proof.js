'use strict';

/**
 * Customer-Facing Visit GPS Proof Formatter (dark behind GATE_CUSTOMER_GPS_VISIT_TIMES).
 *
 * Owner ruling 2026-12-15 (`gps when matching`):
 * - States customer arrival and departure clock times ONLY when Bouncie GPS
 *   and the visit record agree (`gps_status === 'matched'` and
 *   `gps_matches_visit_record === true`).
 * - Disagreement (`gps_status === 'mismatch'`) NEVER quotes either unverified
 *   timestamp — returns a plain `"checking with the tech"` fallback AND raises
 *   a deduped admin alert via `raiseAdminAlert`.
 * - Missing GPS, missing property pin, or remapped tracker also return the
 *   `"checking with the tech"` fallback without quoting unverified times.
 * - NEVER exposes raw lat/lng coordinates, Bouncie IMEIs, live truck location,
 *   or any other customer's stops.
 * - Reuses `getCustomerVisitGpsProof` from `server/services/bouncie-visit-proof.js`
 *   ($0 extra spend).
 */

const { etDateString, formatETDate, formatETTime, parseETDateTime } = require('../utils/datetime-et');
const { customerGpsVisitTimesLive } = require('../config/feature-gates');
const { getCustomerVisitGpsProof } = require('./bouncie-visit-proof');

const CHECKING_WITH_TECH_COPY = "I'm checking with the tech on the exact visit times and will follow up once confirmed.";
const EXCLUDED_VISIT_STATUSES = new Set(['cancelled', 'canceled', 'skipped', 'no_show']);

function toValidDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDayET(dayStr) {
  if (!dayStr) return null;
  const d = parseETDateTime(`${dayStr}T12:00`);
  return !d || Number.isNaN(d.getTime()) ? null : formatETDate(d);
}

async function raiseGpsMismatchAlert({ customerId, visitId, raiseAlert = null }) {
  try {
    const emit = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
    const written = await emit(
      'schedule',
      {
        area: 'Schedule',
        action: 'Check visit and GPS time mismatch',
        why: 'Truck GPS stop times did not match the visit record, so customer times were withheld for review.',
        severity: 'needs-you',
        who: 'person',
        subject: { type: 'visit', id: String(visitId || customerId) },
        doneWhen: 'staff_verified',
        promise: true,
        link: customerId
          ? `/admin/customers?customerId=${encodeURIComponent(String(customerId))}&tab=services`
          : '/admin/schedule',
      },
      {
        customerId: customerId || null,
        dedupeKey: `visit-gps-mismatch:${visitId || customerId}`,
        metadata: { visitId: visitId ? String(visitId) : null },
      },
    );
    return Boolean(written && written.suppressed !== true && written.id !== null);
  } catch {
    return false;
  }
}

function formatMatchedVisitCopy(visit) {
  // Require BOTH recorded visit timestamps and BOTH GPS timestamps before stating both times.
  if (!toValidDate(visit.visit_arrived_at) || !toValidDate(visit.visit_completed_at)) return null;
  const gpsArrived = toValidDate(visit.gps_arrived_at);
  const gpsDeparted = toValidDate(visit.gps_departed_at);
  if (!gpsArrived || !gpsDeparted) return null;
  const arrivedDay = etDateString(gpsArrived);
  const departedDay = etDateString(gpsDeparted);
  if (arrivedDay !== departedDay) return null;
  const arrived = formatETTime(gpsArrived);
  const departed = formatETTime(gpsDeparted);
  const day = formatDayET(arrivedDay);
  const onDay = day ? ` on ${day}` : '';
  return `Our visit record and truck log show your technician arrived at ${arrived} and departed at ${departed}${onDay}.`;
}

function selectTargetVisit(proof, visitId) {
  const visits = Array.isArray(proof?.visits) ? proof.visits : [];
  if (!visits.length) return { visit: null, ambiguous: false };
  if (visitId) {
    return { visit: visits.find((v) => String(v.visit_id) === String(visitId)) || null, ambiguous: false };
  }
  const active = visits.filter((v) => !EXCLUDED_VISIT_STATUSES.has(String(v.status || '').toLowerCase()));
  if (!active.length) return { visit: null, ambiguous: false };
  const topDay = active[0].scheduled_date || null;
  const sameDay = topDay ? active.filter((v) => v.scheduled_date === topDay) : active;
  if (sameDay.length > 1) return { visit: null, ambiguous: true };
  return { visit: active[0], ambiguous: false };
}

function resolveVisitCopyOutcome(visit) {
  if (visit.gps_status === 'matched' && visit.gps_matches_visit_record === true) {
    const matchedCopy = formatMatchedVisitCopy(visit);
    if (matchedCopy) return { status: 'matched', customerCopy: matchedCopy, mismatch: false };
    return { status: 'unverified', customerCopy: CHECKING_WITH_TECH_COPY, mismatch: false };
  }
  if (visit.gps_status === 'mismatch' || visit.gps_matches_visit_record === false) {
    return { status: 'mismatch', customerCopy: CHECKING_WITH_TECH_COPY, mismatch: true };
  }
  return { status: visit.gps_status || 'unverified', customerCopy: CHECKING_WITH_TECH_COPY, mismatch: false };
}

async function buildCustomerVisitGpsProof({
  customerId,
  visitId = null,
  days = 14,
  conn = undefined,
  now = new Date(),
  raiseAlert = null,
} = {}) {
  if (!customerGpsVisitTimesLive()) {
    return { enabled: false, status: 'gate_off', customerCopy: null, raiseAdminAlert: false, visitId: null };
  }
  if (!customerId) {
    return { enabled: true, status: 'no_visit', customerCopy: CHECKING_WITH_TECH_COPY, raiseAdminAlert: false, visitId: null };
  }
  const proof = await getCustomerVisitGpsProof({ customerId, days, conn, now });
  const { visit, ambiguous } = selectTargetVisit(proof, visitId);
  if (!visit) {
    return {
      enabled: true,
      status: ambiguous ? 'ambiguous_visit' : 'no_visit',
      customerCopy: CHECKING_WITH_TECH_COPY,
      raiseAdminAlert: false,
      alertDelivered: false,
      visitId: null,
    };
  }
  const outcome = resolveVisitCopyOutcome(visit);
  let alertDelivered = false;
  if (outcome.mismatch) {
    alertDelivered = await raiseGpsMismatchAlert({ customerId, visitId: visit.visit_id, raiseAlert });
  }
  return {
    enabled: true,
    status: outcome.status,
    customerCopy: outcome.customerCopy,
    raiseAdminAlert: outcome.mismatch,
    alertDelivered,
    visitId: visit.visit_id,
  };
}

module.exports = {
  CHECKING_WITH_TECH_COPY,
  buildCustomerVisitGpsProof,
};
