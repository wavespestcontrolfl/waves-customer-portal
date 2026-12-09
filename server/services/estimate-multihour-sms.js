'use strict';

// Customer notice for accepted >2h one-time jobs held for office scheduling (owner 2026-12-07).
const crypto = require('crypto');
const { classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { ESTIMATE_MULTIHOUR_HOLD_CATEGORY } = require('../constants/email-replay-exclusions');

const TRANSACTIONAL_FROM_EMAIL = process.env.CONTACT_EMAIL || 'contact@wavespestcontrol.com';
const TRANSACTIONAL_FROM_NAME = 'Waves Pest Control';
const HOLD_EMAIL_TEMPLATE_META = Object.freeze({ template_key: ESTIMATE_MULTIHOUR_HOLD_CATEGORY, suppression_group_key: 'transactional_required', send_stream: 'transactional_required' });
const DELIVERED_EMAIL_STATUSES = new Set(['sent', 'delivered', 'opened', 'clicked']);
const HOLD_EMAIL_ABORTED = Symbol('hold_email_aborted');
const shouldSendMultiHourHoldSms = ({ bookingUrl, multiHourOfficeSchedule, confirmedAppointmentRow } = {}) => Boolean(!bookingUrl && multiHourOfficeSchedule && !confirmedAppointmentRow);
const hasOneTimeAcceptNoticeChannel = ({ acceptSmsPhone, customerId, bookingUrl, multiHourOfficeSchedule, confirmedAppointmentRow } = {}) => Boolean(acceptSmsPhone || customerId || shouldSendMultiHourHoldSms({ bookingUrl, multiHourOfficeSchedule, confirmedAppointmentRow }));
const buildMultiHourHoldSmsBody = ({ firstName = '', serviceLabel = 'your service' } = {}) => `${String(firstName || '').trim() ? `Hi ${String(firstName || '').trim()}, ` : 'Hi, '}Waves got your approval for ${String(serviceLabel || '').trim() || 'your service'}. Because this job needs a dedicated block of time, our office will call you to lock in your date and time.`;
const safeErrCode = (err) => String(err?.code || err?.response?.statusCode || err?.statusCode || err?.name || 'error');

async function resolveDeliveryPrefs(customerId, deps, logger) {
  if (!customerId) return { channel: 'sms', confirmationOn: true, emailEnabled: true, prefsKnown: true };
  try {
    const reminders = deps.reminders || require('./appointment-reminders');
    const prefs = await reminders.getReminderPrefs(customerId);
    const channel = await reminders.resolveConfirmationChannel(prefs, { customerId });
    return { channel, confirmationOn: prefs.appointmentConfirmation !== false, emailEnabled: prefs.emailEnabled !== false, prefsKnown: !prefs.unavailable };
  } catch (err) {
    logger.warn(`[estimate-accept] multi-hour hold prefs lookup failed for ${customerId} (${safeErrCode(err)})`);
    return { channel: 'sms', confirmationOn: false, emailEnabled: false, prefsKnown: false };
  }
}
async function resolveHoldEmailRecipients(estimate, customerId, deps, logger) {
  try {
    if (!customerId) {
      const direct = String(estimate?.customer_email || '').trim();
      return { customer: null, recipients: direct ? [{ email: direct, holder: true }] : [] };
    }
    const emailSvc = deps.appointmentEmail || require('./appointment-email');
    const customer = await emailSvc._private.loadCustomer(customerId);
    if (!customer) return { customer: null, recipients: [] };
    const raw = await emailSvc._private.resolveRecipients(customer, { scheduledServiceId: null, eventType: 'appointment.confirmation' });
    const recipients = (Array.isArray(raw) ? raw : []).map((r) => (typeof r === 'string' ? { email: r.trim(), holder: false } : { email: String(r?.email || r?.to || '').trim(), holder: Boolean(r?.holder) })).filter((r) => r.email);
    return { customer, recipients };
  } catch (err) {
    logger.warn(`[estimate-accept] multi-hour hold recipient lookup failed for estimate ${estimate?.id} (${safeErrCode(err)})`);
    return { customer: null, recipients: [] };
  }
}
function prefsAllowHoldEmail(prefs, hasPhone) { return Boolean(prefs.prefsKnown && prefs.confirmationOn && prefs.emailEnabled && (!hasPhone || prefs.channel === 'email' || prefs.channel === 'both')); }

const isOpenOwnedEstimate = (est, ownerId) => Boolean(est && !est.archived_at && String(est.status || '').toLowerCase() === 'accepted' && (ownerId ? est.customer_id === ownerId : !est.customer_id));
async function isHoldRecoveryStillOpen(conn, estimateId, customerId, deps) {
  const est = typeof deps.loadEstimate === 'function' ? await deps.loadEstimate(estimateId) : await conn('estimates').where({ id: estimateId }).first('id', 'status', 'archived_at', 'customer_id', 'customer_email', 'estimate_data');
  if (!isOpenOwnedEstimate(est, customerId)) return false;
  return !(await (deps.hasLinkedCommittedVisit || require('./estimate-first-visit-request').hasLinkedCommittedVisit)(conn, est));
}
async function leadRecipientMatchesLiveEstimate(recipient, estimate, deps) {
  const conn = deps.db || require('../models/db');
  const liveEst = typeof deps.loadEstimate === 'function' ? await deps.loadEstimate(estimate?.id) : await conn('estimates').where({ id: estimate?.id }).first('customer_id', 'customer_email');
  return Boolean(liveEst && !liveEst.customer_id && String(liveEst.customer_email || '').trim().toLowerCase() === recipient.email.toLowerCase());
}
async function customerRecipientAllowedNow({ recipient, estimate, customerId, hasPhone, deps, logger }) {
  const prefs = await resolveDeliveryPrefs(customerId, deps, logger);
  if (!prefsAllowHoldEmail(prefs, hasPhone)) return false;
  const live = await resolveHoldEmailRecipients(estimate, customerId, deps, logger);
  const liveMatch = live.customer && live.recipients.find((r) => r.email.toLowerCase() === recipient.email.toLowerCase());
  if (!liveMatch) return false;
  return liveMatch.holder || Boolean(await (deps.contactPrefs || require('./contact-notification-prefs')).contactAddressStillAllowed(live.customer, liveMatch.email, 'appointment.confirmation'));
}
async function recipientAuthorizedNow({ recipient, estimate, customerId, hasPhone, requireUnbooked, deps, logger }) {
  try {
    const conn = deps.db || require('../models/db');
    if (requireUnbooked && !(await isHoldRecoveryStillOpen(conn, estimate?.id, customerId, deps))) return false;
    const lib = deps.emailLib || require('./email-template-library');
    if (await lib.activeSuppressionFor(HOLD_EMAIL_TEMPLATE_META, recipient.email, 'transactional_required')) return false;
    return customerId ? await customerRecipientAllowedNow({ recipient, estimate, customerId, hasPhone, deps, logger }) : await leadRecipientMatchesLiveEstimate(recipient, estimate, deps);
  } catch (err) { logger.warn(`[estimate-accept] multi-hour hold email check failed for estimate ${estimate?.id} (${safeErrCode(err)})`); return false; }
}
function holdEmailIdempotencyKey(estimateId, email) { return `estimate_multihour_hold:${estimateId}:${crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 16)}`; }
async function claimHoldEmailLedgerRow(conn, payload) {
  const existing = await conn('email_messages').where({ idempotency_key: payload.idempotency_key }).first();
  if (existing) {
    const st = String(existing.status || '').toLowerCase();
    if (DELIVERED_EMAIL_STATUSES.has(st)) return { state: 'already_sent', message: existing };
    if (st === 'queued' || st === 'blocked') return { state: st === 'queued' ? 'queued' : 'skip', message: existing };
    const [reclaimed] = await conn('email_messages').where({ id: existing.id, status: existing.status }).update({ status: 'queued', send_attempt_token: payload.send_attempt_token, error_message: null, queued_at: payload.queued_at, updated_at: payload.updated_at }).returning('*');
    return reclaimed ? { state: 'claimed', message: reclaimed } : { state: 'skip', message: existing };
  }
  try { const [inserted] = await conn('email_messages').insert(payload).returning('*'); return { state: 'claimed', message: inserted }; } catch (err) {
    const raced = await conn('email_messages').where({ idempotency_key: payload.idempotency_key }).first().catch(() => null);
    if (!raced) throw err;
    const st = String(raced.status || '').toLowerCase();
    return { state: DELIVERED_EMAIL_STATUSES.has(st) ? 'already_sent' : (st === 'queued' ? 'queued' : 'skip'), message: raced };
  }
}
async function finalizeHoldEmailLedger(conn, message, sendAttemptToken, { ok, messageId, errCode, status = 'failed' }) {
  if (!message?.id) return;
  const now = new Date();
  if (ok) {
    await conn('email_messages').where({ id: message.id, send_attempt_token: sendAttemptToken }).update({ provider_message_id: messageId || null, sent_at: now, updated_at: now }).catch(() => {});
    await conn('email_messages').where({ id: message.id, status: 'queued', send_attempt_token: sendAttemptToken }).update({ status: 'sent', updated_at: now }).catch(() => {});
    return;
  }
  await conn('email_messages').where({ id: message.id, status: 'queued', send_attempt_token: sendAttemptToken }).update({ status, error_message: String(errCode || 'send_error').slice(0, 200), updated_at: now }).catch(() => {});
}
const isDefiniteEmailRejection = (mailer, err) => err?.code === 'SENDGRID_NOT_CONFIGURED' || Boolean((typeof mailer.isDefiniteRejection === 'function' ? mailer.isDefiniteRejection : require('./sendgrid-mail').isDefiniteRejection)(err));
function holdEmailFailure(mailer, err) {
  if (err?.[HOLD_EMAIL_ABORTED]) return { errCode: 'authorization_revoked', status: 'blocked', outcome: 'not_sent' };
  const definite = isDefiniteEmailRejection(mailer, err);
  return { errCode: safeErrCode(err), status: definite ? 'failed' : 'queued', outcome: definite ? 'not_sent' : 'uncertain' };
}
const CLAIM_SHORT_CIRCUIT = Object.freeze({ already_sent: 'sent', queued: 'uncertain', skip: 'not_sent' });
async function deliverSingleHoldEmail({ conn, mailer, recipient, customerId, hasPhone, requireUnbooked, estimate, subject, text, html, deps, logger }) {
  const idemKey = holdEmailIdempotencyKey(estimate.id, recipient.email);
  const sendAttemptToken = crypto.randomUUID(); const now = new Date(); const recipientType = customerId ? 'customer' : 'lead';
  const links = (await (deps.resolveEmailLinks || require('./email-lead-links').resolveEmailLinks)({ recipientType, recipientId: customerId || null, estimateId: estimate.id }, conn)) || {};
  let claim;
  try {
    claim = await claimHoldEmailLedgerRow(conn, {
      provider: 'sendgrid', template_key: HOLD_EMAIL_TEMPLATE_META.template_key, send_attempt_token: sendAttemptToken, trigger_event_id: `estimate_multihour_hold:${estimate.id}`,
      recipient_type: recipientType, recipient_id: customerId || null, estimate_id: links.estimate_id || null, lead_id: links.lead_id || null,
      recipient_email_snapshot: recipient.email, from_name_snapshot: TRANSACTIONAL_FROM_NAME, from_email_snapshot: TRANSACTIONAL_FROM_EMAIL, reply_to_snapshot: TRANSACTIONAL_FROM_EMAIL,
      subject_snapshot: subject, html_snapshot: html, text_snapshot: text, categories: JSON.stringify([HOLD_EMAIL_TEMPLATE_META.template_key]), status: 'queued', idempotency_key: idemKey, queued_at: now, created_at: now, updated_at: now,
    });
  } catch (err) { logger.warn(`[estimate-accept] multi-hour hold email ledger claim failed for estimate ${estimate.id} (${safeErrCode(err)})`); return 'not_sent'; }
  if (claim.state !== 'claimed') return CLAIM_SHORT_CIRCUIT[claim.state] || 'not_sent';
  try {
    const customArgs = { send_attempt_token: sendAttemptToken, idempotency_key: idemKey, estimate_id: String(estimate.id), ...(claim.message?.id ? { email_message_id: String(claim.message.id) } : {}) };
    const result = await mailer.sendOne({
      to: recipient.email, fromEmail: TRANSACTIONAL_FROM_EMAIL, fromName: TRANSACTIONAL_FROM_NAME, replyTo: TRANSACTIONAL_FROM_EMAIL, subject, text, html, categories: [HOLD_EMAIL_TEMPLATE_META.template_key], customArgs, suppressErrorLog: true,
      providerBoundaryCheck: async () => { if (!(await recipientAuthorizedNow({ recipient, estimate, customerId, hasPhone, requireUnbooked, deps, logger }))) throw Object.assign(new Error('hold email authorization revoked'), { [HOLD_EMAIL_ABORTED]: true }); },
    });
    await finalizeHoldEmailLedger(conn, claim.message, sendAttemptToken, { ok: true, messageId: result?.messageId });
    return 'sent';
  } catch (err) {
    const { errCode, status, outcome } = holdEmailFailure(mailer, err);
    await finalizeHoldEmailLedger(conn, claim.message, sendAttemptToken, { ok: false, errCode, status });
    logger.warn(`[estimate-accept] multi-hour hold email failed for estimate ${estimate.id} (${errCode})`);
    return outcome;
  }
}
async function sendHoldEmail({ estimate, customerId, hasPhone, requireUnbooked, serviceLabel, body, deps, logger }) {
  const { recipients } = await resolveHoldEmailRecipients(estimate, customerId, deps, logger);
  if (!recipients.length) return { sent: false, skipped: 'no_email' };
  const mailer = deps.sendgrid || require('./sendgrid-mail');
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) return { sent: false, skipped: 'mailer_unconfigured' };
  const conn = deps.db || require('../models/db');
  const subject = `We received your approval for ${String(serviceLabel || '').trim() || 'your service'}`;
  const text = `${body}\n\n— Waves Pest Control`;
  const html = `<p>${body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p><p>— Waves Pest Control</p>`;
  let sentCount = 0; let uncertainCount = 0;
  for (const recipient of recipients) {
    if (!(await recipientAuthorizedNow({ recipient, estimate, customerId, hasPhone, requireUnbooked, deps, logger }))) continue;
    const outcome = await deliverSingleHoldEmail({ conn, mailer, recipient, customerId, hasPhone, requireUnbooked, estimate, subject, text, html, deps, logger });
    if (outcome === 'sent') sentCount += 1; else if (outcome === 'uncertain') uncertainCount += 1;
  }
  if (sentCount > 0) return { sent: true, channel: 'email' };
  return uncertainCount > 0 ? { sent: false, uncertain: true, skipped: 'email_uncertain' } : { sent: false, skipped: 'email_undelivered' };
}
async function sendHoldSmsLeg({ estimate, customerId, body, acceptSmsPhone, contactDeclinesText, sendCustomerMessage, contactPhoneSmsTrust, logger }) {
  if (!acceptSmsPhone) return { sent: false, skipped: 'no_phone' };
  if (await contactDeclinesText(null) || await contactDeclinesText('appointment_confirmation')) return { sent: false, skipped: 'contact_declined' };
  const recipientOpts = customerId
    ? { audience: 'customer', purpose: 'appointment_confirmation', customerId, identityTrustLevel: await contactPhoneSmsTrust(customerId, acceptSmsPhone) }
    : { audience: 'lead', purpose: 'estimate_followup', identityTrustLevel: 'estimate_token_verified', consentBasis: { status: 'transactional_allowed', source: 'estimate_token_acceptance', capturedAt: new Date().toISOString() } };
  const sendResult = await sendCustomerMessage({ to: acceptSmsPhone, body, channel: 'sms', estimateId: estimate.id, entryPoint: 'estimate_accept_onetime_booking', metadata: { original_message_type: 'estimate_accepted_multihour_hold' }, ...recipientOpts });
  const blockedErr = () => {
    const code = String(sendResult?.code || sendResult?.reason || 'unknown').replace(/\s+/g, '_').slice(0, 60);
    return Object.assign(new Error(`customer SMS blocked: ${code}`), { code, safeSmsError: true });
  };
  if (!sendResult || sendResult.blocked) throw blockedErr();
  const certainty = classifyDeliveryCertainty(sendResult);
  if (sendResult.deliveryOutcome === 'uncertain' || (sendResult.sent !== false && certainty === 'unknown')) { logger.warn(`[estimate-accept] Multi-hour hold SMS delivery uncertain for estimate ${estimate.id} (sms_uncertain)`); return { sent: false, skipped: 'sms_uncertain' }; }
  if (sendResult.sent === false) throw blockedErr();
  if (certainty !== 'sent') { logger.warn(`[estimate-accept] Multi-hour hold SMS not accepted by provider for estimate ${estimate.id} (sms_not_sent)`); return { sent: false, skipped: 'sms_not_sent' }; }
  logger.info(`[estimate-accept] Multi-hour hold SMS sent for estimate ${estimate.id}`);
  return { sent: true, channel: 'sms' };
}
async function alertUnreachableHoldCustomer({ estimate, customerId, uncertain = false, deps, logger }) {
  try {
    const raiseAlert = deps.raiseAdminAlert || require('./admin-alert-compose').raiseAdminAlert;
    const link = customerId ? `/admin/customers?customerId=${encodeURIComponent(customerId)}` : `/admin/estimates?estimateId=${encodeURIComponent(estimate.id)}`;
    const action = uncertain ? 'verify hold notice and schedule job' : 'call customer to schedule job';
    const why = uncertain ? 'Multi-hour estimate accepted, but notice delivery could not be confirmed; verify before calling customer.' : 'Multi-hour estimate accepted, but neither text nor email delivered.';
    await raiseAlert('estimate', { area: 'Estimates', action, why, severity: 'needs-you', promise: true, link, subject: { type: 'estimate', id: String(estimate.id) }, doneWhen: 'multihour_visit_booked', who: 'person' }, { dedupeKey: `multihour-hold-unreachable:${estimate.id}`, metadata: { estimateId: estimate.id, customerId: customerId || null, deliveryUncertain: Boolean(uncertain) } });
  } catch (err) { logger.warn(`[estimate-accept] unreachable hold alert failed for ${estimate.id} (${safeErrCode(err)})`); }
}
async function trySmsLeg(args) {
  try { return { res: await sendHoldSmsLeg(args), err: null }; } catch (err) { args.logger.warn(`[estimate-accept] multi-hour hold SMS failed for estimate ${args.estimate.id} (${safeErrCode(err)})`); return { res: { sent: false, skipped: 'sms_error' }, err }; }
}
async function finalizeUnreachedHold({ smsAttempt, emailRes, triedEmail, estimate, customerId, deps, logger }) {
  await alertUnreachableHoldCustomer({ estimate, customerId, uncertain: Boolean(emailRes?.uncertain || smsAttempt.res.skipped === 'sms_uncertain'), deps, logger });
  if (smsAttempt.err && !triedEmail) {
    if (smsAttempt.err.safeSmsError) throw smsAttempt.err;
    const code = safeErrCode(smsAttempt.err);
    throw Object.assign(new Error(`customer SMS failed: ${code}`), { code, safeSmsError: true });
  }
}
async function runHoldChannels(args, { channel, emailEnabled, body }) {
  const { estimate, customerId, serviceLabel, acceptSmsPhone, logger, deps = {} } = args;
  const smsArgs = { ...args, body };
  let smsAttempt = channel !== 'email' ? await trySmsLeg(smsArgs) : { res: { sent: false, skipped: 'channel_email_only' }, err: null };
  const wantsEmail = emailEnabled && (channel === 'email' || channel === 'both' || (!smsAttempt.res.sent && !acceptSmsPhone));
  const emailRes = wantsEmail ? await sendHoldEmail({ estimate, customerId, hasPhone: Boolean(acceptSmsPhone), serviceLabel, body, deps, logger }) : { sent: false, skipped: emailEnabled ? 'not_requested' : 'email_disabled' };
  if (channel === 'email' && !emailRes.sent && !emailRes.uncertain && acceptSmsPhone) smsAttempt = await trySmsLeg(smsArgs);
  return { smsAttempt, emailRes, triedEmail: wantsEmail };
}
async function sendMultiHourHoldSms(args) {
  const { estimate, customerId, firstName, serviceLabel, logger, deps = {} } = args;
  const body = buildMultiHourHoldSmsBody({ firstName, serviceLabel });
  const { channel, confirmationOn, emailEnabled, prefsKnown } = await resolveDeliveryPrefs(customerId, deps, logger);
  if (!prefsKnown || !confirmationOn) {
    const skipped = !prefsKnown ? 'prefs_unavailable' : 'opted_out';
    if (!prefsKnown) await alertUnreachableHoldCustomer({ estimate, customerId, deps, logger });
    return { sent: false, sms: { sent: false, skipped }, email: { sent: false, skipped }, skipped, body };
  }
  const { smsAttempt, emailRes, triedEmail } = await runHoldChannels(args, { channel, emailEnabled, body });
  const sent = Boolean(smsAttempt.res.sent || emailRes.sent);
  if (!sent) await finalizeUnreachedHold({ smsAttempt, emailRes, triedEmail, estimate, customerId, deps, logger });
  return { sent, sms: smsAttempt.res, email: emailRes, skipped: sent ? undefined : (smsAttempt.res.skipped || emailRes.skipped), body };
}
async function loadRecoverableHoldEstimate(conn, audit, expectedCustomerId, deps) {
  const estimateId = audit?.estimate_id || audit?.metadata?.estimate_id || null;
  if (!estimateId) return { estimate: null, skipped: 'no_estimate' };
  const estimate = await conn('estimates').where({ id: estimateId }).first('id', 'status', 'archived_at', 'customer_id', 'customer_name', 'customer_email', 'service_interest', 'estimate_data');
  if (!estimate || estimate.archived_at || String(estimate.status || '').toLowerCase() !== 'accepted') return { estimate: null, skipped: 'estimate_not_accepted' };
  const ownerId = expectedCustomerId || audit?.customer_id || null;
  if (!isOpenOwnedEstimate(estimate, ownerId)) return { estimate: null, skipped: 'owner_mismatch' };
  const hasVisit = deps.hasLinkedCommittedVisit || require('./estimate-first-visit-request').hasLinkedCommittedVisit;
  return (await hasVisit(conn, estimate)) ? { estimate: null, skipped: 'already_booked' } : { estimate, skipped: null, ownerId };
}
async function recoverBouncedHoldSms({ audit, customerId, logger = require('./logger'), deps = {} } = {}) {
  const conn = deps.db || require('../models/db');
  const { estimate, skipped, ownerId } = await loadRecoverableHoldEstimate(conn, audit, customerId, deps);
  if (!estimate) return { recovered: false, skipped };
  const { confirmationOn, emailEnabled, prefsKnown } = await resolveDeliveryPrefs(ownerId, deps, logger);
  if (!prefsKnown) { await alertUnreachableHoldCustomer({ estimate, customerId: ownerId, deps, logger }); return { recovered: false, skipped: 'prefs_unavailable' }; }
  if (!confirmationOn) return { recovered: false, skipped: 'opted_out' };
  const serviceLabel = String(estimate.service_interest || '').trim() || 'your service';
  const body = buildMultiHourHoldSmsBody({ firstName: String(estimate.customer_name || '').trim().split(/\s+/)[0] || '', serviceLabel });
  const emailRes = emailEnabled ? await sendHoldEmail({ estimate, customerId: ownerId, hasPhone: false, requireUnbooked: true, serviceLabel, body, deps, logger }) : { sent: false, skipped: 'email_disabled' };
  if (!emailRes.sent && (await isHoldRecoveryStillOpen(conn, estimate.id, ownerId, deps))) await alertUnreachableHoldCustomer({ estimate, customerId: ownerId, uncertain: Boolean(emailRes.uncertain), deps, logger });
  return { recovered: Boolean(emailRes.sent), email: emailRes };
}
module.exports = { shouldSendMultiHourHoldSms, hasOneTimeAcceptNoticeChannel, buildMultiHourHoldSmsBody, sendMultiHourHoldSms, recoverBouncedHoldSms };
