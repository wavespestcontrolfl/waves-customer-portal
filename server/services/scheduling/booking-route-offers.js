/**
 * Route-proven booking times (GATE_BOOKING_ROUTE_OFFERS, owner 2026-12-28 "Yes").
 *
 * The estimate page's free list used to refuse every hour that already holds a stop, and every hour whose neighbour is
 * too close by the clock, even when the technician drives past the new customer's door. Here the whole day is driven
 * instead (arrival-route.js evaluateArrivalPlacement: every place in the route, planned minutes, ARRIVAL_MARGIN_MIN to
 * spare before the arrival window of the new visit and of every other stop closes; a stop that was tighter than that
 * already must not get later). An hour is offered when that drive keeps every arrival window. The owner's yes covers two nearby
 * customers in one hour for online booking.
 *
 * The rules, the same at the offer and at the hold, the extend and the accept (one function, routeKeepsHour):
 *   - A told window is a promise. A stop that now starts later than the hour its customer was last told is held to the
 *     TOLD window, not to the row's (told-window.js).
 *   - Two stops at most share an hour, both ordinary visits of up to 60 minutes and at most 4 miles apart, with at most
 *     2 shared hours in a row: the night tools' own rule (shared-arrival-windows.js), so they never read the pair as a
 *     double booking. While GATE_SHARED_ARRIVAL_WINDOWS is not live they would, so then no hour is shared.
 *   - No schedule block on the hour, and a hired technician is back by the packing cutoff.
 *   - The page's own rules still run with only the technician's own booked stops left out: other customers' live holds,
 *     unassigned visits, other technicians (while the check is technician-blind), interviews, capability, shift.
 * The saved visit stays a 60-minute row on a whole hour: capacity mode went off on 2026-10-05 because it saved the
 * planned 30 minutes as the visit's length (PR 7190). Planned minutes are used for the drive only.
 *
 * An hour only the route allows must share or touch a booked stop's hour, and must itself add less than
 * HIDE_EXTRA_DRIVE_MIN of drive. The list also drops an hour that adds HIDE_EXTRA_DRIVE_MIN more drive minutes than the
 * best hour of the SAME day. A day never leaves the list: its best hour always stays.
 *
 * Hour mode only (capacity mode has its own route offers). Costs $0: the free drive clock, no Google, no AI.
 */
const logger = require('../logger');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const HIDE_EXTRA_DRIVE_MIN = 20;
const LIST_BUDGET_MS = 1500;
const MAX_DATES = 21;
const LOADERS = 4;
const NOTHING = Object.freeze({ ids: [], fit: null, toldLater: false });

function bookingRouteOffersOn() {
  try {
    return require('../../config/feature-gates').bookingRouteOffersLive() === true
      && !require('./policy').capacityEnabled()
      && require('./arrival-route').arrivalWindowRoutingEnabled();
  } catch {
    return false;
  }
}

