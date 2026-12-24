'use strict';

// "Why didn't they get it?" (ask bar step 1, item 5; owner 2026-12-23, "ok build steps"). One trail for a customer's
// text, email or app notice: was it due, was it sent, did it arrive, what stopped it, and the button that sends it again.
// Read only, no model call. A reason comes from a row on file or from the send path's own checks
// (customer-text-status.js); when neither has one, `reason_on_file` is false and the answer must say so.
const db = require('../models/db');
const logger = require('./logger');
const { getCustomerTextStatus } = require('./customer-text-status');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { activeSuppressionRows, suppressionsBlocking, loadTemplateByKey, providerRetryHoldErrorForExistingMessage } = require('./email-template-library');
const contacts = require('./customer-contact');
const { billingChannelAllowed } = require('./billing-delivery-channels');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, formatETTime } = require('../utils/datetime-et');

const MAX_DAYS = 90;
const MAX_TRIES = 12;
const MAX_RECORDS = 4;

// The bar's link tool takes no record: it always opens the one it picks. So it is offered only for that one, asked of its own picker.
const LINKS = {
  appointment: { note: "The bar can text only the next visit's page. Send this one from the schedule.", pick: (ids) => require('../routes/admin-communications').soonestAppointmentPageVisit(ids) },
  service_report: { note: 'The bar can send only the newest report. Send this one from its visit.', pick: (ids) => require('./composer-customer-links').latestPublicReport(ids) },
  estimate: { note: 'The bar can text only the newest open estimate. Send this one from the Estimates page.', pick: async (ids) => (await require('./composer-customer-links').findLatestOpenEstimate(ids)).estimate },
};
async function linkFor(kind, customer) {
  const picked = await LINKS[kind].pick(await require('../routes/admin-communications').customerIdsForAccount(customer.account_id || customer.id));
  return (id) => (picked?.id === id ? { send_again: { first: 'create_customer_link', with: { kind }, then: 'send_sms' } } : { note: LINKS[kind].note });
}

// purposes: messaging_audit_log. texts: the message type, on its log row or its audit row (one text can be a report and a receipt). emails: template keys.
// The type decides when one is saved; `only_typed` kinds use the purpose just for a row with no type, since other messages share it.
// carried: the billing link a visit's summary text took along. app: the notice's title. setting: the text type (or types) whose switch decides it. template: the email whose stop rules apply today.
const KINDS = {
  confirmation: { purposes: ['appointment_confirmation'], texts: /^(appointment_)?confirmation$|^appointment_recurring_placement_confirmed$/, only_typed: true, emails: ['appointment.confirmation'], app: /confirmed/i, setting: 'appointment_confirmation', template: 'appointment.confirmation' },
  reminder: { purposes: ['appointment_reminder_72h', 'appointment_reminder_24h'], texts: /reminder_72h|^appointment_reminder/, emails: ['appointment.reminder'], app: /appointment reminder/i, setting: ['appointment_reminder_72h', 'appointment_reminder_24h'], template: 'appointment.reminder_24h' },
  on_the_way: { purposes: ['tech_en_route', 'tech_arrived'], texts: /^tech_/, emails: ['appointment.en_route', 'appointment.tech_arrived'], app: /en route|on the way|arrived/i, setting: ['tech_en_route', 'tech_arrived'], template: 'appointment.en_route' },
  report: { purposes: ['service_completion'], texts: /^service_(complete|report)|^visit_summary$/, emails: ['service.report', 'service.visit_summary'], app: /report is ready|^service completed/i, setting: 'service_completion', template: 'service.report_ready' },
  receipt: { purposes: ['payment_receipt'], texts: /receipt/, carried: 'receipt', emails: ['invoice.receipt'], app: /receipt/i, setting: 'payment_receipt', template: 'invoice.receipt' },
  // A visit's report text that carries the bill is named for it ("service_report_v1_with_invoice").
  bill: { purposes: ['payment_link', 'billing', 'late_payment', 'balance_reminder', 'payer_payment_link'], texts: /invoice/, carried: 'pay_link', emails: ['invoice.sent', 'invoice.followup'], app: /invoice|bill/i, setting: 'payment_link', template: 'invoice.sent' },
  estimate: { purposes: ['estimate_send', 'estimate_followup', 'estimate_followup_manual', 'estimate_extended', 'estimate_second_look'], texts: /^estimate/, emails: ['estimate.'], app: /estimate/i, setting: 'conversational', template: 'estimate.delivery' },
};

