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
const { MAX_DRIVEWAY_WINDOW_GAP_MIN, parseWindowMinutes } = require('./same-driveway-siblings');

const same = (a, b) => String(a) === String(b);
const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
const refuse = (status, code, message) => Object.assign(new Error(message), { isOperational: true, status, code });

// This customer's visits that can still move: each with its moves, newest first, those that took it to another day (`left`), when it came to
// the day it is on (`since`), who had it before each change of technician (`hands`), and the office's Link and Unlink.
async function openVisits(conn, customerId) {
  const rows = await conn('scheduled_services as s').leftJoin('linked_day_choices as l', 'l.scheduled_service_id', 's.id')
    .where('s.customer_id', customerId).whereIn('s.status', ['pending', 'confirmed']).where('s.scheduled_date', '>=', etDateString())
    .whereNull('s.visit_id').whereNotNull('s.window_start').whereNotNull('s.window_end').select('s.*', 'l.unlinked', 'l.visit_group');
  const { rowIsHeld } = require('./visit-hold');
  const { UNDER_WAY } = require('./linked-visits-cancel');
  const open = rows.filter((row) => !row.unlinked && !UNDER_WAY.includes(row.track_state) && !rowIsHeld(row));
  const ids = open.map((row) => String(row.id));
  const moves = await require('./auto-dispatch/schedule-pairs-audit').loadMoves(conn, ids, customerId);
  const picks = await conn('audit_log').where({ resource_type: 'scheduled_service', action: 'dispatch.technician_assigned' }).whereIn('resource_id', ids).select('resource_id', 'created_at', 'metadata');
  return open.map((row) => {
    const own = moves.filter((one) => same(one.scheduled_service_id, row.id));
    const left = own.filter((one) => one.original_date && dateOnlyString(one.original_date) !== dateOnlyString(one.new_date));
    const hands = [
      ...own.filter((one) => one.occurrence_technician_id).map((one) => ({ at: one.created_at, id: one.occurrence_technician_id })),
      ...picks.filter((one) => same(one.resource_id, row.id)).map((one) => ({ at: one.created_at, id: one.metadata?.from_technician_id })),
    ].sort((a, b) => a.at - b.at);
    return { ...row, moves: own, hands, day: dateOnlyString(row.scheduled_date), from: parseWindowMinutes(row.window_start), to: parseWindowMinutes(row.window_end), left, since: left[0]?.created_at || row.created_at };
  });
}

// Who had the visit at that moment: what the first change since says, or whoever has it now.
function technicianAt(row, at) {
  const next = row.hands.find((one) => one.at >= at);
  return next ? next.id : row.technician_id;
}

// Minutes from `stayed` to where `gone` started before a move took it off that day, or null when they were not one visit then:
// `stayed` was booked there or came there only later, or, without the office's own Link, they were too far apart or had another
// home or technician. Everything is read as it was at that moment: the first move of `stayed` since then says what it had.
function distance(gone, stayed) {
  const move = gone.left.find((one) => dateOnlyString(one.original_date) === stayed.day);
  const was = move && stayed.since <= move.created_at ? parseWindowMinutes(move.original_window) : null;
  if (was == null) return null;
  const since = stayed.moves.filter((one) => one.created_at > move.created_at).pop();
  const gap = was - (parseWindowMinutes(since?.original_window) ?? stayed.from);
  if (gone.visit_group && gone.visit_group === stayed.visit_group) return gap;
  const oneHome = same(move.occurrence_property_id ?? gone.property_id, since?.occurrence_property_id ?? stayed.property_id);
  const oneTechnician = same(technicianAt(gone, move.created_at), technicianAt(stayed, move.created_at));
  return oneHome && oneTechnician && Math.abs(gap) <= MAX_DRIVEWAY_WINDOW_GAP_MIN ? gap : null;
}

// Hours staff may book, still ahead: the mover refuses any other.
function bookable(day, start, end) {
  if (start < 0 || end >= 24 * 60 || sameDayWindowElapsed(day, clock(end))) return false;
  try {
    require('./scheduling/window-rules').assertAdminAppointmentWindow({ windowStart: clock(start), windowEnd: clock(end) });
    return true;
  } catch { return false; }
}

/** The jobs left behind by, or that left, the visit `id`: [{ job, day, start, end, from }]: where each lands beside it, and the hour
 * it has now. */
async function leftBehind(conn, id) {
  const opened = linkedVisitsTogetherLive() && linkedJobsOneInvoiceLive() && await conn('scheduled_services').where({ id }).first('customer_id');
  const open = opened?.customer_id ? await openVisits(conn, opened.customer_id) : [];
  const here = open.find((row) => same(row.id, id));
  if (!here?.property_id || !here.technician_id) return [];
  const found = [];
  for (const job of open.filter((row) => row.day !== here.day && same(row.property_id, here.property_id) && same(row.technician_id, here.technician_id))) {
    const back = distance(here, job);
    const gap = back == null ? distance(job, here) : -back;
    const start = here.from + gap;
    const end = start + job.to - job.from;
    if (gap == null || !bookable(here.day, start, end)) continue;
    // Linked with another job where it is now: bringing it here would split that visit.
    if ((await require('./linked-visits-cancel').openLinkedJobs(conn, job.id)).length) continue;
    found.push({ job, day: here.day, start: clock(start), end: clock(end), from: clock(job.from) });
  }
  return found;
}

/** The rows of the box. Only the office gets `bring`: where the job would land. */
async function behindRows(req, id, conn = db) {
  return (await leftBehind(conn, id)).map(({ job, day, start, end, from }) => ({
    id: job.id, title: job.service_type, day: job.day, ...(req.techRole === 'admin' ? { bring: { day, start, end, from } } : {}),
  }));
}

const changed = () => refuse(409, 'jobs_changed', 'These jobs changed. Check the list and try again.');

/** The office's tap, given what its box showed: the landing (`day`, `start`) and the slot the job leaves (`fromDay`, `from`). Answers what staff must know: a warning, or a text that did not go out. */
async function bringHere(req, id, { jobId, day, start, fromDay, from }) {
  const offered = async (conn) => (await leftBehind(conn, id)).find((one) => same(one.job.id, jobId) && one.day === day && one.start === start && one.job.day === fromDay && one.from === from);
  const found = await offered(db);
  if (!found) throw changed();
  const { planVisitMoveForStaff, applyVisitMoveEffects } = require('../routes/admin-dispatch');
  const { followUpsLeft, lockJobs, twice } = require('./linked-visits-move');
  const { job } = found;
  const actor = { techRole: req.techRole, technicianId: req.technicianId };
  const { plan, status, body: refusal } = await planVisitMoveForStaff({
    serviceId: job.id, newDate: day, newWindow: { start, end: found.end }, notifyCustomer: true, seriesPolicy: 'single', body: {}, actor,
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
