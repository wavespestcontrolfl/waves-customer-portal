'use strict';

/**
 * "Bring here" (owner 2026-12-30): a job that was one visit with this one until a move took one of them to another day.
 * Found in the move history, so every mover counts. Shown in both jobs' Same-day jobs box; the office's tap moves the other
 * job here, as far from this one as it was, with the usual moved text. That visit alone: its plan's other visits stay.
 */
const db = require('../models/db');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, sameDayWindowElapsed } = require('../utils/datetime-et');
const { MAX_DRIVEWAY_WINDOW_GAP_MIN, parseWindowMinutes } = require('./same-driveway-siblings');

const same = (a, b) => String(a) === String(b);
const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
const refuse = (status, code, message) => Object.assign(new Error(message), { isOperational: true, status, code });

// Open visits of this customer, at this home with this technician: each with its last move and the office's Unlink.
async function openVisits(conn, customerId) {
  const rows = await conn('scheduled_services as s').leftJoin('linked_day_choices as l', 'l.scheduled_service_id', 's.id')
    .where('s.customer_id', customerId).whereIn('s.status', ['pending', 'confirmed']).where('s.scheduled_date', '>=', etDateString())
    .whereNull('s.visit_id').whereNotNull('s.window_start').whereNotNull('s.window_end').select('s.*', 'l.unlinked');
  const { rowIsHeld } = require('./visit-hold');
  const open = rows.filter((row) => !row.unlinked && !rowIsHeld(row));
  const moves = await conn('reschedule_log').distinctOn('scheduled_service_id').whereIn('scheduled_service_id', open.map((row) => row.id))
    .whereNotNull('original_date').orderBy([{ column: 'scheduled_service_id' }, { column: 'created_at', order: 'desc' }]);
  return open.map((row) => ({ ...row, day: dateOnlyString(row.scheduled_date), from: parseWindowMinutes(row.window_start), to: parseWindowMinutes(row.window_end), move: moves.find((one) => same(one.scheduled_service_id, row.id)) }));
}

// Minutes from `stayed` to where `left` started before its move took it off that day, or null when they were not one visit.
// A job that came to the day after the other had left was never with it.
function distance(left, stayed) {
  const was = left.move && dateOnlyString(left.move.original_date) === stayed.day ? parseWindowMinutes(left.move.original_window) : null;
  if (was == null || (stayed.move && stayed.move.created_at > left.move.created_at && dateOnlyString(stayed.move.original_date) !== stayed.day)) return null;
  return Math.abs(was - stayed.from) <= MAX_DRIVEWAY_WINDOW_GAP_MIN ? was - stayed.from : null;
}

/** The jobs left behind by, or that left, the visit `id`: [{ job, day, start, end }], `start` and `end` where each lands beside it. */
async function leftBehind(conn, id) {
  const opened = linkedVisitsTogetherLive() && await conn('scheduled_services').where({ id }).first('customer_id');
  const open = opened?.customer_id ? await openVisits(conn, opened.customer_id) : [];
  const here = open.find((row) => same(row.id, id));
  if (!here?.property_id || !here.technician_id) return [];
  const found = [];
  for (const job of open.filter((row) => row.day !== here.day && same(row.property_id, here.property_id) && same(row.technician_id, here.technician_id))) {
    const back = distance(here, job);
    const gap = back == null ? distance(job, here) : -back;
    const start = here.from + gap;
    const end = start + job.to - job.from;
    if (gap == null || start < 0 || end >= 24 * 60 || sameDayWindowElapsed(here.day, clock(end))) continue;
    // Linked with another job where it is now: bringing it here would split that visit.
    if ((await require('./linked-visits-cancel').openLinkedJobs(conn, job.id)).length) continue;
    found.push({ job, day: here.day, start: clock(start), end: clock(end) });
  }
  return found;
}

/** The rows of the box. Only the office gets `bring`: where the job would land. */
async function behindRows(req, id, conn = db) {
  return (await leftBehind(conn, id)).map(({ job, day, start, end }) => ({
    id: job.id, title: job.service_type, day: job.day, ...(req.techRole === 'admin' ? { bring: { day, start, end } } : {}),
  }));
}

/** The office's tap, given the landing its box showed. Answers what staff must know: a warning, or a text that did not go out. */
async function bringHere(req, id, { jobId, day, start }) {
  const found = (await leftBehind(db, id)).find((one) => same(one.job.id, jobId) && one.day === day && one.start === start);
  if (!found) throw refuse(409, 'jobs_changed', 'These jobs changed. Check the list and try again.');
  const { planVisitMoveForStaff, runPlannedVisitMove } = require('../routes/admin-dispatch');
  const { job } = found;
  const actor = { techRole: req.techRole, technicianId: req.technicianId };
  const planned = await planVisitMoveForStaff({
    serviceId: job.id, newDate: day, newWindow: { start, end: found.end }, notifyCustomer: true, seriesPolicy: 'single', body: {}, actor,
    expect: { customer_id: job.customer_id, status: job.status, scheduled_date: job.day, window_start: job.window_start },
  });
  if (!planned.plan) throw refuse(planned.status, planned.body.code, planned.body.error);
  const { body } = await runPlannedVisitMove({ plan: planned.plan, serviceId: job.id, newDate: day, reasonCode: 'admin', notifyCustomer: true, actor });
  return [...(body.warnings || []), body.notificationError].filter(Boolean);
}

module.exports = { behindRows, bringHere };
