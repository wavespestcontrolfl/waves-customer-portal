'use strict';

/**
 * A customer moves their linked jobs (owner 2026-12-30: the reschedule page and the phone agent name both jobs and ask "Both" or
 * "Only this one". "Never assume."). GATE_LINKED_VISITS_TOGETHER.
 *
 * linked-visits-move.js moves them: all or none, one text. Here are the customer's rules, for EVERY job that moves: what the
 * reschedule page checks for one visit (its verdict, notice, move limits and open hours), read again once the jobs are locked.
 *  - These visits only: a plan's later visits stay.
 *  - A reschedule link never expires, so it may be in the hands of a tenant who left. The page names and moves the others only for
 *    a link that carries the signed `?day=` key of the account holder's own day reminder (appointment-link.js), while the
 *    account's links still reach the holder alone. Any other link: the page is about its one visit.
 *  - A booking the office has not reviewed yet is never named, and the visit then goes alone.
 *  - No ids leave: the customer's side gets service names, start times and a hash of the list it was shown.
 */
const { createHash } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { etDateString, formatETDate, parseETDateTime } = require('../utils/datetime-et');
const { dayListKeyValid } = require('./appointment-link');
const { dayMayBeListed, live: dayLinksLive, toldToCustomer } = require('./day-visits');
const { carryOut, clock, landingsFor, linkedRows, minutes, movableJobs, stampOf } = require('./linked-visits-move');

const same = (a, b) => String(a) === String(b);
// Whose jobs these are is the link's or the call's to prove: no technician's scope applies.
const ARRIVAL_WINDOW_MIN = 120;
const NO_STAFF = Object.freeze({ techRole: 'admin', technicianId: null });
const page = () => require('../routes/reschedule-public')._internals;
const refusal = (code, message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true, code });
const listChanged = () => refusal('SCOPE_CHANGED', 'These jobs just changed. Please reload this page and pick a time again.');
const noFit = (count) => refusal('LINKED_NO_FIT', `That time doesn't fit ${count > 2 ? 'all of these' : 'both'} jobs, so nothing moved. Pick another time, or move only one.`);
const sealed = (jobs) => createHash('sha256').update(stampOf(jobs)).digest('hex');
const shown = (jobs, id) => [...jobs].sort((a, b) => clock(a.window_start).localeCompare(clock(b.window_start)))
  .map((job) => ({ service: job.service_type || 'service', start: clock(job.window_start), opened: same(job.id, id) }));

// In place of a link's key: the phone agent has verified the caller as the account holder.
const VERIFIED_CALLER = Symbol('verified caller');

// Is this key the one of this visit, customer and day, and is that day not over (day-visits.js listedDay)? Reads nothing.
const proven = (svc, key, day = dateOnlyString(svc.scheduled_date)) => key === VERIFIED_CALLER || (dayLinksLive() && day >= etDateString() && dayListKeyValid(svc, day, key));

// May whoever holds this link see and move these jobs? `key`: signed for `day`, the day the visit was on. Every job is that customer's
// and stands on `on`: `svc` was read before them. Read each time.
async function mayHandle(conn, svc, jobs, { key, day = dateOnlyString(svc.scheduled_date), on = day }) {
  if (!proven(svc, key, day)) return false;
  if (!jobs.every((job) => toldToCustomer(job) && same(job.customer_id, svc.customer_id) && dateOnlyString(job.scheduled_date) === on)) return false;
  return key === VERIFIED_CALLER || dayMayBeListed(await conn('customers').where({ id: svc.customer_id }).first(), jobs);
}

// Can the customer move every one of these today? One that cannot keeps them all from moving together.
async function allMovable(svc, jobs) {
  const moveLimits = require('./scheduling/customer-move-limits');
  const ids = jobs.map((job) => job.id);
  const visits = [svc, ...await page().loadByIds(ids.filter((id) => !same(id, svc.id)))];
  const historyOf = await moveLimits.moveHistories(ids, db);
  const hasCompleted = moveLimits.completedVisitOf(svc.customer_id, db);
  for (const visit of visits) {
    const verdict = await page().pageEligibility(visit);
    if (!verdict.ok || verdict.missed) return false;
    const read = { database: db, history: historyOf(visit.id), hasCompleted };
    if ((await moveLimits.loadMoveLimit(visit, read))?.firstVisitBlocked || await moveLimits.dayCapReached(visit, read)) return false;
  }
  return visits.length === jobs.length;
}

