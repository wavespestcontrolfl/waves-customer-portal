'use strict';

// Customer notice for accepted >2h one-time jobs held from self-booking for
// office scheduling (owner ruling 2026-12-07 "ok do your picks").
// Never sends appointment_confirmation ("booked for your selected date") when
// no visit exists. Honors confirmation channel (sms | email | both), opt-outs,
// suppression, contact recheck, idempotency, and safe PII-free error logs.

const crypto = require('crypto');

const HOLD_EMAIL_TEMPLATE_META = Object.freeze({
  template_key: 'estimate_accepted_multihour_hold',
  suppression_group_key: 'transactional_required',
  send_stream: 'transactional_required',
});

function shouldSendMultiHourHoldSms({ bookingUrl, multiHourOfficeSchedule, confirmedAppointmentRow } = {}) {
  return Boolean(!bookingUrl && multiHourOfficeSchedule && !confirmedAppointmentRow);
}

function buildMultiHourHoldSmsBody({ firstName = '', serviceLabel = 'your service' } = {}) {
  const cleanName = String(firstName || '').trim();
  const cleanService = String(serviceLabel || '').trim() || 'your service';
  const greeting = cleanName ? `Hi ${cleanName}, ` : 'Hi, ';
  return `${greeting}Waves got your approval for ${cleanService}. Because this job needs a dedicated block of time, our office will call you to lock in your date and time.`;
}

function safeErrCode(err) {
  return String(err?.code || err?.response?.statusCode || err?.statusCode || err?.name || 'error');
}

async function resolveDeliveryPrefs(customerId, deps, logger) {
  if (!customerId) return { channel: 'sms', confirmationOn: true, prefsKnown: true };
  try {
    const reminders = deps.reminders || require('./appointment-reminders');
    const prefs = await reminders.getReminderPrefs(customerId);
    const channel = await reminders.resolveConfirmationChannel(prefs, { customerId });
    return { channel, confirmationOn: prefs.appointmentConfirmation !== false, prefsKnown: !prefs.unavailable };
  } catch (err) {
    logger.warn(`[estimate-accept] multi-hour hold prefs lookup failed for ${customerId} (${safeErrCode(err)})`);
    return { channel: 'sms', confirmationOn: false, prefsKnown: false };
  }
}

async function resolveHoldEmailRecipients(estimate, customerId, deps) {
  if (customerId) {
    const emailSvc = deps.appointmentEmail || require('./appointment-email');
    const customer = await emailSvc._private.loadCustomer(customerId);
    if (!customer) return { customer: null, recipients: [] };
    const raw = await emailSvc._private.resolveRecipients(customer, {
      scheduledServiceId: null,
      eventType: 'appointment.confirmation',
    });
    const recipients = (Array.isArray(raw) ? raw : []).map((r) => (
      typeof r === 'string'
        ? { email: r.trim(), holder: false }
        : { email: String(r?.email || r?.to || '').trim(), holder: Boolean(r?.holder) }
    )).filter((r) => r.email);
    return { customer, recipients };
  }
  const direct = String(estimate?.customer_email || '').trim();
  return { customer: null, recipients: direct ? [{ email: direct, holder: true }] : [] };
}

async function recipientAuthorizedNow(recipient, customer, deps) {
  const lib = deps.emailLib || require('./email-template-library');
  const suppressed = await lib.activeSuppressionFor(HOLD_EMAIL_TEMPLATE_META, recipient.email, 'transactional_required');
  if (suppressed) return false;
  if (!customer || recipient.holder) return true;
  const prefsMod = deps.contactPrefs || require('./contact-notification-prefs');
  return prefsMod.contactAddressStillAllowed(customer, recipient.email, 'appointment.confirmation');
}

function holdEmailIdempotencyKey(estimateId, email) {
  const hash = crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 16);
  return `estimate_multihour_hold:${estimateId}:${hash}`;
}

async function alreadySentHoldEmail(conn, key) {
  if (!conn) return false;
  const existing = await conn('email_messages')
    .where({ idempotency_key: key })
    .where((w) => w.whereNotNull('sent_at').orWhere('provider_handoff_phase', 'started'))
    .first('id');
  return Boolean(existing);
}

async function sendHoldEmail({ estimate, customerId, serviceLabel, body, deps, logger }) {
  const { customer, recipients } = await resolveHoldEmailRecipients(estimate, customerId, deps);
  if (!recipients.length) return { sent: false, skipped: 'no_email' };
  const mailer = deps.sendgrid || require('./sendgrid-mail');
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    return { sent: false, skipped: 'mailer_unconfigured' };
  }
  const conn = deps.db || null;
  const cleanService = String(serviceLabel || '').trim() || 'your service';
  const safeHtml = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let sentCount = 0;
  for (const recipient of recipients) {
    if (!(await recipientAuthorizedNow(recipient, customer, deps))) continue;
    const idemKey = holdEmailIdempotencyKey(estimate.id, recipient.email);
    if (await alreadySentHoldEmail(conn, idemKey)) { sentCount += 1; continue; }
    try {
      await mailer.sendOne({
        to: recipient.email,
        subject: `We received your approval for ${cleanService}`,
        text: `${body}\n\n— Waves Pest Control`,
        html: `<p>${safeHtml}</p><p>— Waves Pest Control</p>`,
        categories: ['estimate_accepted_multihour_hold'],
        customArgs: { idempotency_key: idemKey, estimate_id: String(estimate.id) },
        suppressErrorLog: true,
      });
      sentCount += 1;
    } catch (err) {
      logger.warn(`[estimate-accept] multi-hour hold email failed for estimate ${estimate.id} (${safeErrCode(err)})`);
    }
  }
  return sentCount > 0 ? { sent: true, channel: 'email' } : { sent: false, skipped: 'email_undelivered' };
}

