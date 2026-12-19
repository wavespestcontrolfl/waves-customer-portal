'use strict';

/**
 * Call-promised quote auto-send — Step 2 of call-auto-send-shadow.js (owner
 * 2026-11-28 "ok go", Wave 1B).
 *
 * Ships 100% DARK behind GATE_CALL_ESTIMATE_AUTO_SEND (strict 'true') and
 * requires a strict ISO-with-zone CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER cutoff.
 *
 * Strictly email-only ($0 spend; zero TCPA / SMS-consent / quiet-hours risk).
 *
 * Safety invariants (every miss stays a draft for a person):
 *   - source === 'estimator_engine', status === 'draft', ungrouped
 *     (estimate_group_id IS NULL), call-origin only, SERVER pricing authority,
 *     zero unresolved manualSendAttempts receipts, not archived/sent/scheduled/expired.
 *   - estimatorEngine.lane === 'green', zero laneReasons, no fallback home/lot
 *     measurements, autoSendShadow.verdict === 'would_send' with zero hold
 *     reasons/fixes, no authored proposal, no termite/WDO or commercial scope.
 *   - Grounded open `waves:send_estimate` row in `call_commitments` with non-empty
 *     transcript evidence, no human_state override, email-compatible promised
 *     channel (`null`, `'unknown'`, `'email'`), and elapsed floor time.
 *   - Positive current recipient email binding verified inside the claim
 *     transaction (`staleCallLinkageReason`, live `call_log.customer_id` with
 *     matching non-empty customer email, or live linked lead with matching
 *     non-empty lead email + caller phone check), alongside competing sent AND
 *     in-progress (`sending`/`scheduled`) estimate checks.
 *   - Minimum 30-minute staff edit/stop grace window (clamped >= 30)
 *     on BOTH created_at and updated_at, pinned with exact Postgres
 *     `updated_at::text` CAS.
 *   - Cursor-paginated scan so deferred promises never starve ready quotes.
 *   - Stale-claim recovery updates ONLY `{automation,autoSend}` via atomic
 *     `updateAutoSendMetadata` and blocks uncertain stale sends for human
 *     verification (never auto-resending after an uncertain SMTP/provider crash).
 */

const db = require('../../models/db');
const logger = require('../logger');
const {
  parseCreatedAfter,
  isStaleAutoSendClaim,
  updateAutoSendMetadata,
  AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL,
} = require('../lead-estimate-auto-send');
const { staleCallLinkageReason } = require('../admin-estimate-persistence');
const { staleAiRowSql } = require('../call-commitments');
const { TRANSCRIPTION_PROVIDER: RELAY_TRANSCRIPTION_PROVIDER } = require('../voice-agent/relay-transcript');

const DEFAULT_DELAY_MINUTES = 30; // minimum 30-minute staff edit/stop window
const DEFAULT_LIMIT = 10;
const PAGE_SIZE_FLOOR = 30;
const DEFAULT_STALE_CLAIM_MINUTES = 30;
const DEFAULT_SEND_METHOD = 'email'; // $0 email-only in Wave 1B

const TERMITE_OR_COMMERCIAL_RE = /\b(termite|termites|wdo|wood[\s-]?destroying|subterranean|drywood|tenting|fumigation|bora[\s-]?care|sentricon|trelona|commercial|restaurant|warehouse|office\s+building|property\s+management|hoa|condo\s+association|apartment\s+complex|multi[\s-]?family|bid|rfp|proposal)\b/i;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const EMAIL_ALLOWED_CHANNELS = new Set(['', 'email', 'unknown']);
const DEFER_SKIP_REASONS = new Set([
  'created_before_cutoff',
  'created_after_cutoff_unset',
  'delay_not_elapsed',
  'already_attempted',
  'already_blocked',
  'already_claimed',
  'promised_earliest_time_not_reached',
  'call_linkage_in_flight',
  'partner_referral_comms_hold',
]);
const UNRESOLVED_MANUAL_SEND_SQL = "NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(estimate_data->'manualSendAttempts', '[]'::jsonb)) elem WHERE elem->>'startedAt' IS NOT NULL AND elem->>'result' IS NULL)";

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function last10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normAddress(addr) {
  return String(addr || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function callEstimateAutoSendConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER),
    // Clamp at >= 30 min: env config may lengthen the staff review
    // window, never shorten it below the 30-minute floor.
    delayMinutes: Math.max(
      parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_DELAY_MINUTES, DEFAULT_DELAY_MINUTES),
      DEFAULT_DELAY_MINUTES,
    ),
    limit: parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_LIMIT, DEFAULT_LIMIT),
    staleClaimMinutes: parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_STALE_CLAIM_MINUTES, DEFAULT_STALE_CLAIM_MINUTES),
    sendMethod: DEFAULT_SEND_METHOD,
  };
}

