// Commercial account-minimum replay evidence (floors disarmed owner
// 2026-08-17; codex #3432 r1 P0 + r2 P0 + r3 P0).
//
// A pre-disarm estimate whose stored commercial row sits EXACTLY at its
// era's minimum was clamped there — replaying it live under the disarmed
// engine (public pricing-bundle rebuild OR the authoritative
// serverRecomputeFromEstimateData path membership reconciliation uses)
// would silently reopen the quote at the lower raw buildup, and
// acceptance/write-back would lock that drifted amount.
//
// The evidence is PER SERVICE (r3 P0): a post-disarm quote can land a line
// exactly on a legacy value by coincidence (the buildup inputs are
// continuous), and an estimate-wide boolean would then re-arm every
// commercial floor on replay and RAISE a different sub-minimum line.
// Scoped to the matching service, the coincidence is always harmless — an
// armed clamp at exactly its own floor value is the identity.
//
// minApplied is NOT usable as the signal — the disarmed engine stamps it
// on every sub-reference price. Shared by estimate-public
// (savedFloorReplayOverrides) and admin-estimate-persistence
// (serverRecomputeFromEstimateData) so view-time and save-time replays
// resolve the same evidence — the same split the pest-curve and
// tree-shrub-knob replays follow.

const COMMERCIAL_LEGACY_MIN_ANNUAL = {
  commercial_lawn: 1200,
  commercial_tree_shrub: 900,
  commercial_pest: 900,
  commercial_mosquito: 720,
  commercial_termite_bait: 900,
  commercial_rodent_bait: 900,
};

function collectContainerRows(container) {
  if (!container || typeof container !== 'object') return [];
  const rows = [];
  for (const rec of [container.recurring, container.results?.recurring]) {
    if (rec && Array.isArray(rec.services)) rows.push(...rec.services);
  }
  for (const list of [container.lineItems, container.services]) {
    if (Array.isArray(list)) rows.push(...list);
  }
  return rows;
}

function collectSpecCommercialRows(container) {
  if (!container || typeof container !== 'object') return [];
  const rows = [];
  for (const ot of [container.oneTime, container.results?.oneTime]) {
    if (ot && Array.isArray(ot.items)) rows.push(...ot.items);
    if (ot && Array.isArray(ot.specItems)) rows.push(...ot.specItems);
  }
  if (Array.isArray(container.specItems)) rows.push(...container.specItems);
  if (Array.isArray(container.results?.specItems)) rows.push(...container.results.specItems);
  return rows;
}

// Strict provenance order for replay: authoritative engineResult > result >
// legacy top-level containers. A server recompute replaces engineResult and
// result, so stale top-level rows must never re-arm or exempt services after
// a server recompute converted them to manual_quote.
function collectStoredCommercialRows(estData = {}) {
  const engineRows = collectContainerRows(estData?.engineResult);
  if (engineRows.length > 0) return engineRows;
  const resultRows = collectContainerRows(estData?.result);
  if (resultRows.length > 0) return resultRows;
  return collectContainerRows(estData);
}

// All containers combined (used only by fallback save guards to reject
// browser-supplied commercial prices hidden in recurring, lineItems, or spec containers).
function collectAllCommercialRows(estData = {}) {
  return [
    ...collectContainerRows(estData?.engineResult),
    ...collectSpecCommercialRows(estData?.engineResult),
    ...collectContainerRows(estData?.result),
    ...collectSpecCommercialRows(estData?.result),
    ...collectContainerRows(estData),
    ...collectSpecCommercialRows(estData),
  ];
}

const COMMERCIAL_BILLABLE_AMOUNT_KEYS = [
  'annual', 'ann', 'annualTotal', 'annual_total', 'annualAfterDiscount', 'annualAfterCredits',
  'monthly', 'mo', 'monthlyTotal', 'monthly_total', 'monthlyBase', 'monthlyAfterDiscount', 'monthlyAfterCredits',
  'price', 'total', 'amount', 'priceAfterDiscount', 'totalAfterDiscount',
  'perApp', 'pa', 'perTreatment', 'perVisit', 'estimatedPrice', 'baseEstimatePrice',
];

const AMOUNT_ALIAS = { ann: 'annual', mo: 'monthly', pa: 'perApp' };

function collectGovernedCommercialRows(estData = {}) {
  const { recurringServiceKey } = require('./estimate-converter');
  return collectAllCommercialRows(estData).filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const key = recurringServiceKey(row) || row.service;
    return !!COMMERCIAL_LEGACY_MIN_ANNUAL[key];
  });
}

