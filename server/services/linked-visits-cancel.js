'use strict';

/**
 * Cancels a customer's linked jobs together (owner 2026-12-30: "if they're linked, shouldn't they be canceled together?").
 * GATE_LINKED_VISITS_TOGETHER. Off = the cancel window offers one job, as before.
 *
 * Who goes together is linked-visit.js's answer, minus the jobs that are done or under way. All of them cancel in one
 * transaction or none does, and only the jobs the person was shown (`stamp`).
 *  - One text names them all (appointment-reminders.js handleSeriesCancellation). A job that texts other people keeps its own.
 *  - One late-cancel fee, the highest. The job that carries it is saved with the cancel (scheduled_services.
 *    cancel_fee_visit_id), so a retry or a sweep can never charge a second one, nor the lower one when a card is declined.
 *  - Invoices, tracker, plan top-up and follow-ups stay each job's own.
 */
const db = require('../models/db');
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');

const OPEN = ['pending', 'confirmed', 'rescheduled'];
const LIST_CHANGED = { code: 'jobs_changed', message: 'These jobs changed. Check the list and try again.' };
const refuse = (body) => Object.assign(new Error(body.message), body);
// What the window showed: the jobs, and which one's late fee it asked about.
const stampOf = (jobs, feeVisitId) => [feeVisitId, ...jobs.map((j) => [j.id, dateOnlyString(j.scheduled_date), j.window_start, j.technician_id, j.service_type].join('|'))].join(';');

/** The open jobs that go with visit `id`, itself included and in id order, or [] when it goes alone or is not open. */
async function openLinkedJobs(conn, id) {
  const visit = await conn('scheduled_services').where({ id }).first('id', 'customer_id', 'scheduled_date', 'status');
  if (!visit?.customer_id || !OPEN.includes(visit.status)) return [];
  const [day] = await require('./linked-day-jobs').loadDays(conn, [dateOnlyString(visit.scheduled_date)], visit.customer_id);
  const linked = require('./linked-visit').visitWith(day, id);
  if (!linked) return [];
  const priceOf = new Map(day.jobs.map((j) => [String(j.id), require('./linked-day-jobs').jobPrice(j)]));
  const jobs = await conn('scheduled_services').whereIn('id', [...linked]).whereIn('status', OPEN).orderBy('id')
    .select('id', 'customer_id', 'scheduled_date', 'window_start', 'technician_id', 'service_type', 'status');
  return jobs.length > 1 ? jobs.map((j) => ({ ...j, price: priceOf.get(String(j.id)) ?? null })) : [];
}

// A technician cancels their own jobs only: one job of somebody else's and there is no "both".
const ownsAll = (req, jobs) => req.techRole === 'admin' || jobs.every((j) => String(j.technician_id) === String(req.technicianId));

// The job whose card rule decides the one fee: one already charged (cancelled, put back, cancelled again), then a charge under
// way, then the highest fee due now, else the opened one.
async function feeVisitOf(jobs, openedId, now) {
  const ids = jobs.map((j) => j.id).sort((a, b) => Number(String(b) === String(openedId)) - Number(String(a) === String(openedId)));
  const paid = await db('estimate_card_holds').whereIn('scheduled_service_id', ids).where({ status: 'charged_no_show' }).first('scheduled_service_id')
    || await db('appointment_card_requests').whereIn('scheduled_service_id', ids).where({ fee_status: 'charged' }).first('scheduled_service_id');
  if (paid) return paid.scheduled_service_id;
  const { previewCancelFee } = require('./appointment-cancel-impact');
  const fees = [];
  for (const id of ids) fees.push({ id, ...await previewCancelFee(id, now) });
  const rank = (fee) => (fee.applies ? [fee.unresolved ? 1 : 0, fee.amount || 0] : [-1, 0]);
  const higher = (a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1];
  return fees.sort(higher)[0].id;
}

/** For the cancel window: { stamp, feeVisitId, jobs: [{ id, service, start, price }] } in time order, or null when only this one can be cancelled. */
async function cancelOffer(req, id) {
  if (!linkedVisitsTogetherLive()) return null;
  const jobs = await openLinkedJobs(db, id);
  if (!jobs.length || !ownsAll(req, jobs)) return null;
  const feeVisitId = await feeVisitOf(jobs, id, new Date());
  const shown = jobs.map((j) => ({ id: j.id, service: j.service_type, start: j.window_start, price: j.price }));
  return { stamp: stampOf(jobs, feeVisitId), feeVisitId, jobs: shown.sort((a, b) => String(a.start).localeCompare(String(b.start))) };
}

// The jobs one text can stand for: those whose cancellation text goes to the same people. One with no reminder row has no
// recipients of its own to read and goes with the first text.
async function textGroups(jobs) {
  const reminders = require('./appointment-reminders');
  const groups = new Map();
  const loose = [];
  for (const { id } of jobs) {
    const text = await reminders.previewCancellationText(id);
    const to = text.recipients.map((r) => r.recipient_key).sort().join() || text.reason;
    if (to === 'no_reminder_record') loose.push(id);
    else groups.set(to, [...(groups.get(to) || []), id]);
  }
  const [first = [], ...rest] = groups.values();
  return [[...first, ...loose], ...rest];
}