function estimateShadowSummary(estimateData) {
  const data = parseJsonObject(estimateData);
  const automation = parseJsonObject(data.automation);
  const engine = parseJsonObject(data.estimatorEngine);
  const shadow = parseJsonObject(engine.autoSendShadow);
  return {
    data,
    engine,
    shadow,
    autoSend: parseJsonObject(automation.autoSend),
  };
}

function hasUnresolvedManualSendAttempt(data) {
  const attempts = Array.isArray(data?.manualSendAttempts) ? data.manualSendAttempts : [];
  return attempts.some((entry) => entry && entry.startedAt && !entry.result);
}

function hasUsableEmail(estimate) {
  return SIMPLE_EMAIL_RE.test(String(estimate.customer_email || estimate.customerEmail || '').trim());
}

function serviceKeysFromEstimateData(data) {
  const engineInputs = parseJsonObject(data?.engineInputs);
  const keys = [
    ...Object.keys(parseJsonObject(engineInputs.services)),
    ...Object.keys(parseJsonObject(data?.services)),
  ];
  return [...new Set(keys)];
}

function estimateCarriesHeldScope(estimate, data) {
  const serviceKeys = serviceKeysFromEstimateData(data);
  const combined = [
    estimate.service_interest,
    estimate.serviceInterest,
    estimate.category,
    ...serviceKeys,
  ].filter(Boolean).join(' ');
  return data.isCommercial === true || data.is_commercial === true || TERMITE_OR_COMMERCIAL_RE.test(combined);
}

function propertyFactsCarryFallback(engine) {
  const facts = parseJsonObject(engine.propertyFacts);
  const home = parseJsonObject(facts.home);
  const lot = parseJsonObject(facts.lot);
  return home.wasDefaulted === true
    || lot.wasDefaulted === true
    || /fallback/i.test(String(home.source || ''))
    || /fallback/i.test(String(lot.source || ''));
}

function isExpiredAt(estimate, now) {
  const expiresAt = estimate.expires_at || estimate.expiresAt;
  const ms = expiresAt ? new Date(expiresAt).getTime() : NaN;
  return Number.isFinite(ms) && ms <= now.getTime();
}

