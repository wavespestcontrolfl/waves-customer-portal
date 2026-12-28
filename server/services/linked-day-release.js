'use strict';

/**
 * Sending a customer's linked jobs together (GATE_LINKED_JOBS_ONE_INVOICE, owner 2026-12-24): once no linked job of the
 * day is still open, the finished ones held by linked-day-hold.js become one invoice, one charge, one text, one email.
 *
 * One row per customer and day (linked_day_groups) is looked at whenever its next_check_at comes due: at once when a job
 * is held, then every 30 seconds while a linked job is open. So every way a job stops being open counts, the same one:
 * closed, cancelled, moved, skipped, no-show or unlinked. Nothing is sent by the clock: a group still waiting when its
 * day ends stays until the office sends it (send_requested_at), and the office is told the next morning (linked-day-alerts.js).
 *
 * Billing order: ONE transaction puts every job's lines on one invoice and marks each job billed on it. Then the first
 * job (the anchor) carries on with its own saved close-out and finds that invoice, so account credit, Auto Pay, the
 * accepted-price cap, a decline and the pay link are the ordinary close-out's own code, run once. Each step is safe to
 * repeat after a crash: the invoice exists or not, and a finished close-out answers instead of running again.
 *
 * Runs with the gate off too, so a held job is never stranded.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { countedServices } = require('./service-phrase');
const LinkedDayJobs = require('./linked-day-jobs');
const Messages = require('./linked-day-messages');
const Alerts = require('./linked-day-alerts');
const { completionStatusForService } = require('./completion-attempts');
const { acquireScheduledInvoiceMintLock } = require('./scheduled-invoice-mint');
const { etDateString } = require('../utils/datetime-et');
const { invoiceDueBaseDay } = require('../utils/invoice-due-base-day');

const LEASE_MS = 10 * 60000;
const WAIT_MS = 30000;
const GROUP_COLUMNS = ['*', db.raw("to_char(service_date, 'YYYY-MM-DD') as day")];
const later = (ms) => new Date(Date.now() + ms);
const parsed = (value) => (typeof value === 'string' ? JSON.parse(value) : value) || {};
const waiting = (reason) => Object.assign(new Error(reason), { wait: true });
const jobsOf = (group, conn = db) => conn('linked_day_jobs').where({ group_id: group.id }).orderBy('linked_day_jobs.created_at').orderBy('scheduled_service_id');
const setJobs = (conn, ids, patch) => conn('linked_day_jobs').whereIn('scheduled_service_id', ids).update({ ...patch, updated_at: new Date() });

async function savedActor({ actor = {} }) {
  const technician = actor.technicianId ? await db('technicians').where({ id: actor.technicianId }).first() : null;
  return { ...actor, technician: technician || null };
}

/** Carry on a saved close-out in one of its roles (complete-scheduled-service.js). It is done only when it answers 200. */
async function resume(job, role, { context = {}, body = {} } = {}) {
  const { state } = await completionStatusForService({ serviceId: job.scheduled_service_id, idempotencyKey: job.idempotency_key });
  if (state === 'running') throw waiting('close-out still running');
  const submission = parsed(job.submission);
  // Marked free by the office while it waited: this run bills nothing for it.
  const free = Boolean(await db('visit_billing_dispositions').where({ scheduled_service_id: job.scheduled_service_id, disposition: 'intentionally_free' }).first('id'));
  const result = await require('./complete-scheduled-service').completeScheduledService({
    serviceId: job.scheduled_service_id, idempotencyKey: job.idempotency_key, body: { ...submission.body, ...body },
    actor: await savedActor(submission), capturedCompletedAt: submission.capturedCompletedAt || null,
  }, null, { ...context, role, free, requestHash: job.request_hash });
  if (result?.status !== 200) throw new Error(`${role} close-out of visit ${job.scheduled_service_id} answered ${result?.status} (${result?.body?.code})`);
  // Before the job counts as done, so a failed alert is tried again.
  if (role === 'solo') await Alerts.reportUnsentInvoice(job.scheduled_service_id);
  if (role !== 'hold') await setJobs(db, [job.scheduled_service_id], { submission: null });
}

