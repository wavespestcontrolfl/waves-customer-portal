'use strict';

/**
 * "Bring here" (owner 2026-12-30): a job that was one visit with this one until a move took one of them to another day.
 * Found in the move history, a plan's moves included, so every mover counts. Shown in both jobs' Same-day jobs box; the office's tap moves the other
 * job here, as far from this one as it was, with the usual moved text. That visit alone: its plan's other visits stay.
 */
const db = require('../models/db');
const logger = require('./logger');
const { linkedJobsOneInvoiceLive, linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, sameDayWindowElapsed } = require('../utils/datetime-et');
const { parseWindowMinutes: minutes } = require('./same-driveway-siblings');
const { UNDER_WAY, openLinkedJobs } = require('./linked-visits-cancel');
const { visitsOf, visitWith } = require('./linked-visit');

// From here on the move history says who had the visit, nobody included. An older row without it does not know.
const TECHNICIAN_KEPT_SINCE = new Date('2027-01-01T05:00:00Z');

const same = (a, b) => String(a) === String(b);
const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
const refuse = (status, code, message) => Object.assign(new Error(message), { isOperational: true, status, code });

// This customer's visits that can still move: each with its moves, newest first (a plan's too), who had it before each change of
// technician, and the office's Link and Unlink.
async function openVisits(conn, customerId) {
  const rows = await conn('scheduled_services as s').leftJoin('linked_day_choices as l', 'l.scheduled_service_id', 's.id')
    .where('s.customer_id', customerId).whereIn('s.status', ['pending', 'confirmed']).where('s.scheduled_date', '>=', etDateString())
    .whereNull('s.visit_id').whereNotNull('s.window_start').whereNotNull('s.window_end').select('s.*', 'l.unlinked', 'l.visit_group');
  const { rowIsHeld } = require('./visit-hold');
  const open = rows.filter((row) => !row.unlinked && !UNDER_WAY.includes(row.track_state) && !rowIsHeld(row));
  const ids = open.map((row) => String(row.id));
  const moves = await require('./auto-dispatch/schedule-pairs-audit').loadMoves(conn, ids, customerId);
  const picks = await conn('audit_log').where({ resource_type: 'scheduled_service', action: 'dispatch.technician_assigned' }).whereIn('resource_id', ids).select('resource_id', 'created_at', 'metadata');
  return open.map((row) => {
    const own = moves.filter((one) => same(one.scheduled_service_id, row.id));
    const hands = [
      ...own.filter((one) => one.occurrence_technician_id || one.created_at >= TECHNICIAN_KEPT_SINCE).map((one) => ({ at: one.created_at, id: one.occurrence_technician_id })),
      ...picks.filter((one) => same(one.resource_id, row.id)).map((one) => ({ at: one.created_at, id: one.metadata?.from_technician_id })),
    ].sort((a, b) => a.at - b.at);
    return { ...row, moves: own, hands, day: dateOnlyString(row.scheduled_date) };
  });
}

// The visit as it was just before `at`: what its first change from then on says it had, or what it has now.
function justBefore(row, at) {
  const move = row.moves.filter((one) => one.created_at >= at).pop();
  const hand = row.hands.find((one) => one.at >= at);
  return {
    ...row, route_order: null, technician_id: hand ? hand.id : row.technician_id, property_id: move?.occurrence_property_id ?? row.property_id,
    ...(move ? { scheduled_date: dateOnlyString(move.original_date), window_start: move.original_window } : { scheduled_date: row.day }),
  };
}

// When a move took `gone` off the day of `stayed` and they were one visit then: { at, hours }, `hours` where each started, by id.
// Or null. That day is put back as it was at that moment, and linked-visit.js says who went together.
function splitOf(open, gone, stayed) {
  const move = gone.moves.find((one) => dateOnlyString(one.original_date) === stayed.day && dateOnlyString(one.new_date) !== stayed.day);
  if (!move) return null;
  const then = open.filter((row) => row.created_at <= move.created_at).map((row) => justBefore(row, move.created_at)).filter((row) => row.scheduled_date === stayed.day);
  const [was, beside] = [gone, stayed].map((one) => then.find((row) => same(row.id, one.id)));
  const visit = was && visitWith({ visits: visitsOf(then, new Set()) }, gone.id);
  return visit?.has(String(stayed.id)) ? { at: move.created_at, hours: { [gone.id]: minutes(was.window_start), [stayed.id]: minutes(beside.window_start) } } : null;
}

// Hours staff may book, still ahead: the mover refuses any other.
function bookable(day, start, end) {
  if (start < 0 || end >= 24 * 60 || sameDayWindowElapsed(day, clock(end))) return false;
  try {
    require('./scheduling/window-rules').assertAdminAppointmentWindow({ windowStart: clock(start), windowEnd: clock(end) });
    return true;
  } catch { return false; }
}

