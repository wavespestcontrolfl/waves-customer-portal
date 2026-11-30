/**
 * Data-hygiene auto-apply — the exception-based hands-off lane.
 *
 * Applies GREEN normalization proposals (the scanner's own eligibility
 * signal: evidence.auto_apply_eligible === true, tier 'high', confidence at
 * or above the floor) directly to the source row, stamping the proposal
 * status='auto_applied'. Everything below the bar stays 'pending' for the
 * review UI. Sensitive/extraction proposals (property access codes) are
 * NEVER touched here — they keep the human approve path in the admin route.
 *
 * Every apply is audited (auditHygieneProposalApply, vault_id null for
 * non-sensitive) and reversible via the existing /revert endpoint, which is
 * the one-click undo the hands-off pattern requires.
 *
 * Gate: dataHygieneAutoApply (GATE_DATA_HYGIENE_AUTO_APPLY === 'true',
 * opt-in in every environment — auto-writer pattern). Cron: 3:35am ET,
 * after the 3:15am scanner, job_health 'data-hygiene-auto-apply'.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { isEnabled } = require('../../config/feature-gates');
const { auditHygieneProposalApply } = require('../audit-log');
const { findExactPropertyMatch } = require('./normalizers');
const { TWO_TREATMENT_PACKAGE_KEYS } = require('../typed-followup-obligation');

// resource_type -> physical table. Only these ever receive normalization
// proposals; anything else is skipped fail-closed.
const NORMALIZATION_TABLES = {
  customer: 'customers',
  customer_account: 'customer_accounts',
  customer_reminder_contact: 'customer_reminder_contacts',
  scheduled_service: 'scheduled_services',
};

// Defense-in-depth: per-table column allowlist mirroring exactly what the
// scanner reads. A proposal naming any other field is skipped, not applied.
const NORMALIZATION_FIELDS = {
  customer: new Set(['first_name', 'last_name', 'email', 'phone', 'state', 'zip']),
  customer_account: new Set(['first_name', 'last_name', 'email', 'phone']),
  customer_reminder_contact: new Set(['phone_e164']),
  scheduled_service: new Set(['property_id', 'estimated_price']),
};

const TERMINAL_VISIT_STATUSES = ['cancelled', 'skipped', 'no_show', 'rescheduled', 'completed'];

const MIN_CONFIDENCE = clampFloor(process.env.DATA_HYGIENE_AUTO_APPLY_MIN_CONFIDENCE, 0.98);
const BATCH_CAP = clampCap(process.env.DATA_HYGIENE_AUTO_APPLY_BATCH, 200);

function clampFloor(raw, fallback) {
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) return fallback;
  return parsed;
}

function clampCap(raw, fallback) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 1000);
}

function parseEvidence(evidence) {
  if (evidence === null || evidence === undefined) return {};
  if (typeof evidence === 'object') return evidence;
  try {
    return JSON.parse(evidence);
  } catch {
    return null; // malformed evidence -> not eligible, fail closed
  }
}

/**
 * The green bar. Pure — used by the sweep and unit-testable directly.
 * Returns { eligible, reason } so skips are explainable.
 */
function isAutoApplyEligible(proposal, { minConfidence = MIN_CONFIDENCE } = {}) {
  if (!proposal || proposal.status !== 'pending') return { eligible: false, reason: 'not_pending' };
  if (proposal.source !== 'normalization') return { eligible: false, reason: 'not_normalization' };
  if (proposal.is_sensitive) return { eligible: false, reason: 'sensitive' };
  if (proposal.tier !== 'high') return { eligible: false, reason: 'tier_not_high' };
  const confidence = Number.parseFloat(proposal.confidence);
  if (!Number.isFinite(confidence) || confidence < minConfidence) {
    return { eligible: false, reason: 'below_confidence_floor' };
  }
  const table = NORMALIZATION_TABLES[proposal.resource_type];
  if (!table) return { eligible: false, reason: 'unknown_resource_type' };
  if (!NORMALIZATION_FIELDS[proposal.resource_type].has(proposal.field)) {
    return { eligible: false, reason: 'field_not_allowlisted' };
  }
  const evidence = parseEvidence(proposal.evidence);
  if (!evidence || evidence.auto_apply_eligible !== true) {
    return { eligible: false, reason: 'not_marked_eligible' };
  }
  if (proposal.proposed_value === null || proposal.proposed_value === undefined
    || String(proposal.proposed_value) === '') {
    return { eligible: false, reason: 'empty_proposed_value' };
  }
  return { eligible: true };
}

