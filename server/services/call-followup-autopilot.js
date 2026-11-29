'use strict';

/**
 * Call Follow-Up Autopilot (PR C2, DARK behind GATE_CALL_FOLLOWUP_AUTOPILOT).
 *
 * Automated warm-lead rescue SMS for unbooked inbound call leads. Ships 100%
 * DARK (`callFollowupAutopilotLive()`, strict 'true', default false — zero DB
 * queries, zero locks, and zero SMS sends while off).
 *
 * Reuses the portal's canonical phone-drip safety contract (`new-lead-phone-sms-drip.js`
 * + `messaging/send-customer-message.js`):
 *   - Requires an eligible inbound, non-sandbox, non-spam, non-voicemail processed call.
 *   - Requires phone-bound promotional SMS opt-in (`resolveLeadPromotionalConsent` via
 *     `customers` + `notification_prefs`), no suppression, no booked visit, no sent/linked
 *     estimate, no prior SMS engagement, and no call veto (`leadShouldStop`).
 *   - Acquires a durable unique pre-dispatch claim in `new_lead_phone_drip_sends`
 *     (`step = AUTOPILOT_CLAIM_STEP`) before calling Twilio; retains `'uncertain'`
 *     claims on ambiguous provider outcomes and deletes ONLY on definitive retryable
 *     `not_sent`.
 *   - Holds `lockCustomerComms` -> `lockSmsPhone` via `buildPhoneDripHandoff` through
 *     final locked `providerPreSendCheck` and canonical `sendCustomerMessage` dispatch.
 *   - Brand copy: "Waves" only, unsigned, Mon–Sat 8:00 AM–8:00 PM ET, STOP opt-out.
 */

const db = require('../models/db');
const logger = require('./logger');
const { callFollowupAutopilotLive } = require('../config/feature-gates');
const { etParts } = require('../utils/datetime-et');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const {
  DRIP_PURPOSE,
  UNQUOTED_OPEN_STATUSES,
  canonicalE164,
  phonesShareIdentity,
  leadShouldStop,
  buildPhoneDripHandoff,
} = require('./new-lead-phone-sms-drip');

const MESSAGE_TYPE_WARM_RESCUE = 'call_warm_lead_rescue';
const AUTOPILOT_ENTRY_POINT = 'call_followup_autopilot';
const AUTOPILOT_CLAIM_STEP = 10;
const SEND_WINDOW_START_HOUR = 8;
const SEND_WINDOW_END_HOUR = 20;
const RESCUE_MIN_AGE_HOURS = 4;
const RESCUE_MAX_AGE_HOURS = 72;