const HELD = 'QUIET_HOURS_HOLD';
const TEXT_STOPPED = {
  [HELD]: 'Held for the morning: automatic texts go from 8 AM to 8 PM.',
  SUPPRESSED_NON_MOBILE: 'The number is a landline or cannot receive texts.',
  NON_MOBILE_SMS_RECIPIENT: 'The number is a landline or cannot receive texts.',
  SUPPRESSED_OPT_OUT: 'The customer texted STOP.',
  SMS_OPTED_OUT: 'The customer opted out of all texts.',
  PURPOSE_OPTED_OUT: 'This kind of text is switched off in their notification settings.',
};
const CARRIER_CODES = {
  21211: 'The phone number is not a valid number.',
  21610: 'The customer texted STOP.',
  21614: 'The number cannot receive texts.',
  30003: 'The phone was off or out of reach.',
  30005: 'The carrier does not know this number.',
  30006: 'The number is a landline or the carrier cannot reach it.',
  30007: 'The phone carrier filtered it as spam.',
};
const EMAIL_STOPPED = [
  [/opted out of service report email/i, 'They switched off report emails.'],
  [/no (service report|receipt) recipient email/i, 'There is no email address on file for it.'],
  [/suppressed: bounce/i, 'An earlier email to this address bounced, so our emails to it are stopped.'],
  [/suppressed: unsubscribe|unsubscribed|group unsubscribe/i, 'They unsubscribed from these emails.'],
  // Only a complaint on file says the customer did it. A provider that calls our mail spam is the refusal below.
  [/suppressed: spam|spam_?(report|complaint)/i, 'They marked an earlier email as spam.'],
  [/does not exist|mailbox not found|not our customer|recipient rejected|invalid recipient|mailbox unavailable/i, 'The email address does not exist.'],
  [/out of storage|quota|mailbox full/i, 'Their inbox is full.'],
  [/dnsbl|blocked|blacklist|spam/i, 'Their email provider refused our mail.'],
];

const when = (value) => (value ? `${etDateString(new Date(value))} ${formatETTime(new Date(value))} ET` : null);
const last4 = (phone) => String(phone || '').replace(/\D/g, '').slice(-4) || null;
const noAddresses = (text) => String(text).replace(/[^\s<>()]+@[^\s<>()]+/g, 'the address').slice(0, 160);
const purposeWords = (purpose) => String(purpose || 'text').replace(/_/g, ' ');

/** One unreadable table is named in the answer; it never reads as "nothing was sent". */
async function read(label, missing, query) {
  try {
    return await query();
  } catch (err) {
    logger.warn(`[message-trail] ${label} unreadable (${err.code || err.name})`);
    missing.push(label);
    return [];
  }
}

function carrierReason(row) {
  const code = row.carrier_code || (String(row.provider_error || '').match(/Twilio (\d{5})/) || [])[1];
  if (!code) return null;
  // 30xxx is the phone carrier's answer. Any other code is the text service itself, often our own sending number or account.
  return CARRIER_CODES[code] || (/^30/.test(code) ? `The phone carrier refused it (code ${code}).` : `Our text service refused it (code ${code}), so it never reached their phone carrier.`);
}

const UNSURE = 'The text service gave no clear answer, so it may or may not have gone.';

function textResult(row) {
  const unsent = row.blocked_code === 'PROVIDER_FAILURE';
  if (row.blocked_code && !unsent) return { result: row.blocked_code === HELD ? 'held' : 'stopped', because: TEXT_STOPPED[row.blocked_code] || row.blocked_reason };
  if (row.status === 'delivered') return { result: 'delivered' };
  if (['failed', 'undelivered'].includes(row.status) || /Twilio (?:21|30)\d{3}/.test(row.provider_error || '')) return { result: 'not delivered', because: carrierReason(row) };
  // A timeout after the hand-off saves an error although the text may have gone; one that was accepted keeps its send time.
  if ((row.provider_error || unsent) && !row.sent_at) return { result: 'cannot tell', note: UNSURE };
  if (['sent', 'queued', 'accepted'].includes(row.status) || row.sent_at) return { result: 'sent, delivery not confirmed' };
  return { result: row.status || 'unknown' };
}

const NO_PHONE_TOOK_IT = 'No phone took the pop-up: the app may not be installed, or notices may be off.';
function pushResult(row) {
  if (row.sent_at) return { result: 'sent to their phone' };
  if (['PUSH_IN_FLIGHT', 'APP_PROVIDER_RETRY', 'APP_DELIVERY_HOLD'].includes(row.blocked_code)) return { result: 'cannot tell', note: 'The notice service gave no clear answer. Our system tries again by itself.' };
  if (row.blocked_code && row.blocked_code !== 'PROVIDER_FAILURE') return textResult(row);
  return { result: 'not delivered', because: NO_PHONE_TOOK_IT };
}

