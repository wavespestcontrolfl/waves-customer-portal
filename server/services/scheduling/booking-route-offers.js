/**
 * Route-proven booking times (GATE_BOOKING_ROUTE_OFFERS, owner 2026-12-28 "Yes").
 *
 * The estimate page's free list used to refuse every hour that already holds a stop, and every hour whose neighbour is
 * too close by the clock, even when the technician drives past the new customer's door. Here the whole day is driven
 * instead (arrival-route.js evaluateArrivalPlacement: every place in the route, planned minutes, 15 minutes to spare for
 * each later stop). An hour is offered when that drive keeps every arrival window. The owner's yes covers two nearby
 * customers in one hour for ONLINE BOOKING only; the night jobs still never create such a pair (owner 2026-12-24).
 *
 * The rules, the same at the offer and at the hold, the extend and the accept (one function, routeKeepsHour):
 *   - A told window is a promise. A stop that now starts later than the hour its customer was last told is held to the
 *     TOLD window, not to the row's (keepToldWindows).
 *   - Two stops at most share an hour, both ordinary visits of up to 60 minutes and at most 4 miles apart, with at most
 *     2 shared hours in a row: the night tools' own rule (shared-arrival-windows.js), so they never read the pair as a
 *     double booking. While GATE_SHARED_ARRIVAL_WINDOWS is not live they would, so then no hour is shared.
 *   - No schedule block on the hour, and a hired technician is back by the packing cutoff.
 *   - The page's own rules still run with only the technician's own booked stops left out: other customers' live holds,
 *     unassigned visits, other technicians (while the check is technician-blind), interviews, capability, shift.
 * The saved visit stays a 60-minute row on a whole hour: capacity mode went off on 2026-10-05 because it saved the
 * planned 30 minutes as the visit's length (PR 7190). Planned minutes are used for the drive only.
 *
 * An hour only the route allows must itself add less than HIDE_EXTRA_DRIVE_MIN of drive. The list also drops an hour that adds HIDE_EXTRA_DRIVE_MIN more drive minutes than the best hour of the SAME day. A
 * day never leaves the list: its best hour always stays.
 *
 * Hour mode only (capacity mode has its own route offers). Costs $0: the free drive clock, no Google, no AI.
 */
const logger = require('../logger');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, etParts, addETDays } = require('../../utils/datetime-et');

const HIDE_EXTRA_DRIVE_MIN = 20;
const TOLD_WINDOW_MIN = 120;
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
async function withToldWindows(conn, context, now) {
  const ids = context.rows.filter((row) => row.technician_id === context.target.technician_id && row.customer_id != null).map((row) => row.id);
  const facts = await require('../auto-dispatch/told-visits').loadPromiseFacts(conn, ids, now);
  return { ...context, rows: keepToldWindows(context.rows, facts, context.date) };
}

// One technician-day with the new visit as its candidate: the route, its blocks and its limits; null when unreadable.
async function loadRouteDay(conn, { date, techId, role, point, durationMinutes, prospectiveService, estimateId, now, shiftOf, writeProof = false }) {
  const arrivalRoute = require('./arrival-route');
  const load = writeProof ? arrivalRoute.loadSavedRouteContext : arrivalRoute.loadArrivalRouteContext;
  const loaded = await load({
    conn, date, technicianId: techId, now, cacheLocation: true,
    prospective: { lat: point.lat, lng: point.lng, estimated_duration_minutes: durationMinutes, ...(prospectiveService || {}) },
    ...(estimateId ? { excludeEstimateId: estimateId } : {}),
  });
  if (!loaded) return null;
  const { loadDayBlocks } = require('./day-blocks');
  const blocks = await loadDayBlocks(conn, { date, technicianId: techId, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true });
  const context = { ...await withToldWindows(conn, loaded, now), blocks };
  // The booked job interviews every hold refuses (findConflictingVisits includeInterviews).
  const interviews = await require('./occupancy').findInterviewConflicts({ db: conn, date, windowStart: '00:00', windowEnd: '23:59' });
  const shift = shiftOf(techId, date) || null;
  return {
    date, techId, context, shift,
    blocked: [
      ...arrivalRoute.blockedIntervalsFor(blocks, techId),
      ...interviews.map((row) => ({ startMin: minutesOf(row.window_start), endMin: minutesOf(row.window_end) })),
    ],
    returnByMin: require('./shared-arrival-windows').packingPolicyForTech({ role, shift }).returnByMin,
    own: context.rows.filter((row) => row.technician_id === techId && row.reservation_expires_at == null && row.window_start),
  };
}

// The night tools' pair rule for the hour, with the new visit in it (shared-arrival-windows.js).
function hourMayBeShared(day, candidate) {
  const shared = require('./shared-arrival-windows');
  const rows = [...day.own, candidate].sort((a, b) => minutesOf(a.window_start) - minutesOf(b.window_start));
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
    windowStart: candidate.window_start, windowEnd: candidate.window_end, durationMinutes,
    ...(day.returnByMin != null ? { returnByMin: day.returnByMin } : {}),
    ...(day.shift ? { shiftEndMin: day.shift.endMin } : {}),
  });
  return fit.feasible === true ? fit : null;
}

/**
 * The hold's side (slot-reservation.js reserveSlot, extendReservation, commitReservation), under the caller's locks: the
 * technician's own booked stops the clock-only probes may leave out, because the route was just driven with the new
 * visit in it. Not proven, gate off, or any error: no ids, so those probes decide as they always did. Never throws.
 * @returns {Promise<{ ids: string[], fit: object|null, toldLater: boolean }>}
 */
