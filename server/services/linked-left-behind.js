'use strict';

/**
 * "Bring here" (owner 2026-12-30): a job that was one visit with this one until a move took one of them to another day.
 * Found in the move history, a plan's moves included, so every mover counts. Shown in both jobs' Same-day jobs box; the office's tap moves the other
 * job here, as far from this one as it was, with the usual moved text. That visit alone: its plan's other visits stay.
 *
 * Also the visit of the home's other plan, 1 to 7 days away: it lands right after or before this one. Never when its plan's own
 * visits would then be closer than the owner allows (2026-12-31, auto-dispatch/flex-tier.js), nor for a plan of the same kind of work.
 */
const db = require('../models/db');
const logger = require('./logger');
const { linkedJobsOneInvoiceLive, linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, sameDayWindowElapsed } = require('../utils/datetime-et');
const { parseWindowMinutes: minutes } = require('./same-driveway-siblings');
const { OPEN, UNDER_WAY } = require('./linked-visits-cancel');
const { visitsOf, visitWith } = require('./linked-visit');

// From here on the move history says who had the visit, nobody included. An older row without it does not know.
const TECHNICIAN_KEPT_SINCE = new Date('2027-01-01T05:00:00Z');

// Edit appointment saves a new date itself and writes no move history: customers' move limits and many others count those rows.
// It keeps the old slot here instead, shaped like one.
const DATE_EDITED = 'visit.date_edited';

/** In Edit's own transaction, before it writes the address, technician or date: the slot the visit leaves when its day changes. */
async function keepOldSlot(trx, id, { scheduled_date: day }, actorId) {
  const row = day && await trx('scheduled_services').where({ id }).first('scheduled_date', 'window_start', 'window_end', 'technician_id', 'property_id');
  if (!row || dateOnlyString(row.scheduled_date) === dateOnlyString(day)) return;
  await require('./audit-log').recordAuditEvent({
    actor_type: 'admin', actor_id: actorId, action: DATE_EDITED, resource_type: 'scheduled_service', resource_id: id, critical: true, trx,
    metadata: {
      original_date: dateOnlyString(row.scheduled_date), new_date: dateOnlyString(day), original_window: row.window_start && `${row.window_start}-${row.window_end}`,
      occurrence_technician_id: row.technician_id, occurrence_property_id: row.property_id,
    },
  });
}

const OTHER_PLAN_DAYS = 7;

const same = (a, b) => String(a) === String(b);
const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
const refuse = (status, code, message) => Object.assign(new Error(message), { isOperational: true, status, code });

