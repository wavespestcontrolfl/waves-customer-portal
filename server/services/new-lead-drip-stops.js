'use strict';

/**
 * Stops & breather rules for the new_lead drip's later steps (GATE_NEW_LEAD_DRIP_STEPS + GATE_NEW_LEAD_DRIP_EXTENDED).
 *
 * Step 0 of new_lead goes out at once. Later gate-controlled steps (1-2 under GATE_NEW_LEAD_DRIP_STEPS,
 * 3-4 under GATE_NEW_LEAD_DRIP_EXTENDED) are checked at delivery, once, just before the send:
 *   1. an estimate exists since enrollment or linked to the lead (when GATE_NEW_LEAD_DRIP_EXTENDED is on,
 *      unsent `draft` estimates do NOT stop the drip — only sent/viewed/accepted/declined/void/expired
 *      estimates stop/hand off to Estimate Follow-Up; fixes the 156-lead unsent-draft black hole),
 *   2. a visit is booked (any live scheduled service),
 *   3. the lead is a paying customer or converted,
 *   4. the enrolling lead row is closed, removed, missing, or closed their file ("already_handled"),
 *   5. the lead is a commercial inquiry or Termite/WDO inquiry (manual office handling after Step 0),
 *   6. the address unsubscribed through the portal's newsletter unsubscribe page,
 *   7. the lead replied by text or email since enrollment,
 *   8. (under GATE_NEW_LEAD_DRIP_EXTENDED) an answered phone call occurred since enrollment
 *      (real human/AI answer or outbound customer-leg proof — never voicemail duration),
 *   9. (under GATE_NEW_LEAD_DRIP_EXTENDED) 48-hour breather: if staff sent a manual unanswered
 *      outbound text or email within the last 48 hours, push next_send_at to lastTouch + 48h
 *      instead of cancelling the sequence.
 *
 * Any doubt defers, never sends: a failed read returns { defer: true }.
 * Only error code or name is logged (no PII in logs).
 */

const db = require('../models/db');
const logger = require('./logger');
const { CUSTOMER_STAGES } = require('./customer-stages');
const { NON_LIVE_APPOINTMENT_STATUSES } = require('./estimate-conversion-guard');
const { isOpenLeadRow } = require('./lead-statuses');
const { classifyLeadDripTrack } = require('./new-lead-drip-tracks');
const { newLeadDripExtendedLive } = require('../config/feature-gates');
const { HUMAN_REPLY_TYPES, SENT_STATUSES } = require('./sms-suggest-mode');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');
const { personCallBackSql } = require('./staff-contact');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isPartnerReferralCommsHeld } = require('./partner-referral-comms-hold');

const NEW_LEAD_DRIP_STEP_IDS = Object.freeze(['c215d7f2-8052-47ac-94ac-e5c049ed2ca2', '04ca91c9-8bcf-49f2-95a3-5b6c3a359602']);
const NEW_LEAD_EXTENDED_STEP_IDS = Object.freeze(['6f4b2c10-9e3a-4b18-8c2d-7a1e5f903401', '8d9c4e21-3f5b-4a29-9d3e-1b2c6a804502']);

const MANUAL_OUTREACH_SMS_TYPES = Object.freeze([...new Set([...HUMAN_REPLY_TYPES, 'lead_outreach', 'admin_manual'])]);
const MANUAL_BREATHER_MS = 48 * 3600 * 1000;

const NOT_VOICEMAIL_OUTBOUND_SQL = "COALESCE(call_log.metadata->'amd'->>'answered_by', '') NOT LIKE 'machine%'"
  + " AND COALESCE(call_log.metadata->'amd'->>'answered_by', '') <> 'fax'"
  + " AND COALESCE(call_log.ai_extraction_enriched->'meta'->>'is_voicemail', '') <> 'true'";
const ANSWERED_CALL_PROOF_SQL = "(call_log.direction = 'inbound' AND (call_log.answered_by IN ('human', 'ai_agent') OR call_log.call_outcome IN ('ai_handled', 'ai_transferred')))"
  + ` OR (call_log.direction = 'outbound' AND (${NOT_VOICEMAIL_OUTBOUND_SQL}) AND (call_log.answered_by = 'human' OR ${personCallBackSql()}))`;

const NON_DRAFT_ESTIMATE_SQL = "(sent_at IS NOT NULL OR LOWER(COALESCE(status, 'draft')) <> 'draft')";

const isGateControlledNewLeadStepId = (id) => (
  NEW_LEAD_DRIP_STEP_IDS.includes(String(id)) || NEW_LEAD_EXTENDED_STEP_IDS.includes(String(id))
);

const isNewLeadDripStep = (templateKey, step) => templateKey === 'new_lead' && isGateControlledNewLeadStepId(step?.id);

