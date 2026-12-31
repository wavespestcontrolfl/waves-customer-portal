'use strict';

/**
 * Backup texts for app alerts (GATE_APP_BACKUP_TEXTS, owner 2026-12-31; docs/mobile/alert-receipts.md).
 *
 * The app tells the server when an alert showed up on the phone. A visit alert that no phone confirms within a few
 * minutes is texted instead. A phone that has confirmed one before no longer has to have opened the app in the last
 * 72 hours to be sent alerts; a phone that never has (an older app version) keeps that rule and gets no backup text.
 *
 *   reachablePhones(query) the phones an alert may go to
 *   withToken(alert, sub)  adds the token the phone sends back
 *   recordArrival(token)   the phone's answer
 *   subjectBefore(input)   what a visit alert is about to say, read before it goes
 *   arm(input, subject, messageId)  the alert was accepted: hold its text until it is due
 *   releaseDue()           every few seconds (index.js): text what is due and unconfirmed
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { appBackupTextsLive } = require('../../config/feature-gates');
const { isWithinSendWindowET } = require('./send-window');
const { dateOnlyString } = require('../../utils/date-only');

const TABLE = 'app_alert_arrivals';
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
// Visit alerts only. Messages that carry a bill, a payment or a request keep today's rule.
const WAIT_MINUTES = {
  tech_en_route: 2, tech_arrived: 2,
  appointment_confirmation: 5, estimate_accepted_multihour_hold: 5, appointment_rescheduled: 5, reschedule_series_confirmation: 5,
  appointment_cancelled: 5, appointment_series_cancelled: 5, appointment_no_show: 5,
  reminder_72h: 5, appointment_reminder: 5,
  service_complete: 5, service_complete_prepaid: 5, service_complete_annual_prepay: 5,
  service_complete_annual_prepay_after_first_visit: 5, service_report_v1: 5, lawn_watering_instruction: 5,
};
// A quarterly customer may not open the app between visits. Longer than that, the phone may be in a drawer.
const PROVEN_PHONE_DAYS = 120;
// After this the news is old: nothing is sent.
const LATEST_MS = 30 * MINUTE;
const RECEIPT_DAYS = 2;

// The step each of these reports. It can be saved a moment after its alert goes out.
const OWN_STATUS = { tech_en_route: 'en_route', tech_arrived: 'on_site' };
const typeOf = (input) => input.metadata?.original_message_type || require('./providers/twilio-sms').mapPurposeToMessageType(input.purpose);
const reports = (input) => OWN_STATUS[typeOf(input)] || (input.purpose === 'service_completion' ? 'completed' : null);

const TOKEN_RE = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;
const sign = (notificationId, subscriptionId) => crypto.createHmac('sha256', String(process.env.JWT_SECRET || ''))
  .update(`app-alert-arrival:v1:${notificationId}:${subscriptionId}`).digest('base64url');

/**
 * The oldest registration a proven phone may have for this alert, or null when the alert keeps today's rule: switched
 * off, not a visit alert, or so close to the evening cutoff that its text could no longer follow.
 */
function confirmingSince(messageType, now = Date.now()) {
  const wait = WAIT_MINUTES[messageType];
  if (!wait || !appBackupTextsLive()) return null;
  if (!isWithinSendWindowET(new Date(now)) || !isWithinSendWindowET(new Date(now + (wait + 1) * MINUTE))) return null;
  return new Date(now - PROVEN_PHONE_DAYS * DAY);
}

const isProven = (sub, since) => Boolean(!sub.contact_phone_key && sub.alert_receipts_at && new Date(sub.updated_at) >= since);

/** Limits a phone lookup to recently opened apps (minUpdatedAt), plus the phones that say when an alert arrives. */
function reachablePhones(query, { minUpdatedAt, messageType }) {
  if (!minUpdatedAt) return;
  const since = confirmingSince(messageType);
  if (!since) { query.where('updated_at', '>=', minUpdatedAt); return; }
  query.where((q) => q.where('updated_at', '>=', minUpdatedAt)
    .orWhere((proven) => proven.whereNotNull('alert_receipts_at').whereNull('contact_phone_key').where('updated_at', '>=', since)));
}

/** What the bell records when this phone's provider took the alert: whether its text can wait for the phone's answer. */
const confirmsMark = (sub) => (appBackupTextsLive() && isProven(sub, new Date(Date.now() - PROVEN_PHONE_DAYS * DAY)) ? { pushConfirms: true } : {});