function normalizedRowAmounts(row) {
  const amounts = new Map();
  for (const field of COMMERCIAL_BILLABLE_AMOUNT_KEYS) {
    const raw = row[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const val = Number(raw);
    if (!Number.isFinite(val)) continue;
    const canonical = AMOUNT_ALIAS[field] || field;
    const cents = Math.round(val * 100);
    if (amounts.has(canonical) && amounts.get(canonical) !== cents) {
      return { conflict: true, amounts };
    }
    amounts.set(canonical, cents);
  }
  return { conflict: false, amounts };
}

function hasPositiveAmount(amounts) {
  for (const cents of amounts.values()) {
    if (cents > 0) return true;
  }
  return false;
}

function hasNonZeroAmount(amounts) {
  for (const cents of amounts.values()) {
    if (cents !== 0) return true;
  }
  return false;
}

// Service keys whose stored annual sits exactly at that service's legacy
// minimum. Empty array = no evidence (replay live).
function commercialFloorBoundServices(estData = {}) {
  // Lazy require: estimate-converter sits high in the service graph and a
  // top-level require here could form a load-order cycle.
  const { recurringServiceKey } = require('./estimate-converter');
  const rows = collectStoredCommercialRows(estData);
  const armed = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = recurringServiceKey(row) || row.service;
    const legacyMin = COMMERCIAL_LEGACY_MIN_ANNUAL[key];
    if (!legacyMin) continue;
    // Durable provenance stamp (codex #3432 r6 P0): an ARMED replay
    // regenerates the row with the post-split fields, so if that result is
    // persisted back (membership reconcile → whole-blob write) the marker
    // exclusion below would erase the evidence on the NEXT replay and drop
    // the quote to the disarmed buildup. The pricers stamp legacyFloorArmed
    // on every floors-armed output, so once legacy, always legacy — across
    // any number of persist/replay cycles.
    if (row.legacyFloorArmed === true) { armed.add(key); continue; }
    // Post-split rows are otherwise NOT legacy evidence (r5 P0):
    // interiorOption/interiorScope shipped WITH the disarm, and a new
    // combined price can round to the legacy value while its exterior-only
    // variant is lower — arming would clamp that variant up and erase the
    // customer's toggled savings on the next authoritative replay.
    if (row.interiorOption || row.interiorScope) continue;
    const annual = Number(row.annual);
    if (Number.isFinite(annual) && Math.abs(annual - legacyMin) < 0.005) armed.add(key);
  }
  return [...armed];
}

// Commercial recurring service keys whose stored authoritative row carries a
// real auto_estimate or positive billable amount, so enabling
// GATE_COMMERCIAL_MANUAL_ONLY preserves ONLY those already-priced services on
// replay without exempting newly added commercial services during a revision.
function commercialAutoPricedServices(estData = {}) {
  return [...containerAmountsMap(collectStoredCommercialRows(estData)).keys()];
}

function containerAmountsMap(rows, approvedKeys = null) {
  const { recurringServiceKey } = require('./estimate-converter');
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = recurringServiceKey(row) || row.service;
    if (!COMMERCIAL_LEGACY_MIN_ANNUAL[key]) continue;
    if (approvedKeys && !approvedKeys.has(key)) continue;
    if (row.quoteRequired === true || row.commercialPricingMode === 'manual_quote') continue;
    const { conflict, amounts } = normalizedRowAmounts(row);
    if (conflict) continue;
    if (!hasPositiveAmount(amounts) && row.commercialPricingMode !== 'auto_estimate') continue;
    const list = map.get(key) || [];
    list.push(amounts);
    map.set(key, list);
  }
  return map;
}

function singleRowMatchesStoredAmounts(rowAmounts, storedAmounts) {
  for (const [field, cents] of rowAmounts.entries()) {
    if (cents < 0) return false;
    if (storedAmounts.get(field) !== cents) return false;
  }
  for (const [field, sCents] of storedAmounts.entries()) {
    if (sCents !== 0 && rowAmounts.get(field) !== sCents) return false;
  }
  return true;
}

function rowMatchesStoredAmounts(rowAmounts, storedList) {
  if (!Array.isArray(storedList) || storedList.length === 0) return false;
  return storedList.some((storedAmounts) => singleRowMatchesStoredAmounts(rowAmounts, storedAmounts));
}