/**
 * Jobs still to be billed that are no longer finished (the visit was put back or cancelled by hand): nothing of them is
 * billed or sent, and their close-outs end as an ordinary one's has by then, so none holds up the customer's billing type.
 */
async function letGo(trx, ids) {
  await trx('service_completion_attempts').whereIn('service_id', ids).where({ status: 'side_effects_pending' }).update({ status: 'succeeded', error: null, updated_at: new Date() });
  await trx('linked_day_jobs').whereIn('scheduled_service_id', ids).del();
}

/**
 * The office said yes to prices (none, for a job that had none) that are not the same any more, to a bill that Auto Pay
 * would now charge, or its invoice was voided: nothing goes out on that yes, and Send is there again. `jobs` are the day's as they are now. Not once the
 * shared invoice is made, nor for a job alone that has its invoice.
 */
async function askAgain(trx, { id }, jobs = []) {
  const group = await trx('linked_day_groups').where({ id }).first('id', 'customer_id', 'send_requested_at', 'anchor_service_id');
  if (!group.send_requested_at || group.anchor_service_id) return false;
  const confirmed = await jobsOf(group, trx).whereIn('state', ['held', 'releasing', 'solo']).whereNotNull('submission')
    .whereNotExists(trx('invoices as i').whereRaw('i.scheduled_service_id = linked_day_jobs.scheduled_service_id').whereNotIn('i.status', ['void', 'canceled', 'cancelled']));
  const saidYesTo = (row) => (row.amount == null ? null : Number(row.amount));
  const changed = confirmed.some((row) => jobs.some((job) => String(job.id) === String(row.scheduled_service_id) && LinkedDayJobs.sendPrice(job) !== saidYesTo(row)));
  const newlyCharged = confirmed.some((row) => parsed(row.submission).saidAutopay === false) && (await LinkedDayJobs.autopayOf(trx, group.customer_id)).autopay;
  if (!changed && !newlyCharged) return false;
  await setJobs(trx, confirmed.map((row) => row.scheduled_service_id), { state: 'held', amount: null });
  await trx('linked_day_groups').where({ id }).update({ status: 'open', send_requested_at: null, send_requested_by: null });
  return true;
}

/**
 * What goes out now, decided under the day's lock, so no Link, Unlink or close-out can change it meanwhile. Moves the
 * jobs that go together to 'releasing' and the ones that go alone to 'solo'. True = still waiting for an open job.
 */
const decide = (groupId) => db.transaction(async (trx) => {
  const peek = await trx('linked_day_groups').where({ id: groupId }).first(...GROUP_COLUMNS);
  await LinkedDayJobs.lockDay(trx, peek.customer_id, peek.day);
  const group = await trx('linked_day_groups').where({ id: groupId }).forUpdate().first();
  const [day] = await LinkedDayJobs.loadDays(trx, [peek.day], peek.customer_id);
  if (await askAgain(trx, group, day?.jobs)) return true;
  if (group.status !== 'open') return false;
  const held = await jobsOf(group, trx).join('scheduled_services as s', 's.id', 'linked_day_jobs.scheduled_service_id')
    .where('linked_day_jobs.state', 'held').select('linked_day_jobs.scheduled_service_id as id', 'linked_day_jobs.closed_at', 's.status');
  // Closed since step() looked: its own work (report, photos) ends first.
  if (held.some((h) => h.status === 'completed' && !h.closed_at)) throw waiting('a close-out is still running');
  const finished = held.filter((h) => h.status === 'completed').map((h) => h.id);
  await letGo(trx, held.filter((h) => h.status !== 'completed').map((h) => h.id));
  const together = finished.filter((id) => day?.linked.has(String(id)));
  const stillOpen = Boolean(day?.jobs.some((job) => day.linked.has(String(job.id)) && job.status !== 'completed'));
  // A day that is over sends nothing by itself, not even one job left on its own.
  if (!group.send_requested_at && peek.day !== etDateString()) return finished.length > 0;
  const waits = !group.send_requested_at && together.length > 0 && stillOpen;
  const alone = waits || together.length > 1 ? finished.filter((id) => !together.includes(id)) : finished;
  await setJobs(trx, alone, { state: 'solo' });
  if (waits) return true;
  if (together.length > 1) {
    await setJobs(trx, together, { state: 'releasing' });
    await trx('linked_day_groups').where({ id: group.id }).update({ status: 'releasing' });
  } else if (group.send_requested_at) {
    await trx('linked_day_groups').where({ id: group.id }).update({ status: 'sent', sent_at: new Date() });
  }
  return false;
});