const joined = "sms_log.twilio_sid = messaging_audit_log.provider_message_id AND messaging_audit_log.channel = 'sms'";

const TYPE_SAVED = "messaging_audit_log.metadata->>'original_message_type'";
function ofKind(query, kind) {
  const { purposes, texts: types, only_typed: onlyTyped, carried } = KINDS[kind];
  return query.where((either) => {
    either.whereRaw(`${TYPE_SAVED} ~ ?`, [types.source]);
    either.orWhere((byPurpose) => { byPurpose.whereIn('messaging_audit_log.purpose', purposes); if (onlyTyped) byPurpose.whereRaw(`${TYPE_SAVED} IS NULL`); });
    if (carried) either.orWhereRaw("messaging_audit_log.metadata->>'visit_summary_billing_link' = ?", [carried]);
  });
}

async function texts(customerId, since, kind, missing) {
  const audited = await read('text send log', missing, () => {
    const q = db('messaging_audit_log').leftJoin('sms_log', 'sms_log.twilio_sid', 'messaging_audit_log.provider_message_id')
      .where({ 'messaging_audit_log.customer_id': customerId }).whereIn('messaging_audit_log.channel', ['sms', 'push']).where('messaging_audit_log.created_at', '>=', since);
    if (kind) ofKind(q, kind);
    return q.orderBy('messaging_audit_log.created_at', 'desc').limit(MAX_TRIES).select('messaging_audit_log.created_at', 'messaging_audit_log.channel', 'messaging_audit_log.purpose', 'messaging_audit_log.provider', db.raw(`COALESCE(${TYPE_SAVED}, sms_log.message_type) as message_type`), 'messaging_audit_log.to_last4',
      'messaging_audit_log.blocked_code', 'messaging_audit_log.blocked_reason', 'messaging_audit_log.provider_error', 'messaging_audit_log.sent_at', 'sms_log.status', db.raw("sms_log.metadata->>'twilio_error_code' as carrier_code"),
      db.raw("concat_ws(' ', messaging_audit_log.invoice_id, messaging_audit_log.estimate_id, messaging_audit_log.appointment_id) as refs"));
  });
  const unaudited = await read('text log', missing, () => excludeRecruitingSmsLog(excludeUnresolvedSendReservations(db('sms_log')))
    .where({ 'sms_log.customer_id': customerId, 'sms_log.direction': 'outbound' }).where('sms_log.created_at', '>=', since)
    // An app notice sent in place of a text is logged here too; the audit row above already has it.
    .whereRaw("COALESCE(sms_log.metadata->>'channel', '') <> 'push'")
    .whereNotExists(db('messaging_audit_log').select(db.raw('1')).whereRaw(joined))
    .orderBy('sms_log.created_at', 'desc').limit(60).select('sms_log.created_at', 'sms_log.message_type as purpose', 'sms_log.to_phone', 'sms_log.status', db.raw("sms_log.metadata->>'twilio_error_code' as carrier_code"), db.raw('sms_log.metadata::text as refs')));
  return [...audited, ...unaudited.filter((row) => !kind || KINDS[kind].texts.test(row.purpose || ''))]
    .map((row) => (row.provider === 'push' || row.channel === 'push'
      ? { at: row.created_at, refs: row.refs, by: 'app notice', what: purposeWords(row.purpose), ...pushResult(row) }
      : { at: row.created_at, refs: row.refs, by: 'text', what: purposeWords(row.message_type || row.purpose), to_number_ending: row.to_last4 || last4(row.to_phone), ...textResult(row) }));
}

/** The other mail server's own words (they start with a number). Anything else is our own system's fault, not a reason to quote. */
const emailError = (text) => (text ? (/^[45]\d\d\b/.test(text) && noAddresses(text)) || 'Our mail service could not send it.' : null);

function emailReason(text, quoted = text) {
  const known = EMAIL_STOPPED.find(([pattern]) => pattern.test(text));
  return known ? known[1] : emailError(quoted);
}