async function cancelInOneTransaction({ req, id, stamp, feeVisitId, groups, notifyCustomer, notes }) {
  const { transitionJobStatus, nextClaimTs } = require('./job-status');
  const tokens = new Map(groups.flatMap((ids) => { const token = nextClaimTs(); return ids.map((one) => [one, token]); }));
  return db.transaction(async (trx) => {
    await trx('scheduled_services').whereIn('id', [...tokens.keys()]).orderBy('id').forUpdate().select('id');
    const jobs = await openLinkedJobs(trx, id);
    if (!jobs.length || stampOf(jobs, feeVisitId) !== stamp || !ownsAll(req, jobs)) throw refuse(LIST_CHANGED);
    await trx('scheduled_services').whereIn('id', jobs.map((j) => j.id)).update({ cancel_fee_visit_id: feeVisitId });
    for (const job of jobs) {
      await transitionJobStatus({
        jobId: job.id, fromStatus: job.status, toStatus: 'cancelled', transitionedBy: req.technicianId, notes, trx,
        notifyCustomer: notifyCustomer === false ? 'caller_suppress' : 'caller', cancelNoticeToken: tokens.get(job.id),
      });
    }
    return tokens;
  });
}

// One text per group. The first problem is the one the window shows.
async function tellCustomer(groups, tokens, sendNotification) {
  const reminders = require('./appointment-reminders');
  const outcomes = [];
  for (const ids of groups) {
    const outcome = {};
    if (ids.length > 1) await reminders.handleSeriesCancellation(ids, ids[0], { sendNotification, claimToken: tokens.get(ids[0]), outcome });
    else await reminders.handleCancellation(ids[0], { sendNotification, outcome });
    outcomes.push(outcome);
  }
  return sendNotification ? outcomes.find((o) => o.notificationSent === false) || outcomes[0] : null;
}

// What each cancelled job still owes on its own. A failure is logged and the next job still runs.
async function finishEach(req, ids, { waiveFee, notes }) {
  await require('./visit-cancellation-followthrough').runVisitCancellationFollowThrough({
    targetIds: ids, actorId: req.technicianId, waiveFee, reason: notes || null, source: 'admin-dispatch-linked',
  });
  for (const id of ids) {
    try {
      await require('./recurring-series-cancel-reseed').runPostCancelSeriesReseed({ db, serviceId: id, source: 'admin-dispatch-status-cancel' });
      await require('./post-visit-followup').cancelPendingFollowupsForVisit(id, 'visit_cancelled');
    } catch (err) {
      logger.error(`[linked-visits-cancel] follow-through failed for ${id}: ${err.message}`);
    }
  }
}

// The office's bell for a technician's cancel, and the customer's activity line: one each. `status` is what the visit was.
async function recordFor(req, { id, status }, count) {
  const svc = await db('scheduled_services as s').leftJoin('customers as c', 'c.id', 's.customer_id').leftJoin('technicians as t', 't.id', 's.technician_id')
    .where('s.id', id).first('s.*', 'c.first_name', 't.name as tech_name');
  await require('./tech-cancel-visit').tellOfficeOfCancel(req, { ...svc, status }, { toStatus: 'cancelled', linkedVisits: count });
  await db('activity_log').insert({
    admin_user_id: req.technicianId, customer_id: svc.customer_id, action: 'status_changed', description: `${count} linked appointments cancelled for ${svc.first_name}`,
  });
}

/**
 * POST /admin/dispatch/:serviceId/cancel-together. Returns { ids, notice }; throws code 'jobs_changed' and changes nothing
 * when the jobs are no longer the ones shown.
 */
async function cancelTogether(req, id, { stamp, notifyCustomer, notes, waiveFee }) {
  if (!linkedVisitsTogetherLive()) throw refuse(LIST_CHANGED);
  const jobs = await openLinkedJobs(db, id);
  if (!jobs.length) throw refuse(LIST_CHANGED);
  const feeVisitId = await feeVisitOf(jobs, id, new Date());
  if (stampOf(jobs, feeVisitId) !== stamp) throw refuse(LIST_CHANGED);
  const groups = await textGroups(jobs);
  const tokens = await cancelInOneTransaction({ req, id, stamp, feeVisitId, groups, notifyCustomer, notes });
  const notice = await tellCustomer(groups, tokens, notifyCustomer !== false);
  const ids = jobs.map((j) => j.id);
  await finishEach(req, ids, { waiveFee, notes });
  await recordFor(req, jobs.find((j) => String(j.id) === String(id)), ids.length);
  return { ids, notice };
}

/** True when `id` owes no late-cancel fee: waived, or cancelled together with a job that carries the one fee. A failed read throws. */
async function noFeeOn(id, waived) {
  if (waived) return true;
  const row = await db('scheduled_services').where({ id }).first('cancel_fee_visit_id');
  return Boolean(row?.cancel_fee_visit_id) && String(row.cancel_fee_visit_id) !== String(id);
}

/** What the one text calls these jobs, or null when they were not cancelled together. `rows`: { id, service } per job. */
async function linkedServices(ids, labelOf) {
  const rows = await db('scheduled_services as s').leftJoin('appointment_reminders as r', 'r.scheduled_service_id', 's.id')
    .whereIn('s.id', ids).orderBy(['s.window_start', 's.id']).select('s.id', 's.cancel_fee_visit_id', db.raw('COALESCE(r.service_type, s.service_type) as service'));
  if (!rows.length || !rows[0].cancel_fee_visit_id || rows.some((r) => r.cancel_fee_visit_id !== rows[0].cancel_fee_visit_id)) return null;
  const names = [...new Set(rows.map((r) => labelOf(r.service)))];
  if (names.length === 1) return `${new Set(rows.map((r) => r.id)).size} ${names[0]} visits`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

module.exports = { cancelOffer, cancelTogether, noFeeOn, linkedServices };
