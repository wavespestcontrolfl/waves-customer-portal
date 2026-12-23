'use strict';

/**
 * Messaging validator enforcing email-only delivery before acceptance for
 * technician-typed Quote QR walk-up estimates (`tech_walkup_intakes.typed_by_tech = true`).
 *
 * Cheap pre-guard: runs zero DB queries unless the send carries estimate or
 * walk-up context (`estimateId`, `estimateIds`, `purpose === 'estimate_followup'`,
 * an estimate/walkup `entryPoint`, or `walkupConsentExemption`). Ordered after
 * visit/number holds in `sendCustomerMessage` so hold codes keep precedence, and
 * fails closed on lookup errors ONLY when the send is tied to a walk-up intake.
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

function hasExplicitEstimateRefs(input) {
  if (input.estimateId || input.metadata?.estimateId || input.metadata?.estimate_id) return true;
  return Array.isArray(input.estimateIds) && input.estimateIds.length > 0;
}

function isExplicitWalkupInput(input) {
  if (!input) return false;
  if (input.walkupConsentExemption || input.metadata?.walkupIntakeId) return true;
  const ep = String(input.entryPoint || '').toLowerCase();
  return ep.includes('walkup');
}

function hasWalkupEstimateContext(input) {
  if (hasExplicitEstimateRefs(input) || isExplicitWalkupInput(input)) return true;
  if (input.purpose === 'estimate_followup') return true;
  const ep = String(input.entryPoint || '').toLowerCase();
  return ep.includes('estimate');
}

function isEligibleWalkupCheckInput(input) {
  if (!input || input.channel !== 'sms' || STAFF_AUDIENCES.has(input.audience)) return false;
  return hasWalkupEstimateContext(input);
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

function collectExplicitEstimateIds(input) {
  const metaId = input.metadata?.estimateId || input.metadata?.estimate_id;
  const raw = [
    ...(input.estimateId ? [input.estimateId] : []),
    ...(metaId ? [metaId] : []),
    ...(Array.isArray(input.estimateIds) ? input.estimateIds : []),
  ].filter(Boolean).map(String);
  return [...new Set(raw)];
}

async function isBlockedByEstimateIds(conn, estimateIds, state) {
  for (const estId of estimateIds) {
    const intake = await queryFirstIfSupported(conn, 'tech_walkup_intakes', {
      estimate_id: estId,
      typed_by_tech: true,
    });
    const matchesIntake = Boolean(
      intake && intake.typed_by_tech === true && String(intake.estimate_id || '') === String(estId),
    );
    if (!matchesIntake) continue;
    state.matchedWalkupIntake = true;
    if (!(await isEstimateAccepted(conn, estId))) return true;
  }
  return false;
}

async function isBlockedByLeadId(conn, leadId, state) {
  if (!leadId) return false;
  const intake = await queryFirstIfSupported(conn, 'tech_walkup_intakes', {
    lead_id: leadId,
    typed_by_tech: true,
  });
  const matchesLead = Boolean(
    intake && intake.typed_by_tech === true && String(intake.lead_id || '') === String(leadId),
  );
  if (!matchesLead) return false;
  state.matchedWalkupIntake = true;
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

// A quote follow-up, or the quote link asked for on a staff phone: a number a technician typed gets neither, new customer or not.
const isQuoteText = (input) => input.purpose === 'estimate_followup' || input.entryPoint === 'walkup_link_text';

async function isBlockedByUnconsentedRecipient(conn, input, hasExplicitEstimateTarget, state) {
  const intakes = await loadTypedIntakesForRecipient(conn, input);
  if (intakes.length > 0) state.matchedWalkupIntake = true;
  for (const intake of intakes) {
    const estAccepted = intake.estimate_id ? await isEstimateAccepted(conn, intake.estimate_id) : false;
    if (estAccepted) continue;
    if (intake.customer_was_created === true) {
      const anyAccepted = intake.customer_id ? await hasCustomerAcceptedAnyEstimate(conn, intake.customer_id) : false;
      if (!anyAccepted) return true;
    } else if (!hasExplicitEstimateTarget && isQuoteText(input)) {
      return true;
    }
  }
  return false;
}

async function evaluateWalkupEmailOnlySms(conn, input, state) {
  const estimateIds = collectExplicitEstimateIds(input);
  if (await isBlockedByEstimateIds(conn, estimateIds, state)) return blockedVerdict();
  if (await isBlockedByLeadId(conn, input.leadId, state)) return blockedVerdict();
  if (await isBlockedByUnconsentedRecipient(conn, input, estimateIds.length > 0, state)) return blockedVerdict();
  return { ok: true };
}

function handleWalkupLookupError(err, dbh, tiedToWalkup) {
  if (err?.code === '42P01') return { ok: true };
  if (dbh?.isTransaction) throw err;
  return tiedToWalkup ? lookupFailedVerdict() : { ok: true };
}

async function checkWalkupEmailOnlySms(input, _policy, _contactState, dbh) {
  if (!isEligibleWalkupCheckInput(input)) return { ok: true };
  const conn = dbh || require('../../../models/db');
  if (typeof conn !== 'function') return { ok: true };
  const state = { matchedWalkupIntake: isExplicitWalkupInput(input) };
  try {
    return await evaluateWalkupEmailOnlySms(conn, input, state);
  } catch (err) {
    return handleWalkupLookupError(err, dbh, state.matchedWalkupIntake);
  }
}

module.exports = {
  EMAIL_ONLY_WALKUP_CODE,
  EMAIL_ONLY_WALKUP_REASON,
  hasWalkupEstimateContext,
  checkWalkupEmailOnlySms,
};
