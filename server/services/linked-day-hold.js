'use strict';

/**
 * Holding a finished linked job (GATE_LINKED_JOBS_ONE_INVOICE): its close-out saves the work and stops there. No
 * invoice, credit, charge, customer text or email until the customer's last linked job of the day is done and
 * linked-day-release.js sends them all together. Called only by complete-scheduled-service.js.
 *
 * The hold is written in the SAME transaction as the service record, so nothing after it can bill the job first, and a
 * rolled-back close-out leaves no hold.
 */
const db = require('../models/db');
const logger = require('./logger');
const LinkedDayJobs = require('./linked-day-jobs');
const { withoutPhotoBytes, releaseCompletionAttemptForResume, hashCompletionRequest, resumeHashMatches } = require('./completion-attempts');
const { etDateString } = require('../utils/datetime-et');

/**
 * What one run of the close-out does. `linked` = a job linked-day-release.js carries on, in its role:
 *   hold  = finish a held close that was cut short, still quiet;   solo = send it by itself, as an ordinary close does;
 *   bill  = the one job whose invoice, charge and text speak for all of them;
 *   rider = a job on that invoice: only what is its own is left (its home's report for its own contacts, watering advice).
 * `free` = the office made the job free while it waited: this run bills nothing for it (`noBill`), but still tells the customer.
 * `photosFirst` = the saved close-out keeps no photo bytes, so the photos are stored with the record (`photosDone`); one of
 * a linked job that fails is tried once more after it, as an ordinary close's is, and never stops the technician.
 * `scoresPhotos` = the photos are scored once, when the job is closed: not again when it is billed or sent.
 * `referralLater` = a customer's first-visit reward is looked at when each job goes out, a rider's too.
 * `quiet` = no bill, charge or customer message from this run; hold() sets it, with `held`, when it holds the job.
 */
function runOf(linked, packetEffects, packetRecords = false) {
  const role = linked?.role;
  return {
    ...linked,
    replay: packetEffects || Boolean(linked), // of a committed record: its intake rules were met then
    held: role === 'hold',
    quiet: packetEffects || role === 'hold' || role === 'rider',
    get noBill() { return this.quiet || this.free === true; },
    get photosFirst() { return packetRecords || Boolean(this.day); },
    photosDone(result) { return !(this.day && result.failed > 0); },
    scoresPhotos: (photos) => Array.isArray(photos) && photos.length > 0 && (!linked || role === 'hold'),
    photosHash: (packet) => packet?.verifiedTreeShrubPhotosHash || null, // none: the stored photos are scored
    get referralLater() { return packetEffects || this.held; },
    noReportEmail: packetEffects || role === 'hold',
    bills: role === 'bill',
    rides: role === 'rider',
    shared: role === 'bill' || role === 'rider',
    serviceName: role === 'bill' ? `${linked.count} Waves services` : null,
  };
}

/**
 * The customer's day when this close is one of its linked jobs, else null: it goes out by itself, as it always has.
 * `exceptions`: what makes it more than a plain close-out; any one is enough. Read before the record transaction. A read that fails is "null": a job is never lost to a hold nobody decided.
 */
async function dayToHold(svc, exceptions) {
  if (exceptions.some(Boolean) || !svc.customer_id || !LinkedDayJobs.linkedJobsLive()) return null;
  try {
    const [day] = await LinkedDayJobs.loadDays(db, [etDateString()], svc.customer_id);
    return day && !day.locked && day.linked.has(String(svc.id)) ? day : null;
  } catch (err) {
    logger.error(`[linked-day] could not read the linked jobs of visit ${svc.id}; it goes out by itself (${err.code || err.name || 'error'})`);
    return null;
  }
}

/** In the record transaction: holds the job (run.held, run.quiet), unless the day's group is already going out. */
async function hold(trx, run, { svc, record, attempt, input, body }) {
  if (!run.day) return;
  const [group] = await trx('linked_day_groups').insert({ customer_id: svc.customer_id, service_date: run.day.day })
    .onConflict(['customer_id', 'service_date']).merge({ updated_at: new Date(), next_check_at: new Date() }).returning('*');
  if (group.status !== 'open' || group.send_requested_at) return;
  const { techRole, technicianId } = input.actor || {};
  const submission = { body: withoutPhotoBytes(body), actor: { techRole, technicianId }, capturedCompletedAt: input.capturedCompletedAt || null };
  await trx('linked_day_jobs').insert({
    scheduled_service_id: svc.id, group_id: group.id, service_record_id: record.id, state: 'held', closed_at: null,
    idempotency_key: attempt.idempotency_key, request_hash: attempt.request_hash, submission: JSON.stringify(submission),
  }).onConflict('scheduled_service_id').merge();
  Object.assign(run, { held: true, quiet: true, noReportEmail: true });
}

/** The day's links as they stand, in nobody's name, so a later change of route or time cannot split a group that already has a finished job. */
async function saveLinks(day) {
  // The office's answer for a job whose partner is still on another day waits for it (linked-visit.js), unless the job is on this invoice.
  const waits = (job) => job.said_by && job.said_invoice != null && !day.linked.has(String(job.id));
  const unanswered = (day?.jobs || []).filter((job) => job.choice == null && !job.ownInvoice && !waits(job));
  if (!unanswered.length) return;
  await db('linked_day_choices')
    .insert(unanswered.map((job) => ({ scheduled_service_id: job.id, service_date: day.day, linked: day.linked.has(String(job.id)), chosen_by: null })))
    .onConflict('scheduled_service_id').merge()
    .where((q) => q.where('linked_day_choices.service_date', '<>', day.day).orWhereNull('linked_day_choices.linked'))
    .catch((err) => logger.warn(`[linked-day] links not saved for ${day.day} (${err.code || err.name || 'error'})`));
}

/**
 * The held close-out has finished everything that is not a bill or a message. Its attempt stays open for
 * linked-day-release.js to bill and send later. The office can still link and unlink. Returns the close-out's answer.
 */
async function closed(run, { svc, attempt, payload }) {
  await db('linked_day_jobs').where({ scheduled_service_id: svc.id }).update({ closed_at: new Date(), updated_at: new Date() });
  await saveLinks(run.day);
  await releaseCompletionAttemptForResume(attempt, new Error('held_with_linked_jobs'));
  return { status: 200, body: { ...payload, completionSmsStatus: 'waiting_linked_jobs', linkedHold: true } };
}

/**
 * The answer to a second tap on a held job: it is saved, and nothing runs again. Other details than the saved ones are
 * refused in the words an ordinary close uses. Null when the job is not held.
 */
async function heldReply(conn, serviceId, submittedBody) {
  const job = await conn('linked_day_jobs').where({ scheduled_service_id: serviceId }).whereNotNull('submission').first('service_record_id', 'request_hash');
  if (job && !resumeHashMatches(job.request_hash, hashCompletionRequest(submittedBody))) {
    return { action: 'conflict', status: 409, payload: { error: 'Service completion has committed with a different completion payload.', code: 'completion_resume_payload_mismatch', serviceRecordId: job.service_record_id } };
  }
  return job ? { action: 'conflict', status: 200, payload: { success: true, serviceRecordId: job.service_record_id, invoiceId: null, invoiceTotal: null, completionSmsStatus: 'waiting_linked_jobs', linkedHold: true } } : null;
}

module.exports = { runOf, dayToHold, hold, closed, heldReply };
