'use strict';

/**
 * Weekly Self-Audit -> Anonymized Eval Fixture Exporter (PR B3, $0.00 spend).
 *
 * Converts adjudicated `call_audit_findings` (`confirmed_mistake`) into strictly
 * anonymous, transcript-free, allowlisted structured regression fixtures.
 *
 * Privacy / PII guarantees (AGENTS.md customer PII rule):
 * - NEVER exports transcript text or speech excerpts.
 * - ONLY exports strictly allowlisted boolean/enum fields and allowlisted
 *   canonical values (`true`, `false`, known call_nature / disposition tokens).
 * - Replaces `call_log_id` with a truncated SHA-256 fixture hash (`eval_<12hex>`).
 */

const crypto = require('crypto');
const { AREA, EVIDENCE_TYPE, EVIDENCE_KEY_SQL } = require('./call-incidents');

const FIXTURE_SCHEMA_VERSION = 1;

const FIELD_NORMALIZATION = Object.freeze({
  appointment_agreed: 'appointment_confirmed',
});

const ALLOWLISTED_FIELDS = Object.freeze(new Set([
  'is_spam',
  'is_lead',
  'is_voicemail',
  'appointment_agreed',
  'appointment_confirmed',
  'quote_promised',
  'quote_requested',
  'call_nature',
]));

const ALLOWLISTED_BOOLEAN_VALUES = Object.freeze(new Set(['true', 'false']));
const ALLOWLISTED_CALL_NATURES = Object.freeze(new Set([
  'new_lead',
  'existing_customer_service',
  'existing_customer_scheduling',
  'billing_question',
  'job_applicant',
  'vendor_or_partner',
  'spam_or_solicitation',
  'wrong_number',
  'other',
]));
const ALLOWLISTED_DISPOSITIONS = Object.freeze(new Set([
  'lead_created',
  'appointment_booked',
  'quote_promised',
  'spam_discarded',
  'wrong_number_closed',
  'no_action_needed',
  'vendor_logged',
  'voicemail_processed',
  'cancellation_processed',
  'existing_customer_handled',
]));
const ALLOWLISTED_PROVIDERS = Object.freeze(new Set(['anthropic', 'openai', 'gemini']));

function anonymizeFixtureId(callLogId, field, salt = 'waves-call-eval-v1') {
  const hash = crypto
    .createHash('sha256')
    .update(`${salt}:${String(callLogId || 'unknown')}:${String(field || '')}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `eval_${hash}`;
}

function parseDetail(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function allowlistedValue(field, rawValue) {
  if (rawValue == null) return null;
  const val = String(rawValue).trim().toLowerCase();
  if (field === 'call_nature') return ALLOWLISTED_CALL_NATURES.has(val) ? val : null;
  return ALLOWLISTED_BOOLEAN_VALUES.has(val) ? val : null;
}

function isConfirmedMistakeFinding(finding, detail) {
  const verdict = String(
    finding.adjudication_verdict
    || finding.adjudication_status
    || detail.adjudication_verdict
    || detail.adjudication
    || '',
  ).trim().toLowerCase();
  return verdict === 'confirmed_mistake' || finding.confirmed_mistake === true || detail.confirmed_mistake === true;
}

function normalizeAuditMetadata(finding, detail, exportedAt) {
  const rawDisp = String(detail.disposition || '').trim().toLowerCase();
  const rawProvider = String(detail.auditor_provider || '').trim().toLowerCase();
  const stamp = (exportedAt instanceof Date && !Number.isNaN(exportedAt.getTime())
    ? exportedAt : new Date()).toISOString();
  return {
    audit_source: String(finding.audit_source || 'self_audit').slice(0, 40),
    category: finding.category === 'spam_false_positive' ? 'spam_false_positive' : 'field_drift',
    severity: finding.severity === 'customer_harm' ? 'customer_harm' : 'data_quality',
    disposition: ALLOWLISTED_DISPOSITIONS.has(rawDisp) ? rawDisp : null,
    auditor_provider: ALLOWLISTED_PROVIDERS.has(rawProvider) ? rawProvider : null,
    exported_at: stamp,
  };
}

function buildEvalFixtureFromFinding(finding, opts = {}) {
  if (!finding || typeof finding !== 'object') return null;
  const rawField = String(finding.field || '').trim();
  if (!ALLOWLISTED_FIELDS.has(rawField)) return null;
  const field = FIELD_NORMALIZATION[rawField] || rawField;

  const detail = parseDetail(finding.detail);
  const requireConfirmed = opts.requireConfirmed !== false;
  if (requireConfirmed && !isConfirmedMistakeFinding(finding, detail)) return null;

  const prodValue = allowlistedValue(field, finding.old_value);
  const auditorValue = allowlistedValue(field, finding.new_value);
  if (prodValue === null || auditorValue === null) return null;

  const meta = normalizeAuditMetadata(finding, detail, opts.exportedAt || new Date());
  return {
    fixture_id: anonymizeFixtureId(finding.call_log_id || finding.id, field, opts.salt || 'waves-call-eval-v1'),
    schema_version: FIXTURE_SCHEMA_VERSION,
    ...meta,
    field,
    production_value: prodValue,
    auditor_value: auditorValue,
  };
}

async function exportAuditFindingsToFixtures(conn, {
  sinceDays = 7,
  limit = 100,
  auditSource = 'self_audit',
  salt = 'waves-call-eval-v1',
  now = new Date(),
} = {}) {
  if (typeof conn !== 'function') return [];
  const anchor = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const since = new Date(anchor.getTime() - Math.max(1, Number(sinceDays) || 7) * 24 * 3600 * 1000);
  const evidenceKey = conn.raw(EVIDENCE_KEY_SQL);
  const rows = await conn({ f: 'call_audit_findings' })
    .join({ i: 'ai_incidents' }, function confirmedIncidentJoin() {
      this.on('i.evidence_id', evidenceKey)
        .andOnVal('i.evidence_type', EVIDENCE_TYPE)
        .andOnVal('i.area', AREA);
    })
    .where('f.audit_source', auditSource)
    .where('f.call_created_at', '>=', since)
    .where('i.disposition', 'confirmed_mistake')
    .orderBy('f.call_created_at', 'desc')
    .limit(Math.min(500, Math.max(1, Number(limit) || 100)))
    .select(
      'f.id', 'f.call_log_id', 'f.audit_source', 'f.category', 'f.severity',
      'f.field', 'f.old_value', 'f.new_value', 'f.detail',
      'i.disposition as adjudication_verdict',
    );

  return (Array.isArray(rows) ? rows : [])
    .map((row) => buildEvalFixtureFromFinding(row, { salt, exportedAt: anchor, requireConfirmed: true }))
    .filter(Boolean);
}

module.exports = {
  FIXTURE_SCHEMA_VERSION,
  ALLOWLISTED_FIELDS,
  anonymizeFixtureId,
  allowlistedValue,
  isConfirmedMistakeFinding,
  buildEvalFixtureFromFinding,
  exportAuditFindingsToFixtures,
};
