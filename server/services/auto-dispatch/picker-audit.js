'use strict';

/**
 * The nightly audit's look at the online date pickers (owner 2026-12-29: the audit "needs to be checking the new integration
 * we put in with the pickers"). For each time a customer picked online in the last day (estimate, booking page, re-service or
 * reschedule):
 *   - the driving it adds, against the best time still open within a week of the day they picked;
 *   - whether moving ONE other visit to another day would have opened a better spot, driving of both visits counted. Only a visit
 *     the multi-day planner may move (multiday-shadow-runner.js: every promise and lock) is considered, on days its plan allows.
 * It looks at tonight's schedule, not at the list the customer saw. Read-only: it changes no visit and no list. The free drive
 * clock only, so $0. A part that fails says so and never costs the email.
 */
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { toDateStr, shiftDateStr } = require('./dates');
const { driveMin, resolveGeo } = require('./geo');
const { CUSTOMER_DAY_END_HOUR } = require('../scheduling/customer-windows');
const { capacityEnabled } = require('../scheduling/policy');
const moveLimits = require('../scheduling/customer-move-limits');
const { visitFacts } = require('../scheduling/picker-route-offers');

const DAY_MS = 24 * 3600 * 1000;
const LOOK_DAYS = 7;
const WORTH_MIN = 10;
const BUDGET_MS = 60 * 1000;
const NEAR_DAYS = 3;
const STOPS_PER_DAY = 4;
const ALL_SLOTS = 1000;
const LIVE = ['pending', 'confirmed'];
const VISIT_COLUMNS = [
  's.id', 's.customer_id', 's.scheduled_date', 's.window_start', 's.technician_id', 's.service_type', 's.estimated_duration_minutes', 's.recurring_pattern', 's.lat', 's.lng',
  's.service_address_line1', 's.service_address_city', 's.service_address_zip',
  'c.first_name', 'c.last_name', 'c.city', 'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
  'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
];
const startOf = (value) => String(value || '').slice(0, 5);
const minutesOf = (visit) => Number(visit.estimated_duration_minutes) || 60;
const idsOf = (visit) => visit.memberIds || [visit.id];

function bookedFrom(row) {
  if (!row.self_booking_id) return 'estimate';
  return row.booked_source === 'reservice_link' ? 're-service' : 'booking page';
}

// Still at the date and start the customer picked; a visit moved since is not their pick.
const stillAt = (row, date, start) => toDateStr(date) === toDateStr(row.scheduled_date) && startOf(start) === startOf(row.window_start);

// Visits booked from a picker, and visits a customer moved with one, that are still where they put them.
async function loadPicks(conn, nowDate) {
  const since = new Date(nowDate.getTime() - DAY_MS);
  const visits = () => conn('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id').whereNull('c.deleted_at')
    .whereIn('s.status', LIVE).whereNotNull('s.window_start').whereNotNull('s.technician_id')
    .where('s.scheduled_date', '>=', etDateString(nowDate));
  const booked = await visits().leftJoin('estimates as e', 'e.id', 's.source_estimate_id')
    .leftJoin('self_booked_appointments as b', 'b.id', 's.self_booking_id')
    .whereNull('s.recurring_parent_id').whereNull('s.reservation_expires_at')
    // A hold the estimate page made carries no source_action; a visit staff or a call booked always does.
    .where((q) => q.where('b.created_at', '>=', since)
      .orWhere((own) => own.where('e.accepted_at', '>=', since).whereNull('s.source_action')
        // An estimate keeps no copy of the picked time, so a logged move is what tells.
        .whereNotExists((log) => log.select(conn.raw('1')).from('reschedule_log as m').whereRaw('m.scheduled_service_id = s.id'))))
    .select(...VISIT_COLUMNS, 's.self_booking_id', 'b.source as booked_source', 'b.date as booked_date', 'b.start_time as booked_start', 'e.id as estimate_id', 'e.estimate_data');
  const moved = await visits().join('reschedule_log as r', 'r.scheduled_service_id', 's.id')
    .where({ 'r.initiated_by': 'customer_self_serve' }).where('r.created_at', '>=', since)
    .select(...VISIT_COLUMNS, 'r.new_date', 'r.new_window');
  const stillThere = moved.filter((r) => stillAt(r, r.new_date, r.new_window));
  const stillBooked = booked.filter((r) => !r.booked_date || stillAt(r, r.booked_date, r.booked_start));
  // One pick per customer and time: services booked together are one stop.
  const picks = new Map();
  for (const pick of [...stillThere.map((r) => ({ ...r, from: 'reschedule' })), ...stillBooked.map((r) => ({ ...r, from: bookedFrom(r) }))]) {
    const key = `${pick.customer_id}|${toDateStr(pick.scheduled_date)}|${startOf(pick.window_start)}`;
    if (!picks.has(key)) picks.set(key, { ...pick, scheduled_date: toDateStr(pick.scheduled_date) });
  }
  return Promise.all([...picks.values()].map((pick) => wholeStop(conn, pick)));
}

