const { resolvePropertyPreferencesTarget, applyPropertyPreferenceValue, revertPropertyPreferenceCompanions, valuesEqual } = require('../services/data-hygiene/property-preferences');
const { stalePendingExtractionProposals } = require('../services/data-hygiene/proposal-store');
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { isEnabled } = require('../config/feature-gates');
const { runScan } = require('../services/data-hygiene');
const {
  auditHygieneProposalApply,
  auditHygieneProposalReject,
  auditHygieneProposalRevert,
} = require('../services/audit-log');
const {
  hashSensitiveValue,
  redactSensitiveValue,
  vaultAttachAuditLog,
  vaultReadSensitive,
} = require('../services/data-hygiene/sensitive-vault');
const {
  applyNormalizationProposal,
  NORMALIZATION_TABLES,
  NORMALIZATION_FIELDS,
} = require('../services/data-hygiene/auto-apply');

const integrityPhase3 = () => require('../services/data-hygiene/integrity-phase3');

// 2026-08-25 role lockdown: hygiene scans and proposal approve/reject
// mutate customer data and back an owner-only surface — admin role only.
router.use(adminAuthenticate, requireAdmin);

const ALLOWED_STATUSES = new Set(['pending', 'auto_applied', 'approved', 'rejected', 'superseded', 'stale', 'reverted', 'all']);
const ALLOWED_PHASES = new Set(['normalization', 'extraction', 'integrity_phase3']);
const PROPERTY_PREF_APPLY_FIELDS = new Set([
  'contact_preference',
  'neighborhood_gate_code',
  'property_gate_code',
  'garage_code',
  'lockbox_code',
  'parking_notes',
  'access_notes',
  'pet_details',
  // Free-form fields the SMS profile lane proposes for review.
  'special_instructions',
  'irrigation_controller_location',
  'irrigation_schedule_notes',
  'irrigation_issues',
]);

