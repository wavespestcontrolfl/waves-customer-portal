/**
 * GATE_DAY_ONLY_PROMISE, part C1: the shared piece every customer screen uses to show only the DAY of a visit.
 *
 * One bulk call per payload: `dayOnlyIds(conn, rows)` asks time-promise.js `loadTimeDisplay` once for all the rows a
 * payload carries and returns the ids whose HOUR must not be shown. The payload builder then blanks the hour fields the
 * client renders (the date stays) and adds `dayOnlyFields(true)`: `day_only: true` plus `arrival_note`. The server does
 * the blanking, so an older client bundle that knows nothing about `day_only` still shows the date and no hour.
 *
 * A failure leaves the set empty and `dayOnlyFields(false)` is `{}`. A failure reads as "show the hour" (the safe side for a screen, same rule as loadTimeDisplay).
 */

const { loadTimeDisplay } = require('./time-promise');
const { toldStarts } = require('./scheduling/told-window');
const logger = require('./logger');

// The one shared wording every customer screen shows in place of the hour (owner 2026-11-05 "D2 a").
const ARRIVAL_NOTE = 'Arrival window texted the day before';

/**
 * Ids (as strings) of the rows whose hour a customer screen must NOT show. `rows` carry at least id, scheduled_date and
 * window_start. Never throws.
 */
async function dayOnlyIds(conn, rows, now = new Date()) {
  const hidden = new Set();
  try {
    const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.id != null && r.window_start);
    if (!list.length) return hidden;
    const display = await loadTimeDisplay(conn, list, now);
    for (const r of list) {
      const verdict = display.get(r.id);
      if (verdict && verdict.showHour === false) hidden.add(String(r.id));
    }
  } catch (err) {
    logger.warn(`[time-display] day-only lookup failed, showing the hour: ${err.message}`);
  }
  return hidden;
}

/**
 * Is this visit shown as day-only? A grouped stop is judged as a WHOLE, the way its notices are (dayOnlySendDecision): the
 * stop's earliest start sets the 24-hour cutoff, and every member must be day-only. Every link to one stop (the page, its
 * calendar file, its confirm) then gives the same answer. `stop` = { members, stopStart }: the stop's member rows and its
 * earliest start (HH:MM). No members: the row alone, at its own start. Never throws; a failure shows the hour.
 */
async function dayOnlyVisit(conn, row, stop = {}, now = new Date()) {
  if (!row || row.id == null) return false;
  const members = stop && Array.isArray(stop.members) && stop.members.length ? stop.members : [];
  const start = (stop && stop.stopStart) || row.window_start;
  const ids = new Set();
  const rows = [];
  for (const m of [row, ...members]) {
    if (!m || m.id == null || ids.has(String(m.id))) continue;
    ids.add(String(m.id));
    rows.push({ id: m.id, scheduled_date: row.scheduled_date, window_start: start });
  }
  const hidden = await dayOnlyIds(conn, rows, now);
  return rows.every((r) => hidden.has(String(r.id)));
}

/** The two fields a day-only payload adds. `{}` when the hour is shown, so nothing changes for those payloads. */
function dayOnlyFields(dayOnly) {
  return dayOnly ? { day_only: true, arrival_note: ARRIVAL_NOTE } : {};
}

/**
 * The slot a confirm POST proves, for a client that was shown a day-only visit. That client has no hour to echo
 * (`windowStart` blank), so the match would fail forever. When the body carries no windowStart and the server still
 * shows this visit as day-only, the row's CURRENT start stands in: the confirm lands on the visit's current slot and the
 * date still has to match. Every other body (an hour was echoed, hour shown now, any failure) is returned as
 * it came, so the comparison is exactly today's. A visit that crossed the 24-hour cutoff after the page loaded now shows
 * its hour, so the blank body fails the match and the customer reloads to see it. `stop` is the page's grouped stop
 * (dayOnlyVisit), so the confirm judges the stop the same way the page did. A body that echoes the hour the customer was
 * told, for a visit moved later since (told-window.js), stands for the current start too: the app shows the told hour.
 */
async function shownSlotFor(conn, row, shown, stop = {}) {
  const body = shown || {};
  if (!row || !row.window_start) return body;
  const current = { ...body, windowStart: String(row.window_start).slice(0, 5) };
  if (body.windowStart != null && body.windowStart !== '') {
    const told = (await toldStarts(conn, [row])).get(String(row.id));
    return told && told === String(body.windowStart).slice(0, 5) ? current : body;
  }
  return (await dayOnlyVisit(conn, row, stop)) ? current : body;
}

module.exports = { ARRIVAL_NOTE, dayOnlyIds, dayOnlyVisit, dayOnlyFields, shownSlotFor };
