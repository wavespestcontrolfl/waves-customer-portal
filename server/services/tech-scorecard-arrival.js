/**
 * Arrival on time scorer (Monthly Scorecard v2, PR 3 of 8).
 *
 * Owner ruling 2026-11-27 (tech-scorecard-monthly-ruling + tech-rewards-plan.md):
 *   - 20 points total on the monthly scorecard, expressed here on a 0..100 scale:
 *       50% (10 pts): share of worked days where the day's first stop started on time
 *                     (arrival <= toldStart + 120 min).
 *       50% (10 pts): all-stops window compliance; full 50/50 when >= 95% of measured
 *                     stops start inside the 2-hour told window, scaled linearly below 95%.
 *   - Told start: latest delivered confirmation/reminder `messaging_audit_log.metadata->>'rendered_slot_ms'`
 *     for the appointment, else `scheduled_services.window_start` on `scheduled_date` (ET).
 *   - Actual arrival: earliest `visit_gps_legs.gps_arrived_at`, else `scheduled_services.arrived_at`.
 *   - Exclusions (never count against tech):
 *       * Office-moved after the told message (`office_move_approved_for IS NOT NULL` or
 *         `last_auto_dispatch_at > told_sent_at`)
 *       * Rain day (owner-marked `opts.rainDays` or `weather_advisory` rain/storm)
 *       * GPS/arrival gap (neither `gps_arrived_at` nor `arrived_at` recorded)
 *       * Missing told start
 *   - Also reports read-only `shortStopCount` from `visit_gps_legs.gps_on_site_minutes`
 *     (< 8 min default) for admin visibility; this diagnostic does not affect the score.
 */
const db = require('../models/db');
const { etDateString, validCalendarDate, parseETDateTime, dateOnlyString } = require('../utils/datetime-et');
const { _private: { internalTestVisitSql } } = require('./completion-record-invariants');

const TOLD_WINDOW_MINUTES = 120;
const TOLD_WINDOW_MS = TOLD_WINDOW_MINUTES * 60 * 1000;
const ALL_STOPS_FULL_PCT = 95;
const DEFAULT_SHORT_STOP_MINUTES = 8;
const RAIN_ADVISORY_RE = /\b(rain|storm|lightning|hurricane|tropical|flood|downpour|thunderstorm)\b/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class TechArrivalScoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TechArrivalScoreError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new TechArrivalScoreError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireTechnician(technicianId) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    fail('INVALID_TECHNICIAN', 'technicianId must be a technician uuid');
  }
  return technicianId.toLowerCase();
}

function requireDate(value, code, label) {
  const raw = value instanceof Date && !Number.isNaN(value.getTime()) ? etDateString(value) : value;
  const ok = typeof raw === 'string' ? validCalendarDate(raw) : null;
  if (!ok) fail(code, `${label} must be a valid YYYY-MM-DD date`);
  return ok;
}

function requireWindow(window) {
  if (!isPlainObject(window)) fail('INVALID_WINDOW', 'window must be { from, to }');
  const from = requireDate(window.from, 'INVALID_WINDOW', 'window.from');
  const to = requireDate(window.to, 'INVALID_WINDOW', 'window.to');
  if (from > to) fail('INVALID_WINDOW', 'window.from must not be after window.to');
  return { from, to };
}

function divideRoundHalfUp(num, den) {
  return (num * 2n + den) / (den * 2n);
}

function toTimestampMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function toldStartMsForStop(stop) {
  const fromMsg = toTimestampMs(stop.rendered_slot_ms);
  if (fromMsg != null) return fromMsg;
  const dateStr = dateOnlyString(stop.scheduled_date);
  const winStart = stop.window_start ? String(stop.window_start).trim() : '';
  if (!dateStr || !winStart) return null;
  const parsed = parseETDateTime(`${dateStr}T${winStart}`);
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.getTime() : null;
}

