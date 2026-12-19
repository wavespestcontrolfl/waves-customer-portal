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
const STRICT_DECIMAL_AMOUNT_RE = /^\d+(?:\.\d+)?$/;

function parseStrictRaiseAmount(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return STRICT_DECIMAL_AMOUNT_RE.test(trimmed) ? Number(trimmed) : NaN;
  }
  return NaN;
}
const ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE =
  'This customer already has an active plan for that service. Existing plan prices stay on the office 30-day notice.';
const COVERAGE_UNVERIFIED_MESSAGE =
  'Could not verify whether this customer already has an active plan for that service. Ask the office to price this raise.';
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
  const amount = parseStrictRaiseAmount(entry.raiseAmount);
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

function hasRecurringOrInstallRaise(raises) {
  return Boolean(raises && Object.keys(raises).some((svc) => Boolean(ACTIVE_OWNED_FAMILY_FOR_RAISE[svc])));
}

function hasRecurringOrInstallServiceKeys(keys) {
  return Array.isArray(keys) && keys.some((k) => Boolean(ACTIVE_OWNED_FAMILY_FOR_RAISE[TECH_RAISABLE_OVERRIDE_KEY[k]]));
}

function recurringOrInstallRaiseMap(appliedRaises) {
  const entries = (Array.isArray(appliedRaises) ? appliedRaises : [])
    .filter((r) => r?.service && Boolean(ACTIVE_OWNED_FAMILY_FOR_RAISE[r.service]))
    .map((r) => [r.service, r]);
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function normalizeLedgerFamilyKey(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key || key === 'unattributed') return null;
  if (key === 'pest' || key === 'pest_control') return 'pest_control';
  if (key === 'mosquito') return 'mosquito';
  if (key === 'rodent' || key === 'rodent_bait') return 'rodent_bait';
  if (key === 'termite' || key === 'termite_bait' || key.startsWith('termite_bait_')) return 'termite_bait';
  return key;
}

async function resolveCustomerAndStreetScope(database, subject) {
  const { normalizedEstimateStreet, normalizedStampedStreet, scopeKeyLacksLocality } = require('./estimate-property-linkage');
  const estimateStreet = normalizedEstimateStreet(subject?.address);
  if (!estimateStreet || scopeKeyLacksLocality(estimateStreet)) {
    throw new Error('unprovable estimate premises locality');
  }
  const customer = await database('customers')
    .where({ id: subject.customerId })
    .whereNull('deleted_at')
    .first('id', 'active', 'monthly_rate', 'address_line1', 'address_line2', 'city', 'zip');
  if (!customer) throw new Error('customer record unavailable for active-plan check');
  const customerPrimaryStreet = normalizedStampedStreet(
    customer.address_line1, customer.address_line2, customer.city, customer.zip,
  );
  if (!customerPrimaryStreet || scopeKeyLacksLocality(customerPrimaryStreet)) {
    throw new Error('unprovable customer primary premises locality');
  }
  return { customer, streetScope: { estimateStreet, customerPrimaryStreet, requireSharedLocality: true } };
}

function mergeCoverageFamilies({ customer, allScopedRows, addonKeys, prepayFamilies, ledgerRows, heldFamilies }) {
  const { ownershipKeysForRow } = require('./waveguard-existing-services');
  if (!addonKeys || !prepayFamilies) return null;
  const activeRates = (ledgerRows || []).filter((row) => Number(row?.monthly_rate) > 0);
  const hasUnattributed = activeRates.some((row) => {
    const rawKey = String(row.family_key || '').trim().toLowerCase();
    return !rawKey || rawKey === 'unattributed';
  });
  if (hasUnattributed) return null;
  if (customer.active !== false && Number(customer.monthly_rate) > 0 && activeRates.length === 0) {
    return null;
  }
  const active = new Set();
  for (const row of allScopedRows) ownershipKeysForRow(row).forEach((k) => active.add(k));
  for (const k of [...addonKeys, ...prepayFamilies]) if (k) active.add(k);
  for (const rawKey of [...(heldFamilies || []), ...activeRates.map((r) => r.family_key)]) {
    const mapped = normalizeLedgerFamilyKey(rawKey);
    if (mapped) active.add(mapped);
  }
  return active;
}