/** The alert with the token this phone answers with. Only the account holder's own phones are asked. */
function withToken(notification, sub) {
  if (!notification.notificationId || sub.contact_phone_key || !['ios', 'android'].includes(sub.platform)) return notification;
  if (!process.env.JWT_SECRET || !appBackupTextsLive()) return notification;
  return { ...notification, arrivalToken: `${notification.notificationId}.${sub.id}.${sign(notification.notificationId, sub.id)}` };
}

function readToken(token) {
  const [, notificationId, subscriptionId, signature] = TOKEN_RE.exec(String(token || '')) || [];
  if (!signature || !process.env.JWT_SECRET) return null;
  const good = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(sign(notificationId, subscriptionId)));
  return good ? { notificationId, subscriptionId } : null;
}

/** A phone showed the alert. True when the receipt was ours and recent. */
async function recordArrival(token) {
  const ids = appBackupTextsLive() && readToken(token);
  if (!ids) return false;
  const now = new Date();
  const bell = await db('notifications').where({ id: ids.notificationId, recipient_type: 'customer' })
    .where('created_at', '>', new Date(now - RECEIPT_DAYS * DAY)).first('recipient_id');
  if (!bell) return false;
  await db(TABLE).insert({ notification_id: ids.notificationId, customer_id: bell.recipient_id, arrived_at: now })
    .onConflict('notification_id').merge({ arrived_at: db.raw(`COALESCE(${TABLE}.arrived_at, EXCLUDED.arrived_at)`) });
  // Nothing left to send. A text already being sent settles its own row.
  await db(TABLE).where({ notification_id: ids.notificationId }).whereNotNull('due_at').whereNull('claimed_at').whereNull('settled_at')
    .update({ settled_at: now, outcome: 'arrived', message: null, visit_state: null });
  await db('push_subscriptions').where({ id: ids.subscriptionId, role: 'customer' }).whereNull('contact_phone_key').update({ alert_receipts_at: now });
  return true;
}

/** What the alert spoke of: the customer's number and each visit it names (one text can speak for a whole day). */
async function subjectOf(input) {
  const named = input.metadata?.linked_scheduled_service_ids;
  const ids = [...new Set([input.appointmentId, ...(Array.isArray(named) ? named : [])].filter(Boolean).map(String))];
  const customer = await db('customers').where({ id: input.customerId }).first('phone');
  const visits = await db('scheduled_services').whereIn('id', ids).orderBy('id').select('id', 'status', 'scheduled_date', 'window_start');
  return { phone: customer?.phone || null, visits: visits.map((visit) => ({
    id: visit.id,
    // Confirming a visit changes nothing the alert said.
    status: visit.status === 'confirmed' ? 'pending' : visit.status,
    date: dateOnlyString(visit.scheduled_date),
    start: visit.window_start ? String(visit.window_start).slice(0, 5) : null,
  })) };
}

/** What a visit alert is about to say, read before it goes: a visit that moves on while it is sent has changed. */
async function subjectBefore(input) {
  if (!appBackupTextsLive()) return null;
  try {
    return WAIT_MINUTES[typeOf(input)] && input.customerId ? await subjectOf(input) : null;
  } catch (err) {
    logger.error(`[app-backup-text] an alert gets no backup text: its visit was not read (${err.code || err.name || 'error'})`);
    return null;
  }
}

/** Holds the text of an alert that a proven phone's provider took. A repeat of the same alert changes nothing. */
async function arm(input, subject, providerMessageId) {
  const notificationId = /^push:([0-9a-f-]{36})$/.exec(String(providerMessageId || ''))?.[1];
  if (!subject || !notificationId || !appBackupTextsLive()) return;
  try {
    const bell = await db('notifications').where({ id: notificationId }).first('metadata');
    if (bell?.metadata?.pushConfirms !== true) return;
    // Functions do not survive this: noLongerDue checks again what they would.
    const message = JSON.stringify({ ...input, channel: 'sms',
      metadata: { ...input.metadata, scheduled_sms_log_id: undefined, requestedChannel: 'push', appFallbackReason: 'alert_not_confirmed' } });
    const row = { scheduled_service_id: input.appointmentId || null, visit_state: subject, message, created_at: new Date(), due_at: new Date(Date.now() + WAIT_MINUTES[typeOf(input)] * MINUTE) };
    await db(TABLE).insert({ notification_id: notificationId, customer_id: input.customerId, ...row })
      .onConflict('notification_id').merge(row).whereNull(`${TABLE}.arrived_at`).whereNull(`${TABLE}.due_at`);
  } catch (err) {
    logger.error(`[app-backup-text] alert ${notificationId}: its backup text was not saved (${err.code || err.name || 'error'})`);
  }
}