function emailResult(row) {
  if (row.delivered_at || row.status === 'delivered') return { result: row.opened_at ? 'delivered and opened' : 'delivered' };
  // An open can be saved before, or without, the delivery notice.
  if (row.status === 'sent') return { result: row.opened_at ? 'opened, with no delivery notice on file' : 'sent, delivery not confirmed' };
  // The library's own rule for a hand-off that broke off: it may be tried again, or may have gone.
  const held = providerRetryHoldErrorForExistingMessage(row);
  if (/scheduled|in_progress/.test(held?.reason || '') || row.status === 'queued') return { result: 'waiting to go', ...(row.provider_retry_next_at ? { note: `Our system tries again ${when(row.provider_retry_next_at)}.` } : {}) };
  if (held) return { result: 'cannot tell', note: 'The mail service gave no clear answer, so it may or may not have gone.' };
  return { result: row.status === 'blocked' ? 'stopped' : 'not delivered', because: emailReason(row.error_message || row.status, row.error_message) };
}

async function emails(customer, since, kind, missing) {
  const rows = await read('email log', missing, () => {
    const q = db('email_messages').where({ recipient_type: 'customer', recipient_id: customer.id }).where('created_at', '>=', since);
    if (kind) q.where(function anyTemplate() { for (const key of KINDS[kind].emails) this.orWhere('template_key', 'like', `${key}%`); });
    return q.orderBy('created_at', 'desc').limit(MAX_TRIES).select('created_at', 'template_key', 'status', 'error_message', 'delivered_at', 'opened_at', 'recipient_email_snapshot', 'send_attempt_token', 'provider_handoff_attempt_token', 'provider_handoff_phase',
      'provider_retry_next_at', 'provider_retry_exhausted_at', 'provider_retry_count', db.raw("concat_ws(' ', trigger_event_id, estimate_id) as refs"));
  });
  const now = String(customer.email || '').trim().toLowerCase();
  return rows.map((row) => ({
    at: row.created_at, refs: row.refs, by: 'email', what: purposeWords(String(row.template_key || 'email').replace(/\./g, ' ')), ...emailResult(row),
    ...(row.recipient_email_snapshot && String(row.recipient_email_snapshot).toLowerCase() !== now ? { note: 'It went to a different address from the one on file now.' } : {}),
  }));
}

const APP_RESULT = { accepted: { result: 'sent to their phone' }, failed: { result: 'in the app only', because: NO_PHONE_TOOK_IT } };

async function appNotices(customerId, since, kind, missing) {
  if (!kind) return [];
  const rows = await read('app notices', missing, () => db('notifications').where({ recipient_type: 'customer', recipient_id: customerId }).where('created_at', '>=', since)
    .orderBy('created_at', 'desc').limit(60).select('created_at', 'title', 'read_at', db.raw("metadata->>'pushState' as push"), db.raw('metadata::text as refs')));
  return rows.filter((row) => KINDS[kind].app.test(row.title || '')).slice(0, MAX_TRIES)
    .map((row) => ({ at: row.created_at, refs: row.refs, by: 'app notice', what: row.title, ...(APP_RESULT[row.push] || { result: 'shown in the app' }), ...(row.read_at ? { opened: true } : {}) }));
}

const closedReminder = (sent, sentAt) => {
  if (!sent) return 'not sent yet';
  // The sender also closes a reminder it skipped (switched off, booked too late), so this alone is not proof of a message.
  return `closed ${when(sentAt) || 'with no time saved'}; look for it in tries`;
};

// The sender's own windows, in hours before the visit (appointment-reminders.js): three days ahead until the last day, then the day before.
const TIERS = { three_day: { opens: 72.25, closes: 24.25, words: '3 days' }, day_before: { opens: 24.25, closes: 0, words: 'the day' } };
function reminderTier({ opens, closes, words }, hours, sent, sentAt) {
  if (sent || hours == null) return closedReminder(sent, sentAt);
  if (hours > opens) return `not due yet: it goes ${words} before the visit`;
  return hours > closes ? 'due now, not sent yet' : 'never sent, and its time has passed';
}

/** Was a reminder owed by now, and if not, why? */
function reminderDue(r, kind, hours, { late, sameDay }) {
  if (r.cancelled) return { due: 'closed' };
  if (kind !== 'reminder') return { due: 'yes' };
  if (sameDay) return { due: 'no', because: 'It was booked for the same day, so no reminder goes.' };
  const yet = hours != null && hours > (late ? TIERS.day_before : TIERS.three_day).opens;
  if (late) return { due: yet ? 'not yet' : 'yes', because: 'The 3-day reminder was skipped: the visit was booked less than 3 days ahead.' };
  return yet ? { due: 'not yet', because: 'No reminder is due yet: the first one goes 3 days before the visit.' } : { due: 'yes' };
}

