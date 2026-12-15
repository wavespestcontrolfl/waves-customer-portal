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
const { dateOnlyString } = require('../utils/date-only');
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

async function raiseGpsMismatchAlert({ customerId, visitId, scheduledDate = null, raiseAlert = null }) {
  try {
    const emit = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
    const dateParam = scheduledDate ? `&date=${encodeURIComponent(String(scheduledDate))}` : '';
    const link = visitId
      ? `/admin/dispatch?tab=schedule${dateParam}&appointment=${encodeURIComponent(String(visitId))}`
      : '/admin/dispatch?tab=schedule';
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
        link,
      },
      {
        customerId: customerId || null,
        dedupeKey: `visit-gps-mismatch:${visitId || customerId}`,
        metadata: { scheduledServiceId: visitId ? String(visitId) : null },
      },
    );
    return Boolean(written && written.suppressed !== true && written.id !== null);
  } catch {
    return false;
  }
}

function formatMatchedVisitCopy(visit) {
  // Require BOTH recorded visit timestamps and BOTH GPS timestamps on the same ET calendar day.
  const visitArrived = toValidDate(visit.visit_arrived_at);
  const visitCompleted = toValidDate(visit.visit_completed_at);
  if (!visitArrived || !visitCompleted) return null;
  const gpsArrived = toValidDate(visit.gps_arrived_at);
  const gpsDeparted = toValidDate(visit.gps_departed_at);
  if (!gpsArrived || !gpsDeparted) return null;
  const arrivedDay = etDateString(gpsArrived);
  if (
    etDateString(gpsDeparted) !== arrivedDay
    || etDateString(visitArrived) !== arrivedDay
    || etDateString(visitCompleted) !== arrivedDay
  ) return null;
  const arrived = formatETTime(gpsArrived);
  const departed = formatETTime(gpsDeparted);
  const day = formatDayET(arrivedDay);
  const onDay = day ? ` on ${day}` : '';
  return `Our visit record and truck log show your technician arrived at ${arrived} and departed at ${departed}${onDay}.`;
}

function visitCandidateDays(visit) {
  const days = new Set();
  for (const ts of [visit.gps_arrived_at, visit.visit_arrived_at, visit.visit_completed_at]) {
    const d = toValidDate(ts);
    if (d) days.add(etDateString(d));
  }
  const schedDay = dateOnlyString(visit.scheduled_date);
  if (schedDay) days.add(schedDay);
  return days;
}

function selectTargetVisit(proof, visitId) {
  const visits = Array.isArray(proof?.visits) ? proof.visits : [];
  const active = visits.filter((v) => !EXCLUDED_VISIT_STATUSES.has(String(v.status || '').toLowerCase()));
  if (!active.length) return { visit: null, ambiguous: false };
  if (visitId) {
    return { visit: active.find((v) => String(v.visit_id) === String(visitId)) || null, ambiguous: false };
  }
  const topDays = visitCandidateDays(active[0]);
  const hasSameDayPeer = active.slice(1).some((v) => {
    for (const day of visitCandidateDays(v)) if (topDays.has(day)) return true;
    return false;
  });
  if (hasSameDayPeer) return { visit: null, ambiguous: true };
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
    alertDelivered = await raiseGpsMismatchAlert({
      customerId,
      visitId: visit.visit_id,
      scheduledDate: visit.scheduled_date || null,
      raiseAlert,
    });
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