function checkRowStateForAutoSend(estimate, summary, now, staleClaimMinutes) {
  const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
  const checks = [
    [estimate.source !== 'estimator_engine', 'not_estimator_engine_source'],
    [estimate.status !== 'draft', 'not_draft'],
    [estimate.estimate_group_id != null, 'grouped_estimate_requires_review'],
    [Boolean(estimate.archived_at || estimate.archivedAt), 'archived'],
    [Boolean(estimate.sent_at || estimate.sentAt), 'already_sent'],
    [Boolean(estimate.scheduled_at || estimate.scheduledAt), 'already_scheduled'],
    [isExpiredAt(estimate, now), 'expired'],
    [hasUnresolvedManualSendAttempt(summary.data), 'unresolved_manual_send_attempt'],
    [Boolean(summary.autoSend.attemptedAt || summary.autoSend.attempted_at), 'already_attempted'],
    [Boolean(summary.autoSend.blockedAt || summary.autoSend.blocked_at), 'already_blocked'],
    [Boolean(claimedAt && !isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)), 'already_claimed'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : null;
}

function checkShadowAndPricing(estimate, summary) {
  const { data, engine, shadow } = summary;
  const authority = String(estimate.pricing_authority || estimate.pricingAuthority || '').toUpperCase();
  const pending = Boolean(engine.linkage_invalidated_at || engine.invalidation_pending_at || engine.reprice_pending_at || engine.superseded_at);
  const checks = [
    [Boolean(data.proposal && typeof data.proposal === 'object'), 'authored_proposal'],
    [authority !== 'SERVER', 'pricing_authority_not_server'],
    [!engine.callLogId, 'missing_call_log_id'],
    [Boolean(engine.origin && engine.origin !== 'call'), 'non_call_origin'],
    [pending, 'estimator_linkage_or_reprice_pending'],
    [engine.lane !== 'green', 'pricing_lane_not_green'],
    [Array.isArray(engine.laneReasons) && engine.laneReasons.length > 0, 'pricing_lane_has_review_reasons'],
    [propertyFactsCarryFallback(engine), 'fallback_property_measurement_requires_review'],
    [shadow.verdict !== 'would_send', 'shadow_verdict_not_would_send'],
    [Array.isArray(shadow.reasons) && shadow.reasons.length > 0, 'shadow_has_hold_reasons'],
    [Array.isArray(shadow.fixes) && shadow.fixes.length > 0, 'shadow_has_unresolved_fixes'],
    [estimateCarriesHeldScope(estimate, data), 'termite_or_commercial_hold'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : null;
}

function checkTimingAndContact(estimate, config, now) {
  if ((config.sendMethod || DEFAULT_SEND_METHOD) !== 'email') return 'unsupported_send_method';
  if (!hasUsableEmail(estimate)) return 'missing_delivery_contact';
  const createdAt = estimate.created_at || estimate.createdAt;
  const createdTime = createdAt ? new Date(createdAt).getTime() : NaN;
  if (!Number.isFinite(createdTime)) return 'missing_created_at';
  if (config.createdAfter !== undefined) {
    if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
      return 'created_after_cutoff_unset';
    }
    if (createdTime <= config.createdAfter.getTime()) return 'created_before_cutoff';
  }
  const updatedAt = estimate.updated_at || estimate.updatedAt;
  const updatedTime = updatedAt ? new Date(updatedAt).getTime() : NaN;
  const lastTouchedMs = Number.isFinite(updatedTime) ? Math.max(createdTime, updatedTime) : createdTime;
  const effectiveDelay = Math.max(Number(config.delayMinutes || DEFAULT_DELAY_MINUTES), DEFAULT_DELAY_MINUTES);
  if (now.getTime() - lastTouchedMs < effectiveDelay * 60 * 1000) return 'delay_not_elapsed';
  return null;
}

function callEstimateAutoSendEligibility(estimate = {}, options = {}) {
  const config = {
    delayMinutes: DEFAULT_DELAY_MINUTES,
    staleClaimMinutes: DEFAULT_STALE_CLAIM_MINUTES,
    sendMethod: DEFAULT_SEND_METHOD,
    ...options,
  };
  const now = options.now instanceof Date ? options.now : new Date();
  const summary = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const reason = checkRowStateForAutoSend(estimate, summary, now, config.staleClaimMinutes)
    || checkShadowAndPricing(estimate, summary)
    || checkTimingAndContact(estimate, config, now);
  return reason ? { eligible: false, reason } : { eligible: true, reason: null };
}

function isPureVoicemailCall(callRow, v1, v2) {
  const meta = parseJsonObject(callRow.metadata);
  if (meta.conference_path?.hold?.voicemail_at) return false;
  return Boolean(
    callRow.answered_by === 'voicemail'
    || callRow.call_outcome === 'voicemail'
    || v1.is_voicemail === true
    || v2.meta?.is_voicemail === true,
  );
}

function callExtractionBlocksSend(callRow) {
  if (!callRow) return 'call_missing';
  if (['spam_discarded', 'wrong_number_closed'].includes(String(callRow.disposition || ''))) {
    return 'call_closed_spam_or_wrong_number';
  }
  if (callRow.answered_by === 'ai_agent'
    && !callRow.recording_url
    && callRow.transcription_provider === RELAY_TRANSCRIPTION_PROVIDER) {
    return 'marin_ai_post_process_no_comms';
  }
  // Honor recorded opt-outs from ANY stored extraction, valid or schema_failed
  // (matches server/utils/call-dnc.js: an unrelated schema error must never
  // bypass a recorded do-not-contact veto).
  const v1 = parseJsonObject(callRow.ai_extraction);
  const v2 = parseJsonObject(callRow.ai_extraction_enriched);
  // Spoken voicemail addresses transcribe noisily — never auto-email an
  // unreviewed estimate built from a voicemail recording (owner 2026-12-06).
  // Answered conference calls sent to hold-voicemail already spoke with staff
  // (matches voicemailChannelFor in call-recording-processor.js).
  if (isPureVoicemailCall(callRow, v1, v2)) {
    return 'voicemail_spoken_address_manual_review';
  }
  if (require('../call-crm-address-link').isCallLinkedByCrmAddressMeta(callRow, callRow.customer_id)) {
    return 'pending_crm_address_link';
  }
  const extractions = [v1, v2];
  if (extractions.some((x) => x.consent?.do_not_contact_request === true || x.do_not_contact_request === true)) {
    return 'do_not_contact_requested';
  }
  return null;
}

function commitmentHasGroundedEvidence(row) {
  if (row.human_state != null) return false;
  const evidence = parseJsonArray(row.evidence);
  return evidence.some((item) => item && typeof item.quote === 'string' && item.quote.trim().length > 0);
}

function commitmentFloorAllowsNow(row, now) {
  const dueType = String(row.due_type || '').toLowerCase();
  if (dueType === 'deadline') return true;
  if (!row.due_at) return dueType !== 'floor';
  const floorMs = new Date(row.due_at).getTime();
  return Number.isFinite(floorMs) && floorMs <= now.getTime();
}

// Requires a grounded open waves:send_estimate row with non-empty transcript
// evidence and no human_state override. Treats stated non-deadline due_at as a
// floor (holding explicit floors with missing/invalid timestamps).
function evaluateCallQuotePromise(commitmentRows, now = new Date()) {
  const rows = Array.isArray(commitmentRows) ? commitmentRows : [];
  if (!rows.length) return { ok: false, reason: 'no_grounded_quote_promise' };
  const openRows = rows.filter((r) => r.status === 'open');
  if (!openRows.length) return { ok: false, reason: 'quote_promise_already_closed' };
  const grounded = openRows.filter(commitmentHasGroundedEvidence);
  if (!grounded.length) return { ok: false, reason: 'quote_promise_missing_grounded_evidence' };
  const channelAllowed = grounded.filter((r) => EMAIL_ALLOWED_CHANNELS.has(String(r.channel || '').toLowerCase().trim()));
  if (!channelAllowed.length) return { ok: false, reason: 'promised_channel_not_email' };
  const ready = channelAllowed.find((r) => commitmentFloorAllowsNow(r, now));
  return ready ? { ok: true, commitment: ready } : { ok: false, reason: 'promised_earliest_time_not_reached' };
}

async function verifyCustomerOwnerEmail(trx, estimate, callRow, estEmail) {
  if (require('../call-crm-address-link').isCallLinkedByCrmAddressMeta(callRow, callRow.customer_id)) {
    return { ok: false, reason: 'pending_crm_address_link' };
  }
  if (String(estimate.customer_id || '') !== String(callRow.customer_id)) {
    return { ok: false, reason: 'call_owner_customer_mismatch' };
  }
  const cust = await trx('customers').where({ id: callRow.customer_id }).whereNull('deleted_at').first('id', 'email');
  if (!cust) return { ok: false, reason: 'call_owner_customer_missing' };
  // Positive recipient match required: a cleared/missing customer email holds the draft.
  if (!normEmail(cust.email) || normEmail(cust.email) !== estEmail) {
    return { ok: false, reason: 'call_owner_email_mismatch' };
  }
  return { ok: true };
}

// Canonical call-to-lead order matching context-builder.js:156-177 and
// staleCallLinkageReason: newest live lead by twilio_call_sid first, then
// metadata.lead_id fallback.
async function resolveCurrentCallLead(trx, callRow) {
  if (callRow.twilio_call_sid) {
    const bySid = await trx('leads')
      .where({ twilio_call_sid: callRow.twilio_call_sid })
      .whereNull('deleted_at')
      .orderBy('created_at', 'desc')
      .first('id', 'email', 'phone');
    if (bySid) return bySid;
  }
  const md = parseJsonObject(callRow.metadata);
  if (md.lead_id) {
    return trx('leads').where({ id: md.lead_id }).whereNull('deleted_at').first('id', 'email', 'phone');
  }
  return null;
}

// Shared transaction-scoped advisory locks acquired in strict lexicographical
// key order by BOTH staff immediate sends (admin-estimates.js) and automated
// call-promised sends here so competing claims on the same call, lead, or
// customer serialize cleanly without deadlock.
async function acquireEstimateSendScopeLocks(trx, estimate, parsedData = null) {
  if (typeof trx?.raw !== 'function') return [];
  const data = parsedData || parseJsonObject(estimate?.estimate_data || estimate?.estimateData);
  const callLogId = data?.estimatorEngine?.callLogId || null;
  const leadId = data?.lead_id || null;
  const customerId = estimate?.customer_id || null;
  const keys = [...new Set([
    callLogId ? `call:${callLogId}` : null,
    leadId ? `lead:${leadId}` : null,
    customerId ? `cust:${customerId}` : null,
  ].filter(Boolean))].sort();
  for (const key of keys) {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['estimate_send_scope', key]);
  }
  return keys;
}

async function verifyUnlinkedLeadOwner(trx, estimate, callRow, estEmail) {
  if (estimate.customer_id) return { ok: false, reason: 'call_unlinked_from_customer' };
  // Resolve lead ONLY from current call evidence (metadata.lead_id or twilio_call_sid),
  // never trusting a stale draft lead_id snapshot.
  const lead = await resolveCurrentCallLead(trx, callRow);
  if (!lead) return { ok: false, reason: 'call_owner_identity_unverified' };
  if (!normEmail(lead.email) || normEmail(lead.email) !== estEmail) {
    return { ok: false, reason: 'call_owner_email_mismatch' };
  }
  const outbound = String(callRow.direction || '').toLowerCase() === 'outbound';
  const callPhone = last10(outbound ? (callRow.to_phone || callRow.from_phone) : (callRow.from_phone || callRow.to_phone));
  const leadPhone = last10(lead.phone);
  const estPhone = last10(estimate.customer_phone || estimate.customerPhone);
  if (callPhone && leadPhone && callPhone !== leadPhone) return { ok: false, reason: 'call_owner_phone_mismatch' };
  if (callPhone && estPhone && callPhone !== estPhone) return { ok: false, reason: 'call_owner_phone_mismatch' };
  return { ok: true };
}

async function verifyCallOwnerAndRecipient(trx, estimate, callRow, data) {
  const linkageReason = await staleCallLinkageReason(trx, data, { estimateStatus: estimate.status });
  if (linkageReason) {
    const inFlight = linkageReason === 'call_reprocessing_before_delivery' || linkageReason === 'reprocess_in_flight';
    return { ok: false, reason: inFlight ? 'call_linkage_in_flight' : 'stale_call_linkage' };
  }
  const estEmail = normEmail(estimate.customer_email || estimate.customerEmail);
  if (!estEmail) return { ok: false, reason: 'missing_delivery_contact' };
  return callRow.customer_id
    ? verifyCustomerOwnerEmail(trx, estimate, callRow, estEmail)
    : verifyUnlinkedLeadOwner(trx, estimate, callRow, estEmail);
}

function sentEstimateMatchesPromisedScope(sentRow, targetEstimate, targetData, callLogId) {
  const sentData = parseJsonObject(sentRow.estimate_data);
  if (String(sentData.estimatorEngine?.callLogId || '') === String(callLogId)) return true;
  if (targetData.lead_id && sentData.lead_id && String(sentData.lead_id) === String(targetData.lead_id)) return true;
  const targetAddr = normAddress(targetEstimate.address);
  const sentAddr = normAddress(sentRow.address);
  if (targetAddr && sentAddr && targetAddr !== sentAddr) return false;
  const targetKeys = serviceKeysFromEstimateData(targetData);
  const sentKeys = serviceKeysFromEstimateData(sentData);
  if (targetKeys.length && sentKeys.length) {
    return targetKeys.some((k) => sentKeys.includes(k));
  }
  return true;
}

async function verifyCallPromiseAndCompetingInTx(trx, estimate, now) {
  const { data, engine } = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const callLogId = engine.callLogId;
  const callQuery = trx('call_log').where({ id: callLogId });
  if (typeof callQuery.forShare === 'function') callQuery.forShare();
  const callRow = await callQuery.first(
    'id', 'created_at', 'direction', 'from_phone', 'to_phone', 'twilio_call_sid', 'metadata',
    'answered_by', 'call_outcome', 'recording_url', 'transcription_provider',
    'customer_id', 'disposition', 'ai_extraction', 'ai_extraction_enriched', 'v2_extraction_status',
  );
  const callBlock = callExtractionBlocksSend(callRow);
  if (callBlock) return { ok: false, reason: callBlock };

  const ownerCheck = await verifyCallOwnerAndRecipient(trx, estimate, callRow, data);
  if (!ownerCheck.ok) return ownerCheck;

  const commitmentQuery = trx('call_commitments as cc')
    .where({ 'cc.call_log_id': callLogId, 'cc.party': 'waves', 'cc.kind': 'send_estimate' })
    .whereRaw(`NOT ${staleAiRowSql('cc')}`);
  if (typeof commitmentQuery.forShare === 'function') commitmentQuery.forShare();
  const commitmentRows = await commitmentQuery
    .select('cc.id', 'cc.status', 'cc.channel', 'cc.due_type', 'cc.due_at', 'cc.human_state', 'cc.evidence');
  const promiseCheck = evaluateCallQuotePromise(commitmentRows, now);
  if (!promiseCheck.ok) return promiseCheck;

  // Check BOTH already-sent estimates AND in-progress/scheduled competing sends
  // so a concurrent staff send on another draft cannot race with this cron.
  const callStart = new Date(callRow.created_at || 0);
  const competingRows = await trx('estimates')
    .whereNot({ id: estimate.id })
    .whereNull('archived_at')
    .where((qb) => {
      qb.where((sent) => sent.whereNotNull('sent_at').where('sent_at', '>', callStart))
        .orWhere((inFlight) => inFlight.whereIn('status', ['sending', 'scheduled']).where('updated_at', '>', callStart));
    })
    .where((qb) => {
      qb.whereRaw("estimate_data #>> '{estimatorEngine,callLogId}' = ?", [String(callLogId)]);
      if (data.lead_id) qb.orWhereRaw("estimate_data ->> 'lead_id' = ?", [String(data.lead_id)]);
      if (callRow.customer_id) qb.orWhere('customer_id', callRow.customer_id);
    })
    .select('id', 'address', 'estimate_data');
  if ((competingRows || []).some((row) => sentEstimateMatchesPromisedScope(row, estimate, data, callLogId))) {
    return { ok: false, reason: 'competing_estimate_already_sent' };
  }
  return { ok: true, callRow };
}

async function candidateCallEstimateAutoSends({
  database = db,
  now = new Date(),
  delayMinutes = DEFAULT_DELAY_MINUTES,
  limit = PAGE_SIZE_FLOOR,
  createdAfter = null,
  after = null,
} = {}) {
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return [];
  const effectiveDelay = Math.max(Number(delayMinutes || DEFAULT_DELAY_MINUTES), DEFAULT_DELAY_MINUTES);
  const graceCutoff = new Date(now.getTime() - effectiveDelay * 60 * 1000);
  let query = database('estimates')
    .where({ source: 'estimator_engine', status: 'draft' })
    .whereNull('estimate_group_id')
    .where('created_at', '<=', graceCutoff)
    .where('created_at', '>', createdAfter)
    .where((qb) => qb.whereNull('updated_at').orWhere('updated_at', '<=', graceCutoff))
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    .whereRaw("estimate_data->'proposal' IS NULL")
    .whereRaw("estimate_data->'estimatorEngine'->>'lane' = 'green'")
    .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
    .whereRaw(UNRESOLVED_MANUAL_SEND_SQL)
    .whereRaw(`(
      estimate_data->'automation'->'autoSend' IS NULL
      OR (
        estimate_data->'automation'->'autoSend'->>'claimedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'claimed_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL
      )
    )`);
  if (after && (after.createdAtExact || after.createdAt) && after.id != null) {
    if (after.createdAtExact) {
      query = query.whereRaw('(created_at, id) > (?::timestamptz, ?)', [after.createdAtExact, after.id]);
    } else {
      query = query.where((qb) => {
        qb.where('created_at', '>', after.createdAt)
          .orWhere((tie) => tie.where('created_at', '=', after.createdAt).where('id', '>', after.id));
      });
    }
  }
  return query
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(limit)
    .select(database.raw('*, updated_at::text AS updated_at_exact, created_at::text AS created_at_exact'));
}

async function recoverStaleCallEstimateAutoSendClaims({
  database = db,
  now = new Date(),
  staleClaimMinutes = DEFAULT_STALE_CLAIM_MINUTES,
  limit = DEFAULT_LIMIT,
} = {}) {
  const staleRows = await database('estimates')
    .where({ source: 'estimator_engine', status: 'sending' })
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
    .whereRaw("(estimate_data->'automation'->'autoSend'->>'claimedAt' IS NOT NULL OR estimate_data->'automation'->'autoSend'->>'claimed_at' IS NOT NULL)")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL")
    .orderBy('updated_at', 'asc')
    .limit(limit)
    .select('*');

  const result = { recovered: 0, blocked: 0 };
  for (const estimate of staleRows) {
    const summary = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
    const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
    if (!isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)) continue;
    // Delivery outcome is uncertain after a mid-send crash (SMTP fallback has
    // no provider-side idempotency deduplication): block automatic retry and
    // return to draft for office verification via atomic jsonb_set patch.
    const updated = await updateAutoSendMetadata(
      database,
      estimate,
      {
        blockedAt: now.toISOString(),
        blockedReason: 'stale_sending_claim_uncertain_delivery',
        staleClaimRecoveredAt: now.toISOString(),
      },
      'draft',
      { send_method: null },
      (q) => q
        .where({ source: 'estimator_engine', status: 'sending' })
        .whereNull('sent_at')
        .whereNull('scheduled_at')
        .whereRaw("(estimate_data->'automation'->'autoSend'->>'claimedAt' = ? OR estimate_data->'automation'->'autoSend'->>'claimed_at' = ?)", [claimedAt, claimedAt])
        .whereRaw("estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL")
        .whereRaw("estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL")
        .whereRaw("estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL")
        .whereRaw("estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL"),
    );
    if (updated) result.blocked += 1;
  }
  return result;
}