/**
 * The jobs that are one visit with this one: { stamp, together, otherOnPlan, jobs: [{ service, start, opened }] }, or null when it goes alone or
 * the link does not prove who holds it. `together` false: named, but the others stay. List, proof and stamp are of one read.
 */
async function customerOffer(svc, key) {
  if (!linkedVisitsTogetherLive() || !svc.window_start || !proven(svc, key)) return null;
  const seen = await linkedRows(db, svc.id);
  if (!seen.rows.length || !await mayHandle(db, svc, seen.rows, { key })) return null;
  const jobs = await movableJobs(db, NO_STAFF, svc.id, seen);
  // Customers pick whole hours, so the others must be whole hours away.
  const wholeHours = jobs.length > 0 && jobs.every((job) => (minutes(job.window_start) - minutes(svc.window_start)) % 60 === 0);
  const together = wholeHours && await allMovable(svc, jobs);
  const otherOnPlan = jobs.some((job) => job.is_recurring === true && !same(job.id, svc.id));
  return { stamp: together ? sealed(jobs) : null, together, otherOnPlan: together && otherOnPlan, jobs: shown(seen.rows, svc.id) };
}

/** For the page's load: { linkedJobs }, or {} when it goes alone. A list that cannot be read never takes the page down. */
async function pageOffer(svc, key) {
  try {
    const linkedJobs = await customerOffer(svc, key);
    return linkedJobs ? { linkedJobs } : {};
  } catch (err) {
    logger.error(`[linked-visits-customer] linked jobs unreadable for ${svc.id}: ${err.message}`);
    return {};
  }
}

// The road between two of these jobs: none at one home. Else the gap every other pair of stops gets (travel-gap.js), or while that is
// off the drive alone, and the usual buffer when a home is not on the map.
function driveBetween(a, b) {
  if (!a || (a.job.property_id && same(a.job.property_id, b.job.property_id))) return 0;
  const gap = require('./scheduling/travel-gap');
  return Math.ceil(gap.travelGapEnabled() ? gap.requiredGapMinutes(a.at, b.at) : require('./auto-dispatch/geo').driveMin(a.at, b.at)) || gap.travelBufferMinutes();
}

// The landings of each technician, and one technician's as one longer visit, done one after another: `stops` in order, each with the
// minutes the technician is there (`from`, `to`), `room` from the first arrival until all are done, and `onTime` whether each
// starts inside its own two-hour window.
const routesOf = (landings, techOf) => [...new Set(landings.map((one) => techOf(one) || null))].map((tech) => landings.filter((one) => (techOf(one) || null) === tech));
function blockOf(route) {
  const stops = [];
  for (const one of [...route].sort((a, b) => minutes(a.window.start) - minutes(b.window.start))) {
    const start = minutes(one.window.start);
    const before = stops.at(-1);
    const from = Math.max(before ? before.to + driveBetween(before, one) : start, start);
    stops.push({ ...one, from, to: from + Math.max(Number(one.job.estimated_duration_minutes) || 0, minutes(one.window.end) - start) });
  }
  return { stops, room: stops.at(-1).to - stops[0].from, onTime: stops.every((one) => one.from <= minutes(one.window.start) + ARRIVAL_WINDOW_MIN) };
}

// The block's first hour on the page's own open-hours list, every moving job left out of it. That list names only the hours beside the
// day's other stops, so the later jobs are not looked up on it: they are inside the block. No hour that leans on another stop
// moving over, or that was proven for one visit alone.
async function openHour(svc, { window, room, ids, date, config }) {
  const list = await page().buildAvailabilityForService(
    { ...svc, estimated_duration_minutes: room },
    { rangeFrom: date, rangeTo: date, config, allowMakeRoom: false, review: { excludeServiceIds: ids, capacityPlacement: false } },
  );
  return list?.days?.find((day) => day.date === date)?.slots?.find((slot) => slot.start_time === window.start && slot.make_room !== true);
}