router.get('/proposals', async (req, res, next) => {
  try {
    const status = ALLOWED_STATUSES.has(String(req.query.status || 'pending'))
      ? String(req.query.status || 'pending')
      : 'pending';
    const limit = normalizeLimit(req.query.limit, 100);

    const query = db('data_hygiene_proposals as p')
      .leftJoin('customers as c', 'p.scope_id', 'c.id')
      .select(
        'p.id',
        'p.rule_id',
        'p.rule_version',
        'p.resource_type',
        'p.resource_id',
        'p.scope_type',
        'p.scope_id',
        'p.field',
        'p.current_value',
        'p.proposed_value',
        'p.source',
        'p.confidence',
        'p.tier',
        'p.evidence',
        'p.is_sensitive',
        'p.status',
        'p.reject_reason',
        'p.created_at',
        'p.updated_at',
        'c.first_name',
        'c.last_name',
        'c.phone',
        'c.email'
      )
      .orderBy('p.created_at', 'desc')
      .limit(limit);

    if (status !== 'all') query.where('p.status', status);

    const rows = await query;
    res.json({
      proposals: rows.map(formatProposal),
      status,
      limit,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/metrics', async (req, res, next) => {
  try {
    const days = normalizeDays(req.query.days, 30);
    const rows = await db('data_hygiene_proposals')
      .where('created_at', '>=', db.raw(`now() - (? * interval '1 day')`, [days]))
      .select(
        'id',
        'field',
        'rule_id',
        'source',
        'status',
        'reject_reason',
        'confidence',
        'evidence',
        'created_at',
        'updated_at'
      )
      .orderBy('created_at', 'desc')
      .limit(1000);

    res.json(buildMetrics(rows, { days }));
  } catch (err) {
    next(err);
  }
});

router.post('/scan', async (req, res, next) => {
  try {
    if (!isEnabled('dataHygieneScanner')) {
      return res.status(403).json({ error: 'Data Hygiene scanner is disabled' });
    }

    const mode = req.body?.mode === 'dry_run' ? 'dry_run' : 'manual';
    const phases = normalizePhases(req.body?.phases);
    if (phases.includes('extraction') && !isEnabled('dataHygieneExtraction')) {
      return res.status(403).json({ error: 'Data Hygiene extraction is disabled' });
    }
    if (phases.includes('integrity_phase3') && !integrityPhase3().live()) {
      return res.status(409).json({ error: 'Integrity Phase 3 proposals are disabled' });
    }

    const result = await runScan({
      mode,
      phases,
      triggeredBy: req.technicianId,
    });

    res.status(result.lock_busy ? 409 : 200).json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/proposals/:id/reject', async (req, res, next) => {
  try {
    const reason = normalizeRejectReason(req.body?.reason);
    const [updated] = await db('data_hygiene_proposals')
      .where({ id: req.params.id, status: 'pending' })
      .update({
        status: 'rejected',
        reject_reason: reason,
        reviewer_id: req.technicianId,
        reviewed_via: 'ui',
        reviewed_at: db.fn.now(),
        updated_at: db.fn.now(),
      })
      .returning('*');

    if (!updated) return res.status(404).json({ error: 'Pending proposal not found' });

    await auditHygieneProposalReject({
      proposal_id: updated.id,
      rule_id: updated.rule_id,
      rule_version: updated.rule_version,
      source: updated.source,
      field: updated.field,
      resource_type: updated.resource_type,
      resource_id: updated.resource_id,
      scope_type: updated.scope_type,
      scope_id: updated.scope_id,
      reject_reason: reason,
      reviewer_id: req.technicianId,
      reviewed_via: 'ui',
      is_sensitive: updated.is_sensitive,
      evidence_summary: summarizeEvidence(parseJsonMaybe(updated.evidence)),
    });

    res.json({ proposal: formatProposal(updated) });
  } catch (err) {
    next(err);
  }
});

router.post('/proposals/:id/reveal', requireAdmin, async (req, res, next) => {
  try {
    if (!isEnabled('dataHygieneSensitiveReveal')) {
      return res.status(403).json({ error: 'Sensitive reveal is disabled' });
    }

    const proposal = await db('data_hygiene_proposals')
      .where({ id: req.params.id })
      .first();
    if (!proposal) return res.status(404).json({ error: 'Proposal not found' });
    if (!proposal.is_sensitive) return res.status(422).json({ error: 'Proposal is not sensitive' });

    const vault = await db('data_hygiene_sensitive_vault')
      .where({ proposal_id: proposal.id, field: proposal.field })
      .first();
    if (!vault) return res.status(422).json({ error: 'Sensitive vault row missing for proposal' });

    const raw = await vaultReadSensitive({
      vault_id: vault.id,
      actor_id: req.technicianId,
      reason: 'data_hygiene_reveal',
    });
    if (!raw) return res.status(404).json({ error: 'Sensitive value not found' });

    res.json({
      proposalId: proposal.id,
      field: proposal.field,
      currentValue: raw.before_raw === undefined ? null : raw.before_raw,
      proposedValue: raw.after_raw === undefined ? null : raw.after_raw,
      readAuditLogId: raw.read_audit_log_id,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/proposals/:id/approve', async (req, res, next) => {
  try {
    const result = await db.transaction(async (trx) => {
      // Preference writers (portal saves, merges, SMS capture) serialize on
      // the customer advisory lock before any row lock. Resolve the scope
      // first, take that lock, then revalidate the proposal under its own.
      const scope = await trx('data_hygiene_proposals')
        .where({ id: req.params.id })
        .first('resource_type', 'scope_id');
      if (scope?.resource_type === 'property_preferences') {
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['property-preferences', String(scope.scope_id)],
        );
      }
      const proposal = await trx('data_hygiene_proposals')
        .where({ id: req.params.id })
        .forUpdate()
        .first();

      if (!proposal || proposal.status !== 'pending') {
        const err = new Error('Pending proposal not found');
        err.status = 404;
        throw err;
      }
      if (proposal.resource_type === 'property_preferences' && String(proposal.scope_id) !== String(scope.scope_id)) {
        const err = new Error('Proposal scope changed; retry');
        err.status = 409;
        throw err;
      }
      if (canApplyNormalization(proposal)) {
        // Stale outcome must COMMIT (the proposal is re-marked inside the
        // applier) — signal it via the return value, never a throw.
        const { outcome } = await applyNormalizationProposal({
          trx,
          proposal,
          reviewedVia: 'ui',
          reviewerId: req.technicianId,
        });
        const refreshed = await trx('data_hygiene_proposals').where({ id: proposal.id }).first();
        return { __outcome: outcome, proposal: refreshed };
      }
      if (integrityPhase3().canApplyIntegrityPhase3(proposal)) {
        const applied = await integrityPhase3().applyIntegrityPriceFixProposal({
          trx,
          proposal,
          reviewerId: req.technicianId,
        });
        return {
          __outcome: applied.outcome,
          proposal: applied.proposal,
        };
      }
      if (!canApplyProposal(proposal)) {
        const err = new Error('This proposal type is not allowlisted for apply yet');
        err.status = 422;
        throw err;
      }

      const vault = await trx('data_hygiene_sensitive_vault')
        .where({ proposal_id: proposal.id, field: proposal.field })
        .first();
      if (!vault) {
        const err = new Error('Sensitive vault row missing for proposal');
        err.status = 422;
        throw err;
      }

      const raw = await vaultReadSensitive({
        trx,
        vault_id: vault.id,
        actor_id: req.technicianId,
        reason: 'data_hygiene_apply',
      });
      const currentRaw = raw?.before_raw === undefined ? null : raw.before_raw;
      const proposedRaw = raw?.after_raw === undefined ? null : raw.after_raw;
      const target = await resolvePropertyPreferencesTarget({
        trx,
        proposal,
        currentRaw,
      });

      const { companions } = await applyPropertyPreferenceValue({
        trx,
        proposal,
        target,
        proposedRaw,
      });
      const companionsBefore = Object.keys(companions).length ? companions : null;

      const auditId = await auditHygieneProposalApply({
        trx,
        proposal_id: proposal.id,
        rule_id: proposal.rule_id,
        rule_version: proposal.rule_version,
        source: proposal.source,
        field: proposal.field,
        resource_type: proposal.resource_type,
        resource_id: target.id,
        scope_type: proposal.scope_type,
        scope_id: proposal.scope_id,
        before_redacted: redactSensitiveValue(currentRaw, proposal.field),
        after_redacted: redactSensitiveValue(proposedRaw, proposal.field),
        before_hash: hashSensitiveValue(currentRaw),
        after_hash: hashSensitiveValue(proposedRaw),
        vault_id: vault.id,
        reviewer_id: req.technicianId,
        reviewed_via: 'ui',
        is_sensitive: true,
        companions_before: companionsBefore,
      });

      await vaultAttachAuditLog({ trx, vault_id: vault.id, audit_log_id: auditId });

      const [updatedProposal] = await trx('data_hygiene_proposals')
        .where({ id: proposal.id })
        .update({
          status: 'approved',
          reviewer_id: req.technicianId,
          reviewed_via: 'ui',
          reviewed_at: db.fn.now(),
          applied_at: db.fn.now(),
          resource_id: target.id,
          updated_at: db.fn.now(),
          // Revert reads the companion's before value from here.
          ...(companionsBefore ? { evidence: JSON.stringify({ ...(proposal.evidence || {}), companions_before: companionsBefore }) } : {}),
        })
        .returning('*');
      // A sibling proposal for the same field (the extraction phase and the
      // SMS lane can each propose one message) would now fail its
      // before-value check; retire it instead of leaving it pending.
      await stalePendingExtractionProposals({ trx, scope_id: proposal.scope_id, field: proposal.field });

      return updatedProposal;
    });

    if (result && result.__outcome) {
      if (result.__outcome === 'stale') {
        return res.status(409).json({
          error: 'Live value changed since this proposal was created; marked stale.',
          proposal: formatProposal(result.proposal),
        });
      }
      if (result.__outcome === 'skipped') {
        return res.status(409).json({
          error: 'Visit is currently busy with billing; retry approval in a moment.',
          proposal: formatProposal(result.proposal),
        });
      }
      return res.json({ proposal: formatProposal(result.proposal) });
    }
    res.json({ proposal: formatProposal(result) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.post('/proposals/:id/revert', requireAdmin, async (req, res, next) => {
  try {
    const result = await db.transaction(async (trx) => {
      const proposal = await trx('data_hygiene_proposals')
        .where({ id: req.params.id })
        .forUpdate()
        .first();

      if (!proposal || !['approved', 'auto_applied'].includes(proposal.status)) {
        const err = new Error('Applied proposal not found');
        err.status = 404;
        throw err;
      }
      if (canApplyNormalization(proposal)) {
        return revertNormalizationProposal({ trx, proposal, revertedBy: req.technicianId });
      }
      if (integrityPhase3().canApplyIntegrityPhase3(proposal)) {
        if (!integrityPhase3().live()) {
          const err = new Error('Integrity Phase 3 proposals are turned off');
          err.status = 409;
          throw err;
        }
        return revertNormalizationProposal({ trx, proposal, revertedBy: req.technicianId });
      }
      if (!canApplyProposal(proposal)) {
        const err = new Error('This proposal type is not allowlisted for revert yet');
        err.status = 422;
        throw err;
      }
      if (!proposal.resource_id) {
        const err = new Error('Approved proposal is missing its applied resource id');
        err.status = 422;
        throw err;
      }

      const vault = await trx('data_hygiene_sensitive_vault')
        .where({ proposal_id: proposal.id, field: proposal.field })
        .first();
      if (!vault) {
        const err = new Error('Sensitive vault row missing for proposal');
        err.status = 422;
        throw err;
      }

      const raw = await vaultReadSensitive({
        trx,
        vault_id: vault.id,
        actor_id: req.technicianId,
        reason: 'data_hygiene_revert',
      });
      const beforeRaw = raw?.before_raw === undefined ? null : raw.before_raw;
      const afterRaw = raw?.after_raw === undefined ? null : raw.after_raw;

      const target = await trx('property_preferences')
        .where({ id: proposal.resource_id, customer_id: proposal.scope_id })
        .forUpdate()
        .first();
      if (!target) {
        const err = new Error('Applied property preferences row not found');
        err.status = 404;
        throw err;
      }
      const actual = target[proposal.field] === undefined ? null : target[proposal.field];
      if (!valuesEqual(actual, afterRaw)) {
        const err = new Error('Cannot revert; current field value changed after approval');
        err.status = 409;
        throw err;
      }

      await trx('property_preferences')
        .where({ id: target.id, customer_id: proposal.scope_id })
        .update({
          [proposal.field]: beforeRaw,
          updated_at: db.fn.now(),
        });
      const { reverted: companionsReverted } = await revertPropertyPreferenceCompanions({
        trx, proposal, target, companions: proposal.evidence?.companions_before || {},
      });

      const auditId = await auditHygieneProposalRevert({
        trx,
        proposal_id: proposal.id,
        rule_id: proposal.rule_id,
        rule_version: proposal.rule_version,
        source: proposal.source,
        field: proposal.field,
        resource_type: proposal.resource_type,
        resource_id: target.id,
        scope_type: proposal.scope_type,
        scope_id: proposal.scope_id,
        before_redacted: redactSensitiveValue(afterRaw, proposal.field),
        after_redacted: redactSensitiveValue(beforeRaw, proposal.field),
        before_hash: hashSensitiveValue(afterRaw),
        after_hash: hashSensitiveValue(beforeRaw),
        vault_id: vault.id,
        original_audit_id: vault.audit_log_id,
        reverted_by: req.technicianId,
        is_sensitive: true,
        reviewed_via: 'ui',
        companions_reverted: companionsReverted,
      });
      await vaultAttachAuditLog({ trx, vault_id: vault.id, audit_log_id: auditId });

      const [updatedProposal] = await trx('data_hygiene_proposals')
        .where({ id: proposal.id })
        .update({
          status: 'reverted',
          reviewer_id: req.technicianId,
          reviewed_via: 'ui',
          reviewed_at: db.fn.now(),
          updated_at: db.fn.now(),
        })
        .returning('*');

      return updatedProposal;
    });

    res.json({ proposal: formatProposal(result) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

function normalizeLimit(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 250);
}

function normalizeDays(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 180);
}

function normalizePhases(value) {
  const raw = Array.isArray(value) ? value : ['normalization'];
  const phases = raw.map(String).filter((phase) => ALLOWED_PHASES.has(phase));
  return phases.length ? [...new Set(phases)] : ['normalization'];
}

function normalizeRejectReason(value) {
  const allowed = new Set(['wrong_person', 'wrong_property', 'outdated', 'bad_parse', 'noise', 'other']);
  return allowed.has(String(value || '')) ? String(value) : 'other';
}

function canApplyProposal(proposal) {
  return proposal.resource_type === 'property_preferences'
    && proposal.scope_type === 'customer'
    && proposal.is_sensitive === true
    && PROPERTY_PREF_APPLY_FIELDS.has(proposal.field);
}

// Shape check only (status is the caller's concern): non-sensitive
// normalization proposal on an allowlisted table+field.
function canApplyNormalization(proposal) {
  return proposal.source === 'normalization'
    && proposal.is_sensitive !== true
    && Boolean(NORMALIZATION_TABLES[proposal.resource_type])
    && NORMALIZATION_FIELDS[proposal.resource_type].has(proposal.field);
}

const TERMINAL_VISIT_STATUSES = ['cancelled', 'skipped', 'no_show', 'rescheduled', 'completed'];

function visitBusyRetryError() {
  const err = new Error('Visit is currently busy with billing; retry revert in a moment');
  err.status = 409;
  err.code = 'VISIT_BUSY_RETRY';
  return err;
}

async function assertEstimatedPriceRevertUnblocked(trx, proposal) {
  const { tryAcquireScheduledInvoiceMintLock } = require('../services/scheduled-invoice-mint');
  if (!(await tryAcquireScheduledInvoiceMintLock(trx, proposal.resource_id))) {
    throw visitBusyRetryError();
  }
  // Serialize price revert with invoice creation via FOR UPDATE NOWAIT so
  // an in-flight invoice mint cannot race with restoring the price.
  let locked;
  try {
    locked = await trx('scheduled_services')
      .where({ id: proposal.resource_id })
      .forUpdate()
      .noWait()
      .first(
        'id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'service_type', 'service_id',
        'service_key_snapshot', 'is_recurring', 'recurring_pattern', 'recurring_parent_id', 'property_id',
        'is_callback', 'prepaid_method', 'source_estimate_id', 'annual_prepay_term_id', 'prepaid_amount',
        'estimated_price', 'primary_line_price',
        'line_discount_id', 'line_discount_type', 'line_discount_name', 'line_discount_amount', 'line_discount_dollars',
        'discount_id', 'discount_type', 'discount_name', 'discount_amount', 'discount_dollars',
        'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
      );
  } catch (lockErr) {
    if (lockErr && lockErr.code === '55P03') throw visitBusyRetryError();
    throw lockErr;
  }
  if (!locked) {
    const err = new Error('Applied row not found');
    err.status = 404;
    throw err;
  }
  const { visitPriceDecisionRecorded } = require('../services/completion-pricing');
  if (visitPriceDecisionRecorded(locked)) {
    const err = new Error('Cannot revert; visit pricing or discount was modified after apply');
    err.status = 409;
    throw err;
  }
  const { estimateId: linkedEstimateId, locked: parentLocked } = await integrityPhase3().lockLinkedParentEstimateId(trx, locked);
  if (parentLocked) throw visitBusyRetryError();
  const {
    findBillingCoveredVisits,
    findCompletingCardRequestVisitId,
    findEstimateScopedCommitment,
  } = require('./admin-schedule');
  let covered;
  let estCommitment;
  let paidAddon;
  try {
    [covered, estCommitment, paidAddon] = await Promise.all([
      findBillingCoveredVisits(trx, [locked], { liveInvoice: true }),
      findEstimateScopedCommitment(trx, linkedEstimateId),
      trx('scheduled_service_addons')
        .where({ scheduled_service_id: locked.id })
        .whereRaw('(COALESCE(estimated_price, 0) > 0 OR COALESCE(base_price, 0) > 0)')
        .first('id'),
    ]);
  } catch (busyErr) {
    if (busyErr?.code === 'VISIT_BUSY_RETRY') {
      busyErr.status = busyErr.statusCode || 409;
    }
    throw busyErr;
  }
  if (covered.size > 0 || estCommitment || paidAddon) {
    const err = new Error('Cannot revert; visit changed, completed, gained prepayment, priced add-ons, or was invoiced after apply');
    err.status = 409;
    throw err;
  }
  if (await findCompletingCardRequestVisitId(trx, [locked.id])) {
    throw visitBusyRetryError();
  }
}

async function revertScheduledServiceTarget({ trx, proposal }) {
  if (proposal.field === 'estimated_price') {
    await assertEstimatedPriceRevertUnblocked(trx, proposal);
  }

  const query = trx('scheduled_services')
    .where({ id: proposal.resource_id, customer_id: proposal.scope_id })
    .where(proposal.field, proposal.proposed_value)
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_VISIT_STATUSES));

  if (proposal.field === 'estimated_price') {
    query
      .whereNull('annual_prepay_term_id')
      .whereRaw('(prepaid_amount IS NULL OR prepaid_amount <= 0)')
      .whereRaw(
        `NOT EXISTS (
          SELECT 1 FROM invoices inv
          LEFT JOIN service_records sr ON sr.id = inv.service_record_id
           WHERE coalesce(inv.scheduled_service_id, sr.scheduled_service_id) = scheduled_services.id
             AND inv.status <> 'void'
             AND inv.archived_at IS NULL
        )`
      );
  }

  const updated = await query.update({
    [proposal.field]: proposal.current_value,
    updated_at: db.fn.now(),
  });
  if (!updated) {
    const exists = await trx('scheduled_services').where({ id: proposal.resource_id }).first('id');
    const err = new Error(exists
      ? 'Cannot revert; visit changed, completed, gained prepayment, or was invoiced after apply'
      : 'Applied row not found');
    err.status = exists ? 409 : 404;
    throw err;
  }
}

async function revertReminderContactTarget({ trx, proposal, target }) {
  if (target.stopped_at || target.texts_stopped_at) {
    const err = new Error('Cannot revert; reminder contact has opted out since apply');
    err.status = 409;
    throw err;
  }
  const duplicate = await trx('customer_reminder_contacts')
    .where({ customer_id: target.customer_id })
    .whereNot({ id: target.id })
    .where('phone_e164', proposal.current_value)
    .first('id');
  if (duplicate) {
    const err = new Error('Cannot revert; another reminder contact already uses the original phone');
    err.status = 409;
    throw err;
  }
  // Never mutate phone_key so opt-out lookups remain intact.
  await trx('customer_reminder_contacts')
    .where({ id: proposal.resource_id })
    .update({ phone_e164: proposal.current_value });
}

// Revert for a non-sensitive normalization apply: restore current_value,
// guarded on the live value still equaling proposed_value. Runs inside the
// route's transaction; proposal row already locked forUpdate.
async function revertNormalizationTarget({ trx, proposal }) {
  if (proposal.resource_type === 'scheduled_service') {
    await revertScheduledServiceTarget({ trx, proposal });
    return;
  }

  const table = NORMALIZATION_TABLES[proposal.resource_type];
  const target = await trx(table)
    .where({ id: proposal.resource_id })
    .forUpdate()
    .first();
  if (!target) {
    const err = new Error('Applied row not found');
    err.status = 404;
    throw err;
  }
  const actual = target[proposal.field] === undefined ? null : target[proposal.field];
  if (!valuesEqual(actual, proposal.proposed_value)) {
    const err = new Error('Cannot revert; current field value changed after apply');
    err.status = 409;
    throw err;
  }

  if (proposal.resource_type === 'customer_reminder_contact') {
    await revertReminderContactTarget({ trx, proposal, target });
    return;
  }

  await trx(table)
    .where({ id: proposal.resource_id })
    .update({
      [proposal.field]: proposal.current_value,
      updated_at: db.fn.now(),
    });
}

async function revertNormalizationProposal({ trx, proposal, revertedBy }) {
  await revertNormalizationTarget({ trx, proposal });

  await auditHygieneProposalRevert({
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
    before_redacted: proposal.proposed_value,
    after_redacted: proposal.current_value,
    before_hash: null,
    after_hash: null,
    vault_id: null,
    original_audit_id: null,
    reverted_by: revertedBy,
    is_sensitive: false,
    reviewed_via: 'ui',
  });

  const [updatedProposal] = await trx('data_hygiene_proposals')
    .where({ id: proposal.id })
    .update({
      status: 'reverted',
      reviewer_id: revertedBy,
      reviewed_via: 'ui',
      reviewed_at: db.fn.now(),
      updated_at: db.fn.now(),
    })
    .returning('*');
  return updatedProposal;
}

function summarizeEvidence(evidence = {}) {
  return {
    evidence_source_type: evidence.evidence_source_type || null,
    evidence_source_id: evidence.evidence_source_id || null,
    channel: evidence.channel || null,
    matched_label: evidence.matched_label || null,
    source_excerpt: evidence.source_excerpt || null,
  };
}

function buildMetrics(rows, { days }) {
  const metrics = {
    days,
    total: rows.length,
    statusCounts: {},
    byField: {},
    byMatchedLabel: {},
    byExtractorVersion: {},
    byRule: {},
    daily: {},
    topRejected: [],
  };

  for (const row of rows) {
    const evidence = parseJsonMaybe(row.evidence) || {};
    const matchedLabel = evidence.matched_label || 'unknown';
    const extractorVersion = evidence.extractor_version || row.rule_id || 'unknown';
    const day = row.created_at ? new Date(row.created_at).toISOString().slice(0, 10) : 'unknown';

    incrementMetric(metrics.statusCounts, row.status || 'unknown');
    updateMetricGroup(metrics.byField, row.field || 'unknown', row);
    updateMetricGroup(metrics.byMatchedLabel, matchedLabel, row);
    updateMetricGroup(metrics.byExtractorVersion, extractorVersion, row);
    updateMetricGroup(metrics.byRule, row.rule_id || 'unknown', row);
    updateMetricGroup(metrics.daily, day, row);

    if (row.status === 'rejected') {
      metrics.topRejected.push({
        id: row.id,
        field: row.field,
        matchedLabel,
        extractorVersion,
        rejectReason: row.reject_reason || null,
        confidence: row.confidence == null ? null : Number(row.confidence),
        sourceExcerpt: evidence.source_excerpt || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }

  metrics.byField = finalizeMetricGroup(metrics.byField);
  metrics.byMatchedLabel = finalizeMetricGroup(metrics.byMatchedLabel);
  metrics.byExtractorVersion = finalizeMetricGroup(metrics.byExtractorVersion);
  metrics.byRule = finalizeMetricGroup(metrics.byRule);
  metrics.daily = finalizeMetricGroup(metrics.daily).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  metrics.topRejected = metrics.topRejected.slice(0, 12);

  return metrics;
}

function updateMetricGroup(target, key, row) {
  const bucket = target[key] || {
    key,
    total: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
    reverted: 0,
    stale: 0,
    other: 0,
    rejectReasons: {},
  };
  bucket.total += 1;
  if (row.status === 'pending') bucket.pending += 1;
  else if (row.status === 'approved' || row.status === 'auto_applied') bucket.approved += 1;
  else if (row.status === 'rejected') {
    bucket.rejected += 1;
    incrementMetric(bucket.rejectReasons, row.reject_reason || 'unspecified');
  } else if (row.status === 'reverted') bucket.reverted += 1;
  else if (row.status === 'stale') bucket.stale += 1;
  else bucket.other += 1;
  target[key] = bucket;
}

function finalizeMetricGroup(group) {
  return Object.values(group)
    .map((bucket) => ({
      ...bucket,
      approvalRate: bucket.approved + bucket.rejected > 0
        ? bucket.approved / (bucket.approved + bucket.rejected)
        : null,
      rejectionRate: bucket.approved + bucket.rejected > 0
        ? bucket.rejected / (bucket.approved + bucket.rejected)
        : null,
    }))
    .sort((a, b) => b.total - a.total || String(a.key).localeCompare(String(b.key)));
}

function incrementMetric(target, key) {
  target[key] = (target[key] || 0) + 1;
}

function formatProposal(row) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleVersion: row.rule_version,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    field: row.field,
    currentValue: parseJsonMaybe(row.current_value),
    proposedValue: parseJsonMaybe(row.proposed_value),
    source: row.source,
    confidence: row.confidence == null ? null : Number(row.confidence),
    tier: row.tier,
    evidence: parseJsonMaybe(row.evidence) || {},
    isSensitive: !!row.is_sensitive,
    status: row.status,
    rejectReason: row.reject_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    customer: row.scope_type === 'customer'
      ? {
          id: row.scope_id,
          name: name || null,
          phone: row.phone || null,
          email: row.email || null,
        }
      : null,
  };
}

function parseJsonMaybe(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

module.exports = router;
module.exports._test = { revertScheduledServiceTarget };
