'use strict';

// Morning Bell 1-tap loyalty tier badge sync (Account Integrity Phase 3,
// GATE_INTEGRITY_PROPOSAL_BUTTONS, $0/mo, zero customer texts).
// Updates customers.waveguard_tier ONLY — never touches monthly_rate, visit
// prices, or invoices. Capped at 6 new Morning Bell rows per ET calendar day.

const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { recordAuditEvent } = require('./audit-log');
const { resolveBillingLane } = require('./billing-lane');
const {
  buildNoPlanTierEnrollmentUpdates,
  detectWaveGuardPlanKeys,
  inferTierFromServiceCount,
  isCommercialAccount,
  isCommercialServiceRow,
  isNonBaitRodentServiceRow,
  normalizeTierName,
  serviceRowCountsTowardWaveGuard,
  uniqueServiceFamilies,
} = require('./self-booking-plan-sync');

const BUTTON_KIND = 'integrity_tier_badge';
const DEDUPE_PREFIX = 'integrity-tier-badge:';
const DONE_WHEN = 'tier_badge_synced';
const DAILY_BELL_CAP = 6;
const TERMINAL_STATUSES = ['cancelled', 'completed', 'no_show', 'skipped', 'rescheduled'];
const INACTIVE_STAGES = new Set(['churned', 'past_customer', 'dormant', 'lost', 'cancelled']);

function live() {
  return require('../config/feature-gates').integrityProposalButtonsLive() === true;
}

function parseMeta(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw || '{}') || {};
  } catch {
    return {};
  }
}