function valuesEqual(a, b) {
  const left = a === undefined ? null : a;
  const right = b === undefined ? null : b;
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  return String(left) === String(right);
}

async function markProposalStale({ trx, proposalId, reviewedVia }) {
  await trx('data_hygiene_proposals')
    .where({ id: proposalId, status: 'pending' })
    .update({
      status: 'stale',
      reviewed_via: reviewedVia,
      reviewed_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });
  return { outcome: 'stale' };
}

function phoneKeyFromE164(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function executePropertyLinkUpdate({ trx, proposal, visit, matched }) {
  const mp = matched.property;
  const query = trx('scheduled_services')
    .where({ id: proposal.resource_id, customer_id: proposal.scope_id })
    .whereRaw(`scheduled_date >= (now() at time zone 'America/New_York')::date`)
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES))
    .whereRaw('service_address_line1 IS NOT DISTINCT FROM ?', [visit.service_address_line1 ?? null])
    .whereRaw('service_address_line2 IS NOT DISTINCT FROM ?', [visit.service_address_line2 ?? null])
    .whereRaw('service_address_city IS NOT DISTINCT FROM ?', [visit.service_address_city ?? null])
    .whereRaw('service_address_state IS NOT DISTINCT FROM ?', [visit.service_address_state ?? null])
    .whereRaw('service_address_zip IS NOT DISTINCT FROM ?', [visit.service_address_zip ?? null])
    .whereRaw(
      `EXISTS (
        SELECT 1 FROM customer_properties cp
         WHERE cp.id = ?
           AND cp.customer_id = scheduled_services.customer_id
           AND cp.active = true
           AND cp.address_line1 IS NOT DISTINCT FROM ?
           AND cp.address_line2 IS NOT DISTINCT FROM ?
           AND cp.zip IS NOT DISTINCT FROM ?
      )`,
      [proposal.proposed_value, mp.address_line1 ?? null, mp.address_line2 ?? null, mp.zip ?? null]
    )
    .whereRaw(
      `EXISTS (
        SELECT 1 FROM customers c
         WHERE c.id = scheduled_services.customer_id
           AND c.address_line1 IS NOT DISTINCT FROM ?
           AND c.address_line2 IS NOT DISTINCT FROM ?
           AND c.zip IS NOT DISTINCT FROM ?
      )`,
      [visit.customer_address_line1 ?? null, visit.customer_address_line2 ?? null, visit.customer_zip ?? null]
    )
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM triage_items ti
        LEFT JOIN call_log cl ON cl.id = ti.call_log_id
         WHERE ti.reason_code = 'second_service_address'
           AND ti.status IN ('open', 'in_progress')
           AND coalesce(ti.related_customer_id, cl.customer_id) = scheduled_services.customer_id
      )`
    );

  if (matched.match_kind === 'quote_address_sole_property') {
    // The quote's own address was matched at propose time; re-assert the same
    // quote and the sole-active-property rule in the conditional UPDATE.
    query
      .where('source_estimate_id', visit.source_estimate_id)
      .whereRaw(
        `(SELECT count(*) FROM customer_properties cp2
           WHERE cp2.customer_id = scheduled_services.customer_id
             AND cp2.active = true) = 1`
      );
  }
  if (matched.match_kind === 'single_property_blank_visit_addr') {
    query
      .whereNull('source_estimate_id')
      .whereRaw(
        `(SELECT count(*) FROM customer_properties cp2
           WHERE cp2.customer_id = scheduled_services.customer_id
             AND cp2.active = true) = 1`
      );
  }

  if (proposal.current_value === null || proposal.current_value === undefined) {
    query.whereNull('property_id');
  } else {
    query.where('property_id', proposal.current_value);
  }

  return query.update({
    property_id: proposal.proposed_value,
    updated_at: trx.fn.now(),
  });
}

async function applyScheduledServicePropertyLink({ trx, proposal }) {
  // Never row-lock scheduled_services for property linking (settlement uses
  // FOR UPDATE NOWAIT). Revalidate live ownership, Eastern-date cutoff,
  // active properties, effective address match, uniqueness, and
  // second_service_address holds, then re-assert them in the conditional UPDATE.
  const visit = await trx('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('estimates as est', 'est.id', 'ss.source_estimate_id')
    .select(
      'ss.id',
      'ss.customer_id',
      'ss.property_id',
      'ss.source_estimate_id',
      'est.address as quote_address',
      'ss.status',
      'ss.service_address_line1',
      'ss.service_address_line2',
      'ss.service_address_city',
      'ss.service_address_state',
      'ss.service_address_zip',
      'c.address_line1 as customer_address_line1',
      'c.address_line2 as customer_address_line2',
      'c.city as customer_city',
      'c.zip as customer_zip'
    )
    .where('ss.id', proposal.resource_id)
    .whereRaw(`ss.scheduled_date >= (now() at time zone 'America/New_York')::date`)
    .first();

  if (!visit || visit.customer_id !== proposal.scope_id) return 0;
  if (visit.status && TERMINAL_VISIT_STATUSES.includes(visit.status)) return 0;
  if (!valuesEqual(visit.property_id, proposal.current_value)) return 0;

  const properties = await trx('customer_properties')
    .select('id', 'address_line1', 'address_line2', 'city', 'zip')
    .where({ customer_id: visit.customer_id, active: true });

  const hold = await trx('triage_items as ti')
    .leftJoin('call_log as cl', 'cl.id', 'ti.call_log_id')
    .where('ti.reason_code', 'second_service_address')
    .whereIn('ti.status', ['open', 'in_progress'])
    .whereRaw('coalesce(ti.related_customer_id, cl.customer_id) = ?', [visit.customer_id])
    .first('ti.id');

  const matched = findExactPropertyMatch({
    visit,
    properties,
    hasSecondAddressHold: Boolean(hold),
  });
  if (!matched || String(matched.property.id) !== String(proposal.proposed_value)) return 0;

  return executePropertyLinkUpdate({ trx, proposal, visit, matched });
}

async function lockVisitNoWait(trx, visitId) {
  try {
    // Run FOR UPDATE NOWAIT inside a nested savepoint when supported so a
    // 55P03 lock_not_available never leaves the outer transaction aborted (25P02).
    const exec = (conn) => conn('scheduled_services')
      .where({ id: visitId })
      .forUpdate()
      .noWait()
      .first('id', 'customer_id', 'status', 'estimated_price', 'followup_included', 'prepaid_amount', 'annual_prepay_term_id', 'service_id', 'service_key_snapshot');
    return typeof trx.transaction === 'function'
      ? await trx.transaction((sp) => exec(sp))
      : await exec(trx);
  } catch (err) {
    // 55P03 = lock_not_available (settlement/invoice mint holds the visit lock).
    // Never wait on settlement; skip this proposal and let the next run retry.
    if (err && err.code === '55P03') return { __locked: true };
    throw err;
  }
}

async function applyScheduledServiceFollowupZero({ trx, proposal }) {
  // Serialize with invoice creation via FOR UPDATE NOWAIT (never blocks
  // settlement), then check invoices/add-ons/prepay/package in fresh queries
  // AFTER acquiring the visit lock so no committed invoice can be missed.
  const locked = await lockVisitNoWait(trx, proposal.resource_id);
  if (!locked || locked.__locked) return locked?.__locked ? { busy: true } : 0;
  if (locked.customer_id !== proposal.scope_id) return 0;
  if (locked.status && TERMINAL_VISIT_STATUSES.includes(locked.status)) return 0;
  if (!valuesEqual(locked.estimated_price, proposal.current_value)) return 0;
  if (locked.followup_included !== true) return 0;
  if (locked.annual_prepay_term_id || Number(locked.prepaid_amount) > 0) return 0;

  const packageKeys = [...TWO_TREATMENT_PACKAGE_KEYS];
  return trx('scheduled_services')
    .where({ id: proposal.resource_id, customer_id: proposal.scope_id })
    .whereRaw(`scheduled_date >= (now() at time zone 'America/New_York')::date`)
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES))
    .where('estimated_price', proposal.current_value)
    .where('followup_included', true)
    .whereNull('annual_prepay_term_id')
    .whereRaw('(prepaid_amount IS NULL OR prepaid_amount <= 0)')
    .whereRaw(
      `coalesce(
        (SELECT svc.service_key FROM services svc WHERE svc.id = scheduled_services.service_id),
        scheduled_services.service_key_snapshot
      ) = ANY(?::text[])`,
      [packageKeys]
    )
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM invoices inv
        LEFT JOIN service_records sr ON sr.id = inv.service_record_id
         WHERE coalesce(inv.scheduled_service_id, sr.scheduled_service_id) = scheduled_services.id
           AND inv.status <> 'void'
           AND inv.archived_at IS NULL
      )`
    )
    .whereRaw(
      `NOT EXISTS (
        SELECT 1 FROM scheduled_service_addons a
         WHERE a.scheduled_service_id = scheduled_services.id
           AND (coalesce(a.estimated_price, 0) > 0 OR coalesce(a.base_price, 0) > 0)
      )`
    )
    .update({
      estimated_price: proposal.proposed_value,
      updated_at: trx.fn.now(),
    });
}

