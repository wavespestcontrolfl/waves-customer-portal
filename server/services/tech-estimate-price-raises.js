'use strict';

/**
 * Upward-only estimate price raises for the technician estimate tool (owner rulings
 * 2026-12-19: 1A estimates only, no office-approval hold or dollar cap on tech raises,
 * 3A raised dollars flow into collected revenue, 4B strict raise-only for all logins).
 *
 * Gated behind BOTH GATE_TECH_ESTIMATES (router middleware) AND GATE_ESTIMATE_PRICE_RAISE
 * AND technicians.can_raise_estimate_prices = true (admins pass without the row switch).
 * Discounts/credits/waivers and legacy replacement `price` keys stay strictly refused.
 */

const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { roundMoney } = require('./billing-cadence');
const {
  LINE_PRICE_OVERRIDE_REASON_MAX,
  RAISE_ONLY_ERROR_MESSAGE,
  RAISE_REASON_REQUIRED_MESSAGE,
  RAISE_NOT_RAISABLE_MESSAGE,
  extractAppliedRaisesFromEngine,
} = require('./pricing-engine/line-price-raises');

const MAX_SANITY_RAISE_DOLLARS = 100000;
const ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE =
  'This customer already has an active plan for that service. Existing plan prices stay on the office 30-day notice.';
const TECH_RAISE_FORBIDDEN_MESSAGE = 'Price raises are not enabled for this login.';

// Selected tech service key -> raisable engine linePriceOverrides key.
// Termite bait monitoring is non-raisable; only its installation line can be raised.
const TECH_RAISABLE_OVERRIDE_KEY = Object.freeze({
  PEST: 'pest_control',
  OT_PEST: 'one_time_pest',
  MOSQUITO: 'mosquito',
  OT_MOSQUITO: 'one_time_mosquito',
  RODENT_BAIT: 'rodent_bait',
  TERMITE_BAIT: 'termite_bait_installation',
});

// Recurring/install override keys blocked when the customer already holds an active plan.
const ACTIVE_OWNED_FAMILY_FOR_RAISE = Object.freeze({
  pest_control: 'pest_control',
  mosquito: 'mosquito',
  rodent_bait: 'rodent_bait',
  termite_bait_installation: 'termite_bait',
});

function canRaiseTechEstimatePrices(req) {
  if (!featureGates.estimatePriceRaiseLive?.()) return false;
  return req?.techRole === 'admin' || req?.techCanRaiseEstimatePrices === true;
}

function allowedRaiseKeysForServices(keys) {
  const out = new Set();
  for (const key of Array.isArray(keys) ? keys : []) {
    const mapped = TECH_RAISABLE_OVERRIDE_KEY[key];
    if (mapped) out.add(mapped);
  }
  return out;
}

function validateTechRaiseEntry(service, entry, allowed, PriceRefusal) {
  if (!allowed.has(service)) {
    throw new PriceRefusal(400, RAISE_NOT_RAISABLE_MESSAGE, { code: 'price_raise_invalid' });
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new PriceRefusal(400, RAISE_ONLY_ERROR_MESSAGE, { code: 'price_raise_not_higher' });
  }
  if (entry.price !== undefined && entry.price !== null && String(entry.price).trim() !== '') {
    throw new PriceRefusal(400, RAISE_ONLY_ERROR_MESSAGE, { code: 'price_raise_not_higher' });
  }
  const amount = Number(entry.raiseAmount);
  const rounded = roundMoney(amount);
  if (!Number.isFinite(amount) || rounded < 0.01 || rounded > MAX_SANITY_RAISE_DOLLARS) {
    throw new PriceRefusal(400, RAISE_ONLY_ERROR_MESSAGE, { code: 'price_raise_not_higher' });
  }
  const reason = typeof entry.reason === 'string'
    ? entry.reason.trim().slice(0, LINE_PRICE_OVERRIDE_REASON_MAX)
    : '';
  if (!reason) {
    throw new PriceRefusal(400, RAISE_REASON_REQUIRED_MESSAGE, { code: 'price_raise_reason_required' });
  }
  return { raiseAmount: rounded, reason };
}