const hhmm = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;

// The mover checks each job's own length against everybody else's visits; the whole block is checked here, with the days locked.
async function assertRoomForAll(trx, plans, locked, date) {
  // A length changed meanwhile: the day's open hours were read for the old one.
  const lengthOf = (job) => Number(job.estimated_duration_minutes) || 0;
  if (plans.some(({ job }) => lengthOf(locked.find((now) => same(now.id, job.id))) !== lengthOf(job))) throw listChanged();
  const excludeServiceIds = plans.map(({ job }) => job.id);
  // All of it, and the last job's own stretch from its own home, where the technician drives on from.
  const stretches = routesOf(plans, (one) => one.techId).map((route) => blockOf(route).stops).flatMap((stops) => [{ ...stops[0], to: stops.at(-1).to }, stops.at(-1)]);
  for (const { job, techId, at, from, to } of stretches) {
    const { rows } = await require('./rebooker').probeMoveConflicts({
      conn: trx, excludeServiceIds, options: { placeInRoute: page().bookingPlacesInRoute() }, travel: at,
      target: { id: job.id, date, windowStart: hhmm(from), windowEnd: hhmm(to), technicianId: techId, allowArrivalGrace: true },
    });
    if (rows.length) throw noFit(plans.length);
  }
}

// The page's rules again on the locked job.
function lockedRules(svc, { date, window }) {
  return async ({ trx }) => {
    const now = await page().loadById(svc.id, trx);
    const verdict = now ? await page().pageEligibility(now, new Date(), trx) : { ok: false };
    if (!verdict.ok || verdict.missed || page().cadenceChangedSince(svc, now)) throw listChanged();
    if (await require('./scheduling/customer-move-limits').dayCapReached(now, { database: trx })) throw listChanged();
    if (require('./scheduling/self-serve-notice').violatesSelfServeNotice({ date, startTime: window.start })) throw noFit();
  };
}

// The customer's own rules for one job on that day.
async function assertMayMove({ svc }, { range, config, date }) {
  const verdict = svc ? await page().pageEligibility(svc) : { ok: false };
  if (!verdict.ok || verdict.missed) throw listChanged();
  await page().assertMoveLimitAllows(svc, verdict, range, config, date);
  const inSeason = page().rescheduleEligibleDateFor(svc);
  if (inSeason && !inSeason(date)) throw noFit();
}

// What the open-hours list asks of an hour, for every job: that list is read only for the first. The customer hours for the hour it is
// given; its service's own start rule, and the hours the office keeps free of outdoor work for rain, for when the technician gets to it.
async function assertOwnHours(stops, techId, date) {
  const { normalizeBookingServiceKey, slotBlockedByServicePolicy } = require('../routes/booking')._internals;
  const rain = require('./scheduling/rain-outdoor-hold');
  const holds = await rain.loadActiveOutdoorHolds();
  for (const { svc, window, from, to } of stops) {
    if (!require('./scheduling/customer-windows').customerWindowAdmits({ startMin: minutes(window.start), endMin: minutes(window.end) })) throw noFit();
    const service = { serviceKey: normalizeBookingServiceKey(svc.service_type), serviceLabels: [svc.service_type].filter(Boolean) };
    // Its notice to prepare counts from the hour the customer is told.
    if ([window.start, hhmm(from)].some((startTime) => slotBlockedByServicePolicy({ ...service, date, startTime, now: new Date() }))) throw noFit();
    const slot = { date, start_time: hhmm(from), end_time: hhmm(to), technician_id: techId };
    if (!(await rain.filterOutdoorHeldSlots([slot], { holds, serviceType: svc.service_type, serviceKey: svc.service_key_snapshot })).length) throw noFit();
  }
}

