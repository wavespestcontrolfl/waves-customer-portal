'use strict';

// Single declarative ownership and SLA policy for the unified `needs-me` queue
// (owner 2026-11-28 "ok go", Track 1: AI default owner + deadlines for every
// waiting job, keeping a short explicit hold list for a person).
//
// `who` stays within admin-alert-compose's canonical WHO vocabulary:
//   - 'either' : AI-owned default (AI drafts/acts; person only intervenes if
//                the wave's send switch is off or an exception triggers)
//   - 'claude' : Claude/Neon engineering runner handles end-to-end
//   - 'person' : Short human hold list (law, commercial bids, legal/injury,
//                refunds/disputes, collections/service stop, weekly email proof)
//
// Pure policy + optional lazy read of feature-gates for `defaultAction`.
// Never contacts a customer or writes to the database.

const MAX_SLA_HOURS = 8760; // 1 year cap prevents Date overflow on corrupt metadata

const PERSON_HOLD_REASONS = Object.freeze([
  'termite_wdo_signoff',
  'commercial_bid_proposal',
  'legal_or_injury',
  'refund_or_billing_dispute',
  'money_outside_rules',
  'weekly_email_proof',
  'collections_service_stop',
]);

// Explicit policy for every standing check emitted by dashboard-alerts.js.
// Unknown standing checks fall back to DEFAULT_STANDING_POLICY (AI-owned with
// a 24-hour SLA) so new checks never silently default to waiting on a person.
const STANDING_OWNERSHIP = Object.freeze({
  // Short hold list — stays with a person (stopping service / collections).
  ar_overdue_60: {
    who: 'person',
    slaHours: 72,
    defaultAction: 'hold_for_person',
    holdReason: 'collections_service_stop',
  },
  // Engineering / pricing invariant check — Claude runner owns it.
  admin_lawn_pricing_invariant_sweep: {
    who: 'claude',
    slaHours: 24,
    defaultAction: 'claude_runner',
    holdReason: null,
  },
  // Wave 1: Warm buyers (leads, quotes, callbacks, escalations).
  leads_awaiting_contact: {
    who: 'either',
    slaHours: 1,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  estimate_drafts_unsent: {
    who: 'either',
    slaHours: 4,
    eligibilityCheck: 'leadEstimateAutoSend',
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  estimates_expiring: {
    who: 'either',
    slaHours: 4,
    eligibilityCheck: 'estimateEngagementFollowup',
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  calls_unmapped_today: {
    who: 'either',
    slaHours: 24,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  ai_escalations_pending: {
    who: 'either',
    slaHours: 4,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  service_requests_new: {
    who: 'either',
    slaHours: 4,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  // Wave 2: Money already earned (draft invoices, failed cards, expiring cards).
  stale_draft_invoices: {
    who: 'either',
    slaHours: 72,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  payments_failed_today: {
    who: 'either',
    slaHours: 24,
    eligibilityCheck: 'dunningCustomerSchedule',
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  cards_expiring_7d: {
    who: 'either',
    slaHours: 72,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  // Field closeout & schedule integrity.
  closeout_gaps_today: {
    who: 'either',
    slaHours: 24,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  closeout_sweep_incomplete: {
    who: 'either',
    slaHours: 24,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  // Inventory & weekly buy.
  inventory_unit_review: {
    who: 'either',
    slaHours: 72,
    eligibilityCheck: 'inventoryUnitAutofix',
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  admin_waveguard_inventory_forecast: {
    who: 'either',
    slaHours: 72,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  // Wave 3: Retention, route fill, attribution & customer hygiene.
  churn_at_risk: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  at_risk_mrr: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  autopay_coverage_low: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  leads_unattributed_7d: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  builder_warranty_expiring: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  customer_duplicates_review: {
    who: 'either',
    slaHours: 168,
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
});

const DEFAULT_STANDING_POLICY = Object.freeze({
  who: 'either',
  slaHours: 24,
  defaultAction: 'escalate_to_person',
  holdReason: null,
});

const SLA_HOURS_BY_AREA = Object.freeze({
  Leads: 1,
  Comms: 4,
  Estimates: 4,
  Schedule: 24,
  Billing: 24,
  Customers: 24,
  Inventory: 72,
  Content: 72,
  System: 24,
});

// Verify every prerequisite a background worker requires before claiming a
// standing queue runs automatically (`auto_execute`). Fail closed on missing
// prerequisites or narrow allowlist rollouts so uncovered items stay visible.
function workerAutoEligible(checkName) {
  if (!checkName) return false;
  try {
    const fg = require('./feature-gates');
    const isOn = (name) => typeof fg.isEnabled === 'function' && fg.isEnabled(name) === true;
    if (checkName === 'leadEstimateAutoSend') {
      if (!isOn('leadEstimateAutomation') || !isOn('leadEstimateAutoSend')) return false;
      const { leadEstimateAutoSendConfigFromEnv } = require('../services/lead-estimate-auto-send');
      return leadEstimateAutoSendConfigFromEnv(process.env).createdAfter !== null;
    }
    if (checkName === 'dunningCustomerSchedule') {
      if (!isOn('dunningCustomerSchedule') || !isOn('dunningLadder90')) return false;
      const status = typeof fg.dunningCustomerScheduleAllowlistStatus === 'function'
        ? fg.dunningCustomerScheduleAllowlistStatus()
        : { configured: true };
      return !status.configured;
    }
    return isOn(checkName);
  } catch {
    return false;
  }
}

function computeDeadlineFromAnchor(anchorAt, slaHours, now = new Date()) {
  if (!anchorAt) return { dueAt: null, overdue: false };
  const anchorMs = new Date(anchorAt).getTime();
  if (!Number.isFinite(anchorMs)) return { dueAt: null, overdue: false };
  const dueMs = anchorMs + slaHours * 3600 * 1000;
  if (!Number.isFinite(dueMs)) return { dueAt: null, overdue: false };
  try {
    const dueAt = new Date(dueMs).toISOString();
    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    return { dueAt, overdue: Number.isFinite(nowMs) && nowMs > dueMs };
  } catch {
    return { dueAt: null, overdue: false };
  }
}

function resolveStandingOwnership(alertId, { oldestCreatedAt = null, now = new Date() } = {}) {
  const entry = STANDING_OWNERSHIP[String(alertId || '')] || DEFAULT_STANDING_POLICY;
  const autoReady = entry.who === 'either' && entry.eligibilityCheck && workerAutoEligible(entry.eligibilityCheck);
  const { dueAt, overdue } = computeDeadlineFromAnchor(oldestCreatedAt, entry.slaHours, now);
  return {
    who: entry.who,
    slaHours: entry.slaHours,
    dueAt,
    overdue,
    defaultAction: autoReady ? 'auto_execute' : entry.defaultAction,
    holdReason: entry.holdReason || null,
  };
}

function holdReasonForAlert(category, meta = {}) {
  const cat = String(category || '').toLowerCase();
  const trigger = String(meta.triggerKey || '').toLowerCase();
  if (cat === 'dispute' || /dispute|refund/.test(trigger)) return 'refund_or_billing_dispute';
  if (/wdo|termite/.test(cat) || /wdo|termite/.test(trigger)) return 'termite_wdo_signoff';
  if (/commercial|bid/.test(cat) || /commercial|bid/.test(trigger)) return 'commercial_bid_proposal';
  if (/legal|injury/.test(cat) || /legal|injury/.test(trigger)) return 'legal_or_injury';
  if (cat === 'newsletter' || /newsletter|pest_insider/.test(trigger)) return 'weekly_email_proof';
  return null;
}

function resolveAlertDeadline({ area, category, who, createdAt, metadata = {}, now = new Date() } = {}) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const holdReason = holdReasonForAlert(category, meta);
  // Human holds take strict precedence over stamped/inferred `who` so held
  // categories (disputes, WDO, commercial, legal, weekly email) stay in the
  // person filter and never claim claude_runner or escalate_to_person.
  const effectiveWho = holdReason ? 'person' : who;
  const fallbackSla = effectiveWho === 'claude' ? 24 : (SLA_HOURS_BY_AREA[area] ?? 24);
  const rawSla = Number(meta.slaHours);
  const candidateSla = Number.isFinite(rawSla) && rawSla > 0 && rawSla <= MAX_SLA_HOURS ? rawSla : fallbackSla;
  let deadline = computeDeadlineFromAnchor(createdAt, candidateSla, now);
  let slaHours = candidateSla;
  if (createdAt && deadline.dueAt === null && candidateSla !== fallbackSla) {
    slaHours = fallbackSla;
    deadline = computeDeadlineFromAnchor(createdAt, fallbackSla, now);
  }

  let defaultAction;
  if (holdReason) defaultAction = 'hold_for_person';
  else if (effectiveWho === 'claude') defaultAction = 'claude_runner';
  else if (effectiveWho === 'either') defaultAction = 'escalate_to_person';
  else defaultAction = 'person_review';

  return {
    who: effectiveWho,
    slaHours,
    dueAt: deadline.dueAt,
    overdue: deadline.overdue,
    defaultAction,
    holdReason,
  };
}

module.exports = {
  MAX_SLA_HOURS,
  PERSON_HOLD_REASONS,
  STANDING_OWNERSHIP,
  DEFAULT_STANDING_POLICY,
  SLA_HOURS_BY_AREA,
  resolveStandingOwnership,
  resolveAlertDeadline,
};
