'use strict';

/**
 * Standalone single-visit on-site contact Call & Text handlers
 * (`POST /api/admin/communications/sms` and `/call` when `onSiteVisitId` is set).
 */
const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { isValidNanpNumber, toE164, phoneMatchDigits } = require('../utils/phone');
const { parseMetaObj, isStandaloneMessageRow } = require('../utils/call-link-override');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { websiteLineRefusal } = require('./website-line-contact');
const { resolveVisitContact, isOnSiteSmsBlocked, phoneKeyOf } = require('./onsite-contact');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_PHONE_FALLBACK = '9415993489';
const DISALLOWED_SMS_CONTEXT_KEYS = ['replyToMessageId', 'reviewRequestId', 'agentDecisionId', 'translationTrialId', 'contractId', 'leadId'];
const ONSITE_HANDOFF_CONFLICT_CODES = new Set([
  'ONSITE_SMS_OPTED_OUT', 'ONSITE_TARGET_CHANGED', 'ONSITE_CONTACT_NOT_FOUND',
  'INTERNAL_PHONE', 'INVALID_ONSITE_PHONE', 'MATCHES_CUSTOMER_PHONE',
]);

const hasOnSiteVisitId = (req) => req?.body?.onSiteVisitId !== undefined && req.body.onSiteVisitId !== null && req.body.onSiteVisitId !== '';
const sendError = (res, status, error, code) => res.status(status).json({ error, ...(code ? { code } : {}) });
const hasAttachments = (body) => (Array.isArray(body.mediaUrls) && body.mediaUrls.length > 0)
  || (Array.isArray(body.mediaAttachments) && body.mediaAttachments.length > 0);

function validateOnSiteSmsEnvelope(req, allowReplyAnchor = false) {
  const b = req.body || {};
  if (req.techRole !== 'admin') return { status: 403, error: 'Admin access required' };
  if (b.customerId) return { status: 400, error: 'Cannot specify customerId for a standalone on-site contact text' };
  const blockedKeys = allowReplyAnchor ? DISALLOWED_SMS_CONTEXT_KEYS.filter((k) => k !== 'replyToMessageId') : DISALLOWED_SMS_CONTEXT_KEYS;
  if (blockedKeys.some((k) => Boolean(b[k]))) {
    return { status: 409, code: 'ONSITE_STANDALONE_CONFLICT', error: 'Cannot combine customer or recruiting reply context with a visit on-site contact text.' };
  }
  const cleanBody = typeof b.body === 'string' ? b.body.trim() : '';
  if (!cleanBody) return { status: 400, error: 'Message body is required' };
  if (cleanBody.length > 1600) return { status: 400, error: 'Message body must be 1600 characters or fewer' };
  if (b.fromNumber && !TWILIO_NUMBERS.findByNumber(b.fromNumber)) return { status: 400, error: 'fromNumber must be a Waves Twilio number' };
  if (hasAttachments(b)) return { status: 400, error: 'Attachments are not supported for standalone on-site contact texts' };
  return { cleanBody, fromNumber: b.fromNumber || undefined };
}

async function resolveAdminOnSiteTarget({ req, onSiteVisitId, to, checkSmsBlocked = false, conn = db, lockRow = false }) {
  if (req.techRole !== 'admin') return { error: 'Admin access required', status: 403 };
  if (!UUID_RE.test(String(onSiteVisitId || ''))) return { error: 'Invalid onSiteVisitId', status: 400 };
  if (!isValidNanpNumber(to)) return { error: 'to must be a valid 10-digit phone number', status: 400 };
  const resolved = await resolveVisitContact(conn, { scheduledServiceId: onSiteVisitId, target: 'onsite', lockRow });
  if (resolved.error) return resolved;
  const normalizedTo = toE164(to);
  if (!normalizedTo || normalizedTo !== resolved.phone) return { error: 'to must match the visit on-site contact phone', status: 400 };
  if (checkSmsBlocked) {
    const blocked = await isOnSiteSmsBlocked({ phoneE164: resolved.phone, phoneKey: resolved.phoneKey, customerId: resolved.visit.customer_id, conn, strict: true });
    if (blocked) return { error: 'Opted out of texts — call only', status: 409, code: 'ONSITE_SMS_OPTED_OUT' };
  }
  return resolved;
}