// Who does each job: its own technician keeps it, with room for all of theirs. Map<job id, technician id>.
async function techniciansFor(landings, { ids, date, config }) {
  const found = new Map();
  for (const route of routesOf(landings, (one) => one.job.technician_id)) {
    const { stops, room, onTime } = blockOf(route);
    const [first] = stops;
    const slot = onTime && await openHour(first.svc, { window: first.window, room, ids, date, config });
    const techId = slot?.technician_id;
    const keeps = !first.job.technician_id || same(techId, first.job.technician_id);
    if (!slot || !keeps || [...found.values()].includes(techId)) throw noFit(landings.length);
    await assertOwnHours(stops, techId, date);
    for (const { job } of route) found.set(job.id, techId);
  }
  return found;
}

async function customerPlans(jobs, id, { date, start }) {
  const config = await require('../routes/booking')._internals.loadBookingConfig();
  const range = page().bookingRange(config);
  if (date < range.rangeFrom || date > range.rangeTo) throw noFit(jobs.length);
  const ids = jobs.map((job) => job.id);
  const visits = await page().loadByIds(ids);
  const landings = landingsFor(jobs, id, date, { start }).map((landing) => {
    const svc = visits.find((visit) => same(visit.id, landing.job.id));
    return { ...landing, svc, at: { lat: svc?.latitude ?? null, lng: svc?.longitude ?? null } };
  });
  // A plan's day change rounds to the hour: never another time than the one picked.
  if (landings.find(({ job }) => same(job.id, id)).window.start !== start) throw noFit(jobs.length);
  for (const landing of landings) await assertMayMove(landing, { range, config, date });
  const technicians = await techniciansFor(landings, { ids, date, config });
  const plans = [];
  for (const { job, window, svc, at } of landings) {
    const techId = technicians.get(job.id);
    const qualityDates = new Set();
    plans.push({
      job, window, at, techId,
      // The text names the hour: the customer picked it.
      plan: { qualityDates, customerAskedTime: true },
      options: {
        technicianId: techId, seriesPolicy: 'single', travelGap: true, qualityDates, placeInRoute: page().bookingPlacesInRoute(),
        expect: { scheduled_date: svc.scheduled_date, window_start: svc.window_start, customer_id: svc.customer_id },
        moveGuard: lockedRules(svc, { date, window }), ...(await page().dayPromiseMoveIntent(svc)),
      },
    });
  }
  return plans;
}

// The same request again after its answer was lost: this visit's last move was the customer's own, with others, to this time, and none
// of them moved since. The jobs are the ones that move took, not who is linked where they landed.
async function doneBefore(id, date, start) {
  const moves = () => db('reschedule_log');
  const last = moves().where({ scheduled_service_id: id }).orderBy('created_at', 'desc').limit(1);
  const together = await moves().where({ initiated_by: 'customer_self_serve', new_date: date }).where('created_at', last.select('created_at')).where('customer_id', last.clone().clearSelect().select('customer_id'))
    .select('scheduled_service_id as id', 'original_date', 'new_window');
  const ids = together.map((move) => move.id);
  if (ids.length < 2) return null;
  const jobs = await require('./visit-hold').excludeHeld(db('scheduled_services').whereIn('id', ids).whereIn('status', ['pending', 'confirmed']));
  const opened = jobs.find((job) => same(job.id, id));
  const landed = (job) => dateOnlyString(job.scheduled_date) === date && clock(job.window_start) === clock(together.find((move) => same(move.id, job.id)).new_window);
  if (jobs.length !== ids.length || clock(opened?.window_start) !== start || !jobs.every(landed)) return null;
  if (await moves().whereIn('scheduled_service_id', ids).where('created_at', '>', last.clone().clearSelect().select('created_at')).first('id')) return null;
  return { from: dateOnlyString(together.find((move) => same(move.id, id))?.original_date), jobs, answer: { jobs: shown(jobs, id), ids, window: { start, end: clock(opened.window_end) }, texted: false } };
}

