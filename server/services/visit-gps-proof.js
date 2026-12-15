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

const { formatETDate, formatETTime, parseETDateTime } = require('../utils/datetime-et');
const { customerGpsVisitTimesLive } = require('../config/feature-gates');
const { getCustomerVisitGpsProof } = require('./bouncie-visit-proof');

const CHECKING_WITH_TECH_COPY = "I'm checking with the tech on the exact visit times and will follow up once confirmed.";

function formatClockET(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : formatETTime(d);
}

function formatDayET(dayStr) {
  if (!dayStr) return null;
  const d = parseETDateTime(`${dayStr}T12:00`);
  return !d || Number.isNaN(d.getTime()) ? null : formatETDate(d);
}

async function raiseGpsMismatchAlert({ customerId, visitId, raiseAlert = null }) {
  try {
    const emit = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
    await emit(
      'schedule',
      {
        area: 'Schedule',
        action: 'Check visit and GPS time mismatch',
        why: 'Truck GPS stop times did not match the visit record, so customer times were withheld for review.',
        severity: 'needs-you',
        who: 'person',
        subject: { type: 'visit', id: String(visitId || customerId) },
        doneWhen: 'staff_verified',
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
    return true;
  } catch {
    return false;
  }
}

function formatMatchedVisitCopy(visit) {
  const arrived = formatClockET(visit.gps_arrived_at);
  const departed = formatClockET(visit.gps_departed_at);
  const day = formatDayET(visit.scheduled_date);
  if (!arrived || !departed) return null;
  const onDay = day ? ` on ${day}` : '';
  return `Our visit record and truck log show your technician arrived at ${arrived} and departed at ${departed}${onDay}.`;
}

function selectTargetVisit(proof, visitId) {
  const visits = Array.isArray(proof?.visits) ? proof.visits : [];
  if (!visits.length) return null;
  if (!visitId) return visits[0];
  return visits.find((v) => String(v.visit_id) === String(visitId)) || null;
}

function resolveVisitCopyOutcome(visit) {
  if (visit.gps_status === 'matched' && visit.gps_matches_visit_record === true) {
    const matchedCopy = formatMatchedVisitCopy(visit);
    if (matchedCopy) return { status: 'matched', customerCopy: matchedCopy, mismatch: false };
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
  const visit = selectTargetVisit(proof, visitId);
  if (!visit) {
    return { enabled: true, status: 'no_visit', customerCopy: CHECKING_WITH_TECH_COPY, raiseAdminAlert: false, visitId: null };
  }
  const outcome = resolveVisitCopyOutcome(visit);
  if (outcome.mismatch) {
    await raiseGpsMismatchAlert({ customerId, visitId: visit.visit_id, raiseAlert });
  }
  return {
    enabled: true,
    status: outcome.status,
    customerCopy: outcome.customerCopy,
    raiseAdminAlert: outcome.mismatch,
    visitId: visit.visit_id,
  };
}

module.exports = {
  CHECKING_WITH_TECH_COPY,
  buildCustomerVisitGpsProof,
};