function dateYmd(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function isActiveResidentialCustomer(customer) {
  if (!customer || customer.active === false || customer.deleted_at || customer.churned_at) return false;
  if (INACTIVE_STAGES.has(String(customer.pipeline_stage || '').toLowerCase())) return false;
  if (isCommercialAccount(customer)) return false;
  return String(customer.waveguard_tier || '').trim().toLowerCase() !== 'commercial';
}

function collectUpcomingPlanKeys(serviceRows, today) {
  const detectedPlanKeys = [];
  for (const row of Array.isArray(serviceRows) ? serviceRows : []) {
    if (!serviceRowCountsTowardWaveGuard(row)) continue;
    if (isCommercialServiceRow(row) || isNonBaitRodentServiceRow(row)) continue;
    const rowDate = dateYmd(row.scheduled_date);
    if (!rowDate || rowDate < today) continue;
    for (const key of detectWaveGuardPlanKeys(row)) {
      if (!detectedPlanKeys.includes(key)) detectedPlanKeys.push(key);
    }
  }
  return detectedPlanKeys;
}

function tierSyncPreservesBillingLane(customer, targetTier) {
  if (!customer || !targetTier) return false;
  return resolveBillingLane(customer).mode === resolveBillingLane({ ...customer, waveguard_tier: targetTier }).mode;
}

async function loadWaveguardTierDiscounts(conn, { forShare = false } = {}) {
  const query = conn('pricing_config').where({ config_key: 'waveguard_tiers' });
  const row = await (forShare ? query.forShare().first() : query.first());
  const raw = row?.data;
  const rates = raw && typeof raw === 'object' ? raw : parseMeta({ metadata: raw });
  const available = Boolean(row && rates && typeof rates === 'object' && Object.keys(rates).length > 0);
  return { available, rates: rates || {} };
}

function tierDiscountRate(tierName, rates = {}) {
  const norm = normalizeTierName(tierName);
  if (!norm) return 0;
  const rate = rates[norm.toLowerCase()]?.discount;
  return typeof rate === 'number' && rate >= 0 && rate <= 1 ? rate : null;
}

function tierSyncPreservesPricing(customer, targetTier, discountConfig) {
  if (!tierSyncPreservesBillingLane(customer, targetTier)) return false;
  if (!discountConfig?.available) return false;
  const beforeRate = tierDiscountRate(customer.waveguard_tier, discountConfig.rates);
  const afterRate = tierDiscountRate(targetTier, discountConfig.rates);
  return beforeRate !== null && afterRate !== null && Math.abs(beforeRate - afterRate) < 1e-9;
}

function evaluateCustomerTierDrift(customer, serviceRows = [], today = etDateString()) {
  if (!isActiveResidentialCustomer(customer)) return null;
  const detectedPlanKeys = collectUpcomingPlanKeys(serviceRows, today);
  const families = uniqueServiceFamilies(detectedPlanKeys);
  const targetTier = inferTierFromServiceCount(families.length);
  if (!targetTier || !tierSyncPreservesBillingLane(customer, targetTier)) return null;

  const currentTier = normalizeTierName(customer.waveguard_tier) || null;
  if (currentTier === targetTier) return null;

  return {
    customerId: String(customer.id),
    currentTier,
    targetTier,
    families,
  };
}

function tierBadgeButtons(targetTier) {
  return {
    kind: BUTTON_KIND,
    items: [
      {
        id: 'sync_tier_badge',
        label: 'Sync badge',
        prompt: `Update loyalty badge to ${targetTier} with no price changes or texts?`,
      },
      {
        id: 'skip_tier_badge',
        label: 'Skip',
      },
    ],
  };
}

async function findDriftedTierCustomers({ database = db, now = new Date(), limit = 50 } = {}) {
  const today = etDateString(now);
  const customers = await database('customers')
    .where({ active: true })
    .whereNull('deleted_at')
    .whereNull('churned_at')
    .whereRaw("COALESCE(pipeline_stage, '') NOT IN ('churned', 'past_customer', 'dormant', 'lost', 'cancelled')")
    .whereRaw("LOWER(COALESCE(waveguard_tier, '')) <> 'commercial'")
    .select('id', 'first_name', 'last_name', 'waveguard_tier', 'waveguard_tier_source', 'billing_mode', 'monthly_rate', 'pipeline_stage', 'active', 'deleted_at', 'property_type');

  if (!Array.isArray(customers) || !customers.length) return [];
  const customerIds = customers.map((c) => c.id);
  const services = await database('scheduled_services as s')
    .leftJoin('services as svc', 's.service_id', 'svc.id')
    .whereIn('s.customer_id', customerIds)
    .where('s.scheduled_date', '>=', today)
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', TERMINAL_STATUSES))
    .select('s.*', 'svc.service_key', 'svc.name as service_name', 'svc.billing_type as catalog_billing_type');

  const byCust = new Map();
  for (const row of Array.isArray(services) ? services : []) {
    const k = String(row.customer_id);
    if (!byCust.has(k)) byCust.set(k, []);
    byCust.get(k).push(row);
  }

  const discountConfig = await loadWaveguardTierDiscounts(database);
  const out = [];
  for (const customer of customers) {
    if (String(customer.first_name || '').toLowerCase().startsWith('shakedown')) continue;
    const drift = evaluateCustomerTierDrift(customer, byCust.get(String(customer.id)) || [], today);
    if (!drift) continue;
    out.push({
      customer,
      drift,
      canQuickSync: tierSyncPreservesPricing(customer, drift.targetTier, discountConfig),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function loadTierBellState(database, now) {
  const today = etDateString(now);
  const countRow = await database('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${DEDUPE_PREFIX}%`])
    .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date = ?", [today])
    .count({ count: '*' })
    .first();
  const emittedToday = Number(countRow?.count || 0);
  const remaining = Math.max(0, DAILY_BELL_CAP - emittedToday);
  if (remaining <= 0) return { emittedToday, remaining: 0, alreadyOpen: new Set(), candidates: [] };

  const openRows = await database('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${DEDUPE_PREFIX}%`])
    .select('metadata');
  const alreadyOpen = new Set(
    (openRows || [])
      .map((r) => parseMeta(r).customerId || r.customer_id)
      .filter(Boolean)
      .map(String),
  );
  const candidates = await findDriftedTierCustomers({ database, now, limit: remaining + alreadyOpen.size + 10 });
  return { emittedToday, remaining, alreadyOpen, candidates };
}

async function dispatchSingleTierBell({ customer, drift, canQuickSync }) {
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const { fitAction, tidyName } = require('./admin-alert-names');
  const name = tidyName([customer.first_name, customer.last_name].filter(Boolean).join(' ')) || 'Customer';
  const fromLabel = drift.currentTier || 'No Plan';
  const countLabel = `${drift.families.length} active recurring service${drift.families.length === 1 ? '' : 's'}`;
  const whyText = canQuickSync
    ? `${fromLabel} badge differs from ${countLabel} (${drift.targetTier} applies, 0% discount change).`
    : `${fromLabel} badge differs from ${countLabel} (${drift.targetTier} changes discount pricing — review profile).`;
  const result = await raiseAdminAlert('customer', {
    area: 'Customers',
    action: fitAction('Customers', name, [
      (who) => `sync ${who}'s tier badge to ${drift.targetTier}`,
      (who) => `sync ${who}'s tier badge`,
      () => 'sync loyalty tier badge',
    ]),
    why: whyText,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${drift.customerId}`,
    subject: { type: 'customer', id: drift.customerId },
    doneWhen: DONE_WHEN,
    who: 'person',
    ...(canQuickSync ? { buttons: tierBadgeButtons(drift.targetTier) } : {}),
  }, {
    dedupeKey: `${DEDUPE_PREFIX}${drift.customerId}:${drift.targetTier}`,
    dedupeOpenOnly: true,
    bellDefault: true,
    metadata: {
      customerId: drift.customerId,
      expectedFromTier: drift.currentTier,
      targetTier: drift.targetTier,
    },
  });
  return Boolean(result && !result.deduped && !result.suppressed);
}

async function runTierBellDispatchLoop({ database, now, dryRun }) {
  const { emittedToday, remaining, alreadyOpen, candidates } = await loadTierBellState(database, now);
  if (remaining <= 0) {
    return { raised: 0, ...(dryRun ? { wouldRaise: 0, dryRun: true } : {}), capReached: true, emittedToday };
  }

  let raised = 0;
  let wouldRaise = 0;
  for (const candidate of candidates) {
    if ((dryRun ? wouldRaise : raised) >= remaining) break;
    if (alreadyOpen.has(candidate.drift.customerId)) continue;
    alreadyOpen.add(candidate.drift.customerId);
    if (dryRun) {
      wouldRaise += 1;
    } else if (await dispatchSingleTierBell(candidate)) {
      raised += 1;
    }
  }

  return dryRun
    ? { raised: 0, wouldRaise, emittedToday, cap: DAILY_BELL_CAP, dryRun: true }
    : { raised, emittedToday: emittedToday + raised, cap: DAILY_BELL_CAP };
}

async function raiseTierBadgeBells({ database = db, now = new Date(), dryRun = false } = {}) {
  const dryMeta = dryRun ? { wouldRaise: 0, dryRun: true } : {};
  if (!live()) return { raised: 0, ...dryMeta, skipped: 'gate_off' };
  if (dryRun) return runTierBellDispatchLoop({ database, now, dryRun: true });

  const today = etDateString(now);
  return database.transaction(async (trx) => {
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))',
      ['integrity-tier-badge-bells', today],
    );
    return runTierBellDispatchLoop({ database: trx, now, dryRun: false });
  });
}

async function runSkipButton({ row, technicianId, claimedVersion }) {
  const NotificationService = require('./notification-service');
  const updated = await NotificationService.markAdminDone([row.id], {
    by: String(technicianId),
    resolution: 'Skipped tier badge sync',
    role: 'admin',
    expectedVersion: claimedVersion,
  });
  if (!updated) return { ok: false, code: 'changed' };
  return { ok: true, closed: true, message: 'Skipped tier badge sync.', resolution: 'Skipped tier badge sync' };
}

async function runSyncTierBadgeButton({ row, technicianId, claimedVersion, database = db }) {
  if (!live()) return { ok: false, code: 'off', message: 'Tier badge sync is turned off.' };
  const meta = parseMeta(row);
  const customerId = meta.customerId || meta.subject?.id;
  const expectedTarget = normalizeTierName(meta.targetTier);
  const expectedFrom = meta.expectedFromTier ? normalizeTierName(meta.expectedFromTier) : null;
  if (!customerId || !expectedTarget) {
    return { ok: false, code: 'invalid_alert', message: 'Tier badge alert is missing customer details.', close: 'Alert data invalid' };
  }

  const today = etDateString();
  const outcome = await database.transaction(async (trx) => {
    const customer = await trx('customers').where({ id: customerId }).forUpdate().first();
    if (!customer) return { ok: false, code: 'not_found', message: 'Customer no longer exists.', close: 'Customer removed' };
    const rows = await trx('scheduled_services as s')
      .leftJoin('services as svc', 's.service_id', 'svc.id')
      .where('s.customer_id', customerId)
      .where('s.scheduled_date', '>=', today)
      .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', TERMINAL_STATUSES))
      .select('s.*', 'svc.service_key', 'svc.name as service_name', 'svc.billing_type as catalog_billing_type');

    const drift = evaluateCustomerTierDrift(customer, rows, today);
    if (!drift || drift.targetTier !== expectedTarget || (drift.currentTier || null) !== (expectedFrom || null)) {
      return {
        ok: false,
        code: 'drift_changed',
        message: 'Customer tier or active recurring services changed; open the customer profile to review.',
        close: 'Tier state changed',
      };
    }

    const discountConfig = await loadWaveguardTierDiscounts(trx, { forShare: true });
    if (!tierSyncPreservesPricing(customer, expectedTarget, discountConfig)) {
      return {
        ok: false,
        code: 'tier_discount_would_change',
        message: 'Updating this tier changes WaveGuard discount pricing; review on the customer profile.',
        close: 'Tier discount guard',
      };
    }

    let targetTier = drift.targetTier;
    const updates = { updated_at: trx.fn.now() };
    if (!drift.currentTier) {
      const hasSourceCol = Object.hasOwn(customer, 'waveguard_tier_source');
      const enrollment = buildNoPlanTierEnrollmentUpdates(
        customer,
        collectUpcomingPlanKeys(rows, today),
        { waveguard_tier: true, waveguard_tier_source: true },
      );
      if (!enrollment.updates.waveguard_tier || enrollment.updates.waveguard_tier !== expectedTarget) {
        return {
          ok: false,
          code: 'drift_changed',
          message: 'Customer tier or active recurring services changed; open the customer profile to review.',
          close: 'Tier state changed',
        };
      }
      targetTier = enrollment.updates.waveguard_tier;
      updates.waveguard_tier = targetTier;
      if (hasSourceCol && !customer.waveguard_tier_source && enrollment.updates.waveguard_tier_source) {
        updates.waveguard_tier_source = enrollment.updates.waveguard_tier_source;
      }
    } else {
      updates.waveguard_tier = drift.targetTier;
    }
    await trx('customers').where({ id: customerId }).update(updates);
    await recordAuditEvent({
      actor_type: 'technician',
      actor_id: technicianId || null,
      action: 'integrity.tier_badge_sync',
      resource_type: 'customer',
      resource_id: customerId,
      metadata: {
        from_tier: drift.currentTier,
        to_tier: drift.targetTier,
        families: drift.families,
        label_only: true,
      },
      critical: true,
      trx,
    });
    return { ok: true, targetTier: drift.targetTier };
  });

  if (!outcome.ok) return outcome;
  const NotificationService = require('./notification-service');
  const updated = await NotificationService.markAdminDone([row.id], {
    by: String(technicianId),
    resolution: `Synced badge to ${outcome.targetTier}`,
    role: 'admin',
    expectedVersion: claimedVersion,
  });
  return {
    ok: true,
    closed: Boolean(updated),
    message: `Updated loyalty badge to ${outcome.targetTier} (label only, no prices changed).`,
    resolution: `Synced badge to ${outcome.targetTier}`,
  };
}

function indexByCustomerId(rows = [], keyField = 'customer_id') {
  const map = new Map();
  for (const row of rows || []) {
    const k = String(row[keyField]);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}

function matchesMetaDrift(drift, meta = {}) {
  const expectedTarget = normalizeTierName(meta.targetTier);
  const expectedFrom = meta.expectedFromTier ? normalizeTierName(meta.expectedFromTier) : null;
  return Boolean(
    drift && expectedTarget && drift.targetTier === expectedTarget
    && (drift.currentTier || null) === (expectedFrom || null),
  );
}

const buttonHandler = {
  live,
  async visibleItems(rows, { database = db } = {}) {
    const allowed = new Map();
    const entries = [];
    for (const row of rows || []) {
      const meta = parseMeta(row);
      const customerId = meta.customerId || meta.subject?.id;
      if (customerId) entries.push({ rowId: row.id, customerId: String(customerId), meta });
      else allowed.set(row.id, ['skip_tier_badge']);
    }
    if (!entries.length) return allowed;

    const today = etDateString();
    const customerIds = [...new Set(entries.map((e) => e.customerId))];
    const [customers, services] = await Promise.all([
      database('customers')
        .whereIn('id', customerIds)
        .select('id', 'waveguard_tier', 'pipeline_stage', 'active', 'deleted_at', 'churned_at', 'billing_mode', 'monthly_rate', 'property_type'),
      database('scheduled_services as s')
        .leftJoin('services as svc', 's.service_id', 'svc.id')
        .whereIn('s.customer_id', customerIds)
        .where('s.scheduled_date', '>=', today)
        .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', TERMINAL_STATUSES))
        .select('s.*', 'svc.service_key', 'svc.name as service_name', 'svc.billing_type as catalog_billing_type'),
    ]);

    const custMap = new Map((customers || []).map((c) => [String(c.id), c]));
    const svcMap = indexByCustomerId(services);

    for (const { rowId, customerId, meta } of entries) {
      const drift = evaluateCustomerTierDrift(custMap.get(customerId), svcMap.get(customerId) || [], today);
      allowed.set(rowId, matchesMetaDrift(drift, meta) ? ['sync_tier_badge', 'skip_tier_badge'] : ['skip_tier_badge']);
    }
    return allowed;
  },
  async run({ row, item, technicianId, claimedVersion }) {
    if (item.id === 'skip_tier_badge') return runSkipButton({ row, technicianId, claimedVersion });
    if (item.id === 'sync_tier_badge') return runSyncTierBadgeButton({ row, technicianId, claimedVersion });
    return { ok: false, code: 'unknown_action', message: 'This button is not known.' };
  },
};

module.exports = {
  BUTTON_KIND,
  DEDUPE_PREFIX,
  DONE_WHEN,
  DAILY_BELL_CAP,
  live,
  evaluateCustomerTierDrift,
  findDriftedTierCustomers,
  raiseTierBadgeBells,
  buttonHandler,
  _private: {
    tierBadgeButtons,
    runSkipButton,
    runSyncTierBadgeButton,
  },
};