/** One job's lines at its own accepted price: [] = nothing owed (prepaid, free), null = it must bill by itself. */
async function linesOf(trx, job, member, customer, tagHome) {
  const price = job.billsAlone || job.status !== 'completed' || LinkedDayJobs.repriced(job) ? null : LinkedDayJobs.jobPrice(job);
  if (price == null) return null;
  if (price === 0) return { lineItems: [], net: 0 };
  const built = await require('./visit-completion-invoice').buildMemberLines({
    ...job, record_id: member.id, record_status: member.status, record_notes: parsed(member.structured_notes),
  }, customer, trx);
  if (built.state) return null;
  const net = Math.round(built.lineItems.reduce((sum, line) => sum + Number(line.amount ?? line.quantity * line.unit_price), 0) * 100) / 100;
  if (net < 0 || net > price + 0.005) return null;
  return { net, lineItems: tagHome && job.property_id ? built.lineItems.map((line) => ({ ...line, property_id: job.property_id })) : built.lineItems };
}

/** The members of a group under the locks every invoice for a visit takes, in their order: mint, customer, visit. */
async function lockMembers(trx, group) {
  const ids = (await jobsOf(group, trx).where({ state: 'releasing' })).map((job) => job.scheduled_service_id).sort();
  for (const id of ids) await acquireScheduledInvoiceMintLock(trx, id);
  await trx.raw('SELECT id FROM customers WHERE id = ? FOR NO KEY UPDATE', [group.customer_id]);
  await trx('scheduled_services').whereIn('id', ids).orderBy('id').forUpdate().select('id');
  const customer = await trx('customers').where({ id: group.customer_id }).first();
  const records = await trx('service_records as r').join('linked_day_jobs as j', 'j.service_record_id', 'r.id')
    .whereIn('j.scheduled_service_id', ids).select('r.id', 'r.status', 'r.structured_notes', 'j.scheduled_service_id');
  const [day] = await LinkedDayJobs.loadDays(trx, [group.day], group.customer_id);
  const jobs = (day?.jobs || []).filter((job) => ids.includes(job.id));
  const homes = new Set(jobs.map((job) => job.property_id).filter(Boolean));
  if (await askAgain(trx, group, jobs)) return null;
  const members = [];
  for (const job of jobs) {
    const record = records.find((row) => row.scheduled_service_id === job.id);
    members.push({ id: job.id, recordId: record?.id, bill: record ? await linesOf(trx, job, record, customer, homes.size > 1) : null });
  }
  // A job no longer on the day (moved after it was finished) goes out by itself.
  return [...members, ...ids.filter((id) => !jobs.some((job) => job.id === id)).map((id) => ({ id, bill: null }))];
}

async function putOnOneInvoice(trx, group, billed) {
  const [anchor, ...riders] = billed;
  const invoice = await require('./invoice').create({
    database: trx, customerId: group.customer_id, scheduledServiceId: anchor.id, serviceRecordId: anchor.recordId,
    serviceDate: group.day, dueDate: invoiceDueBaseDay(group.day), title: countedServices(billed.length), lineItems: billed.flatMap((member) => member.bill.lineItems),
    trustedStoredDiscountSources: ['scheduled_service'],
  });
  if (invoice.payer_id) throw new Error('Bill-To changed while the invoice was made');
  await trx('visit_billing_dispositions').insert(riders.map((member) => ({
    scheduled_service_id: member.id, service_record_id: member.recordId, disposition: 'billed_elsewhere', invoice_id: invoice.id,
    reason: 'Billed with the same day\'s linked jobs',
  }))).onConflict('scheduled_service_id').merge();
  return invoice.id;
}