function minutesOf(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// One technician-day with the new visit as its candidate: the route, its blocks and its limits; null when unreadable.
// `excludeServiceIds`: the visit being moved (picker-route-offers.js), which leaves its old place.
async function loadRouteDay(conn, { date, techId, point, durationMinutes, prospectiveService, estimateId, excludeServiceIds = [], now, shiftOf, goOn = () => {}, routeDays = null }) {
  const arrivalRoute = require('./arrival-route');
  // The saved route: a stop staff booked counts as booked even when its row kept an old hold expiry.
  const loaded = await arrivalRoute.loadSavedRouteContext({
    conn, date, technicianId: techId, now, cacheLocation: true, excludeServiceIds,
    prospective: { lat: point.lat, lng: point.lng, estimated_duration_minutes: durationMinutes, ...(prospectiveService || {}) },
    ...(estimateId ? { excludeEstimateId: estimateId } : {}),
    ...(routeDays ? { routeDays } : {}),
  });
  if (!loaded) return null;
  goOn();
  const { loadDayBlocks } = require('./day-blocks');
  const blocks = routeDays ? await routeDays.blocks(date, { technicianId: techId })
    : await loadDayBlocks(conn, { date, technicianId: techId, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true });
  goOn();
  const context = { ...holdsAsStops(await require('./told-window').withToldWindows(conn, loaded, now, routeDays)), blocks };
  goOn();
  // The booked job interviews every hold refuses (findConflictingVisits includeInterviews).
  const interviews = await require('./occupancy').findInterviewConflicts({ db: conn, date, windowStart: '00:00', windowEnd: '23:59' });
  const shift = shiftOf(techId, date) || null;
  return {
    date, techId, context, shift,
    blocked: [
      ...arrivalRoute.blockedIntervalsFor(blocks, techId),
      ...interviews.map((row) => ({ startMin: minutesOf(row.window_start), endMin: minutesOf(row.window_end) })),
    ],
    returnByMin: require('./shared-arrival-windows').packingPolicyForTech({ shift }).returnByMin,
    own: loaded.rows.filter((row) => row.technician_id === techId && row.reservation_expires_at == null && row.window_start),
    holds: loaded.rows.filter((row) => row.technician_id === techId && row.reservation_expires_at != null && row.window_start),
  };
}

/**
 * Another customer's live hold on this technician is driven to as a stop at its own hour, in this proof only. The route
 * check takes a hold as time nobody may use, and the gap before a stop counts as used, so one hold used to fail every hour
 * of its day. Its hour is still never shared (hourMayBeShared). A hold with no map pin stays time nobody may use.
 */
function holdsAsStops(context) {
  const { technician_id: techId } = context.target;
  return { ...context, rows: context.rows.map((row) => (row.technician_id === techId && row.reservation_expires_at != null && Number(row.lat) && Number(row.lng)
    ? { ...row, reservation_expires_at: null } : row)) };
}

// The night tools' pair rule for the hour, with the new visit in it (shared-arrival-windows.js). A live hold never shares.
function hourMayBeShared(day, candidate) {
  const shared = require('./shared-arrival-windows');
  const rows = [...day.own, ...day.holds, candidate].sort((a, b) => minutesOf(a.window_start) - minutesOf(b.window_start));
  const verdict = shared.checkSharedHourOccupancy(shared.collapsePhysicalStops(rows));
  const hours = shared.coveredHours(minutesOf(candidate.window_start), minutesOf(candidate.window_end) - minutesOf(candidate.window_start));
  if (hours.some((hour) => verdict.invalidHours.has(hour))) return false;
  const sharing = hours.filter((hour) => verdict.sharedHours.includes(hour));
  if (!sharing.length) return true;
  return shared.sharedArrivalWindowsLive()
    && !sharing.some((hour) => shared.exceedsConsecutiveSharedHours(verdict.sharedHours, undefined, hour));
}

/** The route with the new visit at `startMin`, or null when some rule above fails. */
function routeKeepsHour(day, startMin, durationMinutes) {
  const window = { startMin, endMin: startMin + durationMinutes };
  if (day.blocked.some((block) => !(block.startMin >= window.endMin || block.endMin <= window.startMin))) return null;
  const { target } = day.context;
  const candidate = {
    ...target, id: '__candidate__', window_start: hhmm(window.startMin), window_end: hhmm(window.endMin), estimated_duration_minutes: durationMinutes,
  };
  if (!hourMayBeShared(day, candidate)) return null;
  const fit = require('./arrival-route').evaluateArrivalPlacement(day.context, {
    windowStart: candidate.window_start, windowEnd: candidate.window_end, durationMinutes, everyStopMargin: require('./shared-arrival-windows').ARRIVAL_MARGIN_MIN,
    ...(day.returnByMin != null ? { returnByMin: day.returnByMin } : {}),
    ...(day.shift ? { shiftEndMin: day.shift.endMin } : {}),
  });
  return fit.feasible === true ? fit : null;
}

/**
 * The hold's side (slot-reservation.js reserveSlot, extendReservation, commitReservation), under the caller's locks: the
 * technician's own booked stops the clock-only probes may leave out, because the route was just driven with the new
 * visit in it. Not proven, gate off, or any error: no ids, so those probes decide as they always did. Never throws.
 * `unread`: the check itself failed, so it says nothing about the hour (slot-reservation.js keeps the customer's hold).
 * @returns {Promise<{ ids: string[], fit: object|null, toldLater: boolean, unread?: boolean }>}
 */
async function proveRouteHour(conn, { date, windowStart, techId, durationMinutes, point, prospectiveService, estimateId, excludeServiceIds, now = new Date() }) {
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  const startMin = minutesOf(windowStart);
  if (!techId || !lat || !lng || startMin == null || !(durationMinutes > 0) || !bookingRouteOffersOn()) return NOTHING;
  try {
    return await require('./savepoint-read').savepointRead(conn, async (dbh) => {
      const shiftOf = await require('../technician-eligibility').loadTechShifts(dbh, { technicianIds: [techId], now });
      const day = await loadRouteDay(dbh, {
        date, techId, point: { lat, lng }, durationMinutes, prospectiveService, estimateId, excludeServiceIds, now, shiftOf,
      });
      const fit = day && routeKeepsHour(day, startMin, durationMinutes);
      if (!fit) return NOTHING;
      const held = new Set(day.holds.map((row) => row.id));
      return {
        ids: day.own.map((row) => row.id),
        // The saved order numbers booked stops only, never another customer's hold.
        fit: { ...fit, routeOrder: fit.routeOrder?.filter((id) => !held.has(id)) },
        toldLater: day.context.rows.some((row) => row.technician_id === techId && row.arrivalRange),
      };
    });
  } catch (err) {
    logger.warn(`[booking-route-offers] hour not proven, the clock rules decide: ${err.message}`);
    return { ...NOTHING, unread: true };
  }
}

/**
 * After the accept numbered the visit (placeAcceptedVisit): on a day where a stop is held to an earlier told window, the
 * proven order is saved, because the ordinary numbering reads each row's own window. Any other day: nothing to do. The
 * accept stands without it: a failed write keeps the ordinary numbers. Never throws.
 */
async function keepProvenOrder(conn, proof, serviceId) {
  if (!proof.toldLater) return;
  try {
    await require('./savepoint-read').savepointRead(conn, (dbh) => require('./arrival-route').writeRouteOrder(dbh, proof.fit, serviceId));
  } catch (err) {
    logger.warn(`[booking-route-offers] the proven order was not saved, the ordinary numbers stand: ${err.message}`);
  }
}

const slotKey = (slot, onePerHour) => `${slot.date}|${String(slot.windowStart).slice(0, 5)}|${onePerHour ? '' : slot.techId}`;

// The request's technician-days worth a route, earliest first: those the free list uses, and those with a booked stop.
async function techDaysFor(conn, { pool, dateFrom, dateTo, capabilityRows, technicianId = null }) {
  const first = new Date(`${dateFrom}T12:00:00Z`);
  const dates = Array.from({ length: MAX_DATES }, (_, i) => etDateString(addETDays(first, i))).filter((date) => date <= dateTo);
  if (!dates.length) return [];
  const makeRoom = require('./booking-make-room');
  const isOpen = await makeRoom.loadOpenTechDays(conn, makeRoom._internals.defaultDeps(), { dates, capabilityRows, budget: { spent: () => false } });
  const booked = await conn('scheduled_services').whereIn('scheduled_date', dates).whereNotNull('technician_id')
    .whereNotNull('customer_id').whereNotNull('window_start').whereNotIn('status', require('../stops-ahead').NOT_A_ROUTE_STOP_STATUSES)
    .distinct('scheduled_date', 'technician_id');
  const keys = new Set([
    ...pool.filter((slot) => slot.techId).map((slot) => `${slot.date}|${slot.techId}`),
    ...booked.map((row) => `${dateOnlyString(row.scheduled_date)}|${row.technician_id}`),
  ]);
  return [...keys].sort().map((key) => { const [date, techId] = key.split('|'); return { date, techId }; })
    .filter(({ date, techId }) => (!technicianId || techId === String(technicianId)) && isOpen(date, techId));
}

// Added hours follow the packed-ends rule (owner 2026-09-23, estimate-slot-availability.js packEnds): only an hour that
// shares or touches a booked stop's hour, so an added visit never opens a long gap in a day with stops.
const touchesAStop = (day, startMin, durationMinutes) => day.own.some((row) => {
  const from = minutesOf(row.window_start);
  return startMin <= Math.max(from + 60, minutesOf(row.window_end) || 0) && startMin + durationMinutes >= from;
});

// One technician-day read: the added drive of its listed hours, and the hours the route allows that the list lacks.
function readTechDay(day, { pool, listed, admit, durationMinutes, onePerHour, techName, nearMinutes }) {
  const drive = new Map();
  for (const slot of pool) {
    if (slot.date !== day.date || String(slot.techId) !== String(day.techId)) continue;
    const fit = routeKeepsHour(day, minutesOf(slot.windowStart), durationMinutes);
    if (fit) drive.set(slot, fit.detourMinutes);
  }
  const extra = [];
  for (let startMin = 8 * 60; startMin + durationMinutes <= 20 * 60; startMin += 60) {
    if (!touchesAStop(day, startMin, durationMinutes)) continue;
    const windowStart = hhmm(startMin);
    const slot = {
      slotId: `${day.date}_${windowStart.replace(':', '-')}_${day.techId}`,
      date: day.date, windowStart, windowEnd: hhmm(startMin + durationMinutes), durationMinutes,
      techFirstName: String(techName || '').split(/\s+/)[0] || null, techId: day.techId, routeOptimal: false, nearbyJob: null,
    };
    if (listed.has(slotKey(slot, onePerHour)) || !admit(slot)) continue;
    const fit = routeKeepsHour(day, startMin, durationMinutes);
    if (!fit || fit.detourMinutes >= HIDE_EXTRA_DRIVE_MIN) continue;
    drive.set(slot, fit.detourMinutes);
    const near = fit.detourMinutes <= nearMinutes;
    extra.push(Object.assign(slot, near ? { routeOptimal: true, nearbyJob: { detourMinutes: fit.detourMinutes } } : {}));
  }
  return { drive, extra };
}

// The least added drive first at each start; with one card per hour the other technician's copy goes.
function oneExtraPerHour(extra, drive, onePerHour) {
  if (!onePerHour) return extra;
  const best = new Map();
  for (const slot of extra) {
    const held = best.get(slotKey(slot, true));
    if (!held || drive.get(slot) < drive.get(held)) best.set(slotKey(slot, true), slot);
  }
  return [...best.values()];
}

/** The hours that add at least HIDE_EXTRA_DRIVE_MIN more drive than the best hour of their own day. Pure. */
function costlyHours(slots, drive) {
  const best = new Map();
  for (const slot of slots) {
    if (drive.has(slot)) best.set(slot.date, Math.min(best.get(slot.date) ?? Infinity, drive.get(slot)));
  }
  return new Set(slots.filter((slot) => drive.has(slot) && drive.get(slot) >= best.get(slot.date) + HIDE_EXTRA_DRIVE_MIN));
}

// The route of each technician-day, LOADERS at a time, until the deadline (a day under way then stops at its next read).
// A day that cannot be read is left alone.
async function readTechDays(techDays, deadline, readOne) {
  const queue = [...techDays];
  const results = [];
  const worker = async () => {
    while (queue.length && Date.now() < deadline) {
      const techDay = queue.shift();
      try {
        results.push(await readOne(techDay));
      } catch (err) {
        logger.warn(`[booking-route-offers] a day was left as it is: ${err.message}`);
      }
    }
  };
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); });
  await Promise.race([Promise.all(Array.from({ length: LOADERS }, worker)), late]).finally(() => clearTimeout(timer));
  return [...results];
}

