'use strict';

/**
 * Cancels a customer's linked jobs together (owner 2026-12-30: "if they're linked, shouldn't they be canceled together?").
 * GATE_LINKED_VISITS_TOGETHER. Off = the cancel window offers one job, as before.
 *
 * Who goes together is linked-visit.js's answer, minus the jobs that are done or under way. All of them cancel in one
 * transaction or none does, and only the jobs the person was shown (`stamp`).
 *  - One text names them all (appointment-reminders.js handleSeriesCancellation). A job that texts other people keeps its own.
 *  - One late-cancel fee per home, the highest. The job that carries it, or NO_FEE when it was waived, is saved with the cancel
 *    (scheduled_services.cancel_fee_visit_id), so a retry or a sweep can never charge a second one, a waived one, nor the
 *    lower one when a card is declined.
 *  - Invoices, tracker, plan top-up and follow-ups stay each job's own.
 */
const db = require('../models/db');
const logger = require('./logger');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');

const OPEN = ['pending', 'confirmed', 'rescheduled'];
const UNDER_WAY = ['en_route', 'on_property', 'complete'];
const NOTHING_DUE = 'false/false/';
const NO_FEE = '00000000-0000-0000-0000-000000000000';
const same = (a, b) => String(a) === String(b);
const LIST_CHANGED = { code: 'jobs_changed', message: 'These jobs changed. Check the list and try again.' };
const refuse = (body) => Object.assign(new Error(body.message), body);
// What the window showed: the jobs, and the late fee it asked about at each home. `restorations` (how often a job was put back
// after a cancel) makes it good for one cancellation only.
const stampOf = (jobs, fees) => [...fees.map((f) => `${f.id}/${f.terms}`).sort(), ...jobs.map((j) => [j.id, dateOnlyString(j.scheduled_date), j.window_start, j.technician_id, j.service_type, j.home, j.price, j.restorations].join('|'))].join(';');