function normalizeTechPriceRaises(raw, { req, keys, PriceRefusal }) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PriceRefusal(400, 'Price raises must be sent as a service map.', { code: 'price_raise_invalid' });
  }
  const entries = Object.entries(raw).filter(([svc]) => String(svc || '').trim() !== '');
  if (entries.length === 0) return null;
  if (!canRaiseTechEstimatePrices(req)) {
    throw new PriceRefusal(403, TECH_RAISE_FORBIDDEN_MESSAGE, { code: 'price_raise_forbidden' });
  }
  const allowed = allowedRaiseKeysForServices(keys);
  const out = {};
  for (const [rawService, entry] of entries) {
    const service = String(rawService).trim();
    out[service] = validateTechRaiseEntry(service, entry, allowed, PriceRefusal);
  }
  return out;
}

async function resolveStreetScopeForSubject(database, subject) {
  if (!subject?.customerId || !subject?.address) return null;
  try {
    const { normalizedEstimateStreet, normalizedStampedStreet } = require('./estimate-property-linkage');
    const custRow = await database('customers')
      .where({ id: subject.customerId })
      .first('address_line1', 'address_line2', 'city', 'zip');
    const estimateStreet = normalizedEstimateStreet(subject.address);
    const customerPrimaryStreet = normalizedStampedStreet(
      custRow?.address_line1, custRow?.address_line2, custRow?.city, custRow?.zip,
    );
    return estimateStreet ? { estimateStreet, customerPrimaryStreet } : null;
  } catch {
    return null;
  }
}

async function loadActiveCustomerServiceKeys(database, subject, { failClosed = false, PriceRefusal } = {}) {
  if (!subject?.customerId) return new Set();
  try {
    const { loadOwnedRecurringServiceKeys } = require('./waveguard-existing-services');
    const streetScope = await resolveStreetScopeForSubject(database, subject);
    const owned = await loadOwnedRecurringServiceKeys(database, subject.customerId, { streetScope });
    return new Set(Array.isArray(owned) ? owned : []);
  } catch (err) {
    logger.warn(`[tech-estimates] active service lookup failed: ${String(err?.code || err?.name || 'error').slice(0, 40)}`);
    if (failClosed && PriceRefusal) {
      throw new PriceRefusal(503, 'Could not confirm this customer\'s active services. Try again.');
    }
    return null;
  }
}

function isServiceBlockedByActivePlan(service, activeKeys) {
  const ownedFamily = ACTIVE_OWNED_FAMILY_FOR_RAISE[service];
  if (!ownedFamily) return false;
  // null activeKeys = lookup failed on preview -> fail conservative for recurring/install raises
  if (activeKeys === null) return true;
  return activeKeys.has(ownedFamily);
}

function assertNoRaiseOnActiveServices(raises, activeKeys, PriceRefusal) {
  if (!raises) return;
  for (const service of Object.keys(raises)) {
    if (isServiceBlockedByActivePlan(service, activeKeys)) {
      throw new PriceRefusal(400, ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE, { code: 'active_service_raise_blocked' });
    }
  }
}

function canonicalPriceRaisesForFingerprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rows = Object.entries(raw)
    .map(([svc, entry]) => {
      const key = String(svc || '').trim();
      if (!key) return null;
      const obj = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const amt = obj.raiseAmount !== undefined && obj.raiseAmount !== null ? String(obj.raiseAmount).trim() : '';
      const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
      return [key, amt, reason];
    })
    .filter(Boolean)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return rows.length > 0 ? rows : null;
}

function recurringRaiseRow(row, activeKeys) {
  const perApp = Number(row.perTreatment ?? row.perApp ?? 0);
  if (!(perApp > 0) || !row.service || row.priceRaisable !== true) return null;
  const blocked = isServiceBlockedByActivePlan(row.service, activeKeys);
  const enginePerApp = row.priceRaised === true && Number(row.enginePerApp) > 0
    ? roundMoney(row.enginePerApp)
    : roundMoney(perApp);
  return {
    service: row.service,
    label: String(row.name || row.service),
    unit: 'per_application',
    listPrice: enginePerApp,
    currentPrice: roundMoney(perApp),
    raisable: !blocked,
    ...(blocked ? { blockedReason: 'active_plan' } : {}),
    ...(row.priceRaised === true ? { raiseAmount: roundMoney(row.priceRaiseAmount), reason: row.priceOverrideReason || '' } : {}),
  };
}