async function applyScheduledServiceProposal({ trx, proposal }) {
  if (proposal.field === 'property_id') {
    return applyScheduledServicePropertyLink({ trx, proposal });
  }
  if (proposal.field === 'estimated_price') {
    return applyScheduledServiceFollowupZero({ trx, proposal });
  }
  return 0;
}

async function applyReminderContactProposal({ trx, proposal }) {
  const target = await trx('customer_reminder_contacts')
    .where({ id: proposal.resource_id })
    .forUpdate()
    .first();
  if (!target || target.stopped_at || target.texts_stopped_at) return false;
  const actual = target[proposal.field];
  if (!valuesEqual(actual, proposal.current_value)) return false;

  const newKey = phoneKeyFromE164(proposal.proposed_value);
  // Never mutate phone_key so opt-out lookups (declinedByRecipient) stay intact.
  if (!target.phone_key || String(target.phone_key) !== newKey) return false;

  const duplicate = await trx('customer_reminder_contacts')
    .where({ customer_id: target.customer_id })
    .whereNot({ id: target.id })
    .where((q) => q.where('phone_e164', proposal.proposed_value).orWhere('phone_key', newKey))
    .first('id');
  if (duplicate) return false;

  await trx('customer_reminder_contacts')
    .where({ id: target.id })
    .update({ phone_e164: proposal.proposed_value });
  return true;
}

