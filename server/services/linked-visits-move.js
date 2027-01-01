'use strict';

/**
 * Moves a customer's linked jobs together (owner 2026-12-30: linked jobs are one visit). GATE_LINKED_VISITS_TOGETHER.
 *
 * Who goes is linked-visits-cancel.js's answer. The opened job lands on the picked time and the others keep their distance to
 * it. One transaction: every job lands or none moves, and only the jobs the person was shown (`stamp`).
 *  - These visits only: a plan's later visits stay, also when the date changes. Moving one job alone keeps its own rules.
 *  - One text names them all; a job that texts other people keeps its own.
 *  - Not offered with a visit on hold, one without a time, or an old grouped stop: each has its own way to move.
 */
const db = require('../models/db');
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { openLinkedJobs, ownsAll, servicesOf, textGroups } = require('./linked-visits-cancel');
const { formatETDate, parseETDateTime, sameDayWindowElapsed } = require('../utils/datetime-et');

const MOVED_TEXT = ['appointment_rescheduled', 'appointment_confirmation'];
const same = (a, b) => String(a) === String(b);
const clock = (value) => String(value || '').slice(0, 5);
const minutes = (value) => Number(clock(value).slice(0, 2)) * 60 + Number(clock(value).slice(3, 5));
const refuse = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });
const changed = () => refuse('jobs_changed', 'These jobs changed. Check the list and try again.');
const NO_FIT = 'That time does not fit all of these jobs. Nothing moved.';
const stampOf = (jobs) => jobs.map((j) => [j.id, dateOnlyString(j.scheduled_date), clock(j.window_start), clock(j.window_end), j.technician_id, j.service_type, j.customer_asked_time, j.is_recurring === true, j.customer_id, j.property_id, j.moves, j.restorations].join('|')).join(';');
const dispatch = () => require('../routes/admin-dispatch');

// The jobs that are one visit with `id`, and their own rows, in one read.
async function linkedRows(conn, id) {
  const linked = await openLinkedJobs(conn, id, { prices: false });
  return { linked, rows: linked.length ? await conn('scheduled_services').whereIn('id', linked.map((j) => j.id)) : [] };
}

// `seen`: linkedRows, for a caller that has read them already.
async function movableJobs(conn, req, id, seen) {
  const { linked, rows } = seen || await linkedRows(conn, id);
  if (!rows.length) return [];
  // A technician: every job theirs, and none older than the days they may still open.
  const { technicianVisitRowInScope } = require('./technician-visit-scope');
  if (!rows.every((row) => technicianVisitRowInScope(req, row))) return [];
  const { rowIsHeld } = require('./visit-hold');
  if (rows.some((row) => row.visit_id || !row.window_start || !row.window_end || rowIsHeld(row))) return [];
  // Whether the customer asked for the time it has now: a choice made for an older slot no longer holds.
  const intents = await require('./time-promise').loadCurrentIntents(conn, rows);
  const logged = await conn('reschedule_log').whereIn('scheduled_service_id', rows.map((r) => r.id)).groupBy('scheduled_service_id').select('scheduled_service_id').count({ n: '*' });
  return linked.map(({ id: one, restorations }) => {
    const row = rows.find((r) => same(r.id, one));
    const moves = Number(logged.find((l) => same(l.scheduled_service_id, one))?.n) || 0;
    return { ...row, customer_asked_time: intents.get(String(one)) === true, moves, restorations };
  });
}

/** For the move windows: { stamp, day, jobs: [{ id, service, start, plan }] } in time order, or null when only this one can move. */
async function moveOffer(req, id) {
  if (!linkedVisitsTogetherLive()) return null;
  const jobs = await movableJobs(db, req, id);
  if (!jobs.length) return null;
  const shown = jobs.map((j) => ({ id: j.id, service: j.service_type, start: clock(j.window_start), plan: j.is_recurring === true }));
  return { stamp: stampOf(jobs), day: dateOnlyString(jobs[0].scheduled_date), jobs: shown.sort((a, b) => a.start.localeCompare(b.start)) };
}

