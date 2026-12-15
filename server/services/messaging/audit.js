/**
 * messaging_audit_log writer.
 *
 * Every send attempt — sent or blocked — is recorded here. Bodies are
 * NEVER stored in full; only:
 *   - sha256(body) for forensic comparison
 *   - first 240 chars as a preview (matches existing sms_log retention)
 * Recipient phone is not stored in plaintext either:
 *   - sha256(E.164 phone)
 *   - last 4 digits as a debugging hint
 *
 * The audit insert is best-effort — a failure here MUST NOT block the
 * actual send. We log a warning and continue.
 */

const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { redactOfferLinks } = require('../../utils/offer-link-redaction');

function sha256(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
}

function last4(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits.slice(-4);
}

const ENTRY_POINT_MAX_LEN = 80;

function preview(body, n = 240) {
  if (!body) return null;
  const s = String(body);
  return s.length <= n ? s : s.slice(0, n);
}

function clampEntryPoint(value) {
  if (!value) return null;
  const s = String(value);
  return s.length <= ENTRY_POINT_MAX_LEN ? s : s.slice(0, ENTRY_POINT_MAX_LEN);
}

/**
 * Persist a send attempt to messaging_audit_log.
 *
 * @returns {Promise<{ id: string | null }>}
 */
async function persistAudit(record) {
  const { input, segmentMeta, validatorsPassed, validatorsFailed, blockedBy, identityTrust, providerOutcome } = record;

  const row = {
    to_hash: sha256(input.to),
    to_last4: last4(input.to),

    customer_id: input.customerId || null,
    lead_id: input.leadId || null,
    invoice_id: input.invoiceId || null,
    estimate_id: input.estimateId || null,
    appointment_id: input.appointmentId || null,

    audience: input.audience,
    purpose: input.purpose,
    channel: input.channel,
    entry_point: clampEntryPoint(input.entryPoint),
    identity_trust_level: identityTrust || input.identityTrustLevel || null,

    body_hash: sha256(input.body),
    // A job-offer link is a signing credential: the stored preview never holds it (utils/offer-link-redaction.js).
    body_preview: preview(redactOfferLinks(input.body)),
    segment_count: segmentMeta ? segmentMeta.segmentCount : null,
    encoding: segmentMeta ? segmentMeta.encoding : null,

    consent_status: input.consentBasis ? input.consentBasis.status : null,
    consent_source: input.consentBasis ? input.consentBasis.source : null,
    consent_campaign: input.consentBasis ? input.consentBasis.campaign : null,

    validators_passed: validatorsPassed || [],
    validators_failed: validatorsFailed || [],
    blocked_code: blockedBy ? blockedBy.code : null,
    blocked_reason: blockedBy ? blockedBy.reason : null,

    provider: providerOutcome ? providerOutcome.provider : null,
    provider_message_id: providerOutcome ? providerOutcome.providerMessageId : null,
    sent_at: providerOutcome && providerOutcome.sentAt ? new Date(providerOutcome.sentAt) : null,
    provider_error: providerOutcome ? providerOutcome.error : null,

    // promisedWindowUnknown: renderedSlotMs only guarded the send; the body
    // quoted no window, so none is recorded as the promise.
    metadata: Number.isFinite(input.renderedSlotMs) && input.appointmentId && input.promisedWindowUnknown !== true
      ? { ...input.metadata, rendered_slot_ms: input.renderedSlotMs } : (input.metadata || null),
  };

  try {
    const [result] = await db('messaging_audit_log').insert(row).returning('id');
    return { id: result && result.id ? result.id : result || null };
  } catch (err) {
    if (err && /relation .* does not exist|messaging_audit_log/i.test(err.message)) {
      // Migration not yet applied. The wrapper proceeds without an audit row.
      return { id: null };
    }
    logger.warn(`[messaging:audit] persist failed: (code=${err?.code || 'none'})`);
    return { id: null };
  }
}

module.exports = {
  persistAudit,
  ENTRY_POINT_MAX_LEN,
  // Exposed for tests
  _internals: { sha256, last4, preview, clampEntryPoint },
};