/**
 * Shared applier for a NON-SENSITIVE normalization proposal. Runs inside the
 * caller's transaction; the caller must have SELECT ... FOR UPDATE'd the
 * proposal row already. Guarded: the live value must still equal the
 * proposal's current_value or the proposal is marked stale instead.
 *
 * Also used by the admin route's approve endpoint so human-applied and
 * auto-applied fixes share one code path.
 *
 * Returns { outcome: 'applied' | 'stale' }.
 */
async function applyNormalizationProposal({ trx, proposal, reviewedVia, reviewerId = null }) {
  if (proposal.resource_type === 'scheduled_service') {
    const updated = await applyScheduledServiceProposal({ trx, proposal });
    if (updated && updated.busy) return { outcome: 'skipped' };
    if (!updated) return markProposalStale({ trx, proposalId: proposal.id, reviewedVia });
  } else if (proposal.resource_type === 'customer_reminder_contact') {
    const applied = await applyReminderContactProposal({ trx, proposal });
    if (!applied) return markProposalStale({ trx, proposalId: proposal.id, reviewedVia });
  } else {
    const table = NORMALIZATION_TABLES[proposal.resource_type];
    const target = await trx(table)
      .where({ id: proposal.resource_id })
      .forUpdate()
      .first();

    const actual = target ? target[proposal.field] : undefined;
    if (!target || !valuesEqual(actual, proposal.current_value)) {
      return markProposalStale({ trx, proposalId: proposal.id, reviewedVia });
    }

    await trx(table)
      .where({ id: proposal.resource_id })
      .update({
        [proposal.field]: proposal.proposed_value,
        updated_at: trx.fn.now(),
      });
  }

  await auditHygieneProposalApply({
    trx,
    proposal_id: proposal.id,
    rule_id: proposal.rule_id,
    rule_version: proposal.rule_version,
    source: proposal.source,
    field: proposal.field,
    resource_type: proposal.resource_type,
    resource_id: proposal.resource_id,
    scope_type: proposal.scope_type,
    scope_id: proposal.scope_id,
    // Non-sensitive: "redacted" is the raw value by contract (audit-log.js).
    before_redacted: proposal.current_value,
    after_redacted: proposal.proposed_value,
    before_hash: null,
    after_hash: null,
    vault_id: null,
    reviewer_id: reviewerId,
    reviewed_via: reviewedVia,
    is_sensitive: false,
  });

  await trx('data_hygiene_proposals')
    .where({ id: proposal.id, status: 'pending' })
    .update({
      status: reviewedVia === 'auto' ? 'auto_applied' : 'approved',
      reviewer_id: reviewerId,
      reviewed_via: reviewedVia,
      reviewed_at: trx.fn.now(),
      applied_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });

  return { outcome: 'applied' };
}