function enrollmentMeta(enrollment) {
  const raw = enrollment.metadata;
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function phoneLast10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function applyNonDraftFilter(query, ignoreUnsentDrafts) {
  return ignoreUnsentDrafts ? query.whereRaw(NON_DRAFT_ESTIMATE_SQL) : query;
}

async function estimateSince(enrollment, email, ignoreUnsentDrafts) {
  if (!enrollment.customer_id && !email) return false;
  const query = db('estimates')
    .where((when) => when.where('created_at', '>=', enrollment.enrolled_at).orWhere('sent_at', '>=', enrollment.enrolled_at))
    .where((who) => {
      if (enrollment.customer_id) who.orWhere('customer_id', enrollment.customer_id);
      if (email) who.orWhereRaw('lower(trim(customer_email)) = ?', [email]);
    });
  const row = await applyNonDraftFilter(query, ignoreUnsentDrafts).first('id');
  return !!row;
}

async function leadHasEstimate(leadId, lead, ignoreUnsentDrafts) {
  if (!leadId) return false;
  if (!ignoreUnsentDrafts) {
    if (lead?.estimate_id) return true;
    const mirrored = await db('estimates').whereRaw("estimate_data->>'lead_id' = ?", [String(leadId)]).first('id');
    return !!mirrored;
  }
  const query = db('estimates')
    .where((link) => {
      if (lead?.estimate_id) link.orWhere('id', lead.estimate_id);
      link.orWhereRaw("estimate_data->>'lead_id' = ?", [String(leadId)]);
    })
    .whereRaw(NON_DRAFT_ESTIMATE_SQL);
  const row = await query.first('id');
  return !!row;
}

async function visitBooked(customerId) {
  if (!customerId) return false;
  const row = await db('scheduled_services')
    .where({ customer_id: customerId })
    .whereNotIn('status', NON_LIVE_APPOINTMENT_STATUSES)
    .first('id');
  return !!row;
}

async function isPayingCustomer(customerId, lead) {
  if (customerId) {
    const paid = await db('invoices').where({ customer_id: customerId, status: 'paid' }).first('id');
    if (paid) return true;
    const customer = await db('customers').where({ id: customerId }).first('pipeline_stage');
    if (customer && CUSTOMER_STAGES.includes(customer.pipeline_stage)) return true;
  }
  return !!lead?.converted_at;
}

async function newsletterUnsubscribed(emails) {
  if (!emails.length) return false;
  const row = await db('newsletter_subscribers').whereRaw('lower(email) = ANY(?)', [emails]).where({ status: 'unsubscribed' }).first('id');
  return !!row;
}

async function resolveContactPhone(who, lead, cache) {
  if (cache.resolved) return cache.phone;
  cache.resolved = true;
  const customer = who.customer_id
    ? await db('customers').where({ id: who.customer_id }).first('phone')
    : null;
  cache.phone = customer?.phone || lead?.phone || null;
  return cache.phone;
}

async function repliedSince(who, email, lead, phoneCache) {
  const phone = await resolveContactPhone(who, lead, phoneCache);
  const asker = { id: who.id, customer_id: who.customer_id || null, customer_phone: phone, customer_email: email };
  return require('./estimate-follow-up').hasRepliedSince(asker, new Date(who.enrolled_at), { throwOnError: true });
}

async function hasAnsweredCallSince({ who, lead, phoneCache }) {
  const phone = await resolveContactPhone(who, lead, phoneCache);
  const last10 = phoneLast10(phone);
  if (!who.customer_id && !last10) return false;
  const row = await whereNotSandboxCall(
    db('call_log')
      .where('created_at', '>=', who.enrolled_at)
      .where((match) => {
        if (who.customer_id) match.orWhere('customer_id', who.customer_id);
        if (last10) {
          match.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10]);
          match.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10]);
        }
      })
      .whereRaw(`(${ANSWERED_CALL_PROOF_SQL})`),
  ).first('id');
  return !!row;
}

function breatherCutoff(enrolledAt, nowMs) {
  const enrolledMs = new Date(enrolledAt).getTime();
  return new Date(Math.max(enrolledMs, nowMs - MANUAL_BREATHER_MS));
}

async function lastManualSmsAt({ who, lead, phoneCache }, nowMs) {
  const phone = await resolveContactPhone(who, lead, phoneCache);
  const last10 = phoneLast10(phone);
  if (!who.customer_id && !last10) return null;
  const since = breatherCutoff(who.enrolled_at, nowMs);
  const row = await excludeUnresolvedSendReservations(
    db('sms_log')
      .where('direction', 'outbound')
      .where('created_at', '>=', since)
      .whereIn('message_type', MANUAL_OUTREACH_SMS_TYPES)
      .whereIn('status', SENT_STATUSES)
      .where((match) => {
        if (who.customer_id) match.orWhere('customer_id', who.customer_id);
        if (last10) {
          match.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10]);
        }
      }),
  )
    .orderBy('created_at', 'desc')
    .first('created_at');
  return row?.created_at ? new Date(row.created_at).getTime() : null;
}

