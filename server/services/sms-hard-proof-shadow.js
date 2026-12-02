'use strict';

/**
 * Deterministic change-only witness signature + 2-week side-by-side hard-DB-proof
 * shadow evaluator for open call/SMS promises (owner 2026-12-01 "go phase 1").
 *
 * 1. witnessChangeSignature(): hashes ONLY non-volatile obligation + witness
 *    evidence fields so repeated email open/click pixel updates or unrelated
 *    record churn do NOT trigger repeat Opus calls on unchanged commitments.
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

function stableRecordForSignature(record) {
  return {
    ref: record.ref,
    type: record.type,
    status: record.status || null,
    created_at: record.created_at || null,
    sent_at: record.sent_at || null,
    delivered_at: record.delivered_at || null,
    received_at: record.received_at || null,
    completed_at: record.completed_at || null,
    cancelled_at: record.cancelled_at || null,
    moved_at: record.moved_at || null,
    booked_at: record.booked_at || null,
    handed_off_at: record.handed_off_at || null,
    first_handed_off_at: record.first_handed_off_at || null,
    delivered_at_history: record.delivered_at_history || null,
    accepted_at: record.accepted_at || null,
    scheduled_date: record.scheduled_date || null,
    window_start: record.window_start || null,
    opened: Boolean(record.opened_at),
    clicked: Boolean(record.clicked_at),
    bounced: Boolean(record.bounced_at),
    text_hash: record.text ? hashExtractionSource(String(record.text)) : null,
  };
}

function witnessChangeSignature(commitment, evidence, { eventOnly = false } = {}) {
  const c = commitment || {};
  const ctx = c.sms_context || {};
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
    evidence: c.evidence || null,
    due_at: c.due_at ? new Date(c.due_at).toISOString() : null,
    customer_id: ctx.customer_id || null,
    property_id: ctx.property_id || null,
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

const KIND_PROOF_MATCHERS = {
  send_estimate: (_c, r) => ESTIMATE_RECORD_TYPES.has(r.type),
  schedule_visit: (_c, r) => r.type === 'visit' && !NON_LIVE_VISIT.has(String(r.status || '').toLowerCase()),
  reschedule: (_c, r) => r.type === 'visit' && !NON_LIVE_VISIT.has(String(r.status || '').toLowerCase()),
  send_appointment_confirmation: (_c, r) => CONFIRM_RECORD_TYPES.has(r.type),
  send_report: (_c, r) => CONFIRM_RECORD_TYPES.has(r.type),
  technician_follow_up: (_c, r) => r.type === 'visit' && String(r.status || '').toLowerCase() === 'completed',
};

function recordMatchesHardKindProof(commitment, record) {
  const kind = commitment?.kind;
  const matcher = KIND_PROOF_MATCHERS[kind];
  if (matcher) return matcher(commitment, record);
  if (PAYMENT_WITNESS_KINDS.includes(kind) && commitment?.sms_context?.money_answerable === true) {
    return record.type === 'payment' || record.type === 'invoice';
  }
  return SYSTEM_EVENT_TYPES.includes(record.type);
}

function evaluateHardDbProof(commitment, evidence, { eventOnly = false } = {}) {
  const records = evidence?.records || [];
  if (!records.length) return { verdict: 'open', basis: 'no_records', record_type: null, record_id: null };

  const reply = replyFulfillment(evidence, commitment, { eventOnly });
  if (reply && reply.verdict === 'fulfilled') {
    return {
      verdict: 'fulfilled',
      basis: reply.basis || 'person_reply',
      record_type: reply.record_type || null,
      record_id: reply.record_id || null,
    };
  }

  const admissible = records
    .filter((r) => admissibleWitness(r, commitment, records) && recordMatchesHardKindProof(commitment, r))
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  if (admissible.length > 0) {
    const top = admissible[0];
    return {
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: top.type || null,
      record_id: top.id || null,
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
