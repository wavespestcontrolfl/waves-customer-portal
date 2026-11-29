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
    autoGate: 'leadEstimateAutoSend',
    defaultAction: 'escalate_to_person',
    holdReason: null,
  },
  estimates_expiring: {
    who: 'either',
    slaHours: 4,
    autoGate: 'estimateEngagementFollowup',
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
    autoGate: 'dunningCustomerSchedule',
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
    autoGate: 'inventoryUnitAutofix',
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

function gateLive(gateName) {
  if (!gateName) return false;
  try {
    const fg = require('./feature-gates');
    return typeof fg.isEnabled === 'function' && fg.isEnabled(gateName) === true;
  } catch {
    return false;
  }
}

function resolveStandingOwnership(alertId) {
  const entry = STANDING_OWNERSHIP[String(alertId || '')] || DEFAULT_STANDING_POLICY;
  const autoReady = entry.who === 'either' && entry.autoGate && gateLive(entry.autoGate);
  return {
    who: entry.who,
    slaHours: entry.slaHours,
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
  const metaSla = Number(meta.slaHours);
  const slaHours = Number.isFinite(metaSla) && metaSla > 0
    ? metaSla
    : (who === 'claude' ? 24 : (SLA_HOURS_BY_AREA[area] ?? 24));

  let dueAt = null;
  let overdue = false;
  if (createdAt) {
    const createdMs = new Date(createdAt).getTime();
    if (Number.isFinite(createdMs)) {
      const dueMs = createdMs + slaHours * 3600 * 1000;
      dueAt = new Date(dueMs).toISOString();
      const nowMs = now instanceof Date ? now.getTime() : Date.now();
      overdue = Number.isFinite(nowMs) && nowMs > dueMs;
    }
  }

  let defaultAction;
  if (who === 'claude') defaultAction = 'claude_runner';
  else if (holdReason) defaultAction = 'hold_for_person';
  else if (who === 'either') defaultAction = 'escalate_to_person';
  else defaultAction = 'person_review';

  return { slaHours, dueAt, overdue, defaultAction, holdReason };
}

module.exports = {
  PERSON_HOLD_REASONS,
  STANDING_OWNERSHIP,
  DEFAULT_STANDING_POLICY,
  SLA_HOURS_BY_AREA,
  resolveStandingOwnership,
  resolveAlertDeadline,
};