const bearerCheckHasCustomerBoundLink = (b) => Boolean(b && (b.customerId || b.contracts || b.cards || b.projectReports || b.statements || b.preps || b.moves || b.consultationLeadId || b.estimateLeadId));

async function hasDisallowedOnSitePortalLink(ccl, cleanBody, conn) {
  if (ccl.linkTextUnstable(cleanBody) || ccl.nestedOwnedLinkRuns(cleanBody).length > 0 || ccl.ownedPortalLinkSpans(cleanBody).length > 0) return true;
  if ((await ccl.composerOnlyLinkPresence(cleanBody, { includeVerifyOnly: true }, conn)).present) return true;
  const { owners, unresolved } = await ccl.linkOwnersInBody(cleanBody, conn);
  return owners.length > 0 || unresolved.length > 0;
}

async function checkOnSiteSmsBodyPolicy(cleanBody, targetPhone, conn = db) {
  if (require('./review-ask-history').looksLikeReviewAsk(cleanBody)) return { status: 409, error: 'Review requests cannot be sent to a visit on-site contact.' };
  const ccl = require('./composer-customer-links');
  const toLast10 = phoneKeyOf(targetPhone);
  try {
    if ((await ccl.autopayLinkSendCheck(cleanBody, toLast10, { trustedCustomerId: null })).present) return { status: 409, error: 'Auto Pay links cannot be sent to a visit on-site contact.' };
    if (await hasDisallowedOnSitePortalLink(ccl, cleanBody, conn)) return { status: 409, error: 'Customer or portal links cannot be sent to a visit on-site contact.' };
    const bearer = await ccl.bearerLinkSendCheck(cleanBody, toLast10, { trustedCustomerId: null, usDestination: true });
    if (!bearer.ok) return { status: 409, error: bearer.error };
    if (bearerCheckHasCustomerBoundLink(bearer)) return { status: 409, error: 'Customer-bound links cannot be sent to a visit on-site contact.' };
  } catch {
    return { status: 503, error: 'Could not verify links in this message — try again in a moment.' };
  }
  return null;
}

function buildOnSiteSmsHandoff({ req, onSiteVisitId, targetPhone }) {
  return (dispatch) => db.transaction(async (trx) => {
    await lockSmsPhone(trx, targetPhone);
    const live = await resolveAdminOnSiteTarget({ req, onSiteVisitId, to: targetPhone, checkSmsBlocked: true, conn: trx, lockRow: true });
    if (live?.error) return { ok: false, code: live.code || 'ONSITE_TARGET_CHANGED', reason: live.error, retryable: false };
    return dispatch(trx);
  });
}

function respondOnSiteSmsOutcome(res, result) {
  if (result?.sent) return res.json(result);
  const status = ONSITE_HANDOFF_CONFLICT_CODES.has(result?.code) ? 409 : (result?.httpStatus || 422);
  return res.status(status).json({ ...result, error: result?.reason || result?.code || 'SMS send blocked/failed' });
}