// What the single move does after its save, for each job, and one line for the office about them all. Nothing here can undo the move.
async function afterMove(svc, plans, { date, moved }) {
  const quietly = (what, run) => Promise.resolve().then(run).catch((err) => logger.error(`[linked-visits-customer] ${what} failed for ${svc.id}: ${err.message}`));
  for (const { job, window, techId } of plans) {
    if (job.self_booking_id) {
      // Moved again since: that move writes its own.
      const stillThere = db('scheduled_services').where({ id: job.id, scheduled_date: date, window_start: window.start }).select('id');
      await quietly('booking copy', () => db('self_booked_appointments').where({ id: job.self_booking_id }).whereExists(stillThere)
        .update({ date, start_time: window.start, end_time: window.end, technician_id: techId || null, updated_at: db.fn.now() }));
    }
    await quietly('link promise', () => require('./reschedule-link-promises').resolveUsedLink(db, job.id));
  }
  const name = [svc.cust_first_name, svc.cust_last_name].filter(Boolean).join(' ') || 'Customer';
  const services = plans.map(({ job }) => job.service_type || 'a visit').join(' and ');
  const to = formatETDate(parseETDateTime(`${date}T12:00`));
  await quietly('office alert', () => require('./owner-alerts').recordOwnerAlert('self-rescheduled', {
    action: 'look over visits a customer moved together',
    why: `${name} moved ${services} to ${to}.`,
    subject: { type: 'visit', id: String(svc.id) },
    text: ['Customer moved linked jobs together:', name, services, `${dateOnlyString(svc.scheduled_date)} → ${to}`, ...moved.warnings,
      ...(moved.notificationSent ? [] : [`The moved text did not go out. ${moved.notificationError || ''}`.trim()])].join('\n'),
    link: `/admin/customers?customerId=${encodeURIComponent(svc.customer_id)}`,
    dedupeKey: `owner-alert:self-rescheduled:${svc.id}:${date}:${plans.map(({ window }) => window.start).join('+')}`,
    itemKeys: plans.map(({ job }) => `${job.id}:${date}`),
    metadata: { customerId: svc.customer_id },
  }));
}

// Refusals already written for the customer, and read by the page.
const FOR_CUSTOMER = ['MOVE_LIMIT', 'AREA_ADDON_YEARLY_LIMIT_REACHED', 'AREA_ADDON_HISTORY_UNAVAILABLE'];

// What the customer reads. The mover's own refusals are written for staff.
function forCustomer(err, count) {
  if (FOR_CUSTOMER.includes(err.code)) return err;
  if (['jobs_changed', 'completing', 'SCOPE_CHANGED'].includes(err.code)) return listChanged();
  return Number(err.statusCode) < 500 ? noFit(count) : err;
}

/**
 * Moves this visit and its linked jobs, or none: { jobs: [{ service, start, opened }], ids, window, texted }. The opened one lands on
 * `start`, the others keep their distance. Throws SCOPE_CHANGED (ask again) or LINKED_NO_FIT with nothing moved. `key`: the link's
 * proof. `guard(trx)`: the caller's own check once the jobs are locked.
 */
async function customerMoveTogether(svc, { stamp, date, start, key, guard }) {
  if (!linkedVisitsTogetherLive()) throw listChanged();
  // The same request again: its key was signed for the day the move left.
  const repeated = async () => {
    const done = await doneBefore(svc.id, date, start);
    return done && await mayHandle(db, svc, done.jobs, { key, day: done.from, on: date }) ? done.answer : null;
  };
  const before = await repeated();
  if (before) return before;
  const jobs = await movableJobs(db, NO_STAFF, svc.id);
  if (!jobs.length || sealed(jobs) !== stamp || !await mayHandle(db, svc, jobs, { key })) throw listChanged();
  // The time they already have: nothing to write and nobody to tell.
  const opened = jobs.find((job) => same(job.id, svc.id));
  if (dateOnlyString(opened.scheduled_date) === date && clock(opened.window_start) === start) {
    return { jobs: shown(jobs, svc.id), ids: jobs.map((job) => job.id), window: { start, end: clock(opened.window_end) }, texted: false };
  }
  let plans;
  let moved;
  try {
    plans = await customerPlans(jobs, svc.id, { date, start });
    const onceLocked = async (trx, locked) => {
      if (!await mayHandle(trx, svc, locked, { key })) throw listChanged();
      if (guard) await guard(trx);
      await assertRoomForAll(trx, plans, locked, date);
    };
    moved = await carryOut({ req: NO_STAFF, id: svc.id, stamp: stampOf(jobs), plans, newDate: date, notify: true, reason: 'customer_request', byCustomer: true, onceLocked });
  } catch (err) {
    // A second tap that waited for the first one: the jobs did change, to what it asked for.
    const done = err.code === 'jobs_changed' && await repeated();
    if (done) return done;
    throw forCustomer(err, jobs.length);
  }
  plans.sort((a, b) => a.window.start.localeCompare(b.window.start));
  await afterMove(svc, plans, { date, moved });
  const landed = plans.map(({ job, window }) => ({ ...job, window_start: window.start }));
  return { jobs: shown(landed, svc.id), ids: moved.ids, window: plans.find(({ job }) => same(job.id, svc.id)).window, texted: moved.notificationSent === true };
}

