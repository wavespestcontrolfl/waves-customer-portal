/**
 * Office follow-up alerts for Quote QR walk-up tech intakes (GATE_WALKUP_TECH_ESTIMATE):
 *  - Existing customer or open lead matched at intake (office decides Sold by credit)
 *  - Walk-up estimate send failed or fell back to email after STOP/opt-out
 *  - Walk-up intake saved with no estimate sent after 2 hours (scheduled sweep, deduped per intake)
 */
const db = require('../models/db');
const logger = require('./logger');
const { walkupTechEstimateLive } = require('../config/feature-gates');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction, tidyName } = require('./admin-alert-names');

const UNSENT_ALERT_AFTER_MS = 2 * 60 * 60 * 1000;
const UNSENT_SWEEP_LOOKBACK_MS = 48 * 60 * 60 * 1000;

function prospectName(intake) {
  return `${tidyName(intake?.submitted_first_name) || ''} ${tidyName(intake?.submitted_last_name) || ''}`.trim() || 'walk-up prospect';
}

function techFirst(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'Tech';
}

function intakeRecordLink(intake) {
  if (intake?.estimate_id) return `/admin/estimates?estimateId=${encodeURIComponent(intake.estimate_id)}`;
  if (intake?.lead_id) return `/admin/leads?lead=${encodeURIComponent(intake.lead_id)}`;
  return `/admin/customers?customerId=${encodeURIComponent(intake.customer_id)}`;
}

async function ringExistingMatchAlert({ intake, technicianName, hasExistingCustomer, hasOpenLead, hasUnknownAddressMatch = false, hasAdLead = false, textedLink = null, dedupe = {} }) {
  try {
    const who = prospectName(intake);
    const [, match] = [
      [textedLink?.onlyLate, ''],
      [hasUnknownAddressMatch, ' with an unconfirmed address match'],
      [hasExistingCustomer, ' matching an existing customer'],
      [hasOpenLead, ' matching an open lead'],
      [hasAdLead, ' matching an ad lead'],
      [true, ' matching an existing record'],
    ].find(([applies]) => applies);
    const did = textedLink ? `texted a quote link${textedLink.late ? ' over 14 days ago' : ''}` : 'logged a walk-up';
    await raiseAdminAlert('lead', {
      area: 'Leads',
      action: fitAction('Leads', who, [
        (n) => `review walk-up credit for ${n}`,
        (n) => `check walk-up match ${n}`,
      ]),
      why: `${techFirst(technicianName)} ${did}${match}; Sold by stayed blank.`,
      severity: 'needs-you',
      link: intakeRecordLink(intake),
      subject: intake.lead_id
        ? { type: 'lead', id: String(intake.lead_id) }
        : { type: 'customer', id: String(intake.customer_id) },
      doneWhen: 'walkup_credit_reviewed',
      who: 'person',
    }, {
      dedupeKey: `walkup-intake-match:${intake.id}`,
      ...dedupe,
      bell: true,
      metadata: {
        intakeId: intake.id,
        customerId: intake.customer_id,
        leadId: intake.lead_id || null,
        technicianId: intake.technician_id,
      },
    });
  } catch (err) {
    logger.warn(`[tech-walkup] existing-match alert failed for intake ${intake?.id}: ${err.code || err.name || 'error'}`);
  }
}

async function ringSendFailedAlert({ intake, estimate, technicianName, reason, fallbackEmailed = false }) {
  try {
    const who = prospectName(intake);
    const estId = estimate?.id || null;
    const shortReason = String(reason || 'send failed').slice(0, 40);
    const why = fallbackEmailed
      ? `${techFirst(technicianName)}'s walk-up text hit STOP so Waves emailed instead; confirm delivery.`
      : `${techFirst(technicianName)}'s walk-up estimate did not deliver (${shortReason}).`;
    const link = estId ? `/admin/estimates?estimateId=${encodeURIComponent(estId)}` : intakeRecordLink(intake);
    const subject = estId
      ? { type: 'estimate', id: String(estId) }
      : { type: 'customer', id: String(intake.customer_id) };
    await raiseAdminAlert('estimate', {
      area: 'Estimates',
      action: fitAction('Estimates', who, [
        (n) => `follow up on walk-up quote for ${n}`,
        (n) => `send walk-up quote to ${n}`,
      ]),
      why,
      severity: 'needs-you',
      link,
      subject,
      doneWhen: 'walkup_send_resolved',
      who: 'person',
    }, {
      bell: true,
      dedupeKey: `walkup-intake-send-fail:${intake.id}:${estId || 'none'}`,
      metadata: { intakeId: intake.id, estimateId: estId, customerId: intake.customer_id, fallbackEmailed },
    });
  } catch (err) {
    logger.warn(`[tech-walkup] send-failed alert failed for intake ${intake?.id}: ${err.code || err.name || 'error'}`);
  }
}