// Every service booked for that customer at that time is one stop: they leave the route together, and their work adds up.
async function wholeStop(conn, pick) {
  const services = await conn('scheduled_services')
    .where({ customer_id: pick.customer_id, technician_id: pick.technician_id, scheduled_date: pick.scheduled_date, window_start: pick.window_start })
    .whereIn('status', LIVE).select('id', 'estimated_duration_minutes', 'service_key_snapshot', 'service_type', 'recurring_pattern');
  if (!services.length) return pick;
  return { ...pick, services, memberIds: services.map((row) => row.id), estimated_duration_minutes: services.reduce((sum, row) => sum + minutesOf(row), 0) };
}

// What the make-room step did in the same day: lists checked, lists it found a spot for, checks out of time, visits it moved.
async function loadMakeRoom(conn, nowDate) {
  const since = new Date(nowDate.getTime() - DAY_MS);
  const checks = await conn('booking_make_room_checks').where('created_at', '>=', since)
    .first(conn.raw("count(*)::int AS checked, count(*) FILTER (WHERE fired)::int AS found, count(*) FILTER (WHERE report->>'timedOut' = 'true')::int AS timed_out"));
  const moved = await conn('reschedule_log').where({ initiated_by: 'booking_make_room' }).where('created_at', '>=', since)
    .countDistinct({ n: 'scheduled_service_id' }).first();
  return { checked: checks.checked, found: checks.found, timedOut: checks.timed_out, moved: Number(moved.n) };
}

const laterOf = (a, b) => (a > b ? a : b);
const cheapest = (slots) => slots.reduce((best, slot) => (!best || slot.detour_minutes < best.detour_minutes ? slot : best), null);
const addedAt = (slots, visit) => slots.find((slot) => slot.date === visit.scheduled_date && startOf(slot.start_time) === startOf(visit.window_start));

function inTime(ctx) {
  if (ctx.now() >= ctx.deadline) throw Object.assign(new Error('out of time'), { outOfTime: true });
}

// The open times of one saved visit with its own technician, each with the driving it adds; closed days left out.
async function openTimes(ctx, visit, { dateFrom, dateTo, without = [] }) {
  inTime(ctx);
  const geo = resolveGeo(visit);
  if (!geo) return [];
  const found = await ctx.find({
    lat: geo.lat, lng: geo.lng, dateFrom, dateTo, technicianId: visit.technician_id, durationMinutes: minutesOf(visit),
    arrivalWindow: { serviceId: visit.id }, excludeServiceIds: [...idsOf(visit), ...without], includeWeekends: true, topN: ALL_SLOTS,
    providerTravel: false, slotStepMinutes: 60, everyStepStart: true, dayEndHour: CUSTOMER_DAY_END_HOUR,
  });
  return (found.slots || []).filter((slot) => Number.isFinite(slot.detour_minutes) && !ctx.closed.has(slot.date));
}

// Whether the page a pick came from takes a date: each page's own rule, on tonight's booking settings.
function pageTakes(from, config, nowDate) {
  if (from === 'booking page') {
    const { validateBookingSlotDate } = require('../../routes/booking')._internals;
    return (date) => validateBookingSlotDate(date, config, nowDate) === null;
  }
  if (from === 'estimate') {
    const { MAX_SLOT_HORIZON_DAYS } = require('../estimate-slot-availability');
    const last = shiftDateStr(etDateString(nowDate), MAX_SLOT_HORIZON_DAYS);
    return (date) => date <= last;
  }
  const page = from === 'reschedule' ? require('../../routes/reschedule-public') : require('../../routes/reservice-public');
  const { rangeFrom, rangeTo } = page._internals.bookingRange(config, nowDate);
  return (date) => date >= rangeFrom && date <= rangeTo;
}

