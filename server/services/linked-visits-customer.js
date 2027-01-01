'use strict';

/**
 * A customer moves their linked jobs (owner 2026-12-30: the reschedule page and the phone agent name both jobs and ask "Both" or
 * "Only this one". "Never assume."). GATE_LINKED_VISITS_TOGETHER.
 *
 * linked-visits-move.js moves them: all or none, one text. Here are the customer's rules, for EVERY job that moves: what the
 * reschedule page checks for one visit (its verdict, notice, move limits and open hours), read again once the jobs are locked.
 *  - These visits only: a plan's later visits stay.
 *  - The page says nothing of a job whose texts go to other people: its link may be in a tenant's hands.
 *  - No ids leave: the customer's side gets service names, start times and a hash of the list it was shown.
 */
const { createHash } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { formatETDate, parseETDateTime } = require('../utils/datetime-et');
const { openLinkedJobs, textGroups } = require('./linked-visits-cancel');
const { MOVED_TEXT, carryOut, clock, landingsFor, minutes, movableJobs, stampOf } = require('./linked-visits-move');

const same = (a, b) => String(a) === String(b);
// Whose jobs these are is the link's or the call's to prove: no technician's scope applies.
const NO_STAFF = Object.freeze({ techRole: 'admin', technicianId: null });
const page = () => require('../routes/reschedule-public')._internals;
const refusal = (code, message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true, code });
const listChanged = () => refusal('SCOPE_CHANGED', 'These jobs just changed. Please reload this page and pick a time again.');
const noFit = (count) => refusal('LINKED_NO_FIT', `That time doesn't fit ${count > 2 ? 'all of these' : 'both'} jobs, so nothing moved. Pick another time, or move only one.`);
const sealed = (jobs) => createHash('sha256').update(stampOf(jobs)).digest('hex');
const shown = (jobs, id) => [...jobs].sort((a, b) => clock(a.window_start).localeCompare(clock(b.window_start)))
  .map((job) => ({ service: job.service_type || 'service', start: clock(job.window_start), opened: same(job.id, id) }));

// Can the customer move every one of these today? One that cannot keeps them all from moving together.
async function allMovable(jobs) {
  const moveLimits = require('./scheduling/customer-move-limits');
  for (const { id } of jobs) {
    const svc = await page().loadById(id);
    const verdict = svc ? await page().pageEligibility(svc) : { ok: false };
    if (!verdict.ok || verdict.missed) return false;
    const limit = await moveLimits.loadMoveLimit(svc, { database: db, missed: false });
    if (limit?.firstVisitBlocked || await moveLimits.dayCapReached(svc, { database: db })) return false;
  }
  return true;
}

/**
 * The jobs that are one visit with this one: { stamp, together, jobs: [{ service, start, opened }] }, or null when it goes alone.
 * `together` false: named, but the others stay. `onlySamePeople`: null when their texts go to different people.
 */
async function customerOffer(svc, { onlySamePeople = false } = {}) {
  if (!linkedVisitsTogetherLive() || !svc.window_start) return null;
  const linked = await openLinkedJobs(db, svc.id);
  if (!linked.length || (onlySamePeople && (await textGroups(linked, MOVED_TEXT)).length > 1)) return null;
  const jobs = await movableJobs(db, NO_STAFF, svc.id);
  // Customers pick whole hours, so the others must be whole hours away.
  const wholeHours = jobs.length > 0 && jobs.every((job) => (minutes(job.window_start) - minutes(svc.window_start)) % 60 === 0);
  const together = wholeHours && await allMovable(jobs);
  return { stamp: together ? sealed(jobs) : null, together, jobs: shown(linked, svc.id) };
}

/** For the page's load: { linkedJobs }, or {} when it goes alone. A list that cannot be read never takes the page down. */
async function pageOffer(svc) {
  try {
    const linkedJobs = await customerOffer(svc, { onlySamePeople: true });
    return linkedJobs ? { linkedJobs } : {};
  } catch (err) {
    logger.error(`[linked-visits-customer] linked jobs unreadable for ${svc.id}: ${err.message}`);
    return {};
  }
}