async function ringUnsentIntakeAlert({ intake, technicianName }) {
  const who = prospectName(intake);
  const receipt = await raiseAdminAlert('lead', {
    area: 'Leads',
    action: fitAction('Leads', who, [
      (n) => `send walk-up quote to ${n}`,
      (n) => `follow up walk-up ${n}`,
    ]),
    why: `${techFirst(technicianName)} logged this walk-up over 2 hours ago and no estimate has been sent yet.`,
    severity: 'needs-you',
    link: intakeRecordLink(intake),
    subject: intake.lead_id
      ? { type: 'lead', id: String(intake.lead_id) }
      : { type: 'customer', id: String(intake.customer_id) },
    doneWhen: 'walkup_estimate_sent',
    who: 'person',
  }, {
    bell: true,
    dedupeKey: `walkup-intake-unsent:${intake.id}`,
    metadata: {
      intakeId: intake.id,
      customerId: intake.customer_id,
      leadId: intake.lead_id || null,
      estimateId: intake.estimate_id || null,
      technicianId: intake.technician_id,
    },
  });
  if (!receipt || (!receipt.id && !receipt.deduped && !receipt.suppressed)) {
    throw new Error('Admin alert returned no delivery receipt');
  }
  return receipt;
}

const DELIVERED_ESTIMATE_STATUSES = new Set(['sent', 'viewed', 'accepted', 'declined']);

function isEstimateAlreadyDelivered(est) {
  if (!est) return false;
  if (est.sent_at != null || est.estimate_sent_at != null) return true;
  const status = String(est.status ?? est.estimate_status ?? '').toLowerCase();
  return DELIVERED_ESTIMATE_STATUSES.has(status);
}

async function claimIntakeForUnsentAlert(database, rowId, at) {
  return database.transaction(async (trx) => {
    const locked = await trx('tech_walkup_intakes')
      .where({ id: rowId })
      .whereNull('first_sent_at')
      .whereNull('revoked_at')
      .whereNull('unsent_alert_sent_at')
      .forUpdate()
      .first();
    if (!locked) return false;
    if (locked.estimate_id) {
      const est = await trx('estimates')
        .where({ id: locked.estimate_id })
        .first('id', 'sent_at', 'status');
      if (isEstimateAlreadyDelivered(est)) {
        await trx('tech_walkup_intakes')
          .where({ id: locked.id })
          .update({ first_sent_at: est.sent_at || at, updated_at: at });
        return false;
      }
    }
    const updated = await trx('tech_walkup_intakes')
      .where({ id: locked.id })
      .whereNull('first_sent_at')
      .whereNull('revoked_at')
      .whereNull('unsent_alert_sent_at')
      .update({ unsent_alert_sent_at: at, updated_at: at })
      .returning('id');
    return updated.length > 0;
  });
}

async function sweepUnsentWalkupIntakes({ database = db, now = () => new Date() } = {}) {
  if (!walkupTechEstimateLive()) return { checked: 0, alerted: 0 };
  const at = now();
  const cutoff = new Date(at.getTime() - UNSENT_ALERT_AFTER_MS);
  const floor = new Date(at.getTime() - UNSENT_SWEEP_LOOKBACK_MS);
  const rows = await database('tech_walkup_intakes as twi')
    .leftJoin('technicians as tech', 'tech.id', 'twi.technician_id')
    .leftJoin('estimates as est', 'est.id', 'twi.estimate_id')
    .whereNull('twi.first_sent_at')
    .whereNull('twi.revoked_at')
    .whereNull('twi.unsent_alert_sent_at')
    .whereNull('est.sent_at')
    .where((q) => {
      q.whereNull('est.status').orWhereNotIn('est.status', Array.from(DELIVERED_ESTIMATE_STATUSES));
    })
    .where('twi.created_at', '<=', cutoff)
    .where('twi.created_at', '>=', floor)
    .orderBy('twi.created_at', 'asc')
    .limit(50)
    .select('twi.*', 'tech.name as technician_name', 'est.sent_at as estimate_sent_at', 'est.status as estimate_status');

  let alerted = 0;
  for (const row of rows) {
    const claimed = await claimIntakeForUnsentAlert(database, row.id, at);
    if (!claimed) continue;
    try {
      await ringUnsentIntakeAlert({ intake: row, technicianName: row.technician_name });
      alerted += 1;
    } catch (err) {
      // Release claim on failure so next 15m tick retries.
      await database('tech_walkup_intakes')
        .where({ id: row.id, unsent_alert_sent_at: at })
        .update({ unsent_alert_sent_at: null, updated_at: new Date() })
        .catch(() => {});
      logger.warn(`[tech-walkup] unsent alert failed for intake ${row.id}: ${err.code || err.name || 'error'}`);
    }
  }
  return { checked: rows.length, alerted };
}

async function runScheduledWalkupSweep(runExclusive) {
  try {
    await runExclusive('walkup-unsent-intake-sweep', () => sweepUnsentWalkupIntakes());
  } catch (err) {
    logger.error(`[cron] walkup unsent intake sweep failed: ${err.message}`);
  }
}

module.exports = {
  UNSENT_ALERT_AFTER_MS,
  ringExistingMatchAlert,
  ringSendFailedAlert,
  ringUnsentIntakeAlert,
  claimIntakeForUnsentAlert,
  sweepUnsentWalkupIntakes,
  runScheduledWalkupSweep,
};