// Dates a visit's own plan allows (reschedule-public.js): the mosquito season, and its own round for a lawn visit that moves.
function planTakes(pick) {
  const { rescheduleEligibleDateFor } = require('../../routes/reschedule-public')._internals;
  const rules = (pick.services || [pick]).filter((row) => pick.from === 'reschedule' || row.recurring_pattern === 'seasonal_feb_oct')
    .map((row) => rescheduleEligibleDateFor({ recurring_pattern: row.recurring_pattern, scheduled_date: pick.scheduled_date })).filter(Boolean);
  return (date) => rules.every((takes) => takes(date));
}

const SURFACES = { 'booking page': 'book', estimate: 'estimate', 're-service': 'reservice' };
const PAGE_DAYS = 14;

// What the online pages would list for this stop now: their own builder (hours, time between stops, unassigned visits, the
// route check), with nothing bought, no signed offer and no other visit moved. From today, as a page's list starts.
// Times a page lists only under its late-arrival allowance are left out: that allowance is for builds a customer can book from.
async function pageDays(ctx, pick, { dateTo, without = [] }) {
  inTime(ctx);
  const geo = resolveGeo(pick);
  const booking = require('../../routes/booking')._internals;
  const [service, more] = pick.services || [pick];
  const { days } = await (ctx.build || booking.buildBookingAvailability)({
    lat: geo.lat, lng: geo.lng, duration: minutesOf(pick), config: ctx.config, today: ctx.nowDate,
    rangeFrom: ctx.today, rangeTo: laterOf(dateTo, shiftDateStr(ctx.today, PAGE_DAYS)),
    technicianId: pick.technician_id, excludeServiceIds: [...idsOf(pick), ...without],
    // Several services at once: the whole time counts, never one service's shorter usual time.
    ...(more ? {} : { serviceKey: booking.normalizeBookingServiceKey(service.service_type), serviceIdentity: { catalogServiceKey: service.service_key_snapshot || null, serviceType: service.service_type || null } }),
    surface: SURFACES[pick.from], expandOpenDays: true, selfServeNotice: true, capacityPlacement: booking.bookInsertionOffersLive(),
    paidLookups: false, allowMakeRoom: false, mintSignedOffers: false,
    // The re-service page's route test (GATE_PICKER_ROUTE_OFFERS), as that page asks for it.
    ...(pick.from === 're-service' ? { routeOffers: { mode: 'list', visit: visitFacts({ service_type: service.service_type, is_callback: true }) } } : {}),
  });
  return days;
}

// The reschedule page's list for a moved visit, built by the page itself: its whole range, then its late-move and drive limits.
async function reschedulePageDays(ctx, pick, without = []) {
  inTime(ctx);
  const page = require('../../routes/reschedule-public')._internals;
  const range = page.bookingRange(ctx.config, ctx.nowDate);
  const geo = resolveGeo(pick);
  // The pin is known, so the page never looks the address up; services moved together are one stop.
  const visit = { ...await page.loadById(pick.id, ctx.conn), latitude: geo.lat, longitude: geo.lng, estimated_duration_minutes: minutesOf(pick) };
  const limit = await moveLimits.loadMoveLimit(visit, { database: ctx.conn, now: ctx.nowDate });
  const list = await (ctx.build || page.buildAvailabilityForService)(visit, {
    ...range, config: ctx.config, offer: !limit?.lastDate, allowMakeRoom: false, routeOffers: 'list', review: { today: ctx.nowDate, excludeServiceIds: [...idsOf(pick), ...without], paidLookups: false },
  });
  // A pick is a visit still to come, so never one the page treats as missed.
  return page.applyDriveLimit(visit, { missed: false }, page.applyMoveLimit(limit, list, list, range)).availability.days;
}

// An estimate's first allowed visit date (a new home's move-in, or a plan offer's own start), or null.
async function firstDateOf(pick) {
  if (pick.from !== 'estimate' || !pick.estimate_id) return null;
  return toDateStr(await require('../estimate-slot-availability').estimateMoveInDate({ id: pick.estimate_id, estimate_data: pick.estimate_data })) || null;
}