async function loadActiveCustomerServiceKeys(database, subject, { failClosed = false, PriceRefusal } = {}) {
  if (!subject?.customerId) return new Set();
  try {
    const { loadCatalogFieldsByRowId } = require('./waveguard-existing-services');
    const { loadComponents } = require('./plan-rate-ledger');
    const coverage = require('./tech-addon-prompt');
    const { customer, streetScope } = await resolveCustomerAndStreetScope(database, subject);
    const catalogById = await loadCatalogFieldsByRowId(database, subject.customerId);
    if (!catalogById) throw new Error('ownership catalog join failed');
    const [liveRows, offCalRows, ongoingRows, prepayFamilies, ledgerRows, heldFamilies] = await Promise.all([
      coverage.loadScopedLiveRows(database, subject.customerId, { streetScope }),
      coverage.loadScopedOffCalendarRows(database, subject.customerId, { streetScope, catalogById }),
      coverage.loadScopedOngoingRootRows(database, subject.customerId, { streetScope, catalogById }),
      coverage.loadActivePrepayCoveredFamilies(database, subject.customerId),
      loadComponents(database, subject.customerId, { strictProbe: true }),
      coverage.loadActivePlanHoldFamilies(database, subject.customerId),
    ]);
    const allScopedRows = [liveRows, offCalRows, ongoingRows].flat().filter(Boolean);
    const addonKeys = await coverage.loadScopedVisitAddonKeys(database, allScopedRows.map((r) => r.id));
    return mergeCoverageFamilies({ customer, allScopedRows, addonKeys, prepayFamilies, ledgerRows, heldFamilies });
  } catch (err) {
    const tag = String(err?.code || err?.name || 'error').slice(0, 40);
    logger.warn(`[tech-estimates] active service lookup failed: ${tag}`);
    if (failClosed && PriceRefusal) {
      throw new PriceRefusal(503, 'Could not confirm this customer\'s active services. Try again.');
    }
    return null;
  }
}

function blockedReasonForService(service, activeKeys) {
  const ownedFamily = ACTIVE_OWNED_FAMILY_FOR_RAISE[service];
  if (!ownedFamily) return null;
  if (activeKeys === null) return 'coverage_unavailable';
  return activeKeys.has(ownedFamily) ? 'active_plan' : null;
}

function isServiceBlockedByActivePlan(service, activeKeys) {
  return blockedReasonForService(service, activeKeys) !== null;
}

function assertNoRaiseOnActiveServices(raises, activeKeys, PriceRefusal, status = 400) {
  if (!raises) return;
  for (const service of Object.keys(raises)) {
    const reason = blockedReasonForService(service, activeKeys);
    if (reason === 'coverage_unavailable') {
      throw new PriceRefusal(status, COVERAGE_UNVERIFIED_MESSAGE, { code: 'active_plan_unverified' });
    }
    if (reason === 'active_plan') {
      throw new PriceRefusal(status, ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE, { code: 'active_service_raise_blocked' });
    }
  }
}

async function lockCustomerForRaiseCheck(trx, customerId) {
  if (!customerId) return;
  if (typeof trx.raw === 'function') {
    await require('../utils/customer-comms-lock').lockCustomerComms(trx, customerId);
  }
  await trx('customers').where({ id: customerId }).forUpdate().first('id');
}

async function verifyActiveServicesForRaise(trx, { customerId, address, raises, PriceRefusal, blockedStatus = 400 }) {
  if (!customerId || !hasRecurringOrInstallRaise(raises)) return;
  const activeKeys = await loadActiveCustomerServiceKeys(
    trx,
    { customerId: String(customerId), address },
    { failClosed: true, PriceRefusal },
  );
  assertNoRaiseOnActiveServices(raises, activeKeys, PriceRefusal, blockedStatus);
}