// The saved home a job is at; one without it counts at the saved home with the same address that day.
function homeOf(day, job) {
  if (job.property_id) return job.property_id;
  const { normalizeStreetKey } = require('./customer-dedupe');
  // "4", "#4", "Apt 4" and "Unit #4" are one door.
  const streetOf = (address) => JSON.stringify(normalizeStreetKey(String(address || '').replace(/#|\b(?:apt|apartment|unit|ste|suite|lot)\b\.?/gi, ' ')) || address || job.id);
  const street = streetOf(job.address);
  return day.jobs.find((other) => other.property_id && streetOf(other.address) === street)?.property_id || street;
}

/** The open jobs that go with visit `id`, itself included and in id order, or [] when it goes alone or is not open. `prices: false`: no price is needed. */
async function openLinkedJobs(conn, id, { prices = true } = {}) {
  const visit = await conn('scheduled_services').where({ id }).first('id', 'customer_id', 'scheduled_date', 'status');
  if (!visit?.customer_id || !OPEN.includes(visit.status)) return [];
  const [day] = await require('./linked-day-jobs').loadDays(conn, [dateOnlyString(visit.scheduled_date)], visit.customer_id, { visitsOnly: !prices });
  const linked = require('./linked-visit').visitWith(day, id);
  if (!linked) return [];
  const { jobPrice } = require('./linked-day-jobs');
  const onDay = new Map(day.jobs.map((j) => [String(j.id), { ...(prices ? { price: jobPrice(j) } : {}), address: j.address }]));
  const rows = await conn('scheduled_services').whereIn('id', [...linked]).whereIn('status', OPEN).orderBy('id')
    .select('id', 'customer_id', 'scheduled_date', 'window_start', 'technician_id', 'service_type', 'status', 'track_state', 'property_id');
  // The tracker can say on the way or arrived before the status does.
  const jobs = rows.filter((j) => !UNDER_WAY.includes(j.track_state));
  if (jobs.length < 2 || !jobs.some((j) => same(j.id, id))) return [];
  const restorations = await require('./cancel-generation-fence').restorationCounts(conn, jobs.map((job) => job.id));
  return jobs.map((job) => {
    const full = { ...job, ...onDay.get(String(job.id)), restorations: restorations.get(String(job.id)) };
    return { ...full, home: homeOf(day, full) };
  });
}

// A technician cancels their own jobs only: one job of somebody else's and there is no "both".
const ownsAll = (req, jobs) => req.techRole === 'admin' || jobs.every((j) => same(j.technician_id, req.technicianId));

// A fee already charged, or a charge under way that may still land: nothing else at that home is charged beside it.
async function settledFee(ids) {
  const states = ['charging', 'charge_review'];
  const hold = await db('estimate_card_holds').whereIn('scheduled_service_id', ids).whereIn('status', ['charged_no_show', ...states]).first('scheduled_service_id');
  const card = hold || await db('appointment_card_requests').whereIn('scheduled_service_id', ids).whereIn('fee_status', ['charged', ...states]).first('scheduled_service_id');
  return card?.scheduled_service_id || null;
}

// The job whose card rule decides its home's one fee: a settled one, then the highest fee due now, then one that could not be
// read (it never replaces a fee known to be due), else the opened one.
async function feeOf(ids, now) {
  const settled = await settledFee(ids);
  if (settled) return { id: settled, terms: 'settled' };
  const { previewCancelFee } = require('./appointment-cancel-impact');
  const fees = [];
  for (const id of ids) fees.push({ id, ...await previewCancelFee(id, now) });
  const rank = (fee) => [Number(fee.applies && !fee.unresolved), Number(fee.unresolved), fee.amount || 0];
  const higher = (a, b) => rank(b).map((n, i) => n - rank(a)[i]).find((n) => n !== 0) || 0;
  const [top] = fees.sort(higher);
  return { id: top.id, terms: [top.applies, top.unresolved, top.applies ? top.amount : ''].join('/') };
}

// One fee per home (owner 2026-12-30): each home's jobs, the opened job first, and the job that carries its fee.
async function feesByHome(jobs, openedId, now) {
  const homes = new Map();
  for (const job of [...jobs].sort((a, b) => Number(same(b.id, openedId)) - Number(same(a.id, openedId)))) homes.set(job.home, [...(homes.get(job.home) || []), job.id]);
  const fees = [];
  for (const ids of homes.values()) fees.push({ ids, ...await feeOf(ids, now) });
  return fees;
}

/** For the cancel window: { stamp, feeVisitIds, day, jobs: [{ id, service, start, price, place }] } in time order, or null when only this one can be cancelled. */
async function cancelOffer(req, id) {
  if (!linkedVisitsTogetherLive()) return null;
  const jobs = await openLinkedJobs(db, id);
  if (!jobs.length || !ownsAll(req, jobs)) return null;
  const fees = await feesByHome(jobs, id, new Date());
  // `place`: where, when they are not all at one home.
  const shown = jobs.map((j) => ({ id: j.id, service: j.service_type, start: j.window_start, price: j.price, place: fees.length > 1 ? j.address : null }));
  return { stamp: stampOf(jobs, fees), feeVisitIds: fees.map((f) => f.id), day: dateOnlyString(jobs[0].scheduled_date), jobs: shown.sort((a, b) => String(a.start).localeCompare(String(b.start))) };
}

// The jobs one text can stand for: those whose text goes to the same people. `notice`: [messageType, purpose], a cancellation's
// when left out.
async function textGroups(jobs, notice = []) {
  const reminders = require('./appointment-reminders');
  const groups = new Map();
  for (const { id } of jobs) {
    const to = await reminders.cancellationRecipientKey(id, ...notice);
    groups.set(to, [...(groups.get(to) || []), id]);
  }
  return [...groups.values()];
}

async function cancelInOneTransaction({ req, id, stamp, waived, groups, day, notifyCustomer, notes, stillTrue }) {
  const { transitionJobStatus, nextClaimTs } = require('./job-status');
  const tokens = new Map(groups.flatMap((ids) => { const token = nextClaimTs(); return ids.map((one) => [one, token]); }));
  return db.transaction(async (trx) => {
    // House order: the customer, the day's lock (an Unlink takes it too), then the visits.
    await trx('customers').where({ id: day.customer_id }).forKeyShare().first('id');
    await require('./linked-day-jobs').lockDay(trx, day.customer_id, dateOnlyString(day.scheduled_date));
    await trx('scheduled_services').whereIn('id', [...tokens.keys()]).orderBy('id').forUpdate().select('id');
    const jobs = await openLinkedJobs(trx, id);
    if (!jobs.length || jobs.length !== tokens.size || jobs.some((j) => !tokens.has(j.id)) || !ownsAll(req, jobs)) throw refuse(LIST_CHANGED);
    // The fee as it stands with the jobs held, not as it stood when the window opened.
    const fees = await feesByHome(jobs, id, new Date());
    if (stampOf(jobs, fees) !== stamp || !(await stillTrue(trx))) throw refuse(LIST_CHANGED);
    // Nothing due now is nothing due later, whatever changes before the fee step runs.
    const asked = fees.filter((fee) => fee.terms !== NOTHING_DUE);
    const owing = asked.map((fee) => fee.id).filter((one) => !waived.includes(one));
    for (const fee of fees) {
      await trx('scheduled_services').whereIn('id', fee.ids).update({ cancel_fee_visit_id: owing.includes(fee.id) ? fee.id : NO_FEE });
    }
    for (const job of jobs) {
      await transitionJobStatus({
        jobId: job.id, fromStatus: job.status, toStatus: 'cancelled', transitionedBy: req.technicianId, notes, trx,
        notifyCustomer: notifyCustomer === false ? 'caller_suppress' : 'caller', cancelNoticeToken: tokens.get(job.id),
      });
    }
    return {
      tokens, owing, partlyWaived: owing.length > 0 && owing.length < asked.length,
      restorations: new Map(jobs.map((j) => [j.id, j.restorations])),
    };
  });
}

// When each job was last cancelled. Jobs cancelled together have the same moment: one transaction wrote them all.
async function cancelMoments(ids) {
  const rows = await db('job_status_history').whereIn('job_id', ids).where({ to_status: 'cancelled' }).whereNot({ from_status: 'cancelled' })
    .groupBy('job_id').select('job_id', db.raw('max(transitioned_at)::text as moment'));
  return new Map(rows.map((row) => [row.job_id, row.moment]));
}

async function reclaim(ids, tokens) {
  const token = require('./job-status').nextClaimTs();
  await db('appointment_reminders').whereIn('scheduled_service_id', ids).where({ cancellation_notice_at: tokens.get(ids[0]) }).update({ cancellation_notice_at: token });
  for (const id of ids) tokens.set(id, token);
}

// One text per group, read again in case contacts changed meanwhile. The first problem is the one the window shows.
async function tellCustomer(groups, tokens, sendNotification) {
  const reminders = require('./appointment-reminders');
  const outcomes = [];
  const now = [];
  for (const group of groups) {
    const [first, ...apart] = await textGroups(group.map((id) => ({ id })));
    now.push(first, ...apart);
    // Its own claim, or the first text would count as this one too.
    for (const ids of apart) await reclaim(ids, tokens);
  }
  for (const ids of now) {
    const outcome = {};
    if (ids.length > 1) await reminders.handleSeriesCancellation(ids, ids[0], { sendNotification, claimToken: tokens.get(ids[0]), outcome });
    else {
      // The cancel saved a claim on the text only with that switch on (GATE_CANCEL_NOTICE_HOOK).
      const claim = { scheduled_service_id: ids[0], cancellation_notice_at: tokens.get(ids[0]) };
      const held = await db('appointment_reminders').where(claim).first('id');
      await reminders.handleCancellation(ids[0], { sendNotification, claimToken: held && tokens.get(ids[0]), outcome });
    }
    outcomes.push(outcome);
  }
  return sendNotification ? outcomes.find((o) => o.notificationSent === false) || outcomes[0] : null;
}

// What each cancelled job still owes on its own. A failure is logged and the next job still runs. `owing`: the jobs whose fee
// may be charged; the others are waived by name. `restorations`: a visit put back since this cancel is left alone.
async function finishEach(req, ids, { owing, restorations }, notes) {
  const { runVisitCancellationFollowThrough } = require('./visit-cancellation-followthrough');
  for (const id of ids) {
    try {
      const step = { targetIds: [id], actorId: req.technicianId, waiveFee: !owing.some((one) => same(one, id)), reason: notes || null, source: 'admin-dispatch-linked' };
      const run = async () => {
        const cancelFence = { visitId: id, restorations: restorations.get(id), hits: [] };
        await runVisitCancellationFollowThrough({ ...step, cancelFence });
        return cancelFence.hits;
      };
      const putBack = (hits) => hits.some((hit) => /^visit_(is_|restored|missing)/.test(hit));
      let hits = await run();
      if (hits.length && !putBack(hits)) hits = await run(); // busy, or a step failed: once more, still only for this cancel
      if (putBack(hits)) continue;
      // The fence keeps a failed step quiet for a sweep. There is none here, so the office hears.
      if (hits.length) await require('./appointment-card-request').alertUnresolvedCancellationFee({ scheduledServiceId: id, outcome: { released: false, reason: 'fee_step_error' } });
      await require('./recurring-series-cancel-reseed').runPostCancelSeriesReseed({ db, serviceId: id, source: 'admin-dispatch-status-cancel' });
      await require('./post-visit-followup').cancelPendingFollowupsForVisit(id, 'visit_cancelled');
    } catch (err) {
      logger.error(`[linked-visits-cancel] follow-through failed for ${id}: ${err.message}`);
    }
  }
}

// The office's bell for a technician's cancel, and the customer's activity line: one each. `status` is what the visit was.
async function recordFor(req, { id, status }, count, partlyWaived) {
  const svc = await db('scheduled_services as s').leftJoin('customers as c', 'c.id', 's.customer_id').leftJoin('technicians as t', 't.id', 's.technician_id')
    .where('s.id', id).first('s.*', 'c.first_name', 't.name as tech_name');
  await require('./tech-cancel-visit').tellOfficeOfCancel(req, { ...svc, status }, { toStatus: 'cancelled', linkedVisits: count, partlyWaived });
  await db('activity_log').insert({
    admin_user_id: req.technicianId, customer_id: svc.customer_id, action: 'status_changed', description: `${count} linked appointments cancelled for ${svc.first_name}`,
  });
}

// The same request again after its answer was lost: the jobs it names, already cancelled together. What they still owe runs
// again (each step is safe to repeat; an unsent text is the sweep's). Null when this is a new cancel; refused when it answers
// the fee question differently from the one that went through.
async function doneBefore(req, id, stamp, waived) {
  const asked = new Map(stamp.split(';').map((part) => part.split('|')).filter(([one]) => /^[0-9a-f-]{36}$/i.test(one)).map((part) => [part[0], Number(part.at(-1))]));
  const ids = [...asked.keys()];
  const rows = await db('scheduled_services').whereIn('id', ids).where({ status: 'cancelled' }).whereNotNull('cancel_fee_visit_id')
    .select('id', 'customer_id', 'technician_id', 'cancel_fee_visit_id');
  const whole = rows.length > 1 && rows.length === ids.length && rows.some((r) => same(r.id, id)) && rows.every((r) => same(r.customer_id, rows[0].customer_id));
  if (!whole || !ownsAll(req, rows)) return null;
  // Cancelled apart, or put back since and cancelled again: that was another cancel.
  if (new Set((await cancelMoments(ids)).values()).size !== 1) return null;
  const { countRestorations } = require('./cancel-generation-fence');
  for (const one of ids) if (await countRestorations(db, one) !== asked.get(one)) return null;
  const waivedThen = (one) => rows.some((r) => same(r.id, one) && r.cancel_fee_visit_id === NO_FEE);
  const carriers = stamp.split(';').filter((part) => !part.includes('|') && !part.endsWith(NOTHING_DUE)).map((part) => part.split('/')[0]);
  if (carriers.some((one) => waivedThen(one) !== waived.includes(one))) throw refuse(LIST_CHANGED);
  return { ids, restorations: asked, owing: rows.filter((r) => same(r.cancel_fee_visit_id, r.id)).map((r) => r.id) };
}

/**
 * POST /admin/dispatch/:serviceId/cancel-together. Returns { ids, notice }; throws code 'jobs_changed' and changes nothing
 * when the jobs are no longer the ones shown. `stillTrue(trx)`: what else a card promised (Ask Waves: no bill, no fee), asked
 * with the jobs locked.
 */
async function cancelTogether(req, id, { stamp, notifyCustomer, notes, waiveFeeFor, stillTrue = async () => true }) {
  if (!linkedVisitsTogetherLive() || typeof stamp !== 'string') throw refuse(LIST_CHANGED);
  const waived = Array.isArray(waiveFeeFor) ? waiveFeeFor : [];
  if (req.body?.waiveCardHoldFee === true && !waived.length) throw refuse(LIST_CHANGED); // waived, without saying for which job
  const before = await doneBefore(req, id, stamp, waived);
  if (before) {
    await finishEach(req, before.ids, before, notes);
    return { ids: before.ids, notice: null };
  }
  const jobs = await openLinkedJobs(db, id);
  if (!jobs.length) throw refuse(LIST_CHANGED);
  const groups = await textGroups(jobs);
  const done = await cancelInOneTransaction({
    req, id, stamp, waived, groups, day: jobs[0], notifyCustomer, notes, stillTrue,
  });
  // The jobs are cancelled by now: a failed text never keeps the fee, the tracker and the records from being finished.
  const notice = await tellCustomer(groups, done.tokens, notifyCustomer !== false).catch((err) => {
    logger.error(`[linked-visits-cancel] cancellation text failed for ${id}: ${err.message}`);
    return notifyCustomer === false ? null : { notificationSent: false, notificationError: 'The cancellation text could not be sent.' };
  });
  const ids = jobs.map((j) => j.id);
  await finishEach(req, ids, done, notes);
  await recordFor(req, jobs.find((j) => same(j.id, id)), ids.length, done.partlyWaived);
  return { ids, notice };
}

/** True when `id` owes no late-cancel fee: waived, now or when it was cancelled together, or another job carries its home's one
 * fee. A failed read throws. */
async function noFeeOn(id, waived) {
  if (waived) return true;
  const row = await db('scheduled_services').where({ id }).first('cancel_fee_visit_id');
  return Boolean(row?.cancel_fee_visit_id) && !same(row.cancel_fee_visit_id, id);
}

/** `ids` and the jobs cancelled together with them that have no reminder of their own (two at one start share one), or [] when
 * they were not cancelled together. */
async function cancelledWith(ids) {
  const [first] = await db('scheduled_services').whereIn('id', ids).whereNotNull('cancel_fee_visit_id').select('id', 'customer_id', 'scheduled_date');
  if (!first) return [];
  const others = await db('scheduled_services as s').where({ 's.customer_id': first.customer_id, 's.scheduled_date': first.scheduled_date, 's.status': 'cancelled' })
    .whereNotNull('s.cancel_fee_visit_id').whereNotIn('s.id', ids)
    .whereNotExists(db('appointment_reminders as r').whereRaw('r.scheduled_service_id = s.id')).select('s.id');
  const moments = await cancelMoments([first.id, ...others.map((other) => other.id)]);
  return [...ids, ...others.map((other) => other.id).filter((one) => moments.get(one) === moments.get(first.id))];
}

/** What the one text calls these jobs, without any put back since, or null when they were not cancelled together. `namesOf`: a visit's services as the customer reads them. */
// These visits' services in one phrase, each named once.
async function servicesOf(rows, namesOf) {
  const all = [];
  for (const row of rows) all.push(...await namesOf(row.id, row.service_type));
  const names = [...new Set(all)];
  if (names.length === 1) return rows.length > 1 ? `${rows.length} ${names[0]} visits` : names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

async function linkedServices(ids, namesOf) {
  const rows = await db('scheduled_services').whereIn('id', ids).whereNotNull('cancel_fee_visit_id').orderBy(['window_start', 'id']).select('id', 'service_type');
  return rows.length ? servicesOf(rows, namesOf) : null;
}

module.exports = { OPEN, UNDER_WAY, cancelOffer, cancelTogether, noFeeOn, cancelledWith, linkedServices, openLinkedJobs, ownsAll, textGroups, servicesOf };