// The times a customer could still take that add no more than `most` minutes: from tomorrow, on dates their page and their
// plan allow, and listed by the online pages; staff have more.
async function offered(ctx, times, pick, range, most) {
  const inPlan = planTakes(pick);
  const first = laterOf(await firstDateOf(pick) || '', shiftDateStr(ctx.today, 1));
  const taken = times.filter((slot) => slot.date >= first && slot.detour_minutes <= most && ctx.takes(pick.from)(slot.date) && inPlan(slot.date));
  if (!taken.length) return taken;
  const days = pick.from === 'reschedule' ? await reschedulePageDays(ctx, pick, range.without) : await pageDays(ctx, pick, range);
  const listed = new Set(days.flatMap((day) => day.slots.map((slot) => `${day.date}|${startOf(slot.start_time)}`)));
  return taken.filter((slot) => listed.has(`${slot.date}|${startOf(slot.start_time)}`));
}

function allowedDay(stop, day) {
  if (!day || day.isBlackout || day.weekday === 0) return false;
  if (stop.skipWeekends && day.weekday === 6) return false;
  if (stop.blockedWeekdays.includes(day.weekday)) return false;
  if (stop.allowedWeekdays && !stop.allowedWeekdays.includes(day.weekday)) return false;
  return !(stop.blackoutStart && stop.blackoutEnd && day.date >= toDateStr(stop.blackoutStart) && day.date <= toDateStr(stop.blackoutEnd));
}

// How far a stop is from its nearest neighbour of the day: the visit that fits its day worst is the likeliest to gain by leaving.
const lonely = (stop, day) => Math.min(...day.filter((other) => other !== stop).map((other) => driveMin(stop, other)));

/**
 * Single visits the planner may move: the NEAR_DAYS days whose stops are nearest to the picked home, and on each of them the
 * STOPS_PER_DAY visits that fit their own day worst.
 */
function movableStops(ctx, pick, { dateFrom, dateTo }) {
  const geo = resolveGeo(pick);
  const own = new Set(idsOf(pick).map(String));
  const days = new Map();
  for (const stop of ctx.stops) {
    if (own.has(stop.id) || stop.technicianId !== String(pick.technician_id) || stop.lat == null) continue;
    if (stop.serviceDate <= ctx.today || stop.serviceDate < dateFrom || stop.serviceDate > dateTo || ctx.closed.has(stop.serviceDate)) continue;
    days.set(stop.serviceDate, [...(days.get(stop.serviceDate) || []), stop]);
  }
  const nearest = (day) => Math.min(...day.map((stop) => driveMin(geo, stop)));
  return [...days.values()].sort((a, b) => nearest(a) - nearest(b)).slice(0, NEAR_DAYS).flatMap((day) => day
    .filter((stop) => !stop.locked && stop.minDate < stop.maxDate && !day.some((other) => other !== stop && stop.coVisitKey && other.coVisitKey === stop.coVisitKey))
    .sort((a, b) => lonely(b, day) - lonely(a, day)).slice(0, STOPS_PER_DAY));
}

/**
 * One visit moved to another day, with the pick in the spot that opens: minutes saved for both visits together, against the
 * schedule as it is. The moved visit is measured without the pick and the pick without the moved visit, so no leg counts twice.
 */
async function savingOf(ctx, pick, stop, picked) {
  const row = ctx.rowById.get(stop.id);
  const other = { ...row, scheduled_date: stop.serviceDate };
  const day = { dateFrom: stop.serviceDate, dateTo: stop.serviceDate, without: [stop.id] };
  const spot = cheapest(await offered(ctx, await openTimes(ctx, pick, day), pick, day, picked.detour_minutes - WORTH_MIN));
  if (!spot) return null;
  const from = laterOf(stop.minDate, shiftDateStr(ctx.today, 1));
  const times = await openTimes(ctx, other, { dateFrom: stop.serviceDate < from ? stop.serviceDate : from, dateTo: laterOf(stop.maxDate, stop.serviceDate), without: idsOf(pick) });
  const now = addedAt(times, other);
  const next = cheapest(times.filter((slot) => slot.date !== stop.serviceDate && slot.date >= from && slot.date <= stop.maxDate
    && allowedDay(stop, ctx.dayOf.get(`${slot.date}|${stop.technicianId}`))));
  if (!now || !next) return null;
  return { other, spot, next, savingMin: picked.detour_minutes + now.detour_minutes - spot.detour_minutes - next.detour_minutes };
}