async function verifyAndClaimCallEstimate(database, estimate, { now = new Date() } = {}) {
  const { data } = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const runTx = (fn) => (typeof database.transaction === 'function' ? database.transaction(fn) : fn(database));
  return runTx(async (trx) => {
    await acquireEstimateSendScopeLocks(trx, estimate, data);
    const { hasHeldPartnerReferralForEstimate } = require('../partner-referral-comms-hold');
    if (await hasHeldPartnerReferralForEstimate(trx, estimate)) {
      return { claimed: null, blockReason: 'partner_referral_comms_hold' };
    }
    const callCheck = await verifyCallPromiseAndCompetingInTx(trx, estimate, now);
    if (!callCheck.ok) return { claimed: null, blockReason: callCheck.reason };

    const claimedAtIso = now.toISOString();
    const updated = await updateAutoSendMetadata(
      trx,
      estimate,
      { claimedAt: claimedAtIso, sendMethod: DEFAULT_SEND_METHOD, lane: 'call_estimate_auto_send' },
      'sending',
      { send_method: DEFAULT_SEND_METHOD },
      (q) => {
        q.where({ source: 'estimator_engine', status: 'draft' })
          .whereNull('estimate_group_id')
          .whereNull('archived_at')
          .whereNull('sent_at')
          .whereNull('scheduled_at')
          .whereRaw("UPPER(pricing_authority) = 'SERVER'")
          .whereRaw("estimate_data->'proposal' IS NULL")
          .whereRaw("estimate_data->'estimatorEngine'->>'lane' = 'green'")
          .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
          .whereRaw(UNRESOLVED_MANUAL_SEND_SQL)
          .whereRaw(`(
            estimate_data->'automation'->'autoSend' IS NULL
            OR (
              estimate_data->'automation'->'autoSend'->>'claimedAt' IS NULL
              AND estimate_data->'automation'->'autoSend'->>'claimed_at' IS NULL
              AND estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL
              AND estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL
              AND estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL
              AND estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL
            )
          )`);
        if (estimate.updated_at_exact) q.whereRaw('updated_at::text = ?', [estimate.updated_at_exact]);
        else if (estimate.updated_at) q.where('updated_at', estimate.updated_at);
        return q;
      },
    );
    return updated ? { claimed: updated, claimedAtIso, blockReason: null } : { claimed: null, blockReason: null };
  });
}