/**
 * The nightly sweep. One proposal per transaction so a single bad row can't
 * poison the batch; ends with ONE digest bell (never per-item — green work
 * is silent per row, the digest is the audit surface).
 */
async function runAutoApplySweep({ dbi = db } = {}) {
  if (!isEnabled('dataHygieneAutoApply')) {
    return { skipped: 'gate_off' };
  }

  const candidates = await dbi('data_hygiene_proposals')
    .where({ status: 'pending', source: 'normalization', is_sensitive: false, tier: 'high' })
    .where('confidence', '>=', MIN_CONFIDENCE)
    .orderBy('created_at', 'asc')
    .limit(BATCH_CAP);

  const results = { applied: 0, stale: 0, skipped: 0, errors: 0, byRule: {} };

  for (const candidate of candidates) {
    const { eligible } = isAutoApplyEligible(candidate);
    if (!eligible) {
      results.skipped += 1;
      continue;
    }
    try {
      await dbi.transaction(async (trx) => {
        const proposal = await trx('data_hygiene_proposals')
          .where({ id: candidate.id })
          .forUpdate()
          .first();
        // Re-check under lock — a human may have reviewed it since the scan.
        const recheck = isAutoApplyEligible(proposal);
        if (!recheck.eligible) {
          results.skipped += 1;
          return;
        }
        const { outcome } = await applyNormalizationProposal({
          trx,
          proposal,
          reviewedVia: 'auto',
        });
        if (outcome === 'applied') {
          results.applied += 1;
          results.byRule[proposal.rule_id] = (results.byRule[proposal.rule_id] || 0) + 1;
        } else if (outcome === 'skipped') {
          results.skipped += 1;
        } else {
          results.stale += 1;
        }
      });
    } catch (err) {
      results.errors += 1;
      logger.warn(`[data-hygiene] auto-apply failed for proposal ${candidate.id} (left pending): ${err.message}`);
    }
  }

  // Admin-alerts-brevity scope (owner ruling 2026-09-28, decisions 2 + 5):
  // this only ever reports good news (fixes already applied) plus a
  // standing pending count — neither belongs in the bell. A standing
  // backlog is a count on the Data Hygiene page itself, not a daily alert,
  // and a good-news/FYI report never rings. No notification of any kind
  // fires here any more; the summary below is the whole audit trail — the
  // per-proposal apply is already durably logged via auditHygieneProposalApply.
  logger.info(`[data-hygiene] auto-apply sweep: applied=${results.applied} stale=${results.stale} skipped=${results.skipped} errors=${results.errors}`);
  return results;
}

module.exports = {
  runAutoApplySweep,
  applyNormalizationProposal,
  isAutoApplyEligible,
  NORMALIZATION_TABLES,
  NORMALIZATION_FIELDS,
  _test: { valuesEqual, parseEvidence, MIN_CONFIDENCE, BATCH_CAP },
};
