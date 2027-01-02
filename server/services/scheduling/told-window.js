/**
 * The arrival window a customer was TOLD, for a stop that automation then moved later (GATE_BOOKING_ROUTE_OFFERS).
 *
 * A stop whose customer was told an hour may slide later on its own day, at most 2 hours from the first told start, and no
 * new text goes out (visit-promise-chokepoint.js). Its row then starts later than the window the customer has. A screen or
 * an assistant that quotes "row start + 2 hours" names a window nobody was told, and a route check that uses it may let the
 * technician arrive after the told window ends. Every such reader asks this module, so they all give the same answer.
 *
 * Only a stop that still stands where one of those two writers last put it is looked up. After a staff or customer move
 * the row's own time stands, as before, also when that edit wrote no reschedule_log row (the office's edit window).
 * withToldWindows (new offers) is stricter: it keeps every told window, whoever moved the stop.
 */

const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, etParts } = require('../../utils/datetime-et');
const logger = require('../logger');

const TOLD_WINDOW_MIN = 120;
// The writers that move a told stop without a text (visit-promise-chokepoint.js SAME_DAY_TOLERANT_INITIATORS).
const SILENT_MOVERS = ['booking_make_room', 'day_replan'];

function minutesOf(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// The hour the customer was last told for `dateStr`, in ET minutes; null when none is known.
function toldMinuteOn(fact, dateStr) {
  if (fact?.level !== 'hour' || !(fact.start instanceof Date) || etDateString(fact.start) !== dateStr) return null;
  const at = etParts(fact.start);
  return at.hour * 60 + at.minute;
}

/**
 * The rows with the arrival window each customer was TOLD. A stop moved later after its customer heard the hour keeps
 * the end of the window that customer heard; its own start still opens it. Every other row is returned as it is. Pure.
 */
function keepToldWindows(rows, facts, dateStr) {
  return rows.map((row) => {
    const told = toldMinuteOn(facts.get(row.id) || facts.get(String(row.id)), dateStr);
    const startMin = minutesOf(row.window_start);
    if (told == null || startMin == null || told >= startMin) return row;
    return { ...row, arrivalRange: { startMin, endMin: Math.max(startMin, told + TOLD_WINDOW_MIN) } };
  });
}

/** keepToldWindows for the technician's stops of one route context. Throws when the told read fails (no offer). */
async function withToldWindows(conn, context, now, routeDays = null) {
  const ids = context.rows.filter((row) => row.technician_id === context.target.technician_id && row.customer_id != null).map((row) => row.id);
  const facts = routeDays ? await routeDays.promiseFacts(context.date)
    : await require('../auto-dispatch/told-visits').loadPromiseFacts(conn, ids, now);
  return { ...context, rows: keepToldWindows(context.rows, facts, context.date) };
}

// The rows whose newest placement is a silent mover's, and which still have the date and start that move gave them.
async function silentlyMoved(conn, rows) {
  const { placementSql } = require('../auto-dispatch/eligibility');
  const moves = await conn('reschedule_log as rl').whereIn('rl.scheduled_service_id', rows.map((row) => row.id))
    .whereIn('rl.initiated_by', SILENT_MOVERS).whereRaw(placementSql('rl.'))
    .whereRaw(`rl.created_at = (SELECT max(r2.created_at) FROM reschedule_log r2
      WHERE r2.scheduled_service_id = rl.scheduled_service_id AND r2.new_date IS NOT NULL AND ${placementSql('r2.')})`)
    .select('rl.scheduled_service_id', 'rl.new_date', 'rl.new_window');
  const slot = (id, date, start) => `${id} ${dateOnlyString(date)} ${minutesOf(start)}`;
  const standing = new Set(moves.map((move) => slot(move.scheduled_service_id, move.new_date, move.new_window)));
  return rows.filter((row) => standing.has(slot(row.id, row.scheduled_date, row.window_start)));
}

async function readToldStarts(conn, rows, now) {
  const candidates = await silentlyMoved(conn, rows);
  if (!candidates.length) return new Map();
  const facts = await require('../auto-dispatch/told-visits').loadPromiseFacts(conn, candidates.map((row) => row.id), now);
  const starts = new Map();
  for (const row of candidates) {
    const told = toldMinuteOn(facts.get(row.id), dateOnlyString(row.scheduled_date));
    const later = told == null ? 0 : minutesOf(row.window_start) - told;
    if (later > 0 && later <= TOLD_WINDOW_MIN) starts.set(String(row.id), hhmm(told));
  }
  return starts;
}

/**
 * Map<id as text, 'HH:MM'>: the start of the window the customer was told, only for the rows that now start later than it.
 * Rows carry id, scheduled_date and window_start. Gate off: empty, without a read. Never throws: a failed read is empty.
 */
async function toldStarts(conn, rows, now = new Date()) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && row.id != null && row.window_start);
  if (!list.length || !require('./booking-route-offers').bookingRouteOffersOn()) return new Map();
  try {
    return await require('./savepoint-read').savepointRead(conn, (dbh) => readToldStarts(dbh, list, now));
  } catch (err) {
    logger.warn(`[told-window] told windows not read, the booked ones stand: ${err.message}`);
    return new Map();
  }
}

/** The rows as their customers know them: window_start is the told start. For words and screens only, never for a save. */
async function atToldStart(conn, rows, now) {
  const starts = await toldStarts(conn, rows, now);
  return starts.size ? rows.map((row) => (starts.has(String(row?.id)) ? { ...row, window_start: `${starts.get(String(row.id))}:00` } : row)) : rows;
}

/** The rows as a route model must drive them: a stop moved later still closes when its told window does. `routeDays`: an offer list's shared reads. */
async function withToldRanges(conn, rows, now, { routeDays = null, date = null } = {}) {
  const starts = routeDays ? await routeDays.toldStarts(date) : await toldStarts(conn, rows, now);
  return starts.size ? rows.map((row) => {
    const told = starts.get(String(row.id));
    return told ? { ...row, arrivalRange: { startMin: minutesOf(row.window_start), endMin: minutesOf(told) + TOLD_WINDOW_MIN } } : row;
  }) : rows;
}

module.exports = { keepToldWindows, withToldWindows, toldStarts, atToldStart, withToldRanges };