async function moveFromPage(svc, { date, start, stamp, key }) {
  const done = await customerMoveTogether(svc, { stamp, date, start, key });
  return {
    success: true, originalDate: dateOnlyString(svc.scheduled_date), newDate: date, window: done.window,
    seriesShifted: false, futurePlacementDays: null, occurrencesRescheduled: done.jobs.length, linkedJobs: done.jobs, texted: done.texted,
  };
}

// A day on the calendar and an hour on the clock.
const realTime = (date, start) => Boolean(validDateOnly(date)) && /^([01]\d|2[0-3]):[0-5]\d$/.test(start);

// What the page answered, trimmed as the single move trims it, so both read one request the same way. Anything but text is malformed.
function answerOf(req) {
  const said = (name) => (typeof req.body?.[name] === 'string' ? req.body[name].trim() : '');
  const answer = { choice: said('linked_choice').toLowerCase(), stamp: said('linked_stamp'), date: said('date'), start: said('start_time'), key: req.query?.day };
  const notText = typeof (req.body?.linked_choice ?? '') !== 'string';
  return {
    ...answer,
    both: answer.choice === 'both' || notText,
    wellFormed: !notText && realTime(answer.date, answer.start),
  };
}

// Goes straight on to the single move: nothing to choose, or chosen. Only a link with a key is ever asked.
const goesAlone = ({ both, choice, wellFormed, key }) => !both && (choice === 'one' || !wellFormed || !key || !linkedVisitsTogetherLive());

// There is a choice and it was not made. A visit already on that time is the same request again.
async function mustAsk(svc, { date, start, key }) {
  const there = dateOnlyString(svc.scheduled_date) === date && clock(svc.window_start) === start;
  return !there && (await customerOffer(svc, key))?.together === true;
}

/**
 * POST /api/public/reschedule/:token, before the single move. 'one' goes on to it, and so does a visit that goes alone. 'both' ends
 * here, moved or refused, a malformed one too. No answer while there is a choice: refused, so a page opened before the jobs were linked asks first.
 */
async function commitChoice(req, res, next) {
  const answer = answerOf(req);
  const known = page().TOKEN_RE.test(req.params.token || '');
  if (!known || goesAlone(answer)) return next();
  if (!answer.wellFormed) return res.status(400).json({ error: 'date (YYYY-MM-DD) and start_time (HH:MM) required' });
  let svc = null;
  try {
    svc = await page().loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });
    if (answer.both) return res.json(await moveFromPage(svc, answer));
    if (await mustAsk(svc, answer)) throw listChanged();
    return next();
  } catch (err) {
    const failed = require('./reschedule-failed-confirm');
    const pick = { svc, date: answer.date, startTime: answer.start };
    if (err.statusCode) return failed.answerRefusal(res, err, pick);
    next(err);
    return failed.alertOffice(err, pick);
  }
}

module.exports = { VERIFIED_CALLER, customerOffer, pageOffer, customerMoveTogether, commitChoice };