function ownedSendingClaimGuard(claimedAtIso) {
  return (q) => q
    .where({ status: 'sending' })
    .whereRaw("estimate_data->'automation'->'autoSend'->>'claimedAt' = ?", [claimedAtIso]);
}

async function handleCallEstimateDeliveryError({ database, claimed, claimedAtIso, now, error }) {
  if (require('../partner-referral-comms-hold').isPartnerHoldDefiniteAbort(error)) {
    await updateAutoSendMetadata(database, claimed, {
      claimedAt: null,
      claimed_at: null,
      sendMethod: null,
    }, 'draft', { send_method: null }, ownedSendingClaimGuard(claimedAtIso));
    return 'skipped';
  }
  // Delivery outcome may be uncertain if provider accepted before throwing:
  // mark blocked for staff verification instead of allowing silent auto-resend.
  await updateAutoSendMetadata(database, claimed, {
    attemptedAt: now.toISOString(),
    blockedAt: now.toISOString(),
    blockedReason: 'uncertain_email_delivery_requires_review',
    result: 'failed_uncertain',
    error: String(error.message || error).slice(0, 1000),
  }, 'draft', { send_method: null }, ownedSendingClaimGuard(claimedAtIso));
  logger.error(`[call-estimate-auto-send] estimate ${claimed.id} failed: ${error.message}`);
  return 'failed';
}