async function sendHoldSmsLeg({
  estimate, customerId, body, acceptSmsPhone, contactDeclinesText, sendCustomerMessage, contactPhoneSmsTrust, logger,
}) {
  if (!acceptSmsPhone) return { sent: false, skipped: 'no_phone' };
  if (await contactDeclinesText(null) || await contactDeclinesText('appointment_confirmation')) {
    return { sent: false, skipped: 'contact_declined' };
  }
  const identityTrustLevel = customerId
    ? await contactPhoneSmsTrust(customerId, acceptSmsPhone)
    : 'estimate_token_verified';
  const consentBasis = customerId ? undefined : {
    status: 'transactional_allowed',
    source: 'estimate_token_acceptance',
    capturedAt: new Date().toISOString(),
  };
  const sendResult = await sendCustomerMessage({
    to: acceptSmsPhone,
    body,
    channel: 'sms',
    audience: customerId ? 'customer' : 'lead',
    purpose: 'appointment_confirmation',
    customerId: customerId || undefined,
    estimateId: estimate.id,
    identityTrustLevel,
    consentBasis,
    entryPoint: 'estimate_accept_onetime_booking',
    metadata: { original_message_type: 'estimate_accepted_multihour_hold' },
  });
  if (sendResult.blocked || sendResult.sent === false) {
    throw new Error(`customer SMS blocked: ${sendResult.code || sendResult.reason || 'unknown'}`);
  }
  logger.info(`[estimate-accept] Multi-hour hold SMS sent for estimate ${estimate.id}`);
  return { sent: true, channel: 'sms' };
}

async function alertUnreachableHoldCustomer({ estimate, customerId, deps, logger }) {
  try {
    const notify = deps.notifyAdmin || require('./notification-service').notifyAdmin;
    await notify(
      'customer',
      'Could not reach customer after estimate acceptance',
      'Multi-hour estimate accepted, but neither text nor email could be delivered. Call the customer to confirm and schedule.',
      {
        link: customerId ? `/admin/customers?customerId=${encodeURIComponent(customerId)}` : `/admin/estimates?estimateId=${encodeURIComponent(estimate.id)}`,
        dedupeKey: `multihour-hold-unreachable:${estimate.id}`,
        metadata: { estimateId: estimate.id, customerId: customerId || null },
      },
    );
  } catch (err) {
    logger.warn(`[estimate-accept] unreachable hold alert failed for ${estimate.id} (${safeErrCode(err)})`);
  }
}

async function trySmsLeg(args) {
  try {
    return { res: await sendHoldSmsLeg(args), err: null };
  } catch (err) {
    args.logger.warn(`[estimate-accept] multi-hour hold SMS failed for estimate ${args.estimate.id} (${safeErrCode(err)})`);
    return { res: { sent: false, skipped: 'sms_error' }, err };
  }
}

async function finalizeUnreachedHold({ smsAttempt, wantsEmail, estimate, customerId, deps, logger }) {
  if (smsAttempt.err && !wantsEmail) throw smsAttempt.err;
  if (wantsEmail) await alertUnreachableHoldCustomer({ estimate, customerId, deps, logger });
}

async function runHoldChannels(args, { channel, body }) {
  const { estimate, customerId, serviceLabel, acceptSmsPhone, logger, deps = {} } = args;
  const smsArgs = { ...args, body };
  let smsAttempt = channel !== 'email'
    ? await trySmsLeg(smsArgs)
    : { res: { sent: false, skipped: 'channel_email_only' }, err: null };
  const wantsEmail = channel === 'email' || channel === 'both' || (!smsAttempt.res.sent && !acceptSmsPhone);
  const emailRes = wantsEmail
    ? await sendHoldEmail({ estimate, customerId, serviceLabel, body, deps, logger })
    : { sent: false, skipped: 'not_requested' };
  if (channel === 'email' && !emailRes.sent && acceptSmsPhone) smsAttempt = await trySmsLeg(smsArgs);
  return { smsAttempt, emailRes, wantsEmail };
}

async function sendMultiHourHoldSms(args) {
  const { estimate, customerId, firstName, serviceLabel, logger, deps = {} } = args;
  const body = buildMultiHourHoldSmsBody({ firstName, serviceLabel });
  const { channel, confirmationOn, prefsKnown } = await resolveDeliveryPrefs(customerId, deps, logger);
  if (!prefsKnown || !confirmationOn) {
    const skipped = !prefsKnown ? 'prefs_unavailable' : 'opted_out';
    return { sent: false, sms: { sent: false, skipped }, email: { sent: false, skipped }, skipped, body };
  }
  const { smsAttempt, emailRes, wantsEmail } = await runHoldChannels(args, { channel, body });
  const sent = Boolean(smsAttempt.res.sent || emailRes.sent);
  if (!sent) await finalizeUnreachedHold({ smsAttempt, wantsEmail, estimate, customerId, deps, logger });
  return {
    sent,
    sms: smsAttempt.res,
    email: emailRes,
    skipped: sent ? undefined : (smsAttempt.res.skipped || emailRes.skipped),
    body,
  };
}

module.exports = {
  shouldSendMultiHourHoldSms,
  buildMultiHourHoldSmsBody,
  sendMultiHourHoldSms,
};