const RECEIPT_LEG = {
  'already-sent': 'It had gone before.', 'no-phone': 'No phone number is on file.', payer_billed: 'Another payer is billed.', channel_email_only: 'They chose email for receipts.',
  receipt_texts_opted_out: 'They switched off receipt texts.', sms_suppressed: 'They opted out of all texts.', carried_by_visit_summary: "The visit's summary text carried it.",
  receipt_opted_out: 'They switched off payment receipts.', billing_email_not_selected: 'They did not choose email for receipts.',
};
const textLeg = (leg) => (leg?.sent === false ? RECEIPT_LEG[leg.reason] || TEXT_STOPPED[leg.code] || 'The text did not go; its own try says what was saved.' : null);
const emailLeg = (leg) => (leg?.ok === false ? RECEIPT_LEG[leg.error] || emailReason(leg.error || 'failed') : null);
/** What the receipt's own send queue recorded. A reason is given only when neither way went. */
function receiptQueue(job, sent) {
  if (!job) return {};
  const said = Object.fromEntries([['text_leg', textLeg(job.sms_result)], ['email_leg', emailLeg(job.email_result)]].filter(([, words]) => words));
  const went = sent || job.sms_result?.sent || job.email_result?.ok || ['already-sent', 'carried_by_visit_summary'].includes(job.sms_result?.reason);
  const why = Object.values(said).join(' ');
  if (!went && why) said.because = why;
  if (!['completed', 'failed'].includes(job.status)) said.waiting_to_send = when(job.next_attempt_at) || 'in line now';
  return said;
}

const TO_PAYER = { to_payer: true, note: 'Another payer is billed, so this goes to the payer and not to the customer.' };

// A bill can become a draft again after it went out (a void taken back).
function draftBill(r) {
  if (r.status !== 'draft') return {};
  return r.sent_at || r.sms_sent_at || r.email_sent_at ? { note: 'It is a draft now, but it went out before.' } : { because: 'It is still a draft, so nobody sent it.' };
}