const SAFE_FIRST_NAME_RE = /^[A-Za-z][A-Za-z' -]{0,28}$/;

function isInsideAutopilotSendWindow(now = new Date()) {
  const { dayOfWeek, hour } = etParts(now); // 0 = Sun ... 6 = Sat
  if (dayOfWeek === 0) return false;
  return hour >= SEND_WINDOW_START_HOUR && hour < SEND_WINDOW_END_HOUR;
}

function safeGreetingName(firstName) {
  const clean = String(firstName || '').trim();
  return SAFE_FIRST_NAME_RE.test(clean) ? clean : null;
}

function composeWarmLeadRescueSms({ firstName = null, serviceLabel = null } = {}) {
  const name = safeGreetingName(firstName);
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const topic = typeof serviceLabel === 'string' && serviceLabel.trim()
    ? ` about ${serviceLabel.trim().slice(0, 60)}`
    : '';
  return `${greeting} this is Waves following up on your recent call${topic}. Reply here anytime if you'd like to review options or pick a visit time. Reply STOP to opt out.`;
}

async function fetchEligibleInboundCallLeads(conn, { now = new Date(), limit = 25, cursor = null } = {}) {
  const newest = new Date(now.getTime() - RESCUE_MIN_AGE_HOURS * 3600 * 1000);
  const oldest = new Date(now.getTime() - RESCUE_MAX_AGE_HOURS * 3600 * 1000);
  let q = conn('leads as l')
    .join('call_log as cl', 'cl.twilio_call_sid', 'l.twilio_call_sid')
    .modify((b) => whereNotSandboxCall(b, 'cl.source'))
    .whereNull('l.deleted_at')
    .whereNull('l.converted_at')
    .whereNull('l.estimate_id')
    .whereIn('l.status', UNQUOTED_OPEN_STATUSES)
    .whereRaw('COALESCE(l.is_commercial, false) = false')
    .whereRaw('COALESCE(l.is_residential, true) = true')
    .whereRaw("NULLIF(TRIM(COALESCE(l.phone, '')), '') IS NOT NULL")
    .where('l.created_at', '>=', oldest)
    .where('l.created_at', '<=', newest)
    .where('cl.direction', 'inbound')
    .where('cl.processing_status', 'processed')
    .where('cl.v2_extraction_status', 'valid')
    .whereRaw("COALESCE(cl.ai_extraction_enriched #>> '{meta,is_spam}', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched #>> '{meta,is_voicemail}', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched #>> '{caller,ani_cannot_text}', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched #>> '{consent,sms_declined}', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched #>> '{consent,do_not_contact_request}', 'false') <> 'true'")
    .whereNotExists(function noPriorDripOrAutopilotClaim() {
      this.select(conn.raw('1'))
        .from('new_lead_phone_drip_sends as s')
        .whereRaw('s.lead_id = l.id')
        .where((w) => w.where('s.step', AUTOPILOT_CLAIM_STEP).orWhereIn('s.status', ['claimed', 'sent', 'uncertain']));
    })
    .orderBy('l.created_at', 'asc')
    .orderBy('l.id', 'asc')
    .limit(Math.min(100, Math.max(1, Number(limit) || 25)));
  if (cursor) {
    q = q.whereRaw('(l.created_at, l.id) > (?::timestamptz, ?)', [cursor.created_at, cursor.id]);
  }
  return q.select(
    'l.id', 'l.first_name', 'l.phone', 'l.email', 'l.customer_id', 'l.estimate_id',
    'l.converted_at', 'l.is_commercial', 'l.is_residential', 'l.status', 'l.deleted_at', 'l.created_at',
    'l.twilio_call_sid', 'l.twilio_message_sid', 'l.lead_type', 'l.service_interest',
    conn.raw('l.created_at::text as cursor_created_at'),
  );
}

async function claimAutopilotSend(conn, { leadId, destinationPhone, deliveryKey }) {
  const rows = await conn('new_lead_phone_drip_sends')
    .insert({
      lead_id: leadId,
      step: AUTOPILOT_CLAIM_STEP,
      status: 'claimed',
      destination_phone: destinationPhone,
      delivery_key: deliveryKey,
      claimed_at: new Date(),
    })
    .onConflict(['lead_id', 'step'])
    .ignore()
    .returning('id');
  return Array.isArray(rows) && rows.length > 0 ? (rows[0].id || rows[0]) : null;
}

async function settleAutopilotClaim(conn, { claimId, leadId, outcome, providerMessageId = null }) {
  if (outcome === 'sent') {
    await conn('new_lead_phone_drip_sends')
      .where({ id: claimId })
      .update({ status: 'sent', sent_at: new Date(), provider_message_id: providerMessageId });
    await conn('lead_activities').insert({
      lead_id: leadId,
      activity_type: MESSAGE_TYPE_WARM_RESCUE,
      description: 'Call follow-up autopilot rescue SMS sent',
      performed_by: 'System',
      metadata: JSON.stringify({ step: AUTOPILOT_CLAIM_STEP, channel: 'sms', delivery_outcome: 'accepted' }),
    }).catch((err) => logger.warn(`[call-followup-autopilot] activity log failed for lead ${leadId}: ${err?.code || err?.name || 'error'}`));
    return;
  }
  if (outcome === 'release') {
    await conn('new_lead_phone_drip_sends').where({ id: claimId, status: 'claimed' }).del();
    return;
  }
  const status = outcome === 'stopped' ? 'stopped' : 'uncertain';
  await conn('new_lead_phone_drip_sends').where({ id: claimId }).update({ status });
}

async function originatingCallStillEligible(conn, twilioCallSid) {
  if (!twilioCallSid) return false;
  const row = await whereNotSandboxCall(conn('call_log').where({
    twilio_call_sid: twilioCallSid,
    direction: 'inbound',
    processing_status: 'processed',
    v2_extraction_status: 'valid',
  }), 'source')
    .whereRaw("COALESCE(ai_extraction_enriched #>> '{meta,is_spam}', 'false') <> 'true'")
    .whereRaw("COALESCE(ai_extraction_enriched #>> '{meta,is_voicemail}', 'false') <> 'true'")
    .whereRaw("COALESCE(ai_extraction_enriched #>> '{caller,ani_cannot_text}', 'false') <> 'true'")
    .whereRaw("COALESCE(ai_extraction_enriched #>> '{consent,sms_declined}', 'false') <> 'true'")
    .whereRaw("COALESCE(ai_extraction_enriched #>> '{consent,do_not_contact_request}', 'false') <> 'true'")
    .first('id');
  return Boolean(row);
}

function isResidentialOpenLead(fresh) {
  return Boolean(
    fresh
    && !fresh.deleted_at
    && !fresh.converted_at
    && !fresh.estimate_id
    && fresh.is_commercial !== true
    && fresh.is_residential !== false
    && UNQUOTED_OPEN_STATUSES.includes(fresh.status),
  );
}

async function verifyLockedAutopilotState(active, { leadId, expectedPhone, claimId, lockedSet, clock, checkCallVetoes }) {
  // Lock order matching new-lead-phone-sms-drip.js: customers FOR NO KEY UPDATE -> leads FOR NO KEY UPDATE.
  const lockedIds = [...lockedSet].sort();
  if (lockedIds.length) {
    const cq = active('customers').whereIn('id', lockedIds).orderBy('id', 'asc');
    await (typeof cq.forNoKeyUpdate === 'function' ? cq.forNoKeyUpdate() : cq).select('id');
  }
  const leadQ = active('leads').where({ id: leadId });
  const fresh = await (typeof leadQ.forNoKeyUpdate === 'function' ? leadQ.forNoKeyUpdate() : leadQ).first();
  if (!isResidentialOpenLead(fresh)) {
    return { ok: false, code: 'AUTOPILOT_LEAD_INELIGIBLE', reason: 'Lead is no longer an open unquoted residential lead' };
  }
  if (!phonesShareIdentity(fresh.phone, expectedPhone)) {
    return { ok: false, code: 'AUTOPILOT_PHONE_CHANGED', reason: 'Lead phone changed before handoff' };
  }
  if (!(await originatingCallStillEligible(active, fresh.twilio_call_sid))) {
    return { ok: false, code: 'AUTOPILOT_CALL_INELIGIBLE', reason: 'Originating call is no longer eligible for SMS follow-up' };
  }
  const recheck = await leadShouldStop(active, fresh, { now: clock(), ...(checkCallVetoes ? { checkCallVetoes } : {}) });
  if (recheck.stop) {
    return { ok: false, code: `AUTOPILOT_STOP_${recheck.stop.toUpperCase()}`, reason: `Stopped at handoff (${recheck.stop})` };
  }
  if ((recheck.matchedCustomerIds || []).some((cid) => !lockedSet.has(String(cid)))) {
    return { ok: false, code: 'AUTOPILOT_LOCK_SET_CHANGED', reason: 'Matched customers changed', retryable: true };
  }
  const competingClaim = await active('new_lead_phone_drip_sends')
    .where({ lead_id: leadId })
    .whereNot({ id: claimId })
    .whereIn('status', ['claimed', 'sent', 'uncertain'])
    .first('id');
  if (competingClaim) {
    return { ok: false, code: 'AUTOPILOT_DRIP_CONFLICT', reason: 'Lead already has an active or sent phone-drip claim' };
  }
  const claim = await active('new_lead_phone_drip_sends').where({ id: claimId }).first('status');
  if (!claim || claim.status !== 'claimed') {
    return { ok: false, code: 'AUTOPILOT_CLAIM_NOT_OWNED', reason: 'Claim missing or already settled' };
  }
  if (!isInsideAutopilotSendWindow(clock())) {
    return { ok: false, code: 'OUTSIDE_AUTOPILOT_HOURS', reason: 'Outside Mon–Sat 8 AM–8 PM ET window after handoff checks', retryable: true };
  }
  return { ok: true };
}

function buildAutopilotPreSendCheck({ conn, leadId, expectedPhone, claimId, clock, checkCallVetoes, lockedCustomerIds }) {
  const lockedSet = new Set((lockedCustomerIds || []).filter(Boolean).map(String));
  return async ({ dbi, database } = {}) => {
    if (!isInsideAutopilotSendWindow(clock())) {
      return { ok: false, code: 'OUTSIDE_AUTOPILOT_HOURS', reason: 'Outside Mon–Sat 8 AM–8 PM ET window', retryable: true };
    }
    try {
      return await verifyLockedAutopilotState(dbi || database || conn, {
        leadId, expectedPhone, claimId, lockedSet, clock, checkCallVetoes,
      });
    } catch (err) {
      logger.warn(`[call-followup-autopilot] handoff pre-send check read failed for lead ${leadId}: ${err?.code || err?.name || 'error'}`);
      return {
        ok: false,
        code: 'AUTOPILOT_HANDOFF_READ_FAILED',
        reason: 'Transient DB error during autopilot handoff check',
        retryable: true,
      };
    }
  };
}

async function settleAutopilotDispatchResult(conn, { claimId, leadId, result }) {
  if (result?.deliveryOutcome === 'accepted') {
    await settleAutopilotClaim(conn, { claimId, leadId, outcome: 'sent', providerMessageId: result.providerMessageId || null });
    return { status: 'sent' };
  }
  if (result?.deliveryOutcome === 'not_sent') {
    const retryable = result?.retryable === true || result?.code === 'CONSENT_LOOKUP_FAILED';
    await settleAutopilotClaim(conn, { claimId, leadId, outcome: retryable ? 'release' : 'stopped' });
    return { status: retryable ? 'deferred' : 'stopped' };
  }
  await settleAutopilotClaim(conn, { claimId, leadId, outcome: 'uncertain' });
  return { status: 'deferred' };
}

async function processOneAutopilotLead(conn, lead, { now, clock, sender, dryRun, checkCallVetoes }) {
  const existingDrip = await conn('new_lead_phone_drip_sends')
    .where({ lead_id: lead.id })
    .whereIn('status', ['claimed', 'sent', 'uncertain'])
    .first('id');
  if (existingDrip) return { status: 'stopped', reason: 'drip_claim_exists' };

  const stopCheck = await leadShouldStop(conn, lead, { now, ...(checkCallVetoes ? { checkCallVetoes } : {}) });
  if (stopCheck.stop || !stopCheck.consentingCustomerId) return { status: 'stopped', reason: stopCheck.stop || 'no_consent' };

  const destinationPhone = canonicalE164(lead.phone);
  const body = composeWarmLeadRescueSms({ firstName: lead.first_name, serviceLabel: lead.service_interest });
  if (dryRun) {
    return { status: 'planned', plan: { leadId: lead.id, customerId: stopCheck.consentingCustomerId, to: destinationPhone, messageType: MESSAGE_TYPE_WARM_RESCUE, body } };
  }

  const deliveryKey = `${AUTOPILOT_ENTRY_POINT}:${lead.id}:step_${AUTOPILOT_CLAIM_STEP}`;
  const claimId = await claimAutopilotSend(conn, { leadId: lead.id, destinationPhone, deliveryKey });
  if (!claimId) return { status: 'skipped' };

  try {
    const result = await sender({
      to: destinationPhone,
      body,
      channel: 'sms',
      audience: 'lead',
      purpose: DRIP_PURPOSE,
      customerId: stopCheck.consentingCustomerId,
      leadId: lead.id,
      identityTrustLevel: 'phone_matches_customer',
      consentBasis: stopCheck.consentBasis,
      entryPoint: AUTOPILOT_ENTRY_POINT,
      metadata: { original_message_type: MESSAGE_TYPE_WARM_RESCUE, lead_id: lead.id, delivery_key: deliveryKey },
      withSmsHandoff: buildPhoneDripHandoff(conn, { customerIds: stopCheck.matchedCustomerIds, phone: destinationPhone }),
      providerPreSendCheck: buildAutopilotPreSendCheck({
        conn, leadId: lead.id, expectedPhone: destinationPhone, claimId, clock, checkCallVetoes,
        lockedCustomerIds: stopCheck.matchedCustomerIds,
      }),
    });
    return settleAutopilotDispatchResult(conn, { claimId, leadId: lead.id, result });
  } catch (err) {
    const definitive = err?.providerOutcome?.deliveryOutcome === 'not_sent';
    await settleAutopilotClaim(conn, { claimId, leadId: lead.id, outcome: definitive ? 'release' : 'uncertain' });
    throw err;
  }
}

async function processAutopilotBatch(conn, leads, { counts, planned, limit, readClock, sender, dryRun, checkCallVetoes }) {
  for (const lead of leads) {
    if ((counts.sent + planned.length) >= limit || !isInsideAutopilotSendWindow(readClock())) break;
    counts.checked += 1;
    try {
      const res = await processOneAutopilotLead(conn, lead, { now: readClock(), clock: readClock, sender, dryRun, checkCallVetoes });
      if (res.status === 'planned') planned.push(res.plan);
      else if (res.status in counts) counts[res.status] += 1;
    } catch (err) {
      counts.deferred += 1;
      logger.warn(`[call-followup-autopilot] deferred lead ${lead.id}: ${err?.code || err?.name || 'error'}`);
    }
  }
}

async function runCallFollowupAutopilot({
  conn = db,
  now = null,
  clock = null,
  dryRun = false,
  limit = 20,
  sendMessage = null,
  checkCallVetoes = null,
} = {}) {
  if (!callFollowupAutopilotLive()) {
    return { skipped: true, reason: 'gate_off', checked: 0, sent: 0, stopped: 0, deferred: 0 };
  }
  // Use a live clock by default so long ticks stop cleanly at 8:00 PM ET.
  const readClock = clock || (now ? () => now : () => new Date());
  if (!isInsideAutopilotSendWindow(readClock())) {
    return { skipped: true, reason: 'outside_send_window', checked: 0, sent: 0, stopped: 0, deferred: 0 };
  }
  const sender = sendMessage || require('./messaging/send-customer-message').sendCustomerMessage;
  const counts = { checked: 0, sent: 0, stopped: 0, deferred: 0 };
  const planned = [];
  const pageSize = Math.max(limit * 2, 25);
  let cursor = null;

  while ((counts.sent + planned.length) < limit && isInsideAutopilotSendWindow(readClock())) {
    const leads = await fetchEligibleInboundCallLeads(conn, { now: readClock(), limit: pageSize, cursor });
    if (!leads.length) break;
    await processAutopilotBatch(conn, leads, { counts, planned, limit, readClock, sender, dryRun, checkCallVetoes });
    if (leads.length < pageSize) break;
    const last = leads[leads.length - 1];
    cursor = { created_at: last.cursor_created_at || last.created_at, id: last.id };
  }
  return { skipped: false, dryRun, ...counts, ...(dryRun ? { planned } : {}) };
}

module.exports = {
  MESSAGE_TYPE_WARM_RESCUE,
  AUTOPILOT_ENTRY_POINT,
  AUTOPILOT_CLAIM_STEP,
  isInsideAutopilotSendWindow,
  composeWarmLeadRescueSms,
  fetchEligibleInboundCallLeads,
  runCallFollowupAutopilot,
};
