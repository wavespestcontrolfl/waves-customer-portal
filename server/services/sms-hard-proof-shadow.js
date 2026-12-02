'use strict';

/**
 * Deterministic change-only witness signature + 2-week side-by-side hard-DB-proof
 * shadow evaluator for open call/SMS promises (owner 2026-12-01 "go phase 1").
 *
 * 1. witnessChangeSignature(): canonically hashes ALL non-volatile obligation,
 *    sms_context, and witness eligibility inputs (including property_id,
 *    address_property_id, linked_property_id, etc.) while normalizing volatile
 *    email-tracking timestamps/counters so pixel opens don't re-trigger Opus.
 * 2. evaluateHardDbProof(): checks strictly deterministic database proof
 *    (staff reply / outbound call >= 10s / delivered confirmation or report /
 *    sent estimate / live booked or completed visit / settled payment).
 * 3. recordHardProofShadow(): logs at most one audit_log row per
 *    (commitment.id, evidenceHash) with action 'sms_commitment.hard_proof_shadow'
 *    (<= 96 chars) comparing hard-DB proof vs Opus without mutating status.
 */

const { hashExtractionSource } = require('./data-hygiene/source-extraction-store');
const { recordAuditEvent } = require('./audit-log');
const logger = require('./logger');
const MODELS = require('../config/models');
const { VERSION } = require('./sms-operational-extractor');
const {
  admissibleWitness,
  replyFulfillment,
  extendedEvidence,
  FULFILLMENT_POLICY,
  FULFILLMENT_POLICY_PROMISE_RECORDS,
  SYSTEM_EVENT_TYPES,
  PAYMENT_WITNESS_KINDS,
} = require('./sms-commitment-fulfillment');

const HARD_PROOF_SHADOW_ACTION = 'sms_commitment.hard_proof_shadow';

const OMIT_RECORD_VOLATILE_KEYS = new Set([
  'opened_at',
  'clicked_at',
  'bounced_at',
  'open_count',
  'click_count',
  'last_opened_at',
  'last_clicked_at',
  'updated_at',
  'text',
]);

function canonicalizeValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) sorted[key] = canonicalizeValue(v);
    }
    return sorted;
  }
  return value;
}

function stableRecordForSignature(record) {
  const rec = record && typeof record === 'object' ? record : {};
  const preserved = {};
  for (const key of Object.keys(rec)) {
    if (!OMIT_RECORD_VOLATILE_KEYS.has(key)) preserved[key] = rec[key];
  }
  return canonicalizeValue({
    ...preserved,
    opened: Boolean(rec.opened_at),
    clicked: Boolean(rec.clicked_at),
    bounced: Boolean(rec.bounced_at),
    text_hash: rec.text ? hashExtractionSource(String(rec.text)) : null,
  });
}

const OMIT_CONTEXT_BOOKKEEPING_KEYS = new Set([
  'fulfillment_check',
  'thread_check',
  'event_seen_at',
  'event_seen_customer_id',
  'event_attempted_at',
  'event_attempted_through',
]);

function canonicalCommitmentContext(smsContext) {
  const ctx = smsContext && typeof smsContext === 'object' ? smsContext : {};
  const out = {};
  for (const key of Object.keys(ctx)) {
    if (!OMIT_CONTEXT_BOOKKEEPING_KEYS.has(key)) out[key] = ctx[key];
  }
  return canonicalizeValue(out);
}

function witnessChangeSignature(commitment, evidence, { eventOnly = false } = {}) {
  const c = commitment || {};
  const extended = extendedEvidence(c);
  const rawRecords = evidence && Array.isArray(evidence.records) ? evidence.records : [];
  const rawFailures = evidence && Array.isArray(evidence.failures) ? evidence.failures : [];
  const payload = {
    version: VERSION,
    fulfillmentPolicy: extended ? FULFILLMENT_POLICY_PROMISE_RECORDS : FULFILLMENT_POLICY,
    policy: MODELS.TEXT_POLICIES.highStakes,
    party: c.party || null,
    kind: c.kind || null,
    description: c.description || null,
    evidence: canonicalizeValue(c.evidence || null),
    due_at: c.due_at ? new Date(c.due_at).toISOString() : null,
    sms_context: canonicalCommitmentContext(c.sms_context),
    extended,
    eventOnly: Boolean(eventOnly),
    records: rawRecords.map(stableRecordForSignature).sort((a, b) => String(a.ref).localeCompare(String(b.ref))),
    failures: [...rawFailures].sort(),
  };
  return hashExtractionSource(JSON.stringify(payload));
}

const NON_LIVE_VISIT = new Set(['cancelled', 'canceled', 'no_show', 'skipped']);
const ESTIMATE_RECORD_TYPES = new Set(['estimate', 'email_delivery', 'email_reply']);
const CONFIRM_RECORD_TYPES = new Set(['email_delivery', 'email_reply', 'sms']);
const CONFIRMATION_TRIGGER_RE = /^(?:appointment\.(?:confirmation(?:_day)?|rescheduled)|appointment_confirmation|reschedule_series_confirmation):(.+)$/i;

function isLiveVisitAtProperty(visit, propertyId) {
  if (!visit || visit.type !== 'visit') return false;
  if (NON_LIVE_VISIT.has(String(visit.status || '').toLowerCase())) return false;
  return !propertyId || String(visit.property_id || '') === String(propertyId);
}