// The job's hour on the page's own open-hours list, every moving job left out of it. Jobs that share an hour need the room of all
// of them. No hour that leans on another stop moving over, or that was proven for one visit alone.
async function openHour(svc, { window, landings, date, config }) {
  const lengthOf = (one) => minutes(one.end) - minutes(one.start);
  const sharing = landings.filter(({ job, window: other }) => !same(job.id, svc.id) && other.start === window.start);
  const own = Math.max(Number(svc.estimated_duration_minutes) || 0, lengthOf(window));
  const list = await page().buildAvailabilityForService(
    { ...svc, estimated_duration_minutes: sharing.reduce((sum, { window: other }) => sum + lengthOf(other), own) },
    { rangeFrom: date, rangeTo: date, config, allowMakeRoom: false, review: { excludeServiceIds: landings.map(({ job }) => job.id), capacityPlacement: false } },
  );
  return list?.days?.find((day) => day.date === date)?.slots?.find((slot) => slot.start_time === window.start && slot.make_room !== true);
}

// The page's rules again on the locked job.
function lockedRules(svc, { date, window, guard }) {
  return async ({ trx }) => {
    const now = await page().loadById(svc.id, trx);
    const verdict = now ? await page().pageEligibility(now, new Date(), trx) : { ok: false };
    if (!verdict.ok || verdict.missed || page().cadenceChangedSince(svc, now)) throw listChanged();
    if (await require('./scheduling/customer-move-limits').dayCapReached(now, { database: trx })) throw listChanged();
    if (require('./scheduling/self-serve-notice').violatesSelfServeNotice({ date, startTime: window.start })) throw noFit();
    if (guard) await guard(trx);
  };
}

async function customerPlans(jobs, id, { date, start, guard }) {
  const config = await require('../routes/booking')._internals.loadBookingConfig();
  const range = page().bookingRange(config);
  if (date < range.rangeFrom || date > range.rangeTo) throw noFit(jobs.length);
  const landings = landingsFor(jobs, id, date, { start });
  const plans = [];
  for (const { job, window } of landings) {
    const svc = await page().loadById(job.id);
    const verdict = await page().pageEligibility(svc);
    if (!verdict.ok || verdict.missed) throw listChanged();
    await page().assertMoveLimitAllows(svc, verdict, range, config, date);
    const slot = await openHour(svc, { window, landings, date, config });
    if (!slot) throw noFit(jobs.length);
    const qualityDates = new Set();
    plans.push({
      job, window, techId: slot.technician_id,
      // The text names the hour: the customer picked it.
      plan: { qualityDates, customerAskedTime: true },
      options: {
        technicianId: slot.technician_id, seriesPolicy: 'single', travelGap: true, qualityDates, placeInRoute: page().bookingPlacesInRoute(),
        expect: { scheduled_date: svc.scheduled_date, window_start: svc.window_start, customer_id: svc.customer_id },
        moveGuard: lockedRules(svc, { date, window, guard }), ...(await page().dayPromiseMoveIntent(svc)),
      },
    });
  }
  return plans;
}

// The same request again after its answer was lost: one customer move put every job where it is now, the opened one on this time.
async function doneBefore(jobs, id, date, start) {
  const opened = jobs.find((job) => same(job.id, id));
  if (!opened || dateOnlyString(opened.scheduled_date) !== date || clock(opened.window_start) !== start) return null;
  const moves = new Set();
  for (const job of jobs) {
    const last = await db('reschedule_log').where({ scheduled_service_id: job.id }).orderBy('created_at', 'desc').first('initiated_by', 'created_at');
    if (last?.initiated_by !== 'customer_self_serve') return null;
    moves.add(new Date(last.created_at).getTime());
  }
  return moves.size === 1 ? { jobs: shown(jobs, id), ids: jobs.map((job) => job.id), window: { start, end: clock(opened.window_end) }, texted: false } : null;
}