async function buildList(pool, args, deadline) {
  const { conn, coords, durationMinutes, prospectiveService, estimateId, excludeServiceIds, onePerHour, pageRules, keepListed = false, routeDays = null, now = routeDays?.now || new Date() } = args;
  const techDays = await techDaysFor(conn, { ...args, pool });
  const techs = new Map((await conn('technicians').whereIn('id', [...new Set(techDays.map((d) => d.techId))]).select('id', 'name')).map((t) => [String(t.id), t]));
  const shiftOf = await require('../technician-eligibility').loadTechShifts(conn, { now });
  routeDays?.want(techDays.map(({ date }) => date));
  const listed = new Set(pool.map((slot) => slotKey(slot, onePerHour)));
  const read = await readTechDays(techDays, deadline, async ({ date, techId }) => {
    const tech = techs.get(String(techId));
    const goOn = () => { if (Date.now() >= deadline) throw new Error('the time for this list is spent'); };
    const day = await loadRouteDay(conn, { date, techId, point: coords, durationMinutes, prospectiveService, estimateId, excludeServiceIds, now, shiftOf, goOn, routeDays });
    if (!day) return { drive: new Map(), extra: [] };
    goOn();
    const found = readTechDay(day, { ...args, pool, listed, techName: tech?.name });
    // The page's own rules, with only this technician's booked stops of the day left out.
    return { drive: found.drive, extra: found.extra.length ? await pageRules(found.extra, day.own.map((row) => row.id)) : [] };
  });
  const drive = new Map(read.flatMap((day) => [...day.drive]));
  const added = oneExtraPerHour(read.flatMap((day) => day.extra), drive, onePerHour);
  const all = [...pool, ...added];
  const hidden = keepListed ? new Set() : costlyHours(all, drive);
  return { slots: all.filter((slot) => !hidden.has(slot)), added: added.length, hidden: hidden.size, days: read.length, of: techDays.length };
}