/** The office voided the shared invoice before it was sent: the jobs are billed again, as they are now. */
async function startOverIfVoided(group) {
  const { invoice_id: invoiceId, anchor_service_id: anchorId } = await db('linked_day_groups').where({ id: group.id }).first('invoice_id', 'anchor_service_id');
  const bill = invoiceId && await db('invoices').where({ id: invoiceId }).whereIn('status', ['void', 'canceled', 'cancelled']).first('id');
  if (!bill || !await db('linked_day_jobs').where({ scheduled_service_id: anchorId }).whereNotNull('submission').first('group_id')) return;
  await db.transaction(async (trx) => {
    await trx('visit_billing_dispositions').where({ invoice_id: invoiceId, disposition: 'billed_elsewhere' }).del();
    await trx('linked_day_jobs').where({ group_id: group.id, state: 'billed' }).update({ state: 'releasing', amount: null, invoice_id: null, updated_at: new Date() });
    await trx('linked_day_groups').where({ id: group.id, lease_token: group.lease_token }).update({ anchor_service_id: null, invoice_id: null });
  });
}

/** Once per group: which jobs share the bill, and the bill. One billable job needs no shared invoice: its own close-out makes it. True = the office has to say yes again. */
const makeInvoice = (group) => db.transaction(async (trx) => {
  const members = await lockMembers(trx, group);
  if (!members) return true;
  const current = await trx('linked_day_groups').where({ id: group.id }).forUpdate().first('anchor_service_id', 'lease_token');
  if (current.lease_token !== group.lease_token) throw waiting('another worker has this group');
  if (current.anchor_service_id) return;
  const sharing = members.filter((member) => member.bill);
  const together = sharing.length > 1 ? sharing : [];
  await setJobs(trx, members.filter((member) => !together.includes(member)).map((member) => member.id), { state: 'solo' });
  if (!together.length) {
    await trx('linked_day_groups').where({ id: group.id }).update({ status: 'sent', sent_at: new Date() });
    return;
  }
  const billed = together.filter((member) => member.bill.lineItems.length);
  const invoiceId = billed.length > 1 ? await putOnOneInvoice(trx, group, billed) : null;
  for (const member of together) {
    await setJobs(trx, [member.id], { state: 'billed', amount: member.bill.net, invoice_id: member.bill.lineItems.length ? invoiceId : null });
  }
  await trx('linked_day_groups').where({ id: group.id }).update({ anchor_service_id: (billed[0] || together[0]).id, invoice_id: invoiceId });
});

/** The one text told the customer about every job: each record says so, as when a visit's recap already did. */
async function shareTextStatus(anchor, jobs) {
  const { structured_notes: notes } = await db('service_records').where({ id: anchor.service_record_id }).first('structured_notes');
  const status = parsed(notes).completionSmsStatus;
  if (!status) return;
  await db('service_records').whereIn('id', jobs.filter((job) => job !== anchor).map((job) => job.service_record_id)).update({
    structured_notes: db.raw("coalesce(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
      completionSmsStatus: ['sent', 'deferred'].includes(status) ? 'skipped_recap_sms_already_sent' : status,
    })]),
  });
}

/** The invoice is made: charge it and tell the customer once, then finish each job on it. */
async function sendTogether(groupId) {
  const group = await db('linked_day_groups').where({ id: groupId }).first(...GROUP_COLUMNS);
  if (group.status !== 'releasing') return;
  const jobs = await jobsOf(group).where({ state: 'billed' });
  const reports = await Messages.ensureReports(jobs);
  const url = await Messages.reportsUrl(group);
  const context = { groupId: group.id, day: group.day, count: jobs.length, reportsUrl: url };
  const bodies = jobs.map((job) => parsed(job.submission).body || {});
  const anchor = jobs.find((job) => job.scheduled_service_id === group.anchor_service_id);
  if (anchor.submission) {
    // Paid already: only the messages are left. Otherwise nobody is asked to pay for a job that has changed.
    const unpaid = await db('invoices').where({ id: group.invoice_id }).whereNotIn('status', ['paid', 'prepaid', 'processing']).first('id', 'customer_id');
    if (unpaid) await db.transaction((trx) => LinkedDayJobs.assertSharedBill(trx, unpaid));
    await resume(anchor, 'bill', { context, body: {
      customerRecapMode: null, requestReview: bodies.some((body) => body.requestReview === true), sendCompletionSms: bodies.some((body) => Boolean(body.sendCompletionSms)),
    } });
  }
  for (const job of jobs.filter((one) => one !== anchor && one.submission)) await resume(job, 'rider', { context });
  await shareTextStatus(anchor, jobs);
  await Messages.textContacts(group.customer_id, anchor, reports);
  await Messages.emailReports(group, { count: jobs.length, url, recordId: anchor.service_record_id });
  await Alerts.reportUnsentInvoice(anchor.scheduled_service_id);
  await db.transaction(async (trx) => {
    await setJobs(trx, jobs.map((job) => job.scheduled_service_id), { state: 'sent' });
    await trx('linked_day_groups').where({ id: group.id }).update({ status: 'sent', sent_at: new Date() });
  });
}