// Where each job lands, latest first when they move later that day, so each one's new time is already clear.
function landingsFor(jobs, id, date, newWindow) {
  const service = jobs.find((job) => same(job.id, id));
  const start = clock(newWindow?.start);
  const lands = /^\d\d:\d\d$/.test(start)
    && require('./customer-day-move').landingsOf({ service, stops: jobs, target: { date, window: { start, end: endOf(service, start) } } });
  if (!lands || jobs.some((job) => sameDayWindowElapsed(date, lands.get(String(job.id)).end))) throw refuse('no_fit', NO_FIT);
  const later = minutes(start) > minutes(service.window_start) ? -1 : 1;
  return [...jobs].sort((a, b) => later * (minutes(a.window_start) - minutes(b.window_start))).map((job) => ({ job, window: lands.get(String(job.id)) }));
}

// The opened job keeps its saved length.
function endOf(job, start) {
  const end = minutes(start) + minutes(job.window_end) - minutes(job.window_start);
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

// The technician a job goes to: a drag onto another lane takes every job the opened one's technician has; the rest keep theirs.
const techFor = (job, jobs, id, technicianId) => (technicianId !== undefined && same(job.technician_id || '', jobs.find((one) => same(one.id, id)).technician_id || '') ? technicianId : undefined);

// The same request again after its answer was lost: every job already sits where it asked, not cancelled since.
async function doneBefore(req, id, stamp, { newDate: date, newWindow, technicianId }) {
  const jobs = stamp.split(';').map((part) => part.split('|')).map((part) => ({ id: part[0], scheduled_date: part[1], window_start: part[2], window_end: part[3], technician_id: part[4], restorations: part.pop() }));
  if (!jobs.some((job) => same(job.id, id)) || jobs.some((job) => !/^[0-9a-f-]{36}$/i.test(job.id))) return false;
  const rows = await db('scheduled_services').whereIn('id', jobs.map((job) => job.id)).whereIn('status', ['pending', 'confirmed']).select('id', 'scheduled_date', 'window_start', 'technician_id');
  if (rows.length !== jobs.length || !ownsAll(req, rows)) return false;
  const { countRestorations } = require('./cancel-generation-fence');
  for (const job of jobs) if (String(await countRestorations(db, job.id)) !== job.restorations) return false;
  return landingsFor(jobs, id, date, newWindow).every(({ job, window }) => {
    const row = rows.find((one) => same(one.id, job.id));
    const tech = techFor(job, jobs, id, technicianId);
    return row && dateOnlyString(row.scheduled_date) === date && clock(row.window_start) === window.start
      && (tech === undefined || same(row.technician_id || '', tech || ''));
  });
}

// Each job's move as the board plans it for one visit, with no paid road look-up: that would run inside the transaction.
async function planEach(req, id, landings, date, { notifyCustomer, technicianId, body }) {
  // The lock switch in the window is the opened job's own: the others keep theirs, one a customer asked for too.
  const { customerAskedTime: _asked, releaseStaffLock: _unlock, ...rest } = body;
  const jobs = landings.map(({ job }) => job);
  const bodyFor = (job) => {
    const own = same(job.id, id) ? body : { ...rest, ...(job.customer_asked_time ? { customerAskedTime: true } : {}) };
    const tech = techFor(job, jobs, id, technicianId);
    return tech === undefined ? own : { ...own, technicianId: tech };
  };
  const plans = [];
  for (const { job, window } of landings) {
    const planned = await dispatch().planVisitMoveForStaff({
      serviceId: job.id, newDate: date, newWindow: window, notifyCustomer, seriesPolicy: 'single',
      body: bodyFor(job), actor: { techRole: req.techRole, technicianId: req.technicianId },
      expect: { customer_id: job.customer_id, status: job.status },
    });
    if (!planned.plan) throw refuse(planned.body?.code || 'no_fit', planned.body?.error || NO_FIT);
    const { roadSpender: _paidRoads, ...options } = planned.plan.rescheduleOptions;
    plans.push({ job, window, options, plan: planned.plan, techId: options.technicianId === undefined ? job.technician_id : options.technicianId });
  }
  return plans;
}

// Everything a move of several jobs locks, once and in the house order: the customer, the days, the routes, then the visits.
// `days`: the customer's days whose links the move reads; `routes`: [{ techId, date }]; `moving`: the jobs nobody may be finishing.
async function lockJobs(trx, { customerId, days, routes, ids, moving }) {
  await trx('customers').where({ id: customerId }).forKeyShare().first('id');
  await require('./scheduling/occupancy').acquireOccupancyLocks(trx, routes.map(({ date }) => date));
  for (const day of days) await require('./linked-day-jobs').lockDay(trx, customerId, day);
  await require('./scheduling/tech-day-lock').lockTechDays(trx, routes.flatMap((route) => [route, { techId: null, date: route.date }]));
  const { LIVE_COMPLETION_CLAIM_STATUSES, lockStopForRow } = require('./visit-groups');
  for (const one of [...ids].sort()) await lockStopForRow(trx, one).catch((err) => { throw err.code === 'VISIT_STOP_MOVED' ? changed() : err; });
  await trx('scheduled_services').whereIn('id', ids).orderBy('id').forUpdate().select('id');
  // Someone is finishing one of them right now: it would be completed and billed on the new day.
  if (await trx('service_completion_attempts').whereIn('service_id', moving).whereIn('status', LIVE_COMPLETION_CLAIM_STATUSES).first('id')) {
    throw refuse('completing', 'One of these jobs is being completed. Nothing moved.');
  }
}

async function moveInOneTransaction({ req, id, stamp, date, plans, reason, byCustomer, onceLocked, overlaps }) {
  const [{ job: first }] = plans;
  const days = [...new Set([dateOnlyString(first.scheduled_date), date])].sort();
  const ids = plans.map(({ job }) => job.id);
  return db.transaction(async (trx) => {
    await lockJobs(trx, { customerId: first.customer_id, days, ids, moving: ids, routes: days.flatMap((date) => plans.flatMap(({ job, techId }) => [job.technician_id, techId].map((one) => ({ techId: one, date })))) });
    const now = await movableJobs(trx, req, id);
    if (stampOf(now) !== stamp) throw changed();
    if (onceLocked) await onceLocked(trx, now);
    const results = [];
    // Linked jobs never clash with each other: two may share an hour.
    for (const { job, window, options } of plans) {
      results.push(await require('./rebooker').reschedule(job.id, date, window, reason, byCustomer ? 'customer_self_serve' : 'admin', { ...options, ...overlaps[job.id], excludeServiceIds: ids, locationsReady: true, skipCallFollowUpShift: true, trx }));
    }
    return results;
  });
}

const deadlock = (err) => err?.code === '40P01';
const twice = (run) => run().catch((err) => { if (deadlock(err)) return run(); throw err; });
const quietly = (what, id, run) => Promise.resolve().then(run).catch((err) => { logger.error(`[linked-visits-move] ${what} failed for ${id}: ${err.message}`); return null; });

// What a text calls these jobs: each job's own services, never a reminder's label, which may already name both.
async function labelOf(ids) {
  const rows = await db('scheduled_services').whereIn('id', ids).orderBy(['window_start', 'id']).select('id', 'service_type');
  return servicesOf(rows, (id, name) => require('./appointment-reminders').visitServiceNames(id, name));
}

// One moved text for each group of jobs that texts the same people, about its first arrival. The first problem is shown. A job
// nobody was told about gets its reminders armed again, unless it moved since.
async function tellCustomer(plans, date, byCustomer) {
  const { sendRescheduleNoticeForVisit } = require('../routes/admin-schedule');
  const untold = new Set(plans.map(({ job }) => job.id));
  const landings = plans.map(({ job, window }) => ({ scheduledServiceId: job.id, appointmentTime: parseETDateTime(`${date}T${window.start}`) }));
  const guards = await dispatch().captureReminderGuards([...untold]);
  // Only a reminder still at this move's landing: a newer move's is not ours to arm.
  const ours = (guard) => landings.some((at) => same(at.scheduledServiceId, guard.scheduledServiceId) && at.appointmentTime.getTime() === new Date(guard.appointmentTime).getTime());
  const outcomes = [];
  const recipients = (one) => require('./appointment-reminders').cancellationRecipientKey(one, ...MOVED_TEXT);
  try {
    for (const ids of await textGroups(plans.map(({ job }) => job), MOVED_TEXT)) {
      const [lead, ...others] = plans.filter(({ job }) => ids.includes(job.id)).sort((a, b) => a.window.start.localeCompare(b.window.start));
      const told = await recipients(lead.job.id);
      const together = {
        ...(others.length ? { label: await labelOf(ids) } : {}),
        own: await labelOf([lead.job.id]),
        others: await Promise.all(others.map(async ({ job, window }) => ({ id: job.id, start: window.start, label: await labelOf([job.id]) }))),
        sameRecipients: async () => (await Promise.all(ids.map(recipients))).every((key) => key === told),
      };
      const outcome = await sendRescheduleNoticeForVisit(lead.job.id, date, lead.window.start, {
        previousDate: dateOnlyString(lead.job.scheduled_date), customerAskedTime: [lead, ...others].some(({ plan }) => plan.customerAskedTime === true), together, byCustomer,
      });
      outcomes.push(outcome);
      if (outcome.sent) ids.forEach((one) => untold.delete(one));
    }
  } catch (err) {
    logger.error(`[linked-visits-move] text failed for ${[...untold].join(', ')}: ${err.message}`);
    outcomes.push({ sent: false, error: 'The text could not be sent.' });
  } finally {
    const left = (list) => list.filter((one) => untold.has(one.scheduledServiceId));
    await dispatch().rearmRescheduleReminderWindows(Array.isArray(guards) ? left(guards).filter(ours) : guards, left(landings));
  }
  // Somebody nobody reached comes before somebody reached by email.
  const missed = outcomes.filter((o) => !o.sent);
  return missed.find((o) => !/ by email\.$/.test(o.error)) || missed[0] || outcomes[0];
}

// A follow-up booked off one of these jobs stays: the person did not see it in the list, so they are told.
async function followUpsLeft(jobs, date) {
  const { planCallFollowUpShift } = require('./call-booking-catalog');
  const left = [];
  for (const job of jobs) left.push(...await planCallFollowUpShift({ conn: db, parentServiceId: job.id, fromDate: dateOnlyString(job.scheduled_date), toDate: date }));
  return left.map((visit) => `The follow-up on ${formatETDate(parseETDateTime(`${visit.day}T12:00`))} stayed where it is. Check its date.`);
}

// After the save, job by job: the mover's own follow-through, the reminder, the shared-hour record and the board. `current`: the jobs
// not moved again since, for the text; `left`: what staff must look at.
async function followThrough(req, id, plans, results, { newDate, notify, byCustomer }) {
  const current = [];
  const left = [];
  for (const [i, { job, window, plan, techId }] of plans.entries()) {
    await quietly('follow-through', job.id, results[i].postCommit);
    const expectSchedule = { date: newDate, windowStart: window.start };
    const sync = () => quietly('reminder', job.id, () => dispatch().syncRescheduleReminder(job.id, newDate, window, { willNotify: notify, expectSchedule }));
    const synced = await sync() || await sync();
    if (!synced) left.push(`The reminder for ${job.service_type} may still give the old time. Tell the customer the new one.`);
    if (synced !== 'stale') current.push(plans[i]); // moved again since: that move tells the customer
    // The window warned about the opened job's hour only, so only that choice is staff's to record.
    if (!byCustomer && same(job.id, id)) await quietly('shared hour', job.id, () => dispatch().recordBadPairOverrideIfNeeded({ req, serviceId: job.id, newDate, newWindow: window, technicianId: techId }));
    await quietly('board', job.id, () => dispatch().broadcastVisitMove({ result: {}, serviceId: job.id, actor: req, qualityDates: plan.qualityDates }));
  }
  left.push(...await quietly('follow-ups', plans[0].job.id, () => followUpsLeft(plans.map(({ job }) => job), newDate)) || []);
  return { current, left };
}

// Every check before the move, saving nothing. Throws like moveTogether.
async function planTogether(req, id, { stamp, newDate, newWindow, notifyCustomer, technicianId, body }) {
  const jobs = await movableJobs(db, req, id);
  if (!jobs.length || stampOf(jobs) !== stamp) throw changed();
  return planEach(req, id, landingsFor(jobs, id, newDate, newWindow), newDate, { notifyCustomer: notifyCustomer !== false, technicianId, body });
}

/**
 * POST /admin/dispatch/:serviceId/move-together. Throws (code jobs_changed, no_fit or the move's own) with nothing moved.
 * `overlaps`: a card's { [jobId]: { expectConflictSnapshot } }, so a visit booked there since refuses the move.
 */
async function moveTogether(req, id, { stamp, newDate, newWindow, notifyCustomer, reasonCode, technicianId, body, overlaps = {} }) {
  if (!linkedVisitsTogetherLive() || typeof stamp !== 'string') throw changed();
  const notify = notifyCustomer !== false;
  if (await doneBefore(req, id, stamp, { newDate, newWindow, technicianId })) {
    return { ids: [], warnings: [], ...(notify ? { notificationSent: false, notificationError: 'These jobs had already moved. Check that the customer was texted.' } : {}) };
  }
  const plans = await planTogether(req, id, { stamp, newDate, newWindow, notifyCustomer, technicianId, body });
  return carryOut({ req, id, stamp, plans, newDate, notify, reason: reasonCode || 'admin', overlaps });
}

// The move itself, for staff and for the customer's own (`byCustomer`, linked-visits-customer.js). `plans`: [{ job, window, options, plan, techId }].
// `onceLocked(trx, jobs)`: the caller's own last check, before anything is written.
async function carryOut({ req, id, stamp, plans, newDate, notify, reason, byCustomer = false, onceLocked, overlaps = {} }) {
  const ids = plans.map(({ job }) => job.id);
  // Addresses are looked up here, never while the days are locked.
  if (require('./scheduling/arrival-route').arrivalWindowRoutingEnabled()) await require('./scheduling/day-stops').preloadServiceLocations(db, ids);
  const results = await twice(() => moveInOneTransaction({ req, id, stamp, date: newDate, plans, reason, byCustomer, onceLocked, overlaps }));
  // Saved by now: nothing below may answer that the jobs did not move.
  const { current, left } = await followThrough(req, id, plans, results, { newDate, notify, byCustomer });
  const notice = notify && current.length > 0 && (await quietly('text', id, () => tellCustomer(current, newDate, byCustomer)) || { sent: false, error: 'The text could not be sent.' });
  return {
    ids, warnings: [...new Set([...results.flatMap((r) => r.warnings || []), ...left])],
    ...(notice ? { notificationSent: notice.sent, notificationError: notice.error } : {}),
  };
}

// "Move both" in Edit appointment: everything is checked before the details save, then the jobs move. That save may change what
// the opened job is (its service, lock or repeat), never where a job is or whose it is.
async function planMoveAfterEdit(req, id, move) {
  if (!linkedVisitsTogetherLive()) throw changed();
  await planTogether(req, id, move);
  const placeOf = (stamp) => stamp.split(';').map((job) => { const part = job.split('|'); return same(part[0], id) ? [...part.slice(0, 5), ...part.slice(-4)].join('|') : job; }).join(';');
  return async () => {
    const stamp = stampOf(await movableJobs(db, req, id));
    if (placeOf(stamp) !== placeOf(move.stamp)) throw changed();
    return moveTogether(req, id, { ...move, stamp });
  };
}

module.exports = { MOVED_TEXT, clock, minutes, linkedRows, movableJobs, landingsFor, carryOut, stampOf, moveOffer, planTogether, moveTogether, planMoveAfterEdit, lockJobs, twice, followUpsLeft, labelOf };
