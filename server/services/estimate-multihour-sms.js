'use strict';

// Customer notice sent when an accepted >2h one-time job is held from
// self-booking for office scheduling (owner ruling 2026-12-07 "ok do your picks").
// Never sends appointment_confirmation ("booked for your selected date") when
// no visit row exists yet. Honors account + contact appointment-confirmation
// preferences (sms | email | both) and routes email delivery through the
// canonical AppointmentEmail recipient/suppression resolver.

function shouldSendMultiHourHoldSms({ bookingUrl, multiHourOfficeSchedule, confirmedAppointmentRow } = {}) {
  return Boolean(!bookingUrl && multiHourOfficeSchedule && !confirmedAppointmentRow);
}

function buildMultiHourHoldSmsBody({ firstName = '', serviceLabel = 'your service' } = {}) {
  const cleanName = String(firstName || '').trim();
  const cleanService = String(serviceLabel || '').trim() || 'your service';
  const greeting = cleanName ? `Hi ${cleanName}, ` : 'Hi, ';
  return `${greeting}Waves got your approval for ${cleanService}. Because this job needs a dedicated block of time, our office will call you to lock in your date and time.`;
}

async function resolveDeliveryPrefs(customerId, deps, logger) {
  if (!customerId) return { channel: 'sms', confirmationOn: true, prefsKnown: false };
  try {
    const reminders = deps.reminders || require('./appointment-reminders');
    const prefs = await reminders.getReminderPrefs(customerId);
    const channel = await reminders.resolveConfirmationChannel(prefs, { customerId });
    return { channel, confirmationOn: prefs.appointmentConfirmation !== false, prefsKnown: !prefs.unavailable };
  } catch (err) {
    logger.warn(`[estimate-accept] multi-hour hold channel lookup failed for ${customerId} (${err?.code || err?.name || 'error'}) — defaulting to SMS`);
    return { channel: 'sms', confirmationOn: true, prefsKnown: false };
  }
}

async function resolveHoldEmailRecipients(estimate, customerId, deps) {
  if (customerId) {
    const emailSvc = deps.appointmentEmail || require('./appointment-email');
    const customer = await emailSvc._private.loadCustomer(customerId);
    if (!customer) return [];
    const recipients = await emailSvc._private.resolveRecipients(customer, {
      scheduledServiceId: null,
      eventType: 'appointment.confirmation',
    });
    return (Array.isArray(recipients) ? recipients : [])
      .map((r) => String(typeof r === 'string' ? r : (r?.email || r?.to || '')).trim())
      .filter(Boolean);
  }
  const direct = String(estimate?.customer_email || '').trim();
  return direct ? [direct] : [];
}

async function sendHoldEmail({ estimate, customerId, serviceLabel, body, deps, logger }) {
  const recipients = await resolveHoldEmailRecipients(estimate, customerId, deps);
  if (!recipients.length) {
    logger.info(`[estimate-accept] no authorized email for multi-hour hold estimate ${estimate.id}; skipping hold email`);
    return { sent: false, skipped: 'no_email' };
  }
  const mailer = deps.sendgrid || require('./sendgrid-mail');
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.info(`[estimate-accept] mailer unconfigured for multi-hour hold estimate ${estimate.id}`);
    return { sent: false, skipped: 'mailer_unconfigured' };
  }
  const cleanService = String(serviceLabel || '').trim() || 'your service';
  const safeHtml = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const to of recipients) {
    await mailer.sendOne({
      to,
      subject: `We received your approval for ${cleanService}`,
      text: `${body}\n\n— Waves Pest Control`,
      html: `<p>${safeHtml}</p><p>— Waves Pest Control</p>`,
      categories: ['estimate_accepted_multihour_hold'],
    });
  }
  logger.info(`[estimate-accept] Multi-hour hold email sent for estimate ${estimate.id}`);
  return { sent: true, channel: 'email', recipients };
}

async function sendHoldSmsLeg({
  estimate, customerId, body, acceptSmsPhone, contactDeclinesText, sendCustomerMessage, contactPhoneSmsTrust, logger,
}) {
  if (!acceptSmsPhone) {
    logger.info(`[estimate-accept] no phone for multi-hour hold estimate ${estimate.id}; skipping hold SMS`);
    return { sent: false, skipped: 'no_phone' };
  }
  if (await contactDeclinesText(null) || await contactDeclinesText('appointment_confirmation')) {
    logger.info(`[estimate-accept] the contact at the estimate phone declines confirmation texts; skipping multi-hour hold SMS for estimate ${estimate.id}`);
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
    purpose: 'estimate_followup',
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

async function sendMultiHourHoldSms({
  estimate,
  customerId,
  firstName,
  serviceLabel,
  acceptSmsPhone,
  contactDeclinesText,
  sendCustomerMessage,
  contactPhoneSmsTrust,
  logger,
  deps = {},
}) {
  const body = buildMultiHourHoldSmsBody({ firstName, serviceLabel });
  const { channel, confirmationOn, prefsKnown } = await resolveDeliveryPrefs(customerId, deps, logger);
  if (!confirmationOn) {
    logger.info(`[estimate-accept] customer opted out of appointment confirmation; skipping multi-hour hold notice for estimate ${estimate.id}`);
    return { sent: false, sms: { sent: false, skipped: 'opted_out' }, email: { sent: false, skipped: 'opted_out' }, skipped: 'opted_out', body };
  }
  let smsRes = { sent: false, skipped: 'channel_email_only' };
  let smsErr = null;
  if (channel !== 'email') {
    try {
      smsRes = await sendHoldSmsLeg({
        estimate, customerId, body, acceptSmsPhone, contactDeclinesText, sendCustomerMessage, contactPhoneSmsTrust, logger,
      });
    } catch (err) {
      smsErr = err;
      smsRes = { sent: false, skipped: 'sms_error' };
    }
  }
  const needsEmailFallback = !smsRes.sent && !acceptSmsPhone && prefsKnown;
  const wantsEmail = channel === 'email' || channel === 'both' || needsEmailFallback;
  const emailRes = wantsEmail
    ? await sendHoldEmail({ estimate, customerId, serviceLabel, body, deps, logger })
    : { sent: false, skipped: 'not_requested' };
  if (smsErr && !emailRes.sent) throw smsErr;
  return {
    sent: Boolean(smsRes.sent || emailRes.sent),
    sms: smsRes,
    email: emailRes,
    skipped: (!smsRes.sent && !emailRes.sent) ? smsRes.skipped : undefined,
    body,
  };
}

module.exports = {
  shouldSendMultiHourHoldSms,
  buildMultiHourHoldSmsBody,
  sendMultiHourHoldSms,
};