const RECORDS = {
  async reminder(customer, since, kind) {
    const link = await linkFor('appointment', customer);
    const rows = await db('scheduled_services as s').leftJoin('appointment_reminders as r', 'r.scheduled_service_id', 's.id')
      .where('s.customer_id', customer.id).where('s.scheduled_date', '>=', etDateString(new Date(since))).orderByRaw('ABS(s.scheduled_date - ?::date)', [etDateString()]).limit(MAX_RECORDS)
      .select('s.id', 's.scheduled_date', 's.service_type', 's.status', 's.created_at', 'r.id as reminder_id', 'r.created_at as set_up_at', 'r.appointment_time', 'r.cancelled', 'r.windows_preclosed', 'r.suppressed_by_sibling',
        'r.confirmation_sent', 'r.confirmation_sent_at', 'r.reminder_72h_sent', 'r.reminder_72h_sent_at', 'r.reminder_24h_sent', 'r.reminder_24h_sent_at');
    return rows.map((r) => {
      const base = { ids: [r.id, r.reminder_id], record: `${r.service_type} on ${dateOnlyString(r.scheduled_date)} (${r.status})`, booked: when(r.created_at) };
      if (!r.reminder_id) return { ...base, due: 'no', because: 'No reminders were set up for this visit.' };
      if (r.windows_preclosed) return { ...base, due: 'no', because: 'This visit has no arrival time set, so no confirmation or reminder goes until it has one.' };
      if (r.suppressed_by_sibling) return { ...base, due: 'no', because: 'Another visit at the same stop carries the reminder.' };
      const late = r.appointment_time && new Date(r.appointment_time) - new Date(r.set_up_at) < 72 * 3600000;
      const hours = r.appointment_time ? (new Date(r.appointment_time) - Date.now()) / 3600000 : null;
      const day = r.appointment_time && etDateString(new Date(r.appointment_time));
      const sameDay = Boolean(day) && etDateString(new Date(r.set_up_at)) === day;
      // The sender's own rule: the day-before reminder goes only while the visit is tomorrow, never on its day.
      const dayBefore = day && day <= etDateString() ? 0 : hours;
      return {
        ...base, ...reminderDue(r, kind, hours, { late, sameDay }), confirmation: closedReminder(r.confirmation_sent, r.confirmation_sent_at),
        three_day_reminder: late ? 'not due: booked less than 3 days ahead' : reminderTier(TIERS.three_day, hours, r.reminder_72h_sent, r.reminder_72h_sent_at),
        day_before_reminder: sameDay ? 'not due: booked for the same day' : reminderTier(TIERS.day_before, dayBefore, r.reminder_24h_sent, r.reminder_24h_sent_at), ...link(r.id),
      };
    });
  },
  async on_the_way(customer, since) {
    const rows = await db('scheduled_services').where({ customer_id: customer.id }).where('scheduled_date', '>=', etDateString(new Date(since))).where('scheduled_date', '<=', etDateString())
      .orderBy('scheduled_date', 'desc').limit(MAX_RECORDS).select('id', 'scheduled_date', 'service_type', 'status', 'en_route_at', 'arrived_at', 'track_sms_sent_at', 'arrival_sms_sent_at');
    return rows.map((r) => ({
      ids: [r.id], record: `${r.service_type} on ${dateOnlyString(r.scheduled_date)} (${r.status})`,
      // A technician can arrive without tapping En route, and that sends the arrival message.
      due: r.en_route_at || r.arrived_at ? 'yes' : 'no', ...(r.en_route_at || r.arrived_at ? {} : { because: 'Nobody tapped En route or arrived for this visit, so no message was due.' }),
      en_route: when(r.en_route_at), arrived: when(r.arrived_at),
    }));
  },
  async report(customer, since) {
    const link = await linkFor('service_report', customer);
    const rows = await db('service_records as s').where('s.customer_id', customer.id).where('s.service_date', '>=', etDateString(new Date(since))).orderBy('s.service_date', 'desc').limit(MAX_RECORDS)
      .select('s.id', 's.scheduled_service_id', 's.service_date', 's.service_type', 's.report_generated_at', 's.report_viewed_at');
    const sends = await db('service_report_deliveries').whereIn('service_record_id', rows.map((r) => r.id)).orderBy('created_at', 'desc').select('service_record_id', 'status', 'last_error', 'sent_at');
    return rows.map((r) => {
      const send = sends.find((d) => d.service_record_id === r.id);
      const failed = send?.last_error && !send.sent_at ? `The report email did not go: ${emailReason(send.last_error)}` : null;
      return {
        ids: [r.id, r.scheduled_service_id], record: `${r.service_type} on ${dateOnlyString(r.service_date)}`, due: r.report_generated_at ? 'yes' : 'no',
        ...(!r.report_generated_at ? { because: 'No report has been made for this visit.' } : failed ? { because: failed } : {}),
        ...(r.report_generated_at ? link(r.id) : {}),
        report_email: send ? `${send.status}${send.sent_at ? ` ${when(send.sent_at)}` : ''}` : 'none queued', opened: when(r.report_viewed_at),
      };
    });
  },
  async receipt(customer, since) {
    const rows = await db('invoices').where({ customer_id: customer.id }).where('paid_at', '>=', since).orderBy('paid_at', 'desc').limit(MAX_RECORDS)
      .select('id', 'scheduled_service_id', 'invoice_number', 'paid_at', 'payer_id', 'receipt_sent_at', 'receipt_sms_sent_at');
    const jobs = await db('receipt_delivery_jobs').whereIn('invoice_id', rows.map((r) => r.id)).select('invoice_id', 'status', 'next_attempt_at', 'sms_result', 'email_result');
    return rows.map((r) => ({
      ids: [r.id, r.scheduled_service_id], ...receiptQueue(jobs.find((job) => job.invoice_id === r.id), r.receipt_sent_at || r.receipt_sms_sent_at), record: `Invoice ${r.invoice_number}, paid ${when(r.paid_at)}`, due: 'yes', ...(r.payer_id ? TO_PAYER : {}),
      receipt_sent: when(r.receipt_sent_at) || 'no send recorded', receipt_texted: when(r.receipt_sms_sent_at), send_again: { first: 'resend_receipt', with: { invoice_id: r.id } },
    }));
  },
  async bill(customer, since) {
    const rows = await db('invoices').where({ customer_id: customer.id }).whereNull('archived_at').where('created_at', '>=', since).orderBy('created_at', 'desc').limit(MAX_RECORDS)
      .select('id', 'scheduled_service_id', 'invoice_number', 'status', 'created_at', 'payer_id', 'sent_at', 'sms_sent_at', 'email_sent_at', 'viewed_at', 'scheduled_send_at');
    return rows.map((r) => ({
      ids: [r.id, r.scheduled_service_id], record: `Invoice ${r.invoice_number} (${r.status}), made ${when(r.created_at)}`, due: r.status === 'draft' ? 'no' : 'yes', ...draftBill(r),
      ...(r.payer_id ? TO_PAYER : {}),
      sent: when(r.sent_at) || 'no send recorded', texted: when(r.sms_sent_at), emailed: when(r.email_sent_at), opened: when(r.viewed_at), waiting_to_send: when(r.scheduled_send_at),
      ...(['paid', 'void', 'refunded', 'canceled', 'cancelled'].includes(r.status) || r.payer_id ? {} : { send_again: { first: 'send_invoice', with: { invoice_id: r.id } } }),
    }));
  },
  async estimate(customer, since) {
    const link = await linkFor('estimate', customer);
    const rows = await db('estimates').where({ customer_id: customer.id }).whereNull('archived_at').where('created_at', '>=', since).orderBy('created_at', 'desc').limit(MAX_RECORDS)
      .select('*');
    const { draftRefusal } = require('./intelligence-bar/estimate-send-tools');
    // The send tool's own refusal, in its words: a scheduled, failed, grouped or commercial estimate is not offered.
    const sendIt = (r) => { const refused = draftRefusal(r, customer.id); return refused ? { note: refused.error } : { send_again: { first: 'send_estimate', with: { estimate_id: r.id } } }; };
    return rows.map((r) => ({
      ids: [r.id], record: `Estimate made ${when(r.created_at)} (${r.status})`, due: r.sent_at ? 'yes' : 'no', ...(r.sent_at ? {} : { because: 'It has not been sent.' }),
      sent: when(r.sent_at), opened: when(r.viewed_at), waiting_to_send: when(r.scheduled_at),
      ...(r.sent_at ? link(r.id) : sendIt(r)),
    }));
  },
};
RECORDS.confirmation = RECORDS.reminder;