async function deliverClaimedCallEstimate({ database, claimed, claimedAtIso, now, sendEstimateNow }) {
  let sendResult;
  try {
    const sender = sendEstimateNow || require('../../routes/admin-estimates').sendEstimateNow;
    sendResult = await sender(claimed, DEFAULT_SEND_METHOD, {
      idempotencyKey: `call-estimate-auto-send:${claimed.id}`,
      now: () => now,
      callerPreClaimed: true,
      autoSend: true,
    });
  } catch (error) {
    return handleCallEstimateDeliveryError({ database, claimed, claimedAtIso, now, error });
  }

  if (sendResult?.sent) {
    try {
      await updateAutoSendMetadata(database, claimed, {
        attemptedAt: now.toISOString(),
        result: 'sent',
        sentChannels: sendResult.sentChannels || [],
        failedChannels: sendResult.failedChannels || [],
      }, null);
    } catch (metaErr) {
      logger.warn(`[call-estimate-auto-send] post-send metadata update failed for ${claimed.id}: ${metaErr.message}`);
    }
    logger.info(`[call-estimate-auto-send] sent call-promised estimate ${claimed.id}`);
    return 'sent';
  }

  const uncertain = Boolean(sendResult?.channels?.email?.uncertain);
  await updateAutoSendMetadata(database, claimed, {
    attemptedAt: now.toISOString(),
    ...(uncertain ? { blockedAt: now.toISOString(), blockedReason: 'uncertain_email_delivery_requires_review' } : {}),
    result: uncertain ? 'uncertain' : 'not_sent',
    channels: sendResult?.channels || {},
    failedChannels: sendResult?.failedChannels || [],
  }, 'draft', { send_method: null }, ownedSendingClaimGuard(claimedAtIso));
  return 'failed';
}

