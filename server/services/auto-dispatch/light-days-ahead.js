'use strict';

/**
 * LIGHT DAYS AHEAD (owner 2026-12-21, "combine"): the nightly audit email lists each technician
 * day in the light-day window (two-stop-clear.js) that still has 1 to 3 stops, and why last
 * night's run left it there. Read-only: the email's own stop list plus one read of
 * the run's audit rows (a run writes one row for each visit).
 */
const logger = require('../logger');
const { toDateStr } = require('./dates');
const { inLightDayWindow } = require('./two-stop-clear');
const { fmtShortDate } = require('./nightly-audit-phase1');

const LIGHT_DAY_MAX_STOPS = 3;
const MOVED = 'moved there last night';
const RETIMED = 'got a new time last night';
const NOT_CHECKED = 'not checked last night';
const KEPT = 'kept by another rule';
const HELD = 'the move check held it';
const TAKEN = 'the better time was taken, tonight tries again';
const NO_SAVING = 'no other day saves enough drive';
const NO_TIME = 'no open time on another day';
const WHY = {
  REMINDER_SENT_FROZEN: 'customer already told',
  REMINDER_24H_OFF: 'day-before reminder is off',
  CUSTOMER_ASKED_TIME: 'customer asked for this time',
  RECURRING_FIRST_VISIT: 'first visit of a plan',
  WAVES_ASSESSMENT_FIXED: 'assessment keeps its time',
  OFFICE_SHARED_HOUR: 'shares an hour with another customer, and a person placed at least one of them',
  MANUALLY_LOCKED: 'locked by staff',
  PROOFREADER_HOLD: HELD,
  PROOFREADER_UNSURE: HELD,
  APPROVED_SLOT_TAKEN: TAKEN,
  ROUTE_ORDER_CHANGED: TAKEN,
  NO_SCORE_IMPROVEMENT: NO_SAVING,
  NO_ROAD_DRIVE_SAVING: NO_SAVING,
  BOUNCE_COOLDOWN: 'it left the better day in the last 30 days',
  NO_VALID_SLOT: NO_TIME,
  NO_SLOT_MATCHING_PREFERENCE: NO_TIME,
  CONFLICT_NO_NEAR_SLOT: NO_TIME,
};

function whyKept(row) {
  if (!row) return NOT_CHECKED;
  if (row.action !== 'changed') return WHY[row.reason_code] || KEPT;
  return toDateStr(row.old_scheduled_date) === toDateStr(row.new_scheduled_date) ? RETIMED : MOVED;
}

// Technician days after today with 1 to 3 stops; visits done in one trip (visit_id) count once.
function lightDaysOf(scheduledStops, todayEt) {
  const days = new Map();
  for (const s of scheduledStops || []) {
    const date = toDateStr(s.scheduled_date);
    if (!date || date <= todayEt || s.technician_id == null || !inLightDayWindow(date, todayEt)) continue;
    const key = `${date}|${s.technician_id}`;
    if (!days.has(key)) days.set(key, { date, tech: s.tech || 'Tech', ids: [], stops: new Set() });
    days.get(key).ids.push(String(s.id));
    days.get(key).stops.add(String(s.visit_id || s.id));
  }
  return [...days.values()]
    .filter((d) => d.stops.size <= LIGHT_DAY_MAX_STOPS)
    .sort((a, b) => a.date.localeCompare(b.date) || a.tech.localeCompare(b.tech));
}

/** One line for each light day, or [] when there is none or the read fails (never blocks the email). */
async function loadLightDayLines(conn, { scheduledStops, runIds, todayEt }) {
  const days = lightDaysOf(scheduledStops, todayEt);
  if (!days.length) return [];
  try {
    const rows = Array.isArray(runIds) && runIds.length ? await conn('auto_dispatch_audit_logs')
      .whereIn('auto_dispatch_run_id', runIds)
      .whereIn('scheduled_service_id', days.flatMap((d) => d.ids))
      .orderBy('created_at', 'asc')
      .select('scheduled_service_id', 'action', 'reason_code', 'old_scheduled_date', 'new_scheduled_date') : [];
    const byVisit = new Map(rows.map((r) => [String(r.scheduled_service_id), r]));
    return days.map((d) => {
      const n = d.stops.size;
      const why = [...new Set(d.ids.map((id) => whyKept(byVisit.get(id))))].join('; ');
      return `${fmtShortDate(d.date)} (${d.tech}, ${n} ${n === 1 ? 'stop' : 'stops'}): ${why}.`;
    });
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] light days skipped (${err.code || err.name || 'error'})`);
    return [];
  }
}

function lightDaysTextSection(lines) {
  if (!Array.isArray(lines) || !lines.length) return [];
  return ['', `Light Days Ahead (${lines.length}):`, ...lines.map((l) => `- ${l}`)];
}

function lightDaysHtmlSection(lines, esc) {
  if (!Array.isArray(lines) || !lines.length) return [];
  return [`<h3>Light Days Ahead (${lines.length})</h3>`, `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`];
}

module.exports = { loadLightDayLines, lightDaysOf, whyKept, lightDaysTextSection, lightDaysHtmlSection };