/** The jobs left behind by, or that left, the visit `id`: [{ job, here, day, start, end }], `start` and `end` where each lands. */
async function leftBehind(conn, id) {
  const opened = linkedVisitsTogetherLive() && linkedJobsOneInvoiceLive() && await conn('scheduled_services').where({ id }).first('customer_id');
  const open = opened?.customer_id ? await openVisits(conn, opened.customer_id) : [];
  const here = open.find((row) => same(row.id, id));
  if (!here?.property_id || !here.technician_id) return [];
  const found = [];
  for (const job of open.filter((row) => row.day !== here.day && same(row.property_id, here.property_id) && same(row.technician_id, here.technician_id))) {
    // Each may have left the other at some time: the last time counts.
    const [split] = [splitOf(open, job, here), splitOf(open, here, job)].filter(Boolean).sort((a, b) => b.at - a.at);
    if (!split) continue;
    const start = minutes(here.window_start) + split.hours[job.id] - split.hours[here.id];
    const end = start + minutes(job.window_end) - minutes(job.window_start);
    if (!bookable(here.day, start, end)) continue;
    // Linked with another job where it is now: bringing it here would split that visit.
    if ((await openLinkedJobs(conn, job.id)).length) continue;
    found.push({ job: await asShown(conn, job), here: await asShown(conn, here), day: here.day, start: clock(start), end: clock(end) });
  }
  return found;
}

// What the question is about, for the stamp "Move both" uses: a move, a new service or a cancel put back makes it another one.
const asShown = async (conn, row) => ({
  ...row, moves: row.moves.length, customer_asked_time: (await require('./time-promise').memberIntentState(conn, row)).intent === true,
  restorations: await require('./cancel-generation-fence').countRestorations(conn, row.id),
});
const stampFor = ({ here, job }) => require('./linked-visits-move').stampOf([here, job]);

/** The rows of the box. Only the office gets `bring`: where the job would land, and the stamp its tap sends back. */
async function behindRows(req, id, conn = db) {
  const { technicianVisitRowInScope } = require('./technician-visit-scope');
  // Read again here, so judged again here: this visit may have gone to another technician since the box checked it.
  const mine = (await leftBehind(conn, id)).filter(({ job, here }) => [job, here].every((row) => technicianVisitRowInScope(req, row)));
  return mine.map(({ day, start, end, ...one }) => ({
    id: one.job.id, title: one.job.service_type, day: one.job.day,
    ...(req.techRole === 'admin' ? { bring: { day, start, end, stamp: stampFor(one) } } : {}),
  }));
}

const changed = () => refuse(409, 'jobs_changed', 'These jobs changed. Check the list and try again.');

/** The office's tap, with the stamp its box showed. Answers what staff must know: a warning, or a text that did not go out. */
async function bringHere(req, id, { jobId, stamp }) {
  const offered = async (conn) => (await leftBehind(conn, id)).find((one) => same(one.job.id, jobId) && stampFor(one) === stamp);
  const found = await offered(db);
  if (!found) throw changed();
  const { planVisitMoveForStaff, applyVisitMoveEffects } = require('../routes/admin-dispatch');
  const { followUpsLeft, lockJobs, twice } = require('./linked-visits-move');
  const { job, day, start } = found;
  const actor = { techRole: req.techRole, technicianId: req.technicianId };
  const { plan, status, body: refusal } = await planVisitMoveForStaff({
    serviceId: job.id, newDate: day, newWindow: { start, end: found.end }, notifyCustomer: true, seriesPolicy: 'single', actor,
    body: job.customer_asked_time ? { customerAskedTime: true } : {}, // the lock on a time the customer asked for stays
    expect: { customer_id: job.customer_id, status: job.status },
  });
  if (!plan) throw refuse(status, refusal.code, refusal.error);
  const ids = [id, job.id];
  // Addresses are looked up here, never while the days are locked.
  if (require('./scheduling/arrival-route').arrivalWindowRoutingEnabled()) await require('./scheduling/day-stops').preloadServiceLocations(db, ids);
  const { roadSpender: _paidRoads, ...options } = plan.rescheduleOptions;
  const days = [job.day, day].sort();
  const result = await twice(() => db.transaction(async (trx) => {
    await lockJobs(trx, { customerId: job.customer_id, days, ids, moving: ids, routes: days.map((date) => ({ techId: job.technician_id, date })) });
    if (!await offered(trx)) throw changed(); // either visit moved, or an Unlink, while the locks were awaited
    return require('./rebooker').reschedule(job.id, day, plan.effectiveWindow, 'admin', 'admin', { ...options, excludeServiceIds: ids, locationsReady: true, skipCallFollowUpShift: true, trx });
  }));
  // Saved by now: nothing below may answer that it did not move.
  await Promise.resolve().then(result.postCommit).catch((err) => logger.error(`[linked-left-behind] follow-through failed for ${job.id}: ${err.message}`));
  const { body } = await applyVisitMoveEffects({ result, plan, serviceId: job.id, newDate: day, notifyCustomer: true, actor }).catch((err) => {
    logger.error(`[linked-left-behind] text not confirmed for ${job.id}: ${err.message}`);
    return { body: { notificationError: 'The job moved, but the text could not be confirmed. Check the customer\'s messages.' } };
  });
  // Like "Move both": a follow-up booked off this job stays, and staff are told.
  const followUps = await followUpsLeft([job], day).catch((err) => { logger.error(`[linked-left-behind] follow-ups not read for ${job.id}: ${err.message}`); return []; });
  return [...(body.warnings || []), ...followUps, body.notificationError].filter(Boolean);
}

module.exports = { behindRows, bringHere };