function oneTimeRaiseRow(row, activeKeys) {
  const price = Number(row.price ?? 0);
  if (!(price > 0) || !row.service || row.priceRaisable !== true) return null;
  const blocked = isServiceBlockedByActivePlan(row.service, activeKeys);
  const enginePrice = row.priceRaised === true && Number(row.enginePrice) > 0
    ? roundMoney(row.enginePrice)
    : roundMoney(price);
  return {
    service: row.service,
    label: String(row.name || row.service),
    unit: row.priceRaiseUnit || 'one_time',
    listPrice: enginePrice,
    currentPrice: roundMoney(price),
    raisable: !blocked,
    ...(blocked ? { blockedReason: 'active_plan' } : {}),
    ...(row.priceRaised === true ? { raiseAmount: roundMoney(row.priceRaiseAmount), reason: row.priceOverrideReason || '' } : {}),
  };
}

function buildRaisableLines(mapped, activeKeys) {
  const out = [];
  for (const row of (mapped?.recurring?.services) || []) {
    const built = recurringRaiseRow(row, activeKeys);
    if (built) out.push(built);
  }
  const ot = mapped?.oneTime || {};
  for (const row of [...(ot.items || []), ...(ot.specItems || [])]) {
    const built = oneTimeRaiseRow(row, activeKeys);
    if (built) out.push(built);
  }
  return out;
}

function priceRaiseRefusalFromError(err, PriceRefusal) {
  const code = String(err?.code || '');
  if (!code.startsWith('LINE_PRICE_RAISE_') && !code.startsWith('ESTIMATE_PRICE_RAISE_')) return null;
  const status = Number(err.statusCode || err.status) || 400;
  return new PriceRefusal(status, err.message, { code });
}

function appliedRaisesFromEstimate(estimate) {
  const raw = estimate?.estimate_data;
  const data = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  return extractAppliedRaisesFromEngine(data?.engineResult);
}

function formatRaiseActivityDescription(raises) {
  const summary = raises.map((r) => `${r.service} +$${roundMoney(r.raiseAmount)}`).join(', ').slice(0, 200);
  const plural = raises.length === 1 ? '' : 's';
  return `Tech raised estimate price (${raises.length} line${plural}): ${summary}`;
}

// Quiet internal Activity line (never rings the office bell, never texts).
// Uses estimate_id: null (estimate_id stays in metadata) so deleting a draft never hits the activity_log FK.
async function recordQuietRaiseActivity(database, req, saved) {
  const estimate = saved && saved.created ? saved.estimate : null;
  if (!estimate || !estimate.id) return;
  const raises = appliedRaisesFromEstimate(estimate);
  if (raises.length === 0) return;
  const techId = req.technicianId || null;
  try {
    await database('activity_log').insert({
      admin_user_id: techId,
      customer_id: estimate.customer_id || null,
      estimate_id: null,
      action: 'tech_estimate_price_raised',
      description: formatRaiseActivityDescription(raises),
      metadata: JSON.stringify({ estimate_id: estimate.id, technician_id: techId, raises }),
    });
  } catch (err) {
    const tag = String(err && (err.code || err.name) ? (err.code || err.name) : 'error').slice(0, 40);
    logger.warn(`[tech-estimates] quiet raise activity log skipped for estimate ${estimate.id}: ${tag}`);
  }
}

module.exports = {
  ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE,
  TECH_RAISE_FORBIDDEN_MESSAGE,
  TECH_RAISABLE_OVERRIDE_KEY,
  canRaiseTechEstimatePrices,
  normalizeTechPriceRaises,
  loadActiveCustomerServiceKeys,
  isServiceBlockedByActivePlan,
  assertNoRaiseOnActiveServices,
  canonicalPriceRaisesForFingerprint,
  buildRaisableLines,
  priceRaiseRefusalFromError,
  appliedRaisesFromEstimate,
  recordQuietRaiseActivity,
};