function exclusionReason(stop, rainDaysSet) {
  const day = dateOnlyString(stop.scheduled_date);
  if (day && rainDaysSet.has(day)) return 'rain_day';
  if (stop.weather_advisory && RAIN_ADVISORY_RE.test(String(stop.weather_advisory))) return 'rain_day';
  if (stop.office_move_approved_for) return 'office_moved';
  const toldSentMs = toTimestampMs(stop.told_sent_at);
  const movedMs = toTimestampMs(stop.last_auto_dispatch_at);
  if (toldSentMs != null && movedMs != null && movedMs > toldSentMs) return 'office_moved';
  const arrivalMs = toTimestampMs(stop.gps_arrived_at) ?? toTimestampMs(stop.arrived_at);
  if (arrivalMs == null) return 'gps_gap';
  if (stop.told_window_unknown === true) return 'missing_told_window';
  if (toldStartMsForStop(stop) == null) return 'missing_told_window';
  return null;
}

function isEarlierRawStop(candidate, current) {
  if (!current) return true;
  if (candidate.routeOrder !== current.routeOrder) return candidate.routeOrder < current.routeOrder;
  const cTold = candidate.toldStartMs ?? Number.MAX_SAFE_INTEGER;
  const curTold = current.toldStartMs ?? Number.MAX_SAFE_INTEGER;
  if (cTold !== curTold) return cTold < curTold;
  const cArr = candidate.arrivalMs ?? Number.MAX_SAFE_INTEGER;
  const curArr = current.arrivalMs ?? Number.MAX_SAFE_INTEGER;
  return cArr < curArr;
}

function isShortStop(stop, shortStopMin) {
  const onSite = stop.gps_on_site_minutes == null ? null : Number(stop.gps_on_site_minutes);
  return onSite != null && Number.isFinite(onSite) && onSite > 0 && onSite < shortStopMin;
}

/**
 * Pure scorer: evaluates completed stops for arrival on time (0..100, 2 decimals).
 * First stop on time (<= toldStart + 2h) = 50% of score (selected BEFORE exclusions so
 * an excluded first stop never promotes stop 2);
 * all stops inside [toldStart, toldStart + 2h] (full at >= 95%) = 50%.
 */
function evaluateArrivalStops(stops, opts = {}) {
  if (!Array.isArray(stops)) fail('INVALID_STOPS', 'stops must be an array');
  if (!isPlainObject(opts)) fail('INVALID_OPTIONS', 'opts must be an object');
  const rainDaysSet = new Set(Array.isArray(opts.rainDays) ? opts.rainDays.map((d) => dateOnlyString(d)).filter(Boolean) : []);
  const shortStopMin = opts.shortStopMinutes == null ? DEFAULT_SHORT_STOP_MINUTES : opts.shortStopMinutes;

  const excluded = { rain_day: 0, office_moved: 0, gps_gap: 0, missing_told_window: 0 };
  const measured = [];
  const firstStopByDay = new Map();
  let shortStopCount = 0;

  for (const stop of stops) {
    if (isShortStop(stop, shortStopMin)) shortStopCount += 1;
    const day = dateOnlyString(stop.scheduled_date);
    const reason = exclusionReason(stop, rainDaysSet);
    const toldStartMs = toldStartMsForStop(stop);
    const arrivalMs = toTimestampMs(stop.gps_arrived_at) ?? toTimestampMs(stop.arrived_at);
    const entry = {
      day,
      routeOrder: stop.route_order == null ? Number.MAX_SAFE_INTEGER : Number(stop.route_order),
      toldStartMs,
      arrivalMs,
      excluded: Boolean(reason),
      firstStopOnTime: !reason && arrivalMs <= toldStartMs + TOLD_WINDOW_MS,
      insideWindow: !reason && arrivalMs >= toldStartMs && arrivalMs <= toldStartMs + TOLD_WINDOW_MS,
    };
    if (day && isEarlierRawStop(entry, firstStopByDay.get(day))) {
      firstStopByDay.set(day, entry);
    }
    if (reason) {
      excluded[reason] += 1;
    } else {
      measured.push(entry);
    }
  }

  if (!measured.length) {
    return {
      status: 'low_volume',
      score: null,
      firstStopScore: null,
      allStopsScore: null,
      measuredStops: 0,
      onTimeStops: 0,
      workedDays: 0,
      firstStopOnTimeDays: 0,
      shortStopCount,
      excluded,
    };
  }

  const measurableFirstStops = Array.from(firstStopByDay.values()).filter((f) => !f.excluded);
  const workedDays = measurableFirstStops.length;
  const firstStopOnTimeDays = measurableFirstStops.filter((f) => f.firstStopOnTime).length;
  const onTimeStops = measured.filter((m) => m.insideWindow).length;

  const totalStopsBig = BigInt(measured.length);
  const onTimeBig = BigInt(onTimeStops);
  const allHundredths = onTimeBig * 100n >= BigInt(ALL_STOPS_FULL_PCT) * totalStopsBig
    ? 5000n
    : divideRoundHalfUp(5000n * 100n * onTimeBig, BigInt(ALL_STOPS_FULL_PCT) * totalStopsBig);

  const firstHundredths = workedDays > 0
    ? divideRoundHalfUp(5000n * BigInt(firstStopOnTimeDays), BigInt(workedDays))
    : null;
  const totalScore = firstHundredths != null
    ? Number(firstHundredths + allHundredths) / 100
    : Number(allHundredths * 2n) / 100;

  return {
    status: 'scored',
    score: totalScore,
    firstStopScore: firstHundredths != null ? Number(firstHundredths * 2n) / 100 : null,
    allStopsScore: Number(allHundredths * 2n) / 100,
    measuredStops: measured.length,
    onTimeStops,
    workedDays,
    firstStopOnTimeDays,
    shortStopCount,
    excluded,
  };
}

