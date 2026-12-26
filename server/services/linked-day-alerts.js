'use strict';

/**
 * What the office is told about a customer's linked jobs (GATE_LINKED_JOBS_ONE_INVOICE):
 *  - the morning after a day that ended with a linked job still open: the finished ones wait for the Send button in the
 *    "Same-day jobs" box, because nothing goes to a customer by the clock;
 *  - after three tries that failed: someone has to look;
 *  - the jobs are out but no text carried their invoice.
 * One row per group and reason (per invoice for the last); the first two close once its jobs are out, the last once it is sent. Raised by linked-day-release.js, which already
 * looks at every group; there is no other timer. A row that could not be written is tried again with the group's next look.
 */
const db = require('../models/db');
const { raiseAdminAlert, cutAtWord } = require('./admin-alert-compose');
const { closeAdminAlertKeys } = require('./admin-alert-episodes');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

const TRIES_BEFORE_ALERT = 3;
const MAX_NAME_CHARS = 28;
const keyOf = (kind, group) => `linked-jobs-${kind}:${group.id}`;
// The group's jobs whose bill or messages have not all gone out.
const unsent = (group) => db('linked_day_jobs').where({ group_id: group.id })
  .where((q) => q.whereIn('state', ['held', 'releasing', 'billed']).orWhereNotNull('submission')).orderBy('created_at').pluck('scheduled_service_id');

async function raise(kind, group, { visitId, action, why, link, doneWhen = 'linked_jobs_sent' }) {
  const customer = await db('customers').where({ id: group.customer_id }).first('first_name', 'last_name');
  const name = cutAtWord([customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || 'a customer', MAX_NAME_CHARS);
  const row = await raiseAdminAlert('billing', {
    area: 'Billing', action: action(name), why, severity: 'needs-you', who: 'person',
    link: link || `/admin/dispatch?tab=schedule&date=${group.day}&appointment=${visitId}`,
    subject: { type: 'customer', id: group.customer_id }, doneWhen,
  }, { dedupeKey: keyOf(kind, group), bell: true }); // billing rows are muted by default, and this one is the only word on it
  if (!row) throw new Error(`the ${kind} alert was not saved`);
}

/** A day that is over still has finished jobs waiting: tells the office at 7 AM. Returns when to look again, or null. */
async function remindOffice(group) {
  const morning = parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${group.day}T12:00`), 1))}T07:00`);
  if (Date.now() < morning.getTime()) return morning;
  const jobs = await unsent(group);
  await raise('waiting', group, {
    visitId: jobs[0],
    action: (name) => `Send ${jobs.length === 1 ? '1 finished job' : `${jobs.length} finished jobs`} to ${name}`,
    why: 'One of that day\'s linked jobs was not finished, so the reports and the invoice are waiting.',
  });
  return null;
}

// Voiding helps only while the shared invoice itself is not finished (linked-day-release.js startOverIfVoided).
const sharedBill = (group) => db('linked_day_groups as g').join('linked_day_jobs as j', 'j.scheduled_service_id', 'g.anchor_service_id')
  .where({ 'g.id': group.id }).whereNotNull('g.invoice_id').first(db.raw('j.submission is null as done'));

/** Never throws: the next failed try asks again. */
async function reportFailure(group, tries) {
  if (tries < TRIES_BEFORE_ALERT) return;
  try {
    const bill = await sharedBill(group);
    await raise('failed', group, {
      visitId: (await unsent(group))[0],
      action: (name) => `Check the same-day ${bill?.done ? 'reports' : 'invoice'} for ${name}`,
      why: [
        bill?.done && 'The bill is done, but not every report went out after 3 tries; it keeps trying by itself.',
        bill && 'Not sent after 3 tries; if one of the jobs was changed, void the invoice and a new one is made by itself.',
        'Not sent after 3 tries; it keeps trying by itself.',
      ].find(Boolean),
    });
  } catch (err) {
    require('./logger').error(`[linked-day] group ${group.id}: ${err.code || err.message}`);
  }
}

// 'sending' goes back to 'draft' when the send fails.
const isUnsent = (invoice) => ['draft', 'sending'].includes(invoice?.status) && !invoice.payer_id && require('./invoice-helpers').invoiceAmountDue(invoice) > 0;

/**
 * The job is out but its invoice reached nobody: no phone, texts off, or no text asked for. An ordinary close asks the
 * technician to collect at that moment; these are billed later, so the office is asked instead.
 */
async function reportUnsentInvoice(visitId) {
  const record = await db('service_records').where({ scheduled_service_id: visitId }).orderBy('created_at', 'desc').first('structured_notes');
  const notes = typeof record?.structured_notes === 'string' ? JSON.parse(record.structured_notes) : record?.structured_notes;
  if (notes?.completionSmsStatus === 'deferred') return;
  const invoice = await db('invoices').where({ scheduled_service_id: visitId, status: 'draft' }).orderBy('created_at', 'desc').first();
  if (!isUnsent(invoice)) return;
  await raise('unsent', invoice, {
    link: `/admin/invoices?invoice=${invoice.id}`, doneWhen: 'invoice_sent', action: (name) => `Send ${name} the same-day invoice`,
    why: 'The work is finished but no text with the pay link went out, so the invoice is still a draft.',
  });
}

/** Closes the row above once its invoice was sent, paid or voided. Hourly, with the report-only bills (scheduler.js). */
async function closeSentInvoices() {
  const prefix = keyOf('unsent', { id: '' });
  for (const key of await require('./admin-alert-episodes').openAdminAlertKeys(db, prefix)) {
    const invoice = await db('invoices').where({ id: key.slice(prefix.length) }).first();
    if (!isUnsent(invoice)) await closeAdminAlertKeys(db, [key], 'invoice_sent');
  }
}

/** Its jobs are out, or there is no finished job left to send. */
async function settle(group) {
  if (!(await unsent(group)).length) await closeAdminAlertKeys(db, [keyOf('waiting', group), keyOf('failed', group)], 'linked_jobs_sent');
}

module.exports = { remindOffice, reportFailure, reportUnsentInvoice, closeSentInvoices, settle };