async function handleOnSiteSmsSend(req, res, next, anchorVisitId = null) {
  try {
    const env = validateOnSiteSmsEnvelope(req, Boolean(anchorVisitId));
    if (env.error) return sendError(res, env.status, env.error, env.code);
    const onSiteVisitId = anchorVisitId || req.body.onSiteVisitId;
    const { to } = req.body;
    const target = await resolveAdminOnSiteTarget({ req, onSiteVisitId, to, checkSmsBlocked: true });
    if (target.error) return sendError(res, target.status, target.error, target.code);

    const websiteBlock = await websiteLineRefusal(env.fromNumber, target.phone);
    if (websiteBlock) return sendError(res, 400, websiteBlock, 'WEBSITE_LINE_FIRST_CONTACT');

    const policyErr = await checkOnSiteSmsBodyPolicy(env.cleanBody, target.phone);
    if (policyErr) return sendError(res, policyErr.status, policyErr.error);

    const sendStartedAt = new Date();
    const { sendCustomerMessage } = require('./messaging/send-customer-message');
    const result = await sendCustomerMessage({
      to: target.phone, body: env.cleanBody, channel: 'sms', audience: 'lead', purpose: 'conversational',
      customerId: undefined, standaloneContact: true, identityTrustLevel: 'phone_provided_unverified',
      entryPoint: 'admin_communications_manual_sms', logInHandoff: true,
      withSmsHandoff: buildOnSiteSmsHandoff({ req, onSiteVisitId, targetPhone: target.phone }),
      metadata: {
        original_message_type: 'manual', scheduled_service_id: target.visit.id, onsite_contact: true,
        adminUserId: req.technicianId, humanAuthored: true, fromNumber: env.fromNumber,
      },
    });
    const realProviderSend = result?.sent === true && Boolean(result?.providerMessageId) && result?.suppressed !== true;
    await require('./sms-inbox-triage').maybeClearInboxAfterRouteSend(req, {
      realProviderSend, to: target.phone, customerId: null, sendStartedAt,
      isTechnician: false, standaloneOnly: true, logger: require('./logger'),
    });
    return respondOnSiteSmsOutcome(res, result);
  } catch (err) {
    return next(err);
  }
}

function isAdminBridgePhone(e164) {
  const key = phoneKeyOf(e164);
  if (!key) return false;
  return new Set([ADMIN_PHONE_FALLBACK, phoneKeyOf(process.env.ADAM_PHONE)].filter(Boolean)).has(key);
}

function validateOnSiteCallEnvelope(req) {
  if (!require('../config/feature-gates').isEnabled('twilioVoice')) return { status: 503, error: 'Outbound voice calling is currently disabled' };
  const b = req.body || {};
  if (req.techRole !== 'admin') return { status: 403, error: 'Admin access required' };
  if (b.customerId) return { status: 400, error: 'Cannot specify customerId for a standalone on-site contact call' };
  if (b.relatedCommitmentId || b.relatedCallId) return { status: 400, error: 'Cannot link callback context to a standalone on-site contact call' };
  const uiSource = typeof b.source === 'string' && b.source.trim() ? b.source.trim().slice(0, 60) : undefined;
  return { uiSource };
}

async function handleOnSiteBridgeCall(req, res, next) {
  try {
    const env = validateOnSiteCallEnvelope(req);
    if (env.error) return sendError(res, env.status, env.error);
    const target = await resolveAdminOnSiteTarget({ req, onSiteVisitId: req.body.onSiteVisitId, to: req.body.to });
    if (target.error) return sendError(res, target.status, target.error, target.code);
    if (isAdminBridgePhone(target.phone)) return sendError(res, 400, 'to must be a contact phone, not the admin bridge phone');

    const bridged = await require('./call-bridge').placeBridgeCall({
      to: target.phone,
      bridgePhone: process.env.ADAM_PHONE || `+1${ADMIN_PHONE_FALLBACK}`,
      from: require('./home-line').homeLineCallerId(null),
      bridgeFrom: TWILIO_NUMBERS.mainLine.number,
      customer: null, source: 'admin-onsite', adminUserId: req.technicianId, leadName: target.name,
      metadata: {
        onSiteVisitId: target.visit.id, onsiteContact: true,
        ...(env.uiSource ? { ui_source: env.uiSource } : {}),
        customer_link_override: { customer_id: null, reason: 'visit_onsite_contact' },
        placed_by: req.technicianId, placed_by_role: req.techRole,
      },
    });
    return res.json({ success: true, callSid: bridged.callSid, callLogId: bridged.callLogId });
  } catch (err) {
    if (err.code === 'TWILIO_NOT_CONFIGURED') return res.status(500).json({ error: 'Twilio not configured' });
    if (err.status === 409) return res.status(409).json({ error: err.message });
    return next(err);
  }
}