async function checkPick(ctx, pick) {
  const range = { dateFrom: laterOf(shiftDateStr(pick.scheduled_date, -LOOK_DAYS), ctx.today), dateTo: shiftDateStr(pick.scheduled_date, LOOK_DAYS) };
  const result = { pick, picked: null, compared: false, best: null, move: null, tried: 0, cut: false };
  try {
    const times = await openTimes(ctx, pick, range);
    result.picked = addedAt(times, pick) || null;
    if (!result.picked) return result;
    const best = cheapest([result.picked, ...await offered(ctx, times, pick, range, result.picked.detour_minutes)]);
    result.compared = true;
    const freeSaving = result.picked.detour_minutes - best.detour_minutes;
    if (freeSaving >= WORTH_MIN) result.best = best;
    for (const stop of movableStops(ctx, pick, range)) {
      const move = await savingOf(ctx, pick, stop, result.picked);
      result.tried += 1;
      // Another customer's visit is only worth moving when it beats the best time that is open anyway.
      if (move && move.savingMin >= Math.max(freeSaving, 0) + WORTH_MIN && move.savingMin > (result.move?.savingMin ?? 0)) result.move = move;
    }
  } catch (err) {
    if (!err.outOfTime) logger.warn(`[picker-audit] one pick was not measured (${err.code || err.name || 'error'})`);
    result.cut = true;
  }
  return result;
}

// The closed days, and the planner's view of which visits may move (none when it could not read every promise).
async function loadContext(conn, nowDate, picks, { find, build, loadSnapshot, loadClosed, budgetMs, now }) {
  const today = etDateString(nowDate);
  const deadline = now() + budgetMs;
  const lastDay = shiftDateStr(picks.map((p) => p.scheduled_date).sort().at(-1), LOOK_DAYS);
  const closed = await (loadClosed || require('../scheduling/blackout-dates').getBlackoutDates)(today, lastDay, conn, { strict: true });
  const snapshot = await (loadSnapshot || require('./multiday-shadow-runner').loadShadowSnapshot)(conn, nowDate).catch(() => null);
  // In capacity mode the route check keeps every saved visit, so a day without one of them cannot be tested.
  const movesChecked = Boolean(snapshot && !snapshot.degraded) && !capacityEnabled();
  const config = (await conn('booking_config').first()) || {};
  const pages = new Map([...new Set(picks.map((p) => p.from))].map((from) => [from, pageTakes(from, config, nowDate)]));
  const { stops, days, rawRows } = movesChecked ? snapshot : { stops: [], days: [], rawRows: [] };
  return {
    conn, nowDate, config, build, today, closed, now, deadline, stops, movesChecked, takes: (from) => pages.get(from), find: find || require('../scheduling/find-time').findAvailableSlots,
    dayOf: new Map(days.map((d) => [`${d.date}|${d.technicianId}`, d])), rowById: new Map(rawRows.map((r) => [String(r.id), r])),
  };
}

/** Tonight's check: { picks: [{ pick, picked, compared, best, move, tried, cut }], makeRoom, movesChecked } or { failed: true }. Never throws. */
async function runPickerCheck(conn, nowDate, { find, build, loadSnapshot, loadClosed, budgetMs = BUDGET_MS, now = Date.now } = {}) {
  try {
    const picks = await loadPicks(conn, nowDate);
    const makeRoom = await loadMakeRoom(conn, nowDate).catch(() => null);
    if (!picks.length) return { picks: [], makeRoom, movesChecked: true };
    const ctx = await loadContext(conn, nowDate, picks, { find, build, loadSnapshot, loadClosed, budgetMs, now });
    const results = [];
    for (const pick of picks) results.push(await checkPick(ctx, pick));
    await nameMovedVisits(conn, results);
    return { picks: results, makeRoom, movesChecked: ctx.movesChecked };
  } catch (err) {
    logger.warn(`[picker-audit] check failed (${err.code || err.name || 'error'})`);
    return { failed: true };
  }
}