async function blockIneligibleCallEstimate(database, estimate, reason, now) {
  const authorityBlock = reason === 'pricing_authority_not_server';
  return updateAutoSendMetadata(database, estimate, {
    blockedAt: now.toISOString(),
    blockedReason: reason,
  }, null, {}, (q) => {
    q.where({ status: estimate.status });
    if (authorityBlock) q.whereRaw(AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL);
    return q;
  });
}

async function processSingleCallEstimate({ database, estimate, config, now, sendEstimateNow, results }) {
  const elig = callEstimateAutoSendEligibility(estimate, { ...config, now });
  if (!elig.eligible) {
    if (DEFER_SKIP_REASONS.has(elig.reason)) { results.skipped += 1; return; }
    const blocked = await blockIneligibleCallEstimate(database, estimate, elig.reason, now);
    results[blocked ? 'blocked' : 'skipped'] += 1;
    return;
  }
  const claim = await verifyAndClaimCallEstimate(database, estimate, { now });
  if (claim.blockReason) {
    if (DEFER_SKIP_REASONS.has(claim.blockReason)) { results.skipped += 1; return; }
    const blocked = await blockIneligibleCallEstimate(database, estimate, claim.blockReason, now);
    results[blocked ? 'blocked' : 'skipped'] += 1;
    return;
  }
  if (!claim.claimed) { results.skipped += 1; return; }
  const outcome = await deliverClaimedCallEstimate({
    database,
    claimed: claim.claimed,
    claimedAtIso: claim.claimedAtIso,
    now,
    sendEstimateNow,
  });
  results[outcome] += 1;
  if (outcome === 'sent' || outcome === 'failed') {
    await require('../agent-control/auto-run-recorder').recordAutonomousRun({
      workflowId: 'call_estimate_auto_send',
      sourceRunId: `call-est:${estimate.id}`,
      idempotencyKey: `call-est:${estimate.id}`,
      result: outcome === 'sent' ? 'succeeded' : 'errored',
      disposition: outcome === 'sent' ? 'applied' : 'rejected',
      summary: `Call-promised quote ${outcome} (${estimate.id})`,
      link: `/admin/estimates?estimateId=${estimate.id}`,
    });
  }
}