function validateContainerCommercialRows(rows, allowedByKey) {
  const { recurringServiceKey } = require('./estimate-converter');
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = recurringServiceKey(row) || row.service;
    if (!COMMERCIAL_LEGACY_MIN_ANNUAL[key]) continue;
    const { conflict, amounts } = normalizedRowAmounts(row);
    if (conflict) return true;
    const hasNonZero = hasNonZeroAmount(amounts);
    const isManual = row.quoteRequired === true || row.commercialPricingMode === 'manual_quote';
    if (!hasNonZero && amounts.size === 0 && (isManual || row.commercialPricingMode !== 'auto_estimate')) continue;
    if (isManual) {
      if (hasNonZero) return true;
      continue;
    }
    if (!rowMatchesStoredAmounts(amounts, allowedByKey.get(key))) return true;
  }
  return false;
}

// Validates ALL containers in estimateData for fallback saves: rejects any
// conflicting aliases (ann vs annual, mo vs monthly, pa vs perApp), positive
// billable amounts on manual rows (including specItems/oneTime.specItems), or
// cleared/altered stored prices (including perVisit/perApp).
function hasUnapprovedCommercialFallbackPrices(estimateData = {}, storedEstimateData = null) {
  const approvedKeys = new Set(storedEstimateData ? commercialAutoPricedServices(storedEstimateData) : []);
  const defaultAllowed = containerAmountsMap(
    storedEstimateData ? collectStoredCommercialRows(storedEstimateData) : [],
    approvedKeys,
  );
  const engineAllowed = storedEstimateData?.engineResult
    ? containerAmountsMap(collectContainerRows(storedEstimateData.engineResult), approvedKeys)
    : defaultAllowed;
  const resultAllowed = storedEstimateData?.result
    ? containerAmountsMap(collectContainerRows(storedEstimateData.result), approvedKeys)
    : defaultAllowed;

  if (validateContainerCommercialRows(collectContainerRows(estimateData?.engineResult), engineAllowed)) return true;
  const effectiveResultAllowed = resultAllowed.size > 0 ? resultAllowed : defaultAllowed;
  if (validateContainerCommercialRows(collectContainerRows(estimateData?.result), effectiveResultAllowed)) return true;
  if (validateContainerCommercialRows(collectContainerRows(estimateData), defaultAllowed)) return true;
  return validateContainerCommercialRows([
    ...collectSpecCommercialRows(estimateData?.engineResult),
    ...collectSpecCommercialRows(estimateData?.result),
    ...collectSpecCommercialRows(estimateData),
  ], defaultAllowed);
}

function hasCommercialAutoPricedRow(estData = {}) {
  return commercialAutoPricedServices(estData).length > 0;
}

function applyCommercialReplayPins(target, estData = {}, { clearEmpty = false } = {}) {
  const commercialArmed = commercialFloorBoundServices(estData);
  const autoPricedServices = commercialAutoPricedServices(estData);
  if (clearEmpty) {
    target.commercialFloorsArmedServices = commercialArmed.length ? commercialArmed : undefined;
    target.legacyCommercialAutoPriceServices = autoPricedServices.length ? autoPricedServices : undefined;
    target.legacyCommercialAutoPrice = undefined;
  } else {
    if (commercialArmed.length) target.commercialFloorsArmedServices = commercialArmed;
    if (autoPricedServices.length) target.legacyCommercialAutoPriceServices = autoPricedServices;
    delete target.legacyCommercialAutoPrice;
  }
  return target;
}

function applyStoredCommercialAutoPriceSignal(target, storedEstimateData = null) {
  if (!target || typeof target !== 'object') return target;
  const autoPricedServices = storedEstimateData
    ? commercialAutoPricedServices(storedEstimateData)
    : [];
  if (autoPricedServices.length) {
    target.legacyCommercialAutoPriceServices = autoPricedServices;
  } else {
    delete target.legacyCommercialAutoPriceServices;
  }
  delete target.legacyCommercialAutoPrice;
  return target;
}

module.exports = {
  COMMERCIAL_LEGACY_MIN_ANNUAL,
  commercialFloorBoundServices,
  commercialAutoPricedServices,
  collectGovernedCommercialRows,
  hasUnapprovedCommercialFallbackPrices,
  hasCommercialAutoPricedRow,
  applyCommercialReplayPins,
  applyStoredCommercialAutoPriceSignal,
};
