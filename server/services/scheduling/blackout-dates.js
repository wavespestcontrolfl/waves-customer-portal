/**
 * Owner blackout days — shared lookup for every surface that offers or
 * commits customer-facing dates (admin Settings → Scheduling → Blackout
 * days; table: schedule_blackout_dates).
 *
 * Two layers, one enforcement point:
 *   - one-off dates      (table: schedule_blackout_dates)
 *   - weekly days off    (system_settings key `schedule_weekly_days_off`:
 *                         JSON array of JS day-of-week ints, 0=Sun…6=Sat —
 *                         every matching date is treated as blacked out)
 *   - closed holidays    (system_settings key `schedule_holiday_closures`:
 *                         JSON array of holiday keys from
 *                         scheduling/holidays.js — every day a closed holiday
 *                         falls on, each year, is treated as blacked out;
 *                         missing or empty = every holiday open)
 *
 * Consumers:
 *   - scheduling/find-time.js       (offer enumeration: /book, reschedule,
 *                                    estimate route-aware slots, AI searches)
 *   - estimate-slot-availability.js (ASAP capacity fallback enumerates its
 *                                    own dates)
 *   - rebooker.findRescheduleOptions (rain-out SMS alternates)
 *   - routes/booking.js /confirm + slot-reservation reserveSlot (REDEMPTION
 *     re-check: a signed offer minted before the blackout was added must not
 *     stay bookable)
 *   - recurring-appointment-seeder   (nudges recurring children off closed
 *                                    days)
 *
 * All helpers FAIL OPEN (empty set / false) — an availability or commit
 * outage is worse than an offered day off; the office alert + dispatch board
 * still surface anything that slips through.
 *
 * One exception, by option: `{ strict: true }` makes getWeeklyDaysOff,
 * getClosedHolidays, getBlackoutDates and isBlackoutDate THROW on a read
 * failure instead. The nightly auto-dispatch path passes it (owner 2026-10-09): an unreadable
 * closed-day list there must stop a move, never let one onto a closed day.
 * Strict getClosedHolidays also throws on a stored value that is not a JSON array (corrupted setting); a missing or empty value
 * still means every holiday open.
 * Customer-facing callers keep the fail-open default.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { HOLIDAY_CLOSURES_KEY, holidaysBetween, isClosedHoliday, parseHolidayClosures } = require('./holidays');

const WEEKLY_DAYS_OFF_KEY = 'schedule_weekly_days_off';

function localDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isNonLocalUtcMidnight(d) {
  return d.getUTCHours() === 0
    && d.getUTCMinutes() === 0
    && d.getUTCSeconds() === 0
    && d.getUTCMilliseconds() === 0
    && (d.getHours() !== 0 || d.getMinutes() !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0);
}

// Format a DATE value (pg local-midnight Date, local-noon Date, or ISO/YYYY-MM-DD
// string) as YYYY-MM-DD using local calendar parts so UTC+ runners never shift a
// local-midnight Date backward via toISOString(). Explicit UTC-midnight Dates
// passed from UTC- runners keep their UTC calendar day.
function toDateStr(d) {
  if (!d) return null;
  if (d instanceof Date) {
    if (Number.isNaN(d.getTime())) return null;
    if (isNonLocalUtcMidnight(d)) return d.toISOString().slice(0, 10);
    return localDateStr(d);
  }
  return String(d).split('T')[0];
}

// Day-of-week (0=Sun…6=Sat) of a YYYY-MM-DD string. The noon anchor keeps
// the calendar date stable across server timezones (same trick as
// find-time's enumerateDates).
function dowOfDateStr(dateStr) {
  return new Date(dateStr + 'T12:00:00').getDay();
}

// Set of day-of-week ints the business takes off every week. Fail-open
// (empty set), like the date helpers.
// Pure parse of the stored JSON value — malformed config fails open (empty
// set) without touching the DB, so the strict reader below can share it.
function parseWeeklyDaysOff(value) {
  if (!value) return new Set();
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6));
  } catch {
    return new Set();
  }
}

// `conn` (optional): a caller already inside a transaction passes its trx so
// the lookup never checks out a SECOND pool connection while holding
// scheduling locks — under load every such caller would otherwise wait on an
// exhausted pool with its locks held (codex #3562 r18 P1).
// A failed optional read inside a caller's transaction would leave it
// ABORTED (25P02 on every later statement) despite the catch — so when
// `conn` is a transaction the read runs in a SAVEPOINT (nested trx), the
// same shape getBlackoutLayers uses, and rolls back to it on error.
const readOptional = (conn, fn) => (conn && conn.isTransaction && typeof conn.transaction === 'function'
  ? conn.transaction((sp) => fn(sp))
  : fn(conn));

function isValidWeekdayEntry(entry) {
  if (typeof entry === 'number') return Number.isInteger(entry) && entry >= 0 && entry <= 6;
  if (typeof entry === 'string') return /^[0-6]$/.test(entry.trim());
  return false;
}

function assertWeeklyDaysOffWellFormed(value) {
  if (value == null || value === '') return;
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw Object.assign(new Error('schedule_weekly_days_off is not valid JSON'), { code: 'MALFORMED_SETTING' });
    }
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => !isValidWeekdayEntry(entry))) {
    throw Object.assign(new Error('schedule_weekly_days_off must be a JSON array of weekday integers 0-6'), { code: 'MALFORMED_SETTING' });
  }
}

async function getWeeklyDaysOff(conn = db, { strict = false } = {}) {
  try {
    const row = await readOptional(conn, (dbh) => dbh('system_settings').where('key', WEEKLY_DAYS_OFF_KEY).first('value'));
    if (strict) assertWeeklyDaysOffWellFormed(row && row.value);
    return parseWeeklyDaysOff(row && row.value);
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[blackout-dates] weekly days-off lookup failed (failing open): ${err.message}`);
    return new Set();
  }
}

// Concrete YYYY-MM-DD dates within [fromStr, toStr] whose day-of-week is in
// dowSet. Pure — exported for tests.
function expandWeeklyDaysOff(fromStr, toStr, dowSet) {
  const dates = [];
  if (!dowSet || !dowSet.size) return dates;
  const from = toDateStr(fromStr);
  const to = toDateStr(toStr);
  if (!from || !to) return dates;
  const start = new Date(from + 'T12:00:00');
  const end = new Date(to + 'T12:00:00');
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    if (dowSet.has(d.getDay())) dates.push(localDateStr(d));
  }
  return dates;
}

// A stored holiday-closures value is well formed when it is missing or empty (every holiday open) or a JSON array.
// parseHolidayClosures fails open on anything else, which is right for a customer-facing read but wrong for a strict
// caller: a corrupted value must stop a night move or a days-off sweep, never read as "every holiday open".
function assertHolidayClosuresWellFormed(value) {
  if (value == null || value === '') return;
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw Object.assign(new Error('schedule_holiday_closures is not valid JSON'), { code: 'MALFORMED_SETTING' });
    }
  }
  if (!Array.isArray(parsed)) {
    throw Object.assign(new Error('schedule_holiday_closures is not a JSON array'), { code: 'MALFORMED_SETTING' });
  }
}

// Set of holiday keys the business closes (scheduling/holidays.js). Fail-open
// (empty set = every holiday open) and `strict`, like getWeeklyDaysOff. Strict
// also THROWS on a stored value that is not a JSON array (a missing or empty
// value is still "every holiday open").
async function getClosedHolidays(conn = db, { strict = false } = {}) {
  try {
    const row = await readOptional(conn, (dbh) => dbh('system_settings').where('key', HOLIDAY_CLOSURES_KEY).first('value'));
    if (strict) assertHolidayClosuresWellFormed(row && row.value);
    return parseHolidayClosures(row && row.value);
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[blackout-dates] holiday closures lookup failed (failing open): ${err.message}`);
    return new Set();
  }
}

// Concrete YYYY-MM-DD dates within [fromStr, toStr] that the closed holidays
// take off (actual holiday dates only; owner 2026-12-15). Pure — exported for tests.
function expandHolidayClosures(fromStr, toStr, closedHolidays) {
  if (!closedHolidays || !closedHolidays.size) return [];
  return holidaysBetween(fromStr, toStr, closedHolidays).map((day) => day.date);
}

// Set of YYYY-MM-DD blackout dates within [fromStr, toStr] (inclusive) —
// one-off dates plus every weekly-day-off and closed-holiday day in the range.
async function getBlackoutDates(fromStr, toStr, conn = db, { strict = false } = {}) {
  let dates = new Set();
  try {
    const rows = await readOptional(conn, (dbh) => dbh('schedule_blackout_dates')
      .whereBetween('date', [fromStr, toStr])
      .select('date'));
    dates = new Set(rows.map((r) => toDateStr(r.date)));
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[blackout-dates] range lookup failed (failing open): ${err.message}`);
  }
  const weekly = await getWeeklyDaysOff(conn, { strict });
  for (const d of expandWeeklyDaysOff(fromStr, toStr, weekly)) dates.add(d);
  const holidays = await getClosedHolidays(conn, { strict });
  for (const d of expandHolidayClosures(fromStr, toStr, holidays)) dates.add(d);
  return dates;
}

// Every blackout layer for a series-generation horizon, read through the
// CALLER's conn: { dates: Set<YYYY-MM-DD>, weeklyDaysOff: Set<dow>,
// closedHolidays: Set<holiday key> }. The weeklyDaysOff and closedHolidays
// layers let consumers enforce weekly and holiday closures on dates past the
// expanded horizon (long-cadence plans generate years out). `conn` may
// be a transaction — the reads run in a nested transaction (SAVEPOINT), and
// unlike the fail-open helpers above this THROWS on a lookup failure, so a
// failed read rolls the savepoint back instead of leaving the caller's
// transaction aborted; callers treat the rejection as their fail-open.
async function getBlackoutLayers(fromStr, toStr, conn = db, { strict = false } = {}) {
  return conn.transaction(async (sp) => {
    const weeklyRow = await sp('system_settings').where('key', WEEKLY_DAYS_OFF_KEY).first('value');
    if (strict) assertWeeklyDaysOffWellFormed(weeklyRow && weeklyRow.value);
    const weeklyDaysOff = parseWeeklyDaysOff(weeklyRow && weeklyRow.value);
    const holidayRow = await sp('system_settings').where('key', HOLIDAY_CLOSURES_KEY).first('value');
    if (strict) assertHolidayClosuresWellFormed(holidayRow && holidayRow.value);
    const closedHolidays = parseHolidayClosures(holidayRow && holidayRow.value);
    const rows = await sp('schedule_blackout_dates')
      .whereBetween('date', [fromStr, toStr])
      .select('date');
    const dates = new Set(rows.map((r) => toDateStr(r.date)));
    for (const d of expandWeeklyDaysOff(fromStr, toStr, weeklyDaysOff)) dates.add(d);
    for (const d of expandHolidayClosures(fromStr, toStr, closedHolidays)) dates.add(d);
    return { dates, weeklyDaysOff, closedHolidays };
  });
}

// True when a single date is blacked out (one-off, weekly or a closed
// holiday). Accepts
// YYYY-MM-DD strings OR JS Date values (pg DATE columns arrive as either
// depending on the caller) — String() on a Date is a locale string that
// would silently never match.
// `conn`: a transaction to read through. A caller already inside a txn must
// pass it (codex r10/r11 P2) — reading through the module-global `db` checks
// out a SECOND pooled connection while the first is held, so enough
// concurrent callers wait on connections each other holds until acquisition
// times out and this lookup fails open. getWeeklyDaysOff has always taken a
// conn; this is the other half.
async function isBlackoutDate(dateVal, conn = db, { strict = false } = {}) {
  const dateStr = toDateStr(dateVal);
  if (!dateStr) return false;
  const weekly = await getWeeklyDaysOff(conn, { strict });
  if (weekly.has(dowOfDateStr(dateStr))) return true;
  if (isClosedHoliday(dateStr, await getClosedHolidays(conn, { strict }))) return true;
  try {
    // Through readOptional's savepoint, like its siblings (codex r12 P2): a
    // failed query inside a CALLER'S transaction aborts that transaction, so
    // returning false here would leave the next statement to fail 25P02 —
    // turning documented fail-open behaviour into a failed accept/extend.
    const row = await readOptional(conn, (dbh) => dbh('schedule_blackout_dates')
      .where('date', dateStr)
      .first('id'));
    return !!row;
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[blackout-dates] date lookup failed (failing open): ${err.message}`);
    return false;
  }
}

// Closure-state advisory lock — serializes the blackout-date / weekly-days-off
// / holiday mutation endpoints (routes/admin-schedule.js: PUT
// /blackout-dates/weekly, PUT /blackout-dates/holidays, POST /blackout-dates,
// DELETE /blackout-dates/:id) against the capacity
// reservation transaction's closure-state read (arrival-route.js
// assertCapacityEligibility → getBlackoutLayers). Without this, a READ
// COMMITTED reservation can read the pre-mutation closure state and commit a
// hold for a day the admin closes a moment later (codex #4346 P2).
//
// Namespace + key MUST stay in lockstep with the other holders of the
// 'slot-reserve' advisory namespace (see tech-day-lock.js header) — same
// hashtext(namespace) classid, distinct key ('closure-state') so this lock
// never collides with a tech-day key.
//
// Lock order: readers (the capacity check inside a reservation transaction)
// already hold the date occupancy lock, tech-day fences, and row locks
// before taking this lock SHARED. Writers (the four mutation endpoints)
// take ONLY this lock, EXCLUSIVE, before their write, and hold no other
// scheduling lock. A writer therefore never holds anything a reader could be
// waiting on, so no lock-order cycle is possible.
//
// xact-scoped: `conn` MUST already be inside a transaction. This is a lock,
// not a fail-open lookup — a missing transaction throws rather than
// silently no-op'ing (a no-op here would recreate the exact race it exists
// to close).
const CLOSURE_LOCK_NAMESPACE = 'slot-reserve';
const CLOSURE_LOCK_KEY = 'closure-state';

async function lockClosureState(conn, { exclusive = false } = {}) {
  if (!conn?.isTransaction) {
    throw Object.assign(new Error('lockClosureState requires an open transaction'), { code: 'TRANSACTION_REQUIRED' });
  }
  const sql = exclusive
    ? 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))'
    : 'SELECT pg_advisory_xact_lock_shared(hashtext(?), hashtext(?::text))';
  await conn.raw(sql, [CLOSURE_LOCK_NAMESPACE, CLOSURE_LOCK_KEY]);
}

module.exports = {
  getBlackoutDates,
  getBlackoutLayers,
  parseWeeklyDaysOff,
  isBlackoutDate,
  getWeeklyDaysOff,
  expandWeeklyDaysOff,
  getClosedHolidays,
  expandHolidayClosures,
  lockClosureState,
  toDateStr,
  WEEKLY_DAYS_OFF_KEY,
  HOLIDAY_CLOSURES_KEY,
};
