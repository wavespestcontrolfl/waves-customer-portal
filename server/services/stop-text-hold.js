'use strict';

/**
 * The finished-visit text waits for the last job at the stop (GATE_HOLD_STOP_TEXT, owner 2026-12-30: "The text message
 * went out. Should have held."). Only the text waits: the close-out, its bill, charge, report, report email and lawn
 * watering text go on as they always have.
 *
 * A stop is stop-reports.js's: one customer, saved address, ET day and technician, and the listed services. A close-out
 * that finds another job there still open, or another text waiting, saves its text here instead of sending it. The last
 * job's waits too, so only releaseDue() ever sends one: every few seconds it looks at the stop as it is now, and once no
 * job there is open it queues ONE text. Finished, skipped, cancelled, no-show and moved jobs all stop being open the same way.
 *
 * Nothing is sent by the clock (the linked jobs' rule, linked-day-release.js): a text leaves when the stop's last open job
 * is closed, on whatever day, or when the office presses Send in the "Same-day jobs" box. The office is told at 7 AM.
 *
 * A text that carries its own bill (a pay link, a card receipt, the linked jobs' one text) never waits.
 * Runs with the gate off too, so a saved text is never stranded.
 */
const db = require('../models/db');
const logger = require('./logger');
const { stopVisits, customerReport, toldCustomer, LINK, WAITS } = require('./stop-reports');
const { parseJsonObject } = require('./job-costing');
const { completionStatusForService } = require('./completion-attempts');
const { JOIN_INELIGIBLE_STATUSES, RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');
const { rowIsHeld } = require('./visit-hold');
const { isPlacedOrLegacyDateOnly } = require('./stops-ahead');
const { holdStopTextLive } = require('../config/feature-gates');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

const HOLDS = 'stop_text_holds';
const HELD = 'STOP_JOBS_OPEN';
const WAIT_MS = 30000;
const RETRY_MS = 5 * 60000;
// The text rail looks every five minutes: a text queued now can leave this much later.
const RAIL_MS = 10 * 60000;
const TRIES_BEFORE_ALERT = 3;
const TEMPLATE = 'linked_jobs_complete';
const later = (ms) => new Date(Date.now() + ms);
// Nothing waits for a visit that is off the route: put on hold by the customer, or not given a time yet. One being worked on always counts.
const onRoute = (visit) => ['en_route', 'on_site'].includes(visit.status) || (!rowIsHeld(visit) && isPlacedOrLegacyDateOnly(visit));
const isOpen = (visit) => !JOIN_INELIGIBLE_STATUSES.includes(visit.status) && onRoute(visit);

/** Whether a job of the stop is still open, or closed so recently that its close-out has not come to its own text yet. */
async function unfinished(visits, conn, states = ['running', 'resumable']) {
  if (visits.some(isOpen)) return true;
  for (const { id } of visits.filter(({ status }) => status === 'completed')) {
    if (states.includes((await completionStatusForService({ serviceId: id }, conn)).state)) return true;
  }
  return false;
}

/** A customer who takes no such texts is refused by the send itself, now, as ever. A failed read is no refusal. */
async function refusesText(input) {
  const { loadContactState, checkConsentForPurpose } = require('./messaging/validators/consent');
  const policy = require('./messaging/policy').resolvePolicy(input.audience, input.purpose);
  // On the channel the send would pick: a customer who chose the App gets it there with texts off.
  const channel = await require('./messaging/push-channel-routing').wantsAppFirst(input) ? 'push' : input.channel;
  const asked = { ...input, channel };
  const verdict = await checkConsentForPurpose(asked, policy, await loadContactState(asked));
  return !verdict.ok && verdict.code !== 'CONSENT_LOOKUP_FAILED';
}

const carriesBill = ({ metadata }, payLink) => payLink || metadata.original_message_type === 'service_complete_paid_receipt'
  || String(metadata.templateKey).startsWith('linked_jobs_');

async function waitsForStop(input, payLink) {
  // A review link rides only in a text without a report link, which never shares a stop's text.
  if (!holdStopTextLive() || carriesBill(input, payLink) || input.metadata.bundled_review_request_id) return false;
  try {
    const { own, others } = await stopVisits(input.appointmentId, db);
    if (!others.length || !own.report || !customerReport(own.report.notes)) return false;
    const held = await db(HOLDS).whereIn('scheduled_service_id', others.map(({ id }) => id)).pluck('scheduled_service_id');
    if (!held.length && !await unfinished(others, db)) return false;
    return !await refusesText(input);
  } catch (err) {
    // Waiting is the safe side: releaseDue() sends it within seconds when nothing there is open.
    logger.warn(`[stop-text] visit ${input.appointmentId}: could not read its stop, its text waits (${err.code || err.name || 'error'})`);
    return true;
  }
}

/** Sends a close-out's finished-visit text, or answers like the send window's own hold when it waits for the stop. */
async function sendOrHold(input, { payLink, send }) {
  if (!await waitsForStop(input, payLink)) return send();
  return { sent: false, blocked: true, deferred: true, code: HELD, reason: 'Waits for the other jobs at this stop', nextAllowedAt: null };
}

/** A send result the close-out puts away for later: the send window's (it names when), or this one's (it cannot). */
const isDeferred = (result) => !result.sent && result.deferred === true
  && (result.code === HELD || (result.code === 'QUIET_HOURS_HOLD' && Boolean(result.nextAllowedAt)));

/** What the record's notes say beside 'deferred'. */
const holdNotes = (result) => (result.code === HELD ? { [WAITS]: true } : {});

/**
 * Puts a deferred text away, in the transaction that marks its record 'deferred': on the scheduled rail, or here until
 * the stop is done. Answers the report link the home's own contacts are texted now: none while it waits here.
 */
async function putAway(trx, result, row, { visitId, recordId, reportUrl, contactReportUrl }) {
  if (result.code !== HELD) {
    await trx('sms_log').insert(row);
    return contactReportUrl;
  }
  const now = new Date();
  await trx(HOLDS).insert({
    scheduled_service_id: visitId, service_record_id: recordId, message: JSON.stringify(row), report_url: reportUrl, contact_report_url: contactReportUrl,
    next_check_at: now, send_requested_at: null, send_requested_by: null, tries: 0, created_at: now, updated_at: now,
  }).onConflict('scheduled_service_id').merge();
  return null;
}

/** The status staff are shown: a text that waits here is not one for the customer's messaging hours. */
const shownStatus = (notes) => (notes[WAITS] === true && notes.completionSmsStatus === 'deferred' ? 'waiting_stop_jobs' : notes.completionSmsStatus);

const alertKey = ({ customer_id: customerId, day }) => `stop-text-waiting:${customerId}:${day}`;

async function tellOffice(visit, why) {
  const { cutAtWord, raiseAdminAlert } = require('./admin-alert-compose');
  const customer = await db('customers').where({ id: visit.customer_id }).first('first_name', 'last_name');
  const name = cutAtWord([customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || 'a customer', 28);
  const row = await raiseAdminAlert('service', {
    area: 'Comms', action: `Send ${name} the finish text`, why, severity: 'needs-you', who: 'person',
    link: `/admin/dispatch?tab=schedule&date=${visit.day}&appointment=${visit.id}`,
    subject: { type: 'customer', id: visit.customer_id }, doneWhen: 'finish_text_sent',
  }, { dedupeKey: alertKey(visit), bell: true });
  if (!row) throw new Error('the waiting text alert was not saved');
}

// One alert for the customer's day: it stays while another stop of that day still waits.
async function closeAlert(visit) {
  const more = await db(`${HOLDS} as h`).join('scheduled_services as s', 's.id', 'h.scheduled_service_id')
    .where({ 's.customer_id': visit.customer_id, 's.scheduled_date': visit.day }).first('s.id');
  if (!more) await require('./admin-alert-episodes').closeAdminAlertKeys(db, [alertKey(visit)], 'finish_text_sent');
}

const mergeNotes = (trx, id, patch) => trx('service_records').where({ id }).update({
  structured_notes: trx.raw("COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]),
});

/** The one text for all of them, in the words the linked jobs' text uses: the link opens a report that lists the others. */
async function stopText({ count, day, customerId, reportUrl }) {
  const { dayWords } = require('./linked-day-messages');
  // Past the evening cutoff it arrives the next morning: "today" would be wrong by then.
  const { nextAllowedAt } = require('./messaging/validators/send-window').checkSendWindow({ channel: 'sms', audience: 'customer', purpose: 'service_completion' }, null, null, later(RAIL_MS));
  const arrives = new Date(nextAllowedAt || later(RAIL_MS));
  const { first_name: firstName } = await db('customers').where({ id: customerId }).first('first_name');
  const body = await require('./sms-template-renderer').renderSmsTemplate(TEMPLATE, {
    first_name: firstName || '', job_count: String(count), day: dayWords(day, etDateString(arrives)), reports_url: reportUrl,
  }, { workflow: TEMPLATE, entity_type: 'customer', entity_id: customerId }, { requiredVars: ['reports_url'] });
  // Switched off or broken in Settings: the first job's own text goes, and its report lists the others.
  return { body: body || null };
}

/** The sms_log row the scheduled rail sends now; the rail keeps the send window, consent, retries and the 'sent' marks. */
function smsRow({ message }, customerId, text) {
  // The customer of the visit now: two profiles can have been merged while it waited. The rail reads their phone.
  const row = { ...message, customer_id: customerId, scheduled_for: new Date() };
  if (!text?.body) return row;
  return { ...row, message_body: text.body, message_type: 'service_complete', metadata: JSON.stringify({ ...JSON.parse(row.metadata), template_key: TEMPLATE }) };
}

// The held texts whose report may still go to the visit's customer. A visit handed to another customer, or a report held
// back since: nothing goes, and 'failed' puts it on the office's list to send by hand.
async function sendable(trx, rows, customerId) {
  const records = await trx('service_records').whereIn('id', rows.map((row) => row.service_record_id)).forUpdate()
    .select('id', 'customer_id', 'scheduled_service_id', 'structured_notes');
  const good = rows.filter((row) => records.some((record) => record.id === row.service_record_id && record.customer_id === customerId
    && record.scheduled_service_id === row.scheduled_service_id && customerReport(parseJsonObject(record.structured_notes))));
  for (const row of rows.filter((one) => !good.includes(one))) {
    await mergeNotes(trx, row.service_record_id, { completionSmsStatus: 'failed', [WAITS]: false });
    await trx(HOLDS).where({ scheduled_service_id: row.scheduled_service_id }).del();
  }
  return good;
}

// The stop as it is now, under its customer's lock: { visit, all, holds }, or null when this text no longer waits.
async function readStop(trx, id) {
  const visit = await trx(`${HOLDS} as h`).join('scheduled_services as s', 's.id', 'h.scheduled_service_id').where('s.id', id)
    .first('s.id', 's.customer_id', 's.status', trx.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
  if (!visit) return null;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['stop.text', visit.customer_id]);
  const { own, others } = await stopVisits(id, trx);
  const all = [own || visit, ...others];
  const rows = await trx(HOLDS).whereIn('scheduled_service_id', all.map((one) => one.id)).orderBy('created_at').orderBy('scheduled_service_id').forUpdate();
  // Cancelled or moved after it was finished: there is nothing left to tell about it.
  const gone = all.filter(({ status }) => RETAINED_HISTORY_STATUSES.includes(status)).map((one) => one.id);
  for (const hold of rows.filter((row) => gone.includes(row.scheduled_service_id))) await mergeNotes(trx, hold.service_record_id, { completionSmsStatus: null, [WAITS]: false });
  await trx(HOLDS).whereIn('scheduled_service_id', gone).del();
  // Finished, then put back to work: its text waits for its next close-out, and the office's Send does not cover it.
  const finished = all.filter(({ status }) => status === 'completed').map((one) => one.id);
  const holds = await sendable(trx, rows.filter((row) => finished.includes(row.scheduled_service_id)), visit.customer_id);
  if (holds.some((row) => row.scheduled_service_id === id)) return { visit, all, holds };
  await trx(HOLDS).where({ scheduled_service_id: id }).update({ next_check_at: later(WAIT_MS), send_requested_at: null });
  return { visit, settled: !holds.length };
}

/** Whether the texts go now, else when to look again: often on the day itself, then from 7 AM on, when the office is told. */
async function verdict(trx, { visit, all, holds }) {
  const waiting = holds.map((hold) => hold.scheduled_service_id);
  const others = all.filter(({ id }) => !waiting.includes(id));
  if (holds.some((hold) => hold.send_requested_at)) {
    // The office sends what is finished. One being closed this moment comes to its own text in seconds, and joins this one.
    const closing = await unfinished(others.filter((visit) => !isOpen(visit)), trx, ['running']);
    return closing ? { next: later(WAIT_MS) } : { go: true };
  }
  const busy = await unfinished(others, trx);
  if (!busy) return { go: true };
  // The visit's day, or the later one on which a job of the stop was closed last.
  const day = [visit.day, etDateString(holds.at(-1).created_at)].sort().at(-1);
  if (day >= etDateString()) return { next: later(WAIT_MS) };
  const morning = parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${day}T12:00`), 1))}T07:00`);
  return Date.now() < morning.getTime() ? { next: morning } : { next: later(RETRY_MS), tell: true };
}

/** The customer was told by `teller`: these records say so, and their reports stay linked to its report. */
async function joinTo(trx, teller, holds) {
  const at = new Date().toISOString();
  for (const hold of holds) await mergeNotes(trx, hold.service_record_id, { completionSmsStatus: 'skipped_recap_sms_already_sent', completionSmsSkippedAt: at, [WAITS]: false, [LINK]: teller });
}

/** One look at one stop. `text` is the shared text made for it before, when an earlier look asked for one. */
async function settle(trx, id, text = null) {
  const stop = await readStop(trx, id);
  if (!stop?.holds) return stop;
  const { visit, all, holds } = stop;
  const mine = () => trx(HOLDS).whereIn('scheduled_service_id', holds.map((hold) => hold.scheduled_service_id));
  const waiting = holds.map((hold) => hold.scheduled_service_id);
  const reported = all.filter((one) => waiting.includes(one.id) || (one.report && customerReport(one.report.notes)));
  const told = reported.find((one) => !waiting.includes(one.id) && toldCustomer(one.report.notes));
  // Also with a job still open: this text would say nothing new, and that job's own joins it the same way.
  if (told) {
    await joinTo(trx, told.report.notes[LINK] || told.report.id, holds);
    await mine().del();
    return { visit, settled: true };
  }
  const { go, next, tell } = await verdict(trx, stop);
  if (!go) {
    await mine().update({ next_check_at: next });
    return { visit, tell };
  }
  const [first, ...rest] = holds;
  // A job on a linked invoice was told by that invoice's text, sent from another address: it is not news here.
  const billed = await trx('linked_day_jobs').whereIn('scheduled_service_id', all.map((one) => one.id)).whereIn('state', ['billed', 'sent']).pluck('scheduled_service_id');
  const counted = reported.filter((one) => one.status === 'completed' && !billed.includes(one.id));
  const ask = counted.length > 1 ? { count: counted.length, day: visit.day, customerId: visit.customer_id, reportUrl: first.report_url } : null;
  // The words were made for exactly this stop, or they are made again.
  if (ask && text?.madeFor !== JSON.stringify(ask)) return { ask };
  const row = smsRow(first, visit.customer_id, ask && text);
  await trx('sms_log').insert(row);
  await mergeNotes(trx, first.service_record_id, { completionSmsDeferredTo: row.scheduled_for.toISOString(), completionSmsBody: row.message_body, completionSmsType: row.message_type, [WAITS]: false });
  await joinTo(trx, first.service_record_id, rest);
  // Counted, with no text of its own to wait: its report stays linked to this one too.
  for (const one of counted.filter(({ id: visitId }) => !waiting.includes(visitId))) await mergeNotes(trx, one.report.id, { [LINK]: first.service_record_id });
  await mine().del();
  return { visit, settled: true, sent: first };
}

async function release(id) {
  let done = await db.transaction((trx) => settle(trx, id));
  if (done?.ask) {
    // Made outside the lock. The stop is read again under it; a count that changed meanwhile is asked for at the next look.
    const text = { ...await stopText(done.ask), madeFor: JSON.stringify(done.ask) };
    done = await db.transaction((trx) => settle(trx, id, text));
  }
  if (done?.tell) await tellOffice(done.visit, 'A job at that stop was not finished, so the text about the finished work is waiting.');
  if (done?.settled) await closeAlert(done.visit);
  if (done?.sent?.contact_report_url) {
    await require('./contact-report-text').notifyContactsReportReady({
      customerId: done.visit.customer_id, sourceKey: `record:${done.sent.service_record_id}`, reportUrl: done.sent.contact_report_url,
      scheduledServiceId: done.sent.scheduled_service_id, notBefore: new Date(), excludePhone: done.sent.message.to_phone,
    });
  }
}

async function failed(id, err) {
  logger.error(`[stop-text] the text of visit ${id} did not go out yet: ${err.code || err.message}`);
  const [hold] = await db(HOLDS).where({ scheduled_service_id: id }).update({ next_check_at: later(RETRY_MS), tries: db.raw('tries + 1') }).returning('tries');
  if (!hold || hold.tries < TRIES_BEFORE_ALERT) return;
  const visit = await db('scheduled_services').where({ id }).first('id', 'customer_id', db.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));
  await tellOffice(visit, 'It did not go out after 3 tries; it keeps trying by itself.');
}

/** Every few seconds from server/index.js. */
async function releaseDue({ limit = 5 } = {}) {
  const due = await db(HOLDS).where('next_check_at', '<=', new Date()).orderBy('next_check_at').limit(limit).pluck('scheduled_service_id');
  for (const id of due) {
    try {
      await release(id);
    } catch (err) {
      await failed(id, err).catch((e) => logger.error(`[stop-text] visit ${id}: ${e.code || e.message}`));
    }
  }
  return due.length;
}

module.exports = { sendOrHold, isDeferred, holdNotes, putAway, shownStatus, releaseDue };