async function recheckActiveServicesUnderLock(trx, { customerId, address, raises, PriceRefusal, blockedStatus = 400 }) {
  if (!customerId || !hasRecurringOrInstallRaise(raises)) return;
  await lockCustomerForRaiseCheck(trx, customerId);
  await verifyActiveServicesForRaise(trx, { customerId, address, raises, PriceRefusal, blockedStatus });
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
  const blockedReason = blockedReasonForService(row.service, activeKeys);
  const enginePerApp = row.priceRaised === true && Number(row.enginePerApp) > 0
    ? roundMoney(row.enginePerApp)
    : roundMoney(perApp);
  return {
    service: row.service,
    label: String(row.name || row.service),
    unit: 'per_application',
    listPrice: enginePerApp,
    currentPrice: roundMoney(perApp),
    raisable: !blockedReason,
    ...(blockedReason ? { blockedReason } : {}),
    ...(row.priceRaised === true ? { raiseAmount: roundMoney(row.priceRaiseAmount), reason: row.priceOverrideReason || '' } : {}),
  };
}

function oneTimeRaiseRow(row, activeKeys) {
  const price = Number(row.price ?? 0);
  if (!(price > 0) || !row.service || row.priceRaisable !== true) return null;
  const blockedReason = blockedReasonForService(row.service, activeKeys);
  const enginePrice = row.priceRaised === true && Number(row.enginePrice) > 0
    ? roundMoney(row.enginePrice)
    : roundMoney(price);
  return {
    service: row.service,
    label: String(row.name || row.service),
    unit: row.priceRaiseUnit || 'one_time',
    listPrice: enginePrice,
    currentPrice: roundMoney(price),
    raisable: !blockedReason,
    ...(blockedReason ? { blockedReason } : {}),
    ...(row.priceRaised === true ? { raiseAmount: roundMoney(row.priceRaiseAmount), reason: row.priceOverrideReason || '' } : {}),
  };
}

function collectRaisableRows(rows, allowed, builder, activeKeys) {
  const out = [];
  for (const row of rows || []) {
    if (!allowed.has(row?.service)) continue;
    const built = builder(row, activeKeys);
    if (built) out.push(built);
  }
  return out;
}

function buildRaisableLines(mapped, activeKeys, selectedKeys = null) {
  const allowed = Array.isArray(selectedKeys)
    ? allowedRaiseKeysForServices(selectedKeys)
    : new Set(Object.values(TECH_RAISABLE_OVERRIDE_KEY));
  const ot = mapped?.oneTime || {};
  return [
    ...collectRaisableRows(mapped?.recurring?.services, allowed, recurringRaiseRow, activeKeys),
    ...collectRaisableRows([...(ot.items || []), ...(ot.specItems || [])], allowed, oneTimeRaiseRow, activeKeys),
  ];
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
  COVERAGE_UNVERIFIED_MESSAGE,
  TECH_RAISE_FORBIDDEN_MESSAGE,
  TECH_RAISABLE_OVERRIDE_KEY,
  canRaiseTechEstimatePrices,
  normalizeTechPriceRaises,
  hasRecurringOrInstallRaise,
  hasRecurringOrInstallServiceKeys,
  recurringOrInstallRaiseMap,
  normalizeLedgerFamilyKey,
  loadActiveCustomerServiceKeys,
  blockedReasonForService,
  isServiceBlockedByActivePlan,
  assertNoRaiseOnActiveServices,
  lockCustomerForRaiseCheck,
  verifyActiveServicesForRaise,
  recheckActiveServicesUnderLock,
  canonicalPriceRaisesForFingerprint,
  buildRaisableLines,
  priceRaiseRefusalFromError,
  appliedRaisesFromEstimate,
  recordQuietRaiseActivity,
};