/**
 * Read-only DB reader: reads completed stops for `technicianId` in ET calendar window `{ from, to }`,
 * joins earliest GPS leg arrival and latest told-window message, and evaluates arrival score.
 */
const DIGEST_TOLD_NOTICES_SQL = `
       UNION ALL
       SELECT dm->>'scheduled_service_id' AS appointment_id_txt,
              dm->>'rendered_slot_ms' AS rendered_slot_ms,
              (COALESCE(dm->>'window_unknown', '') = 'true' OR COALESCE(dm->>'promise_level', '') = 'day') AS told_window_unknown,
              a.sent_at AS told_sent_at
         FROM messaging_audit_log a
         CROSS JOIN LATERAL jsonb_array_elements(a.metadata->'digest_members') dm
         LEFT JOIN sms_log s ON s.twilio_sid = a.provider_message_id
        WHERE a.purpose IN ('appointment_reminder_72h', 'appointment_reminder_24h', 'appointment', 'appointment_confirmation')
          AND jsonb_exists(a.metadata, 'digest_members')
          AND dm->>'scheduled_service_id' IS NOT NULL
          AND (dm->>'rendered_slot_ms' IS NOT NULL OR COALESCE(dm->>'window_unknown', '') = 'true' OR COALESCE(dm->>'promise_level', '') = 'day')
          AND a.blocked_code IS NULL AND a.sent_at IS NOT NULL AND a.provider_error IS NULL
          AND (a.provider = 'push' OR s.status IN ('sent', 'delivered', 'read') OR (s.id IS NULL AND a.provider_message_id ~* '^(SM|MM)[a-f0-9]{32}$'))`;

function applyArrivalCutoff(rows, cutoffAt) {
  const cutoffMs = toTimestampMs(cutoffAt);
  if (cutoffMs == null) return rows;
  return rows.filter((r) => {
    const doneMs = toTimestampMs(r.completed_at) ?? toTimestampMs(r.updated_at);
    return doneMs == null || doneMs <= cutoffMs;
  }).map((r) => ({
    ...r,
    gps_arrived_at: toTimestampMs(r.gps_arrived_at) > cutoffMs ? null : r.gps_arrived_at,
    arrived_at: toTimestampMs(r.arrived_at) > cutoffMs ? null : r.arrived_at,
  }));
}