// This customer's visits that can still move: each with its moves, newest first (a plan's and Edit's too), who had it before each change of
// technician, and the office's Link and Unlink.
async function openVisits(conn, customerId) {
  const rows = await conn('scheduled_services as s').leftJoin('linked_day_choices as l', 'l.scheduled_service_id', 's.id')
    .where('s.customer_id', customerId).whereIn('s.status', ['pending', 'confirmed']).where('s.scheduled_date', '>=', etDateString())
    .whereNull('s.visit_id').whereNotNull('s.window_start').whereNotNull('s.window_end').select('s.*', 'l.unlinked', 'l.visit_group');
  const { rowIsHeld } = require('./visit-hold');
  const open = rows.filter((row) => !row.unlinked && !UNDER_WAY.includes(row.track_state) && !rowIsHeld(row));
  const ids = open.map((row) => String(row.id));
  const moves = await require('./auto-dispatch/schedule-pairs-audit').loadMoves(conn, ids, customerId);
  const notes = await conn('audit_log').where({ resource_type: 'scheduled_service' }).whereIn('action', ['dispatch.technician_assigned', DATE_EDITED])
    .whereIn('resource_id', ids).select('action', 'resource_id', 'created_at', 'metadata');
  const picks = notes.filter((one) => one.action !== DATE_EDITED);
  const edits = notes.filter((one) => one.action === DATE_EDITED).map((one) => ({ ...one.metadata, scheduled_service_id: one.resource_id, created_at: one.created_at }));
  return open.map((row) => {
    const own = [...moves, ...edits].filter((one) => same(one.scheduled_service_id, row.id)).sort((a, b) => b.created_at - a.created_at);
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

// What a plan treats: two of one kind on a day would treat the home twice. Tree and shrub is not lawn care.
const kindOf = ({ service_type: name }) => `${require('./auto-dispatch/service-category').classifyServiceCategory(name)} ${require('./auto-dispatch/mowing-days').isLawnCareService(name)}`;

// The visits among `jobs` of another plan than `here`, 1 to 7 days from it, that may come to its day without crowding their own plan.
// `lock`: the plan's visits are held too, so none comes closer meanwhile.
async function otherPlans(conn, here, jobs, lock) {
  const { loadSeriesNeighbors, planMoveRule, seriesKeyOf } = require('./auto-dispatch/flex-tier');
  const { isPlanSeriesRow } = require('./recurring-series-cancel-reseed');
  const { daysBetween } = require('./auto-dispatch/route-tiers');
  const { LAWN_ROUNDS_9, roundsRowMoveIsOneOff } = require('./lawn-rounds');
  if (!isPlanSeriesRow(here)) return [];
  const near = jobs.filter((job) => isPlanSeriesRow(job) && Math.abs(daysBetween(job.day, here.day)) <= OTHER_PLAN_DAYS
    && !same(seriesKeyOf(job), seriesKeyOf(here)) && kindOf(job) !== kindOf(here)
    && planMoveRule(job).gapDays > 0 // how close its visits may come is not known for any other plan
    && (job.recurring_pattern !== LAWN_ROUNDS_9 || roundsRowMoveIsOneOff(job, here.day)));
  const plans = near.length ? await loadSeriesNeighbors(conn, near, { lock }) : null;
  if (lock && near.length && !plans) throw changed(); // one of them is being moved right now
  return near.filter((job) => {
    const plan = plans?.get(job.id);
    return plan && !(plan.prev >= here.day) && !(plan.next && plan.next <= here.day)
      && !(plan.gapFrom > here.day) && !(plan.gapTo && plan.gapTo < here.day);
  });
}

// The hours the customer's jobs take on the day of `here`, an unlinked or finished one too: [[start, end]].
async function takenOn(conn, here) {
  const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
  const jobs = conn('scheduled_services').where({ customer_id: here.customer_id, scheduled_date: here.day }).whereNotNull('window_start').whereNotNull('window_end')
    .whereNotIn('status', RETAINED_HISTORY_STATUSES);
  return (await require('./visit-hold').excludeHeld(jobs).select('window_start', 'window_end')).map((row) => [minutes(row.window_start), minutes(row.window_end)]);
}

// Where the other plan's visit `job` starts: right after this one, or after the customer's other jobs there, else right before it. Null
// when that is no hour staff may book, or when it would not be one visit with this one there (linked-visit.js).
function besideStart(open, here, job, taken) {
  const [own, length] = [minutes(here.window_start), minutes(job.window_end) - minutes(job.window_start)];
  const there = open.filter((row) => row.day === here.day);
  const joins = (start) => visitWith({ visits: visitsOf([...there, { ...job, scheduled_date: here.day, window_start: clock(start), route_order: null }], new Set()) }, here.id)?.has(String(job.id));
  const starts = [...taken.map(([, end]) => end).filter((end) => end > own).sort((a, b) => a - b), own - length];
  return starts.find((start) => bookable(here.day, start, start + length) && taken.every(([from, to]) => to <= start || from >= start + length) && joins(start)) ?? null;
}

// The ones of `jobs` linked with another open job on their own day: bringing one here would split that visit.
async function linkedWhereTheyAre(conn, customerId, jobs) {
  const days = jobs.length ? await require('./linked-day-jobs').loadDays(conn, [...new Set(jobs.map((job) => job.day))], customerId) : [];
  const withAnother = (job) => {
    const day = days.find((one) => one.day === job.day);
    const visit = visitWith(day, job.id);
    return visit && day.jobs.some((one) => !same(one.id, job.id) && visit.has(String(one.id)) && OPEN.includes(one.status) && !UNDER_WAY.includes(one.track_state));
  };
  return new Set(jobs.filter(withAnother));
}

/** The jobs that can come to the visit `id`, left behind or of the home's other plan: [{ job, here, day, start, end }], `start` and `end` where each lands. */
async function leftBehind(conn, id, { lock = false } = {}) {
  const opened = linkedVisitsTogetherLive() && linkedJobsOneInvoiceLive() && await conn('scheduled_services').where({ id }).first('customer_id');
  const open = opened?.customer_id ? await openVisits(conn, opened.customer_id) : [];
  const here = open.find((row) => same(row.id, id));
  if (!here?.property_id || !here.technician_id) return [];
  const away = open.filter((row) => row.day !== here.day && same(row.property_id, here.property_id) && same(row.technician_id, here.technician_id));
  const plans = await otherPlans(conn, here, away, lock);
  const taken = await takenOn(conn, here);
  const landings = away.map((job) => {
    const length = minutes(job.window_end) - minutes(job.window_start);
    // Each may have left the other at some time: the last time counts.
    const [split] = [splitOf(open, job, here), splitOf(open, here, job)].filter(Boolean).sort((a, b) => b.at - a.at);
    const start = split ? minutes(here.window_start) + split.hours[job.id] - split.hours[here.id] : plans.includes(job) ? besideStart(open, here, job, taken) : null;
    return { job, start, end: start + length };
  }).filter(({ start, end }) => start !== null && bookable(here.day, start, end));
  const linked = await linkedWhereTheyAre(conn, here.customer_id, landings.map(({ job }) => job));
  const found = [];
  for (const { job, start, end } of landings.filter((one) => !linked.has(one.job))) {
    found.push({ job: await asShown(conn, job), here: await asShown(conn, here), day: here.day, start: clock(start), end: clock(end) });
  }
  return found;
}

// What the question is about, for the stamp "Move both" uses: a move, a new service or a cancel put back makes it another one.
const asShown = async (conn, row) => ({
  ...row, moves: row.moves.length, customer_asked_time: (await require('./time-promise').memberIntentState(conn, row)).intent === true,
  restorations: await require('./cancel-generation-fence').countRestorations(conn, row.id),
});
// The hour it lands on counts too: another job booked that day can change it.
const stampFor = ({ here, job, start }) => `${require('./linked-visits-move').stampOf([here, job])};${start}`;

/** The rows of the box. Only the office gets `bring`: where the job would land, and the stamp its tap sends back. */
async function behindRows(req, id, conn = db) {
  const { technicianVisitRowInScope } = require('./technician-visit-scope');
  // Read again here, so judged again here: this visit may have gone to another technician since the box checked it.
  const mine = (await leftBehind(conn, id)).filter(({ job, here }) => [job, here].every((row) => technicianVisitRowInScope(req, row)));
  return mine.map(({ day, start, end, ...one }) => ({
    id: one.job.id, title: one.job.service_type, day: one.job.day,
    ...(req.techRole === 'admin' ? { bring: { day, start, end, stamp: stampFor({ ...one, start }) } } : {}),
  }));
}

const changed = () => refuse(409, 'jobs_changed', 'These jobs changed. Check the list and try again.');

/** The office's tap, with the stamp its box showed. Answers what staff must know: a warning, or a text that did not go out. */
async function bringHere(req, id, { jobId, stamp }) {
  const offered = async (conn, lock) => (await leftBehind(conn, id, { lock })).find((one) => same(one.job.id, jobId) && stampFor(one) === stamp);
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
    if (!await offered(trx, true)) throw changed(); // either visit moved, or an Unlink, while the locks were awaited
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

module.exports = { behindRows, bringHere, keepOldSlot };