/** What the sender itself would stop on, by its own rule: a receipt still goes to someone who unsubscribed, a bounced address gets nothing. */
async function emailStops(email, templateKey) {
  const [rows, loaded] = await Promise.all([activeSuppressionRows(email), templateKey ? loadTemplateByKey(templateKey) : null]);
  const stops = loaded ? suppressionsBlocking(rows, loaded.template) : suppressionsBlocking(rows, null, 'service_operational');
  return stops.sort((a, b) => new Date(b.suppressed_at) - new Date(a.suppressed_at));
}

/** The switches that decide this kind of text. Reminders have two, and each is named with its own answer. */
function textNow(status, kind) {
  if (status?.no_phone) return { allowed: false, reason: 'No phone number is on file.' };
  const types = [KINDS[kind]?.setting || 'conversational'].flat().map((type) => status?.text_types?.find((t) => t.type === type)).filter(Boolean);
  if (!types.length) return null;
  const why = types.map((t) => ({ ...t, words: t.reason || t.note || (t.allowed ? 'on' : 'off') }));
  const same = types.every((t) => t.allowed === types[0].allowed);
  if (!same) return { allowed: 'some', reason: why.map((t) => `${t.label}: ${t.words}`).join('; ') };
  return { allowed: types[0].allowed, ...(types[0].reason || types[0].note ? { reason: why[0].words } : {}) };
}

const billingEmail = (category, off) => async (customer, prefs) => {
  if (category === 'payment_receipt' && prefs?.payment_receipt === false) return { off: 'They switched off payment receipts.' };
  if (off && billingChannelAllowed(prefs || {}, category, 'email') === false) return { off };
  return { to: contacts.getInvoiceEmailRecipients(customer, prefs || {}).map((r) => r.email), goes_to: 'the billing email address on file, not their main one' };
};
/** Who this kind of email goes to today, by the sender's own functions: { off } is the setting that stops it, { to } its addresses. */
const EMAIL_TO = {
  receipt: billingEmail('payment_receipt', 'They did not choose email for receipts.'),
  bill: billingEmail('invoice', null),
  async report(customer, prefs) {
    if (contacts.serviceReportEmailOptedOut(prefs)) return { off: 'They switched off report emails.' };
    const account = await contacts.withAccountPrimaryContactStrict(customer);
    const people = await require('./contact-notification-prefs').filterReportEmailRecipientsByContactPrefs(contacts.getServiceReportEmailRecipients(account, prefs || {}), account);
    return { to: people.map((r) => r.email), goes_to: 'the report contacts on file, not only their main address' };
  },
  async estimate(customer) {
    const latest = await db('estimates').where({ customer_id: customer.id }).whereNull('archived_at').orderBy('created_at', 'desc').first('customer_email');
    return { to: [latest?.customer_email || customer.email], goes_to: "the newest estimate's own email address, not their main one" };
  },
};