async function processCallEstimateAutoSendBatch({
  database = db,
  now = new Date(),
  config = callEstimateAutoSendConfigFromEnv(),
  sendEstimateNow,
} = {}) {
  const staleClaims = await recoverStaleCallEstimateAutoSendClaims({
    database, now, staleClaimMinutes: config.staleClaimMinutes, limit: config.limit,
  });
  const hasCutoff = config.createdAfter instanceof Date && Number.isFinite(config.createdAfter.getTime());
  const results = {
    cutoffProblem: hasCutoff ? null : (config.createdAfterProblem || 'unset'),
    scanned: 0,
    sent: 0,
    blocked: 0,
    failed: 0,
    skipped: 0,
    recovered: staleClaims.recovered,
    staleBlocked: staleClaims.blocked,
  };
  if (!hasCutoff) return results;

  const maxSendCount = Math.max(1, Number(config.limit || DEFAULT_LIMIT));
  const pageSize = Math.max(maxSendCount * 3, PAGE_SIZE_FLOOR);
  let cursor = null;

  while (results.sent < maxSendCount) {
    const page = await candidateCallEstimateAutoSends({
      database, now, delayMinutes: config.delayMinutes, limit: pageSize,
      createdAfter: config.createdAfter, after: cursor,
    });
    if (!page.length) break;
    for (const estimate of page) {
      if (results.sent >= maxSendCount) break;
      results.scanned += 1;
      cursor = { createdAtExact: estimate.created_at_exact || null, createdAt: estimate.created_at, id: estimate.id };
      await processSingleCallEstimate({ database, estimate, config, now, sendEstimateNow, results });
    }
    if (page.length < pageSize) break;
  }
  return results;
}

module.exports = {
  DEFAULT_DELAY_MINUTES,
  DEFAULT_LIMIT,
  DEFAULT_STALE_CLAIM_MINUTES,
  DEFAULT_SEND_METHOD,
  callEstimateAutoSendConfigFromEnv,
  callEstimateAutoSendEligibility,
  callExtractionBlocksSend,
  evaluateCallQuotePromise,
  acquireEstimateSendScopeLocks,
  candidateCallEstimateAutoSends,
  recoverStaleCallEstimateAutoSendClaims,
  verifyAndClaimCallEstimate,
  processCallEstimateAutoSendBatch,
};