async function readArrivalOnTime(rawTechnicianId, window, opts = {}, conn = db) {
  const technicianId = requireTechnician(rawTechnicianId);
  const { from, to } = requireWindow(window);

  const { rows } = await conn.raw(
    `WITH gps AS (
       SELECT scheduled_service_id,
              MIN(gps_arrived_at) AS gps_arrived_at,
              MAX(gps_on_site_minutes) AS gps_on_site_minutes
         FROM visit_gps_legs
        WHERE gps_arrived_at IS NOT NULL
        GROUP BY scheduled_service_id
     ),
     told_notices AS (
       SELECT COALESCE(a.appointment_id::text, a.metadata->>'scheduled_service_id') AS appointment_id_txt,
              a.metadata->>'rendered_slot_ms' AS rendered_slot_ms,
              (COALESCE(a.metadata->>'window_unknown', '') = 'true') AS told_window_unknown,
              a.sent_at AS told_sent_at
         FROM messaging_audit_log a
         LEFT JOIN sms_log s ON s.twilio_sid = a.provider_message_id
        WHERE COALESCE(a.appointment_id::text, a.metadata->>'scheduled_service_id') IS NOT NULL
          AND (
            a.metadata->>'rendered_slot_ms' IS NOT NULL
            OR COALESCE(a.metadata->>'window_unknown', '') = 'true'
          )
          AND a.blocked_code IS NULL
          AND a.sent_at IS NOT NULL
          AND a.provider_error IS NULL
          AND (
            a.provider = 'push'
            OR s.status IN ('sent', 'delivered', 'read')
            OR (s.id IS NULL AND a.provider_message_id ~* '^(SM|MM)[a-f0-9]{32}$')
          )${DIGEST_TOLD_NOTICES_SQL}
       UNION ALL
       SELECT ci.metadata->>'scheduled_service_id' AS appointment_id_txt,
              ci.metadata->>'rendered_slot_ms' AS rendered_slot_ms,
              (COALESCE(ci.metadata->>'window_unknown', '') = 'true') AS told_window_unknown,
              ci.created_at AS told_sent_at
         FROM customer_interactions ci
         LEFT JOIN email_messages em
           ON em.id::text = ci.metadata->>'email_message_id'
           OR (ci.metadata->>'email_message_id' IS NULL AND em.provider_message_id = ci.metadata->>'provider_message_id')
        WHERE ci.channel = 'email'
          AND ci.metadata->>'scheduled_service_id' IS NOT NULL
          AND (
            ci.metadata->>'rendered_slot_ms' IS NOT NULL
            OR COALESCE(ci.metadata->>'window_unknown', '') = 'true'
          )
          AND (
            em.status IN ('sent', 'processed', 'delivered', 'complained', 'spam_report', 'unsubscribed')
            OR (em.id IS NULL AND ci.metadata->>'delivery_status' IN ('sent', 'delivered'))
          )
     ),
     told AS (
       SELECT DISTINCT ON (appointment_id_txt)
              appointment_id_txt,
              rendered_slot_ms,
              told_window_unknown,
              told_sent_at
         FROM told_notices
        ORDER BY appointment_id_txt, told_sent_at DESC
     )
     SELECT ss.id,
            ss.scheduled_date,
            ss.window_start,
            ss.route_order,
            ss.arrived_at, ss.completed_at, ss.updated_at,
            ss.weather_advisory,
            ss.office_move_approved_for,
            ss.last_auto_dispatch_at,
            g.gps_arrived_at,
            g.gps_on_site_minutes,
            t.rendered_slot_ms,
            t.told_window_unknown,
            t.told_sent_at
       FROM scheduled_services ss
       LEFT JOIN gps g ON g.scheduled_service_id = ss.id
       LEFT JOIN told t ON t.appointment_id_txt = ss.id::text
      WHERE ss.technician_id = ?
        AND ss.status = 'completed'
        AND ss.scheduled_date >= ?::date
        AND ss.scheduled_date <= ?::date
        AND NOT (${internalTestVisitSql('ss')})`,
    [technicianId, from, to],
  );

  return {
    technicianId,
    window: { from, to },
    ...evaluateArrivalStops(applyArrivalCutoff(rows, opts?.cutoffAt), opts),
  };
}

module.exports = {
  TechArrivalScoreError,
  TOLD_WINDOW_MINUTES,
  ALL_STOPS_FULL_PCT,
  DEFAULT_SHORT_STOP_MINUTES,
  evaluateArrivalStops,
  readArrivalOnTime,
};
