'use strict';

/**
 * Messaging validator enforcing email-only delivery before acceptance for
 * technician-typed Quote QR walk-up estimates (`tech_walkup_intakes.typed_by_tech = true`).
 *
 * When a technician types a customer's contact details instead of handing the
 * phone to the customer, no on-device SMS consent was captured. Any customer-
 * or lead-facing SMS tied to that unaccepted walk-up estimate (or to a newly
 * created `typed_by_tech` walk-up customer/lead prior to accepting an estimate)
 * is refused here at the central `send_customer_message` pipeline + provider
 * boundary, regardless of which route initiates the send (primary send, manual
 * office follow-up, automated follow-up, quiet-hours replay, extension, or
 * pasted link).
 */

const EMAIL_ONLY_WALKUP_CODE = 'EMAIL_ONLY_TYPED_BY_TECH';
const EMAIL_ONLY_WALKUP_REASON = 'Technician-entered walk-up estimates may be sent by email only before acceptance.';

const STAFF_AUDIENCES = new Set(['internal', 'admin', 'tech']);

function phoneDigits10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return '';
}

function toUsE164(phone) {
  const d10 = phoneDigits10(phone);
  return d10 ? `+1${d10}` : '';
}

function blockedVerdict() {
  return {
    ok: false,
    code: EMAIL_ONLY_WALKUP_CODE,
    reason: EMAIL_ONLY_WALKUP_REASON,
    retryable: false,
    deliveryOutcome: 'not_sent',
  };
}

function lookupFailedVerdict() {
  return {
    ok: false,
    code: 'WALKUP_EMAIL_ONLY_LOOKUP_FAILED',
    reason: 'Could not verify walk-up SMS consent status',
    retryable: true,
    deliveryOutcome: 'not_sent',
  };
}

async function queryRowsIfSupported(conn, table, build) {
  if (typeof conn !== 'function') return { supported: false, rows: [] };
  const base = conn(table);
  if (!base || typeof base.where !== 'function') return { supported: false, rows: [] };
  const q = build(base);
  if (!q) return { supported: false, rows: [] };
  if (typeof q.select === 'function') {
    const out = await q.select();
    return { supported: true, rows: Array.isArray(out) ? out : (out ? [out] : []) };
  }
  if (typeof q.first === 'function') {
    const row = await q.first();
    return { supported: true, rows: row ? [row] : [] };
  }
  return { supported: false, rows: [] };
}

async function queryFirstIfSupported(conn, table, whereObj) {
  if (typeof conn !== 'function') return null;
  const base = conn(table);
  if (!base || typeof base.where !== 'function') return null;
  const filtered = base.where(whereObj);
  if (!filtered || typeof filtered.first !== 'function') return null;
  return filtered.first();
}

async function isEstimateAccepted(conn, estimateId) {
  if (!estimateId) return false;
  const row = await queryFirstIfSupported(conn, 'estimates', { id: estimateId });
  if (!row || String(row.id || '') !== String(estimateId)) return false;
  return String(row.status || '').toLowerCase() === 'accepted';
}

async function hasCustomerAcceptedAnyEstimate(conn, customerId) {
  if (!customerId) return false;
  const { supported, rows } = await queryRowsIfSupported(conn, 'estimates', (q) => q.where({ customer_id: customerId }));
  if (!supported) return false;
  return rows.some((r) => (
    r && String(r.customer_id || '') === String(customerId)
    && String(r.status || '').toLowerCase() === 'accepted'
  ));
}

async function deriveBodyEstimateIds(conn, body) {
  if (typeof body !== 'string' || (!body.includes('/estimate/') && !body.includes('/l/'))) return [];
  const estProbe = typeof conn === 'function' ? conn('estimates') : null;
  if (!estProbe || typeof estProbe.whereIn !== 'function') return [];
  if (body.includes('/l/')) {
    const scProbe = conn('short_codes');
    if (!scProbe || typeof scProbe.whereIn !== 'function') return [];
  }
  const { estimateIdsFromContent } = require('../../estimate-annual-guard');
  return estimateIdsFromContent(conn, [body]);
}