/**
 * The page's side: the free list with the hours the route allows, without the hours that add much more drive than the
 * best one of their day. The very same array comes back when the gate is off or nothing changes, and on any error.
 * @param {Array} pool  the final free list ({ date, windowStart, techId, ... })
 * @param {object} args conn, coords, durationMinutes, prospectiveService, estimateId, dateFrom, dateTo, capabilityRows,
 *   onePerHour, nearMinutes, admit (slot -> true when the page could offer it), pageRules (async (slots, ownStopIds) ->
 *   the slots the page's own collision rules allow with those stops left out); for a visit being moved also
 *   excludeServiceIds and technicianId (one technician's days only); keepListed: add hours, hide none; routeDays: the
 *   list's shared day reads (route-days.js)
 */
async function withRouteOffers(pool, args) {
  if (!args.coords || !bookingRouteOffersOn()) return pool;
  const startedAt = Date.now();
  try {
    const list = await buildList(pool, args, startedAt + (args.budgetMs ?? LIST_BUDGET_MS));
    logger.info(`[booking-route-offers] free=${pool.length} added=${list.added} hidden=${list.hidden} days=${list.days}/${list.of} ms=${Date.now() - startedAt}`);
    return list.added || list.hidden ? list.slots : pool;
  } catch (err) {
    logger.warn(`[booking-route-offers] serving the list as it was: ${err.message}`);
    return pool;
  }
}

module.exports = { HIDE_EXTRA_DRIVE_MIN, bookingRouteOffersOn, costlyHours, proveRouteHour, keepProvenOrder, withRouteOffers };