async function proveRouteHour(conn, { date, windowStart, techId, durationMinutes, point, prospectiveService, estimateId, now = new Date() }) {
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  const startMin = minutesOf(windowStart);
  if (!techId || !lat || !lng || startMin == null || !(durationMinutes > 0) || !bookingRouteOffersOn()) return NOTHING;
  try {
    return await require('./savepoint-read').savepointRead(conn, async (dbh) => {
      const tech = await dbh('technicians').where({ id: techId }).first('role');
      const shiftOf = await require('../technician-eligibility').loadTechShifts(dbh, { technicianIds: [techId], now });
      const day = await loadRouteDay(dbh, {
        date, techId, role: tech?.role || null, point: { lat, lng }, durationMinutes, prospectiveService, estimateId, now, shiftOf, writeProof: true,
      });
      const fit = day && routeKeepsHour(day, startMin, durationMinutes);
      if (!fit) return NOTHING;
      return { ids: day.own.map((row) => row.id), fit, toldLater: day.own.some((row) => row.arrivalRange) };
    });
  } catch (err) {
    logger.warn(`[booking-route-offers] hour not proven, the clock rules decide: ${err.message}`);
    return NOTHING;
  }
}

/**
 * After the accept numbered the visit (placeAcceptedVisit): on a day where a stop is held to an earlier told window, the
 * proven order is saved, because the ordinary numbering reads each row's own window. Any other day: nothing to do.
 */
async function keepProvenOrder(conn, proof, serviceId) {
  if (proof.toldLater) await require('./arrival-route').writeRouteOrder(conn, proof.fit, serviceId);
}

const slotKey = (slot, onePerHour) => `${slot.date}|${String(slot.windowStart).slice(0, 5)}|${onePerHour ? '' : slot.techId}`;

// The request's technician-days worth a route, earliest first: those the free list uses, and those with a booked stop.
async function techDaysFor(conn, { pool, dateFrom, dateTo, capabilityRows }) {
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
    .filter(({ date, techId }) => isOpen(date, techId));
}

// One technician-day read: the added drive of its listed hours, and the hours the route allows that the list lacks.
function readTechDay(day, { pool, listed, admit, durationMinutes, onePerHour, techName, nearMinutes }) {
  const drive = new Map();
  for (const slot of pool) {
    if (slot.date !== day.date || String(slot.techId) !== String(day.techId)) continue;
    const fit = routeKeepsHour(day, minutesOf(slot.windowStart), durationMinutes);
    if (fit) drive.set(slot, fit.detourMinutes);
  }
  if (!day.own.length) return { drive, extra: [] };
  const extra = [];
  for (let startMin = 8 * 60; startMin + durationMinutes <= 20 * 60; startMin += 60) {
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

// The route of each technician-day, LOADERS at a time, until the deadline. A day that cannot be read is left alone.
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
  const { conn, coords, durationMinutes, prospectiveService, estimateId, onePerHour, pageRules, now = new Date() } = args;
  const techDays = await techDaysFor(conn, { ...args, pool });
  const techs = new Map((await conn('technicians').whereIn('id', [...new Set(techDays.map((d) => d.techId))]).select('id', 'name', 'role')).map((t) => [String(t.id), t]));
  const shiftOf = await require('../technician-eligibility').loadTechShifts(conn, { now });
  const listed = new Set(pool.map((slot) => slotKey(slot, onePerHour)));
  const read = await readTechDays(techDays, deadline, async ({ date, techId }) => {
    const tech = techs.get(String(techId));
    const day = await loadRouteDay(conn, { date, techId, role: tech?.role || null, point: coords, durationMinutes, prospectiveService, estimateId, now, shiftOf });
    if (!day) return { drive: new Map(), extra: [] };
    const found = readTechDay(day, { ...args, pool, listed, techName: tech?.name });
    // The page's own rules, with only this technician's booked stops of the day left out.
    return { drive: found.drive, extra: found.extra.length ? await pageRules(found.extra, day.own.map((row) => row.id)) : [] };
  });
  const drive = new Map(read.flatMap((day) => [...day.drive]));
  const added = oneExtraPerHour(read.flatMap((day) => day.extra), drive, onePerHour);
  const all = [...pool, ...added];
  const hidden = costlyHours(all, drive);
  return { slots: all.filter((slot) => !hidden.has(slot)), added: added.length, hidden: hidden.size, days: read.length, of: techDays.length };
}

/**
 * The page's side: the free list with the hours the route allows, without the hours that add much more drive than the
 * best one of their day. The very same array comes back when the gate is off or nothing changes, and on any error.
 * @param {Array} pool  the final free list ({ date, windowStart, techId, ... })
 * @param {object} args conn, coords, durationMinutes, prospectiveService, estimateId, dateFrom, dateTo, capabilityRows,
 *   onePerHour, nearMinutes, admit (slot -> true when the page could offer it), pageRules (async (slots, ownStopIds) ->
 *   the slots the page's own collision rules allow with those stops left out)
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

module.exports = { HIDE_EXTRA_DRIVE_MIN, bookingRouteOffersOn, keepToldWindows, withToldWindows, costlyHours, proveRouteHour, keepProvenOrder, withRouteOffers };