/** Would this email go today? Each address is judged by the sender's own stop rule. */
async function emailNow(customer, kind) {
  const row = await db('customers').where({ id: customer.id }).first();
  const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first();
  const { off, to = [], goes_to: elsewhere } = EMAIL_TO[kind] ? await EMAIL_TO[kind](row, prefs) : { to: [row.email] };
  if (off) return { allowed: false, reason: off };
  const addresses = [...new Set(to.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))];
  if (!addresses.length) return { allowed: false, reason: 'No email address is on file.' };
  const main = String(row.email || '').trim().toLowerCase();
  const goesTo = elsewhere && addresses.some((email) => email !== main) ? { goes_to: elsewhere } : {};
  const stopped = (await Promise.all(addresses.map((email) => emailStops(email, KINDS[kind]?.template)))).map(([stop]) => stop).filter(Boolean);
  if (!stopped.length) return { allowed: true, ...goesTo };
  const reason = emailReason(`suppressed: ${stopped[0].suppression_type}`, null) || 'The address is on our do-not-email list.';
  if (stopped.length < addresses.length) return { allowed: 'some', reason: `${stopped.length} of ${addresses.length} addresses is stopped: ${reason}`, ...goesTo };
  return { allowed: false, reason, since: when(stopped[0].suppressed_at), ...goesTo };
}

/** What would stop a send today: the send path's own text checks, and the email's address, settings and stops. */
async function stoppedNow(customer, kind, missing) {
  const [status] = await read('text settings', missing, async () => [await getCustomerTextStatus(customer)]);
  const text = textNow(status, kind);
  const [email] = await read('email settings', missing, async () => [await emailNow(customer, kind)]);
  return { text, email: email || { allowed: null } };
}

/** The one record a message was for, by the ids saved with it: its own first, then its visit's. */
function aboutRecord(refs, records) {
  const named = (own) => records.filter(({ ids: [id, ...visit] }) => (own ? [id] : visit).some((one) => one && String(refs || '').includes(one)));
  const [mine, visits] = [named(true), named(false)];
  const hits = mine.length ? mine : visits;
  return hits.length === 1 ? hits[0].record : 'which one was not saved, or it is not listed here';
}

/** Is there a reason on file? Only a try that says why, a record that was not due, or a stop in force counts. */
function reasonOnFile(tries, records, now) {
  return tries.some((t) => t.because) || records.some((r) => r.to_payer) || records.some((r) => r.because) || [now.text?.allowed, now.email?.allowed].some((allowed) => [false, 'some'].includes(allowed));
}

/**
 * @param {object} customer a customers row
 * @param {{ kind?: string, days?: number }} ask kind is one of KINDS, or empty for every message
 */
async function messageTrail(customer, { kind = null, days = 14 } = {}) {
  const span = Math.min(Math.max(Math.round(Number(days)) || 14, 1), MAX_DAYS);
  const since = new Date(Date.now() - span * 86400000).toISOString();
  const missing = [];
  const [sentTexts, sentEmails, notices, records, now] = await Promise.all([
    texts(customer.id, since, kind, missing), emails(customer, since, kind, missing), appNotices(customer.id, since, kind, missing),
    kind ? read(`${purposeWords(kind)} records`, missing, () => RECORDS[kind](customer, since, kind)) : [], stoppedNow(customer, kind, missing),
  ]);
  // The same app notice is on file twice: the message log and the app's own list, which knows more.
  const listed = (t) => t.by === 'app notice' && notices.some((n) => Math.abs(new Date(n.at) - new Date(t.at)) < 120000);
  const tries = [...sentTexts.filter((t) => !listed(t)), ...sentEmails, ...notices].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, MAX_TRIES).map(({ at, refs, ...rest }) => ({ time: when(at), ...rest, ...(records.length ? { about: aboutRecord(refs, records) } : {}) }));
  return {
    customer_id: customer.id, customer_name: [customer.first_name, customer.last_name].filter(Boolean).join(' '),
    looked_for: kind || 'every message', days: span,
    records: records.map(({ ids, ...record }) => record), tries, would_it_go_today: records.some((r) => r.to_payer) ? { ...now, note: "This is the customer's own phone and email. What another payer is billed for goes to that payer." } : now,
    reason_on_file: reasonOnFile(tries, records, now),
    ...(missing.length ? { could_not_read: missing } : {}),
  };
}

module.exports = { messageTrail, KINDS: Object.keys(KINDS) };