// The planner's rows carry no customer name; the email needs one for each visit it says is worth moving.
async function nameMovedVisits(conn, results) {
  const moves = results.map((r) => r.move).filter(Boolean);
  if (!moves.length) return;
  const people = await conn('customers').whereIn('id', moves.map((m) => m.other.customer_id)).select('id', 'first_name', 'last_name', 'city');
  const byId = new Map(people.map(({ id, ...name }) => [String(id), name]));
  for (const move of moves) Object.assign(move.other, byId.get(String(move.other.customer_id)));
}

const HEAD = 'Online date picks (last 24 hours)';
const minutes = (n) => `${Math.round(n)} min`;
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

function pickLines(result, { label, day, time }) {
  const { pick, picked, best, move } = result;
  const spot = (slot) => `${day(slot.date)} ${time(slot.start_time)}`;
  const lines = [];
  const chose = `${label(pick)}, ${pick.from}: picked ${day(pick.scheduled_date)} ${time(pick.window_start)}, which adds ${picked ? minutes(picked.detour_minutes) : '?'} of driving.`;
  if (best) lines.push(`${chose} Best time still open: ${spot(best)}, adds ${minutes(best.detour_minutes)}.`);
  if (move) {
    lines.push(`${best ? '' : `${chose} `}Moving ${label(move.other)} from ${day(move.other.scheduled_date)} to ${spot(move.next)} would open ${spot(move.spot)} for ${label(pick)} and save ${minutes(move.savingMin)} in total. Nothing was moved.`);
  }
  return lines;
}

function makeRoomLine(makeRoom) {
  if (!makeRoom) return 'Making room for online bookings: the record could not be read.';
  if (!makeRoom.checked && !makeRoom.moved) return '';
  return `Making room for online bookings: ${plural(makeRoom.checked, 'estimate list')} checked, a spot found on ${makeRoom.found}, out of time on ${makeRoom.timedOut}; ${plural(makeRoom.moved, 'visit')} moved later the same day.`;
}

/** The email's lines, or [] when the check did not run. `words` are the email's own label, day and time formats. */
function formatPickerLines(check, words) {
  if (!check) return [];
  if (check.failed) return [`${HEAD}: the check did not finish tonight.`];
  const { picks } = check;
  if (!picks.length) return [`${HEAD}: none.`, makeRoomLine(check.makeRoom)].filter(Boolean);
  const count = (test) => picks.filter(test).length;
  const unmeasured = count((r) => !r.picked);
  const uncompared = count((r) => r.picked && !r.compared);
  const parts = [
    `${count((r) => r.compared && !r.best)} took a time within ${WORTH_MIN} min of the best one open`,
    `${count((r) => r.best)} could have saved ${WORTH_MIN} min or more at another open time`,
    uncompared && `${uncompared} could not be compared with the other open times`,
    unmeasured && `${unmeasured} could not be measured`,
  ].filter(Boolean);
  const tried = picks.reduce((sum, r) => sum + r.tried, 0);
  const partial = !check.movesChecked || count((r) => r.cut && r.picked) > 0;
  return [
    `${HEAD}: ${picks.length}. ${parts.join('; ')}.`,
    ...picks.flatMap((r) => pickLines(r, words)),
    tried > 0 && `Tried moving another visit ${plural(tried, 'time')}; it would have opened a better spot for ${count((r) => r.move)} of the picks.`,
    partial && 'The check for other visits worth moving was not completed tonight.',
    makeRoomLine(check.makeRoom),
  ].filter(Boolean);
}

/** One log line, counts only. */
function logPickerCheck(check, todayEt) {
  if (!check) return;
  const { picks = [], makeRoom = null, failed = false, movesChecked = false } = check;
  const totals = {
    failed, picks: picks.length, measured: picks.filter((r) => r.picked).length, compared: picks.filter((r) => r.compared).length, better_open: picks.filter((r) => r.best).length,
    better_with_move: picks.filter((r) => r.move).length, moves_tried: picks.reduce((sum, r) => sum + r.tried, 0), cut: picks.filter((r) => r.cut).length, moves_checked: movesChecked, make_room: makeRoom,
  };
  logger.info(`[auto-dispatch-audit] picks ${todayEt}: ${JSON.stringify(totals)}`);
}

module.exports = { runPickerCheck, formatPickerLines, logPickerCheck };