// What the single move does after its save, for each job, and one line for the office about them all. Nothing here can undo the move.
async function afterMove(svc, plans, { date, moved }) {
  const quietly = (what, run) => Promise.resolve().then(run).catch((err) => logger.error(`[linked-visits-customer] ${what} failed for ${svc.id}: ${err.message}`));
  for (const { job, window, techId } of plans) {
    if (job.self_booking_id) {
      await quietly('booking copy', () => db('self_booked_appointments').where({ id: job.self_booking_id })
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

// What the customer reads. The mover's own refusals are written for staff.
function forCustomer(err, count) {
  if (['jobs_changed', 'completing', 'SCOPE_CHANGED'].includes(err.code)) return listChanged();
  return Number(err.statusCode) < 500 ? noFit(count) : err;
}

/**
 * Moves this visit and its linked jobs, or none: { jobs: [{ service, start, opened }], ids, window, texted }. The opened one lands on
 * `start`, the others keep their distance. Throws SCOPE_CHANGED (ask again) or LINKED_NO_FIT with nothing moved. `guard(trx)`: the
 * caller's own check once the jobs are locked.
 */
async function customerMoveTogether(svc, { stamp, date, start, onlySamePeople = false, guard }) {
  if (!linkedVisitsTogetherLive()) throw listChanged();
  const jobs = await movableJobs(db, NO_STAFF, svc.id);
  if (onlySamePeople && (await textGroups(jobs, MOVED_TEXT)).length > 1) throw listChanged();
  const before = await doneBefore(jobs, svc.id, date, start);
  if (before) return before;
  if (!jobs.length || sealed(jobs) !== stamp) throw listChanged();
  let plans;
  let moved;
  try {
    plans = await customerPlans(jobs, svc.id, { date, start, guard });
    moved = await carryOut({ req: NO_STAFF, id: svc.id, stamp: stampOf(jobs), plans, newDate: date, notify: true, reason: 'customer_request', byCustomer: true });
  } catch (err) {
    // A second tap that waited for the first one: the jobs did change, to what it asked for.
    const done = err.code === 'jobs_changed' && await doneBefore(await movableJobs(db, NO_STAFF, svc.id), svc.id, date, start);
    if (done) return done;
    throw forCustomer(err, jobs.length);
  }
  plans.sort((a, b) => a.window.start.localeCompare(b.window.start));
  await afterMove(svc, plans, { date, moved });
  const landed = plans.map(({ job, window }) => ({ ...job, window_start: window.start }));
  return { jobs: shown(landed, svc.id), window: plans.find(({ job }) => same(job.id, svc.id)).window, ids: moved.ids, texted: moved.notificationSent === true };
}

async function moveFromPage(svc, { date, start, stamp }) {
  const done = await customerMoveTogether(svc, { stamp, date, start, onlySamePeople: true });
  return {
    success: true, originalDate: dateOnlyString(svc.scheduled_date), newDate: date, window: done.window,
    seriesShifted: false, futurePlacementDays: null, occurrencesRescheduled: done.jobs.length, linkedJobs: done.jobs,
  };
}

// What the page answered: null when there is nothing for this step ('one', or the gate is off) or the request is malformed, which
// moves nothing: the single move refuses it with its own words.
function answerOf(req) {
  const { linked_choice: choice, linked_stamp: stamp, date, start_time: start } = req.body || {};
  if (choice === 'one' || (choice !== 'both' && !linkedVisitsTogetherLive())) return null;
  const wellFormed = page().TOKEN_RE.test(req.params.token || '') && /^\d{4}-\d{2}-\d{2}$/.test(date || '') && /^\d{2}:\d{2}$/.test(start || '');
  return wellFormed ? { choice, stamp, date, start } : null;
}

// There is a choice and it was not made. A visit already on that time is the same request again.
async function mustAsk(svc, { date, start }) {
  const there = dateOnlyString(svc.scheduled_date) === date && clock(svc.window_start) === start;
  return !there && (await customerOffer(svc, { onlySamePeople: true }))?.together === true;
}

/**
 * POST /api/public/reschedule/:token, before the single move. 'one' goes on to it, and so does a visit that goes alone. 'both' ends
 * here, moved or refused. No answer while there is a choice: refused, so a page opened before the jobs were linked asks first.
 */
async function commitChoice(req, res, next) {
  const answer = answerOf(req);
  if (!answer) return next();
  let svc = null;
  try {
    svc = await page().loadByToken(req.params.token);
    if (!svc || svc.customer_deleted_at) return res.status(404).json({ error: 'Not found' });
    if (answer.choice === 'both') return res.json(await moveFromPage(svc, answer));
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

module.exports = { customerOffer, pageOffer, customerMoveTogether, commitChoice };