function isConfirmationEmailDelivery(commitment, record, records = []) {
  if (!record || record.type !== 'email_delivery') return false;
  const match = CONFIRMATION_TRIGGER_RE.exec(String(record.trigger_event_id || '').trim());
  const targetId = match ? String(match[1] || '').trim().toLowerCase() : '';
  if (!targetId) return false;
  const ctx = commitment?.sms_context || {};
  if (ctx.scheduled_service_id) {
    return targetId === String(ctx.scheduled_service_id).trim().toLowerCase();
  }
  const customerId = ctx.customer_id ? String(ctx.customer_id).trim().toLowerCase() : '';
  if (customerId && targetId === customerId) {
    return !ctx.property_id || records.some((v) => isLiveVisitAtProperty(v, ctx.property_id));
  }
  const visitMatch = records.find((v) => v && v.type === 'visit' && String(v.id || '').trim().toLowerCase() === targetId);
  if (visitMatch) return isLiveVisitAtProperty(visitMatch, ctx.property_id);
  return !records.some((v) => v && v.type === 'visit');
}

const KIND_PROOF_MATCHERS = {
  send_estimate: (_c, r) => ESTIMATE_RECORD_TYPES.has(r.type),
  schedule_visit: (_c, r) => r.type === 'visit' && !NON_LIVE_VISIT.has(String(r.status || '').toLowerCase()),
  reschedule: (_c, r) => r.type === 'visit' && !NON_LIVE_VISIT.has(String(r.status || '').toLowerCase()),
  callback: (_c, r) => (
    r.type === 'call' || r.type === 'sms' || r.type === 'email_reply'
    || (r.type === 'visit' && !NON_LIVE_VISIT.has(String(r.status || '').toLowerCase()))
  ),
  send_appointment_confirmation: (c, r, records) => {
    if (!CONFIRM_RECORD_TYPES.has(r.type)) return false;
    return r.type === 'email_delivery' ? isConfirmationEmailDelivery(c, r, records) : true;
  },
  send_report: (_c, r) => CONFIRM_RECORD_TYPES.has(r.type),
  technician_follow_up: (_c, r) => r.type === 'visit' && String(r.status || '').toLowerCase() === 'completed',
};

function recordMatchesHardKindProof(commitment, record, records = []) {
  const kind = commitment?.kind;
  const matcher = KIND_PROOF_MATCHERS[kind];
  if (matcher) return matcher(commitment, record, records);
  if (PAYMENT_WITNESS_KINDS.includes(kind) && commitment?.sms_context?.money_answerable === true) {
    return record.type === 'payment';
  }
  return false;
}

function evaluateHardDbProof(commitment, evidence, { eventOnly = false } = {}) {
  const records = evidence && Array.isArray(evidence.records) ? evidence.records : [];
  if (!records.length) {
    return { verdict: 'open', basis: 'no_records', record_type: null, record_id: null };
  }
  const reply = replyFulfillment(evidence, commitment, { eventOnly });
  if (reply) {
    return {
      verdict: 'fulfilled',
      basis: reply.record_type ? `reply_${reply.record_type}` : 'staff_reply_or_call',
      record_type: reply.record_type || null,
      record_id: reply.record_id || null,
    };
  }
  const matched = records.find((r) => (
    r && (!eventOnly || SYSTEM_EVENT_TYPES.includes(r.type))
    && admissibleWitness(r, commitment, records)
    && recordMatchesHardKindProof(commitment, r, records)
  ));
  if (matched) {
    return {
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: matched.type || null,
      record_id: matched.id || null,
    };
  }
  return { verdict: 'open', basis: 'no_hard_proof', record_type: null, record_id: null };
}

async function recordHardProofShadow(conn, { commitment, evidence, opusVerdict, evidenceHash, eventOnly = false, now = new Date() }) {
  if (!conn || !commitment?.id || !evidenceHash) return false;
  try {
    const existing = await conn('audit_log')
      .where({ action: HARD_PROOF_SHADOW_ACTION, resource_type: 'call_commitment', resource_id: commitment.id })
      .whereRaw("metadata->>'evidence_hash' = ?", [String(evidenceHash)])
      .first('id');
    if (existing) return false;

    const hard = evaluateHardDbProof(commitment, evidence, { eventOnly });
    const opusClosed = opusVerdict?.verdict === 'fulfilled';
    const hardClosed = hard.verdict === 'fulfilled';
    await recordAuditEvent({
      trx: conn,
      actor_type: 'system',
      action: HARD_PROOF_SHADOW_ACTION,
      resource_type: 'call_commitment',
      resource_id: commitment.id,
      metadata: {
        commitment_id: commitment.id,
        kind: commitment.kind || null,
        party: commitment.party || null,
        opus_verdict: opusVerdict?.verdict || null,
        hard_proof_verdict: hard.verdict,
        hard_proof_basis: hard.basis,
        hard_proof_ref: hard.record_type && hard.record_id ? `${hard.record_type}:${hard.record_id}` : null,
        agreement: opusClosed === hardClosed,
        opus_closed_only: opusClosed && !hardClosed,
        hard_closed_only: !opusClosed && hardClosed,
        evidence_hash: String(evidenceHash),
        checked_at: now.toISOString(),
      },
    });
    return true;
  } catch (err) {
    logger.warn(`[sms-hard-proof-shadow] shadow audit skipped for ${commitment.id}: ${err.code || err.message}`);
    return false;
  }
}

module.exports = {
  HARD_PROOF_SHADOW_ACTION,
  witnessChangeSignature,
  evaluateHardDbProof,
  recordHardProofShadow,
};