const settle = (row, outcome) => db(TABLE).where({ notification_id: row.notification_id }).update({ settled_at: new Date(), outcome, message: null, visit_state: null });
const tryAgain = (row) => db(TABLE).where({ notification_id: row.notification_id }).update({ claimed_at: null, due_at: new Date(Date.now() + MINUTE) });

function sameSubject(then, now, reported) {
  return then.phone === now.phone && then.visits.length === now.visits.length && then.visits.every((was, i) => {
    const is = now.visits[i];
    return is.id === was.id && is.date === was.date && is.start === was.start && [was.status, reported].includes(is.status);
  });
}

// The watering text's own rule (lawn-watering-sms.js), read from the steps frozen on the visit's record.
async function wateringStillHolds(recordId) {
  const { frozenVisitInstruction, wateringInstructionFresh } = require('../service-report/lawn-watering-sms');
  const record = recordId && await db('service_records').where({ id: recordId }).first('structured_notes');
  const steps = frozenVisitInstruction(record?.structured_notes);
  return wateringInstructionFresh(steps, steps?.completedAt, Date.now());
}

/** Why the text no longer goes, or null. */
async function noLongerDue({ notification_id: id, created_at: createdAt, visit_state: then, message }) {
  if (!appBackupTextsLive()) return 'switched_off';
  if (Date.now() > new Date(createdAt).getTime() + LATEST_MS) return 'too_late';
  if (!isWithinSendWindowET()) return 'after_hours';
  if (typeOf(message) === 'lawn_watering_instruction' && !(await wateringStillHolds(message.metadata.service_record_id))) return 'too_late';
  if (!sameSubject(then, await subjectOf(message), reports(message))) return 'visit_changed';
  // Read last: the phone may answer while the text is being written.
  return (await db(TABLE).where({ notification_id: id }).first('arrived_at'))?.arrived_at ? 'arrived' : null;
}

async function sendOne(row) {
  let stale = null;
  // Asked at the handoff to the phone company. A check that cannot be read is tried again.
  const preSendCheck = async () => {
    try { stale = await noLongerDue(row); } catch { return { ok: false, code: 'BACKUP_TEXT_UNCHECKED', retryable: true }; }
    return stale ? { ok: false, code: 'BACKUP_TEXT_NOT_DUE', reason: stale, retryable: false } : { ok: true };
  };
  try {
    if (!(await preSendCheck()).ok) return stale ? settle(row, stale) : tryAgain(row);
    const result = await require('./send-customer-message').sendCustomerMessage({ ...row.message, preSendCheck });
    if (result.sent) return settle(row, 'texted');
    if (stale) return settle(row, stale);
    if (result.retryable && result.deliveryOutcome === 'not_sent') return tryAgain(row);
    logger.warn(`[app-backup-text] alert ${row.notification_id}: its backup text was refused (${result.code || 'unknown'})`);
    return settle(row, 'refused');
  } catch (err) {
    // It may have gone out: it is never sent twice.
    logger.error(`[app-backup-text] alert ${row.notification_id}: its backup text failed (${err.code || err.name || 'error'})`);
    return settle(row, err.providerOutcome?.sent ? 'texted' : 'failed');
  }
}

/** Texts every alert that is due and that no phone confirmed. Each is claimed first, so two servers never send one twice. */
async function releaseDue() {
  if (!appBackupTextsLive()) return;
  const due = db(TABLE).whereNull('arrived_at').whereNull('claimed_at').whereNull('settled_at').where('due_at', '<=', new Date())
    .orderBy('due_at').limit(10).select('notification_id').forUpdate().skipLocked();
  const rows = await db(TABLE).whereIn('notification_id', due).update({ claimed_at: new Date() }).returning('*');
  for (const row of rows) await sendOne(row);
}

/** Whether Visit reminders may promise a text: this customer has a phone that says when an alert arrives. */
async function promisesText(customerId) {
  const context = appBackupTextsLive() && await require('../push-notifications').customerPushContext(customerId);
  if (!context) return false;
  const phones = await db('push_subscriptions').whereIn('customer_id', context.ids).where({ active: true, role: 'customer' })
    .whereNull('contact_phone_key').whereNotNull('alert_receipts_at').select('updated_at', 'alert_receipts_at');
  return phones.some((phone) => isProven(phone, new Date(Date.now() - PROVEN_PHONE_DAYS * DAY)));
}

module.exports = { confirmingSince, reachablePhones, confirmsMark, withToken, recordArrival, subjectBefore, arm, releaseDue, promisesText, WAIT_MINUTES };