async function collectTargetEstimateIds(conn, input) {
  const explicit = [
    ...(input.estimateId ? [input.estimateId] : []),
    ...(Array.isArray(input.estimateIds) ? input.estimateIds : []),
  ].filter(Boolean).map(String);
  const contentIds = await deriveBodyEstimateIds(conn, input.body);
  return [...new Set([...explicit, ...contentIds.map(String)])];
}

async function isBlockedByEstimateIds(conn, estimateIds) {
  for (const estId of estimateIds) {
    const intake = await queryFirstIfSupported(conn, 'tech_walkup_intakes', {
      estimate_id: estId,
      typed_by_tech: true,
    });
    const matchesIntake = Boolean(
      intake && intake.typed_by_tech === true && String(intake.estimate_id || '') === String(estId),
    );
    if (matchesIntake && !(await isEstimateAccepted(conn, estId))) return true;
  }
  return false;
}

async function isBlockedByLeadId(conn, leadId) {
  if (!leadId) return false;
  const intake = await queryFirstIfSupported(conn, 'tech_walkup_intakes', {
    lead_id: leadId,
    typed_by_tech: true,
  });
  const matchesLead = Boolean(
    intake && intake.typed_by_tech === true && String(intake.lead_id || '') === String(leadId),
  );
  if (!matchesLead) return false;
  if (!intake.estimate_id) return true;
  return !(await isEstimateAccepted(conn, intake.estimate_id));
}

async function loadTypedIntakesForRecipient(conn, input) {
  if (input.customerId) {
    const { rows } = await queryRowsIfSupported(conn, 'tech_walkup_intakes', (q) => (
      q.where({ customer_id: input.customerId, typed_by_tech: true })
    ));
    return rows.filter((r) => r && r.typed_by_tech === true && String(r.customer_id || '') === String(input.customerId));
  }
  const e164 = toUsE164(input.to);
  if (!e164) return [];
  const { rows } = await queryRowsIfSupported(conn, 'tech_walkup_intakes', (q) => (
    q.where({ consent_phone_normalized: e164, typed_by_tech: true })
  ));
  return rows.filter((r) => r && r.typed_by_tech === true && toUsE164(r.consent_phone_normalized) === e164);
}

async function isBlockedByUnconsentedRecipient(conn, input, hasExplicitEstimateTarget) {
  const intakes = await loadTypedIntakesForRecipient(conn, input);
  for (const intake of intakes) {
    const estAccepted = intake.estimate_id ? await isEstimateAccepted(conn, intake.estimate_id) : false;
    if (estAccepted) continue;
    if (intake.customer_was_created === true) {
      const anyAccepted = intake.customer_id ? await hasCustomerAcceptedAnyEstimate(conn, intake.customer_id) : false;
      if (!anyAccepted) return true;
    } else if (!hasExplicitEstimateTarget && input.purpose === 'estimate_followup') {
      return true;
    }
  }
  return false;
}

async function evaluateWalkupEmailOnlySms(conn, input) {
  const estimateIds = await collectTargetEstimateIds(conn, input);
  if (await isBlockedByEstimateIds(conn, estimateIds)) return blockedVerdict();
  if (await isBlockedByLeadId(conn, input.leadId)) return blockedVerdict();
  if (await isBlockedByUnconsentedRecipient(conn, input, estimateIds.length > 0)) return blockedVerdict();
  return { ok: true };
}

function handleWalkupLookupError(err, dbh) {
  if (err?.code === '42P01') return { ok: true };
  if (dbh?.isTransaction) throw err;
  return lookupFailedVerdict();
}

function isCustomerSmsInput(input) {
  return Boolean(input && input.channel === 'sms' && !STAFF_AUDIENCES.has(input.audience));
}

async function checkWalkupEmailOnlySms(input, _policy, _contactState, dbh) {
  if (!isCustomerSmsInput(input)) return { ok: true };
  const conn = dbh || require('../../../models/db');
  if (typeof conn !== 'function') return { ok: true };
  try {
    return await evaluateWalkupEmailOnlySms(conn, input);
  } catch (err) {
    return handleWalkupLookupError(err, dbh);
  }
}

module.exports = {
  EMAIL_ONLY_WALKUP_CODE,
  EMAIL_ONLY_WALKUP_REASON,
  checkWalkupEmailOnlySms,
};