const letGoSoloReopened = (group) => db.transaction(async (trx) => {
  const reopened = await jobsOf(group, trx).join('scheduled_services as s', 's.id', 'linked_day_jobs.scheduled_service_id').where('linked_day_jobs.state', 'solo')
    .whereNotNull('linked_day_jobs.submission').whereNot('s.status', 'completed').select('s.id');
  await letGo(trx, reopened.map((job) => job.id));
});

/** Everything that can happen to one group now. Returns when to look again, or null. */
async function step(group) {
  // A close-out cut short by a restart finishes first, still quiet.
  for (const job of await jobsOf(group).where({ state: 'held' }).whereNull('closed_at')) await resume(job, 'hold');
  let waits = await decide(group.id);
  if ((await db('linked_day_groups').where({ id: group.id }).first('status')).status === 'releasing') {
    await startOverIfVoided(group);
    waits = await makeInvoice(group) || waits;
  }
  await letGoSoloReopened(group);
  // One job that cannot go out by itself yet never keeps the others from the customer.
  const failures = [];
  const attempt = (work) => work.catch((err) => failures.push(err));
  for (const job of await jobsOf(group).where({ state: 'solo' }).whereNotNull('submission')) await attempt(resume(job, 'solo'));
  await attempt(sendTogether(group.id));
  if (failures.length) throw failures[0];
  if (!waits) return null;
  return group.day === etDateString() ? later(WAIT_MS) : Alerts.remindOffice(group);
}

async function claim(id) {
  const token = crypto.randomUUID();
  const until = later(LEASE_MS);
  const [group] = await db('linked_day_groups').where({ id }).where('next_check_at', '<=', new Date())
    .where((q) => q.whereNull('lease_until').orWhere('lease_until', '<', new Date()))
    .update({ lease_token: token, lease_until: until, next_check_at: until }).returning(GROUP_COLUMNS);
  return group || null;
}

/** Look again at `next`, unless a close-out asked for it sooner while this one ran. */
const finish = (group, next, patch) => db('linked_day_groups').where({ id: group.id, lease_token: group.lease_token }).update({
  ...patch, lease_token: null, lease_until: null, next_check_at: db.raw('case when next_check_at = lease_until then ?::timestamptz else next_check_at end', [next]),
});

async function release(id) {
  const group = await claim(id);
  if (!group) return;
  try {
    const next = await step(group);
    if (!next) await Alerts.settle(group);
    await finish(group, next, { tries: 0, last_error: null });
  } catch (err) {
    const tries = err.wait ? group.tries : group.tries + 1;
    if (!err.wait) logger.error(`[linked-day] group ${id} not sent yet (try ${tries}): ${err.code || err.message}`);
    await Alerts.reportFailure(group, tries);
    await finish(group, later(err.wait ? WAIT_MS : Math.min(30 * 60000, 60000 * 2 ** tries)), { tries, last_error: String(err.message).slice(0, 500) });
  }
}

/** Every few seconds from server/index.js. */
async function releaseDueGroups({ limit = 5 } = {}) {
  const due = await db('linked_day_groups').where('next_check_at', '<=', new Date())
    .where((q) => q.whereNull('lease_until').orWhere('lease_until', '<', new Date())).orderBy('next_check_at').limit(limit).pluck('id');
  for (const id of due) await release(id);
  return due.length;
}

module.exports = { releaseDueGroups };