async function lastManualEmailAt({ who, emails }, nowMs) {
  if (!emails.length) return null;
  const targetSet = new Set(emails);
  const since = breatherCutoff(who.enrolled_at, nowMs);
  const rows = await db('emails')
    .where('received_at', '>=', since)
    .whereRaw(personSentFilter('emails'))
    .where((match) => {
      for (const addr of emails) {
        match.orWhereRaw(
          "STRPOS(LOWER(COALESCE(to_address, '') || ' ' || COALESCE(cc_address, '') || ' ' || COALESCE(bcc_address, '')), ?) > 0",
          [addr],
        );
      }
    })
    .orderBy('received_at', 'desc')
    .limit(20)
    .select('received_at', 'to_address', 'cc_address', 'bcc_address');
  for (const row of rows) {
    const addrs = [row.to_address, row.cc_address, row.bcc_address].flatMap(extractEmailAddresses);
    if (addrs.some((addr) => targetSet.has(addr))) {
      const ms = new Date(row.received_at).getTime();
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

function toEpochMs(ts) {
  if (!ts) return null;
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function autoReplyAuditMs({ leadId, emails }, since) {
  const row = await db('audit_log')
    .where('action', 'lead_email.auto_reply_sent')
    .where('created_at', '>=', since)
    .where((match) => {
      if (leadId) match.orWhereRaw("metadata->>'lead_id' = ?", [String(leadId)]);
      if (emails.length) match.orWhereRaw("LOWER(COALESCE(metadata->>'from_email', '')) = ANY(?)", [emails]);
    })
    .orderBy('created_at', 'desc')
    .first('created_at');
  return toEpochMs(row?.created_at);
}

async function autoReplyActivityMs(leadId, since) {
  if (!leadId) return null;
  const row = await db('lead_activities')
    .where({ lead_id: leadId })
    .where('created_at', '>=', since)
    .whereRaw("metadata->>'evidenceType' = 'lead_email_auto_reply'")
    .orderBy('created_at', 'desc')
    .first('created_at');
  return toEpochMs(row?.created_at);
}

async function autoReplyOutboundMs({ leadId, emails }, since) {
  const inboundRows = await db('emails')
    .whereRaw("draft_gmail_id LIKE 'auto_sent:%'")
    .where((match) => {
      if (leadId) match.orWhere('lead_id', leadId);
      if (emails.length) match.orWhereRaw('LOWER(from_address) = ANY(?)', [emails]);
    })
    .orderBy('received_at', 'desc')
    .limit(10)
    .select('draft_gmail_id');
  const sentIds = (inboundRows || [])
    .map((r) => String(r?.draft_gmail_id || '').slice('auto_sent:'.length).trim())
    .filter(Boolean);
  if (!sentIds.length) return null;
  const sentRow = await db('emails')
    .whereIn('gmail_id', sentIds)
    .where('received_at', '>=', since)
    .orderBy('received_at', 'desc')
    .first('received_at');
  return toEpochMs(sentRow?.received_at);
}

async function lastAutoReplyEmailAt({ who, leadId, emails }, nowMs) {
  if (!emails.length && !leadId) return null;
  const since = breatherCutoff(who.enrolled_at, nowMs);
  const times = await Promise.all([
    autoReplyAuditMs({ leadId, emails }, since),
    autoReplyActivityMs(leadId, since),
    autoReplyOutboundMs({ leadId, emails }, since),
  ]);
  const best = Math.max(0, ...times.map((t) => t || 0));
  return best > 0 ? best : null;
}

async function manualOutreachBreather(context, nowMs = Date.now()) {
  const smsMs = await lastManualSmsAt(context, nowMs);
  const emailMs = await lastManualEmailAt(context, nowMs);
  const autoEmailMs = await lastAutoReplyEmailAt(context, nowMs);
  const latestMs = Math.max(smsMs || 0, emailMs || 0, autoEmailMs || 0);
  if (!latestMs) return null;
  const resumeMs = latestMs + MANUAL_BREATHER_MS;
  if (resumeMs <= nowMs) return null;
  return {
    defer: true,
    deferUntil: new Date(resumeMs),
    reason: 'Staff sent a manual message within the last 48 hours; next drip email paused',
  };
}

const leadGone = ({ leadId, lead }) => !!leadId && (!lead || !!lead.deleted_at || !isOpenLeadRow(lead));
const fileClosed = ({ enrollment, lead }) => Boolean(
  enrollmentMeta(enrollment).closed_file_at || lead?.lost_reason === 'already_handled',
);
const isTermiteWdoLead = ({ lead }) => Boolean(lead && classifyLeadDripTrack(lead) === 'termite_wdo');

const BASE_STOPS = [
  {
    cancelReason: 'new_lead_estimate',
    reason: 'The lead has an estimate since enrolling',
    hit: async (c) => (await estimateSince(c.who, c.email, c.extendedOn))
      || leadHasEstimate(c.leadId, c.lead, c.extendedOn),
  },
  { cancelReason: 'new_lead_booked', reason: 'The lead has a booked visit', hit: (c) => visitBooked(c.who.customer_id) },
  { cancelReason: 'new_lead_customer', reason: 'The lead is a customer', hit: (c) => isPayingCustomer(c.who.customer_id, c.lead) },
  { cancelReason: 'new_lead_commercial', reason: 'The lead is a commercial inquiry', hit: ({ lead }) => lead?.is_commercial === true },
  { cancelReason: 'new_lead_partner_referral_hold', reason: 'Partner-referred leads stay on manual outreach until direct homeowner opt-in', hit: ({ lead }) => isPartnerReferralCommsHeld(lead) },
  { cancelReason: 'new_lead_termite_wdo', reason: 'Termite/WDO inquiries stay manual after the intro email', hit: (c) => c.extendedOn && isTermiteWdoLead(c) },
  { cancelReason: 'new_lead_closed_file', reason: 'The lead closed their file', hit: (c) => c.extendedOn && fileClosed(c) },
  { cancelReason: 'new_lead_lead_closed', reason: 'The enrolling lead is closed or removed', hit: leadGone },
  { cancelReason: 'new_lead_unsubscribed', reason: 'The lead unsubscribed from the newsletter', hit: (c) => newsletterUnsubscribed(c.emails) },
  { cancelReason: 'new_lead_replied', reason: 'The lead replied since enrolling', hit: (c) => repliedSince(c.who, c.email, c.lead, c.phoneCache) },
];

const LEAD_STOP_COLUMNS = Object.freeze([
  'phone', 'converted_at', 'estimate_id', 'customer_id', 'status', 'deleted_at',
  'is_commercial', 'service_interest', 'service_key', 'extracted_data', 'lost_reason',
  'referral_partner_id', 'partner_comms_hold', 'partner_referral_meta',
]);

async function buildStopContext(enrollment, recipient, leadId, extendedOn) {
  const lead = leadId
    ? (await db('leads').where({ id: leadId }).first(...LEAD_STOP_COLUMNS)) || null
    : null;
  const email = String(enrollment.email || '').trim().toLowerCase();
  const emails = [...new Set([enrollment.email, recipient].map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))];
  return {
    enrollment,
    leadId,
    lead,
    extendedOn,
    phoneCache: { resolved: false, phone: null },
    email,
    emails,
    who: { ...enrollment, customer_id: enrollment.customer_id || (lead ? lead.customer_id : null) || null },
  };
}

async function evaluateExtendedStops(context, nowMs) {
  if (await hasAnsweredCallSince(context)) {
    return { reason: 'An answered phone call occurred since enrolling', cancelReason: 'new_lead_answered_call' };
  }
  return manualOutreachBreather(context, nowMs);
}

/**
 * @returns {Promise<null | { reason: string, cancelReason: string } | { defer: true, deferUntil?: Date, reason: string }>}
 */
async function newLeadDripStop(enrollment, recipient = null, { now = new Date() } = {}) {
  const enrolledMs = enrollment.enrolled_at ? new Date(enrollment.enrolled_at).getTime() : NaN;
  if (!Number.isFinite(enrolledMs)) return { defer: true, reason: 'The new lead enrollment time is unreadable; email deferred' };
  const leadId = enrollmentMeta(enrollment).lead_id || null;
  const extendedOn = newLeadDripExtendedLive() === true;
  try {
    const context = await buildStopContext(enrollment, recipient, leadId, extendedOn);
    for (const stop of BASE_STOPS) {
      if (await stop.hit(context)) return { reason: stop.reason, cancelReason: stop.cancelReason };
    }
    return extendedOn ? await evaluateExtendedStops(context, now.getTime()) : null;
  } catch (e) {
    logger.warn(`[new-lead-drip] stop check failed for enrollment ${enrollment.id}: ${(e && (e.code || e.name)) || 'error'}`);
    return { defer: true, reason: 'The new lead stop check failed; email deferred' };
  }
}

module.exports = {
  newLeadDripStop,
  isNewLeadDripStep,
  isGateControlledNewLeadStepId,
  NEW_LEAD_DRIP_STEP_IDS,
  NEW_LEAD_EXTENDED_STEP_IDS,
  MANUAL_BREATHER_MS,
  _test: {
    hasAnsweredCallSince,
    manualOutreachBreather,
    estimateSince,
    leadHasEstimate,
    NON_DRAFT_ESTIMATE_SQL,
    ANSWERED_CALL_PROOF_SQL,
  },
};