async function matchStandaloneOnSiteReply(conn, { fromPhone, toPhone }) {
  const fromVars = phoneMatchDigits(fromPhone);
  const toVars = phoneMatchDigits(toPhone);
  if (!fromVars.length || !toVars.length) return null;
  const latestOutbound = await excludeUnresolvedSendReservations(conn('sms_log'))
    .where({ direction: 'outbound' })
    .whereRaw("status IN ('queued', 'sent', 'delivered', 'accepted') AND NULLIF(TRIM(COALESCE(twilio_sid, '')), '') IS NOT NULL")
    .whereRaw("regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [fromVars])
    .whereRaw("regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [toVars])
    .orderBy('created_at', 'desc').orderBy('id', 'desc').first('id', 'customer_id', 'metadata');
  if (!latestOutbound || latestOutbound.customer_id) return null;
  const meta = parseMetaObj(latestOutbound.metadata);
  if (meta.standalone_contact !== true && meta.onsite_contact !== true) return null;
  return { standalone: true, scheduledServiceId: meta.scheduled_service_id || null };
}

async function resolveInboundCustomerOrStandalone(conn, { fromPhone, toPhone, body, findCustomer }) {
  const rawOpt = require('./messaging/opt-out-detector').detectSmsOptCommand(body || '');
  const bareYes = rawOpt.action === 'opt_in' && rawOpt.sourceKeyword === 'YES';
  if (!rawOpt.action || (bareYes && require('../config/feature-gates').smsBareYesReplyLive?.() === true)) {
    const standalone = await matchStandaloneOnSiteReply(conn, { fromPhone, toPhone });
    if (standalone) {
      const allowBareYes = !bareYes || await require('./messaging/bare-yes-reply')
        .bareYesIsReply({ phone: toE164(fromPhone) || fromPhone, customerId: null }).catch(() => false);
      if (allowBareYes) return { customer: null, standaloneReply: standalone };
    }
  }
  return { customer: await findCustomer(fromPhone), standaloneReply: null };
}

const standaloneTouchpointPatch = (standaloneReply) => (standaloneReply ? { standaloneContact: true } : {});
const standaloneMetadataPatch = (r) => (r ? { standalone_contact: true, onsite_contact: true, ...(r.scheduledServiceId ? { scheduled_service_id: r.scheduledServiceId } : {}) } : {});
async function onSiteSmsMiddleware(req, res, next) {
  if (hasOnSiteVisitId(req)) return handleOnSiteSmsSend(req, res, next);
  const replyId = req?.body?.replyToMessageId;
  if (!UUID_RE.test(String(replyId || ''))) return next();
  try {
    const row = await db('messages').leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
      .where('messages.id', replyId).first('messages.metadata', 'conversations.customer_id', 'conversations.metadata as conv_metadata');
    if (!isStandaloneMessageRow(row)) return next();
    const visitId = parseMetaObj(row.metadata).scheduled_service_id || parseMetaObj(row.conv_metadata).scheduled_service_id;
    if (!UUID_RE.test(String(visitId || ''))) return sendError(res, 409, 'Reply to standalone on-site contacts from the appointment card.', 'ONSITE_VISIT_REQUIRED');
    return handleOnSiteSmsSend(req, res, next, visitId);
  } catch (err) { return next(err); }
}
const onSiteCallMiddleware = (req, res, next) => (hasOnSiteVisitId(req) ? handleOnSiteBridgeCall(req, res, next) : next());

module.exports = {
  ONSITE_HANDOFF_CONFLICT_CODES, resolveAdminOnSiteTarget, bearerCheckHasCustomerBoundLink,
  checkOnSiteSmsBodyPolicy, matchStandaloneOnSiteReply, resolveInboundCustomerOrStandalone,
  standaloneTouchpointPatch, standaloneMetadataPatch, onSiteSmsMiddleware, onSiteCallMiddleware,
};
