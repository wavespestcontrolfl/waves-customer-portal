/**
 * Upward-only estimate price-raise helpers & write-time guards (owner rulings
 * 2026-12-19: 1A estimates only, 4B strict raise-only for all logins).
 * GATE_ESTIMATE_PRICE_RAISE blocks NEW/changed raises only; saved raises always replay.
 */

const LINE_PRICE_OVERRIDE_REASON_MAX = 300;
const MARGIN_FLOOR_DEFAULT = 0.35;
const RAISE_ONLY_ERROR_MESSAGE = 'Price edits can only raise a price. Use Discounts to lower a price.';
const RAISE_REASON_REQUIRED_MESSAGE = 'Enter an internal reason for each price raise.';
const RAISE_GATED_ERROR_MESSAGE = 'Estimate price raises are not enabled yet (GATE_ESTIMATE_PRICE_RAISE).';
const RAISE_ADMIN_ONLY_MESSAGE = 'Only an admin can raise estimate prices.';
const RAISE_NOT_RAISABLE_MESSAGE = 'That service line cannot be raised here.';
const INTERNAL_PRICE_OVERRIDE_KEYS = new Set([
  'priceOverrideReason', 'priceOverridden', 'priceOverridable', 'priceRaised',
  'priceRaisable', 'priceRaiseAmount', 'priceRaiseUnit',
  'enginePrice', 'engineTotal', 'enginePerApp', 'engineAnnual', 'engineMonthly',
]);
const NON_RAISABLE_RECURRING_SERVICES = new Set([
  'termite_bait', 'termite_bond', 'termite_station_rental', 'mosquito_misting',
  'area_addon', 'trap_only_retainer', 'pest_initial_roach',
]);
const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;
const formatMoneyFigure = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const isPositiveMoney = (raw) => { const n = Number(raw); return Number.isFinite(n) && n > 0 && roundMoney(n) >= 0.01; };
const isEstimatePriceRaiseGateOn = () => require('../../config/feature-gates').estimatePriceRaiseLive?.() === true;
const isAdminPriceRaiseAvailable = (techRole) => techRole === 'admin' && isEstimatePriceRaiseGateOn();

const isObj = (v) => Boolean(v && typeof v === 'object');

function storedLinePriceOverridesOf(estData) {
  if (!isObj(estData)) return null;
  if (isObj(estData.engineRequest)) return estData.engineRequest.options?.linePriceOverrides ?? null;
  if (isObj(estData.engineInputs)) return estData.engineInputs.linePriceOverrides ?? null;
  return isObj(estData.inputs) ? (estData.inputs.linePriceOverrides ?? null) : null;
}

function syncCarrierOverrides(carrier, canonical) {
  if (!isObj(carrier)) return;
  if (isObj(canonical) && Object.keys(canonical).length > 0) carrier.linePriceOverrides = canonical;
  else delete carrier.linePriceOverrides;
}

function canonicalizePersistedLinePriceOverrides(estData) {
  if (!isObj(estData)) return;
  if (isObj(estData.engineRequest)) {
    const canonical = estData.engineRequest.options?.linePriceOverrides;
    syncCarrierOverrides(estData.engineInputs, canonical);
    syncCarrierOverrides(estData.inputs, canonical);
    return;
  }
  if (isObj(estData.engineInputs)) {
    syncCarrierOverrides(estData.inputs, estData.engineInputs.linePriceOverrides);
  }
}

function failClosedError(message, statusCode, code) {
  const err = new Error(message);
  Object.assign(err, { statusCode, status: statusCode, code, failClosed: true });
  return err;
}
function isNonRaisableRecurringService(service) {
  const key = String(service || '').trim();
  return !key || NON_RAISABLE_RECURRING_SERVICES.has(key) || key.startsWith('termite_bond_');
}
function resolveRecurringVisits(item) {
  const visits = Number(item?.visitsPerYear ?? item?.visits ?? item?.selected?.visits ?? item?.frequency ?? item?.appsPerYear);
  return Number.isFinite(visits) && visits > 0 ? visits : 0;
}
function resolveRecurringPerApp(item) {
  const direct = Number(item?.perApp ?? item?.perVisit);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const visits = resolveRecurringVisits(item);
  const annual = Number(item?.annual);
  return visits > 0 && Number.isFinite(annual) && annual > 0 ? roundMoney(annual / visits) : 0;
}
function isRecurringRaiseEligible(item, serviceLineCounts) {
  if (!item || typeof item !== 'object') return false;
  if (item.quoteRequired || item.requiresCustomQuote || item.legacyPinnedReplay) return false;
  if (item.retainerBilling || item.trapOnlyRetainerBilling || isNonRaisableRecurringService(item.service)) return false;
  if (serviceLineCounts && serviceLineCounts.get(item.service) > 1) return false;
  return Number(item.annual) > 0 && resolveRecurringVisits(item) > 0 && resolveRecurringPerApp(item) > 0;
}
function isTermiteInstallRaiseEligible(item) {
  if (!item || item.service !== 'termite_bait') return false;
  if (item.quoteRequired || item.requiresMeasurement || item.ownership === 'rent') return false;
  return Number(item.installation?.price) > 0;
}
function stampRaisableMarkers(lineItems, serviceLineCounts) {
  for (const item of lineItems) {
    if (item?.priceOverridable === true) Object.assign(item, { priceRaisable: true, priceRaiseUnit: 'one_time' });
    else if (isRecurringRaiseEligible(item, serviceLineCounts)) Object.assign(item, { priceRaisable: true, priceRaiseUnit: 'per_application' });
    if (isTermiteInstallRaiseEligible(item)) Object.assign(item.installation, { priceRaisable: true, priceRaiseUnit: 'installation' });
  }
}

function normalizeOverrideEntry(entry) {
  const isObj = entry !== null && typeof entry === 'object';
  const rawPrice = isObj ? entry.price : entry;
  const rawRaise = isObj ? entry.raiseAmount : undefined;
  const hasPrice = rawPrice !== undefined && rawPrice !== null && String(rawPrice).trim() !== '';
  const hasRaise = rawRaise !== undefined && rawRaise !== null && String(rawRaise).trim() !== '';
  const reason = isObj && typeof entry.reason === 'string' ? entry.reason.trim().slice(0, LINE_PRICE_OVERRIDE_REASON_MAX) : '';
  return { rawPrice, rawRaise, hasPrice, hasRaise, reason };
}

function normalizeOverridesMap(raw) {
  const out = new Map();
  const put = (service, entry) => {
    const key = String(service || '').trim();
    if (!key) return;
    const norm = normalizeOverrideEntry(entry);
    if (norm.hasPrice || norm.hasRaise) out.set(key, norm);
  };
  if (Array.isArray(raw)) raw.forEach((entry) => entry && typeof entry === 'object' && put(entry.service, entry));
  else if (raw && typeof raw === 'object') Object.entries(raw).forEach(([service, entry]) => put(service, entry));
  return out;
}

function canonicalEntrySignature(norm) {
  if (!norm) return null;
  const raw = norm.hasRaise ? norm.rawRaise : norm.rawPrice;
  const n = Number(raw);
  return `${norm.hasRaise ? 'raise' : 'price'}:${Number.isFinite(n) ? roundMoney(n) : String(raw)}:${norm.reason}`;
}

const isUnchangedStoredEntry = (service, norm, storedMap) => Boolean(
  storedMap && storedMap.has(service) && canonicalEntrySignature(norm) === canonicalEntrySignature(storedMap.get(service)),
);

function liftTierRow(row, raiseAmount) {
  if (!row || typeof row !== 'object') return;
  const visits = Number(row.visits ?? row.freq);
  if (!(visits > 0)) return;
  if (Number.isFinite(Number(row.perApp))) row.perApp = roundMoney(Number(row.perApp) + raiseAmount);
  if (Number.isFinite(Number(row.perVisit))) row.perVisit = roundMoney(Number(row.perVisit) + raiseAmount);
  if (Number.isFinite(Number(row.annual)) && Number(row.annual) > 0) {
    row.annual = roundMoney(Number(row.annual) + raiseAmount * visits);
    row.monthly = roundMoney(row.annual / 12);
  }
}

function liftCommercialInteriorVariant(variant, raiseAmount, visits) {
  if (!variant || typeof variant !== 'object' || !(Number(variant.annual) > 0)) return variant;
  const annual = roundMoney(Number(variant.annual) + raiseAmount * visits);
  return {
    ...variant,
    annual,
    monthly: roundMoney(annual / 12),
    ...(Number.isFinite(Number(variant.perApp)) ? { perApp: roundMoney(Number(variant.perApp) + raiseAmount) } : {}),
    ...(Number.isFinite(Number(variant.perVisit)) ? { perVisit: roundMoney(Number(variant.perVisit) + raiseAmount) } : {}),
  };
}

function replacePerAppInText(text, oldPerApp, newPerApp) {
  if (typeof text !== 'string' || !(oldPerApp > 0)) return text;
  const escaped = formatMoneyFigure(oldPerApp).replace('.', '\\.');
  const re = new RegExp(`\\$${escaped}(?:\\.00)?(?![\\d,.])`, 'g');
  return text.replace(re, `$${formatMoneyFigure(newPerApp)}`);
}

function updateRaisedRecurringCopy(item, oldPerApp, newPerApp) {
  if (typeof item.detail === 'string') item.detail = replacePerAppInText(item.detail, oldPerApp, newPerApp);
  if (typeof item.invoiceDescription === 'string') item.invoiceDescription = replacePerAppInText(item.invoiceDescription, oldPerApp, newPerApp);
  if (item.display && typeof item.display.detail === 'string') {
    item.display = { ...item.display, detail: replacePerAppInText(item.display.detail, oldPerApp, newPerApp) };
  }
}

function syncRaisedRecurringDerivedFields(item, raiseAmount, visits, oldPerApp, marginFloor) {
  if (Number.isFinite(Number(item.wgMonthly))) item.wgMonthly = item.monthly;
  if (Number.isFinite(Number(item.internalPerVisitRevenue))) item.internalPerVisitRevenue = item.perApp;
  if (Number(item.basePrice) > 0) item.basePrice = roundMoney(Number(item.basePrice) + raiseAmount);
  if (Number(item.oneTimeAnchorPerApp) > 0) item.oneTimeAnchorPerApp = roundMoney(Number(item.oneTimeAnchorPerApp) + raiseAmount);
  if (Number(item.annualBeforeCredits) > 0) item.annualBeforeCredits = item.annual;
  if (Number(item.monthlyBeforeCredits) > 0) item.monthlyBeforeCredits = item.monthly;
  if (item.interiorOption && typeof item.interiorOption === 'object') {
    item.interiorOption = {
      ...item.interiorOption,
      combined: liftCommercialInteriorVariant(item.interiorOption.combined, raiseAmount, visits),
      exteriorOnly: liftCommercialInteriorVariant(item.interiorOption.exteriorOnly, raiseAmount, visits),
    };
  }
  updateRaisedRecurringCopy(item, oldPerApp, resolveRecurringPerApp(item));
  const cost = Number(item.costs?.annualCost ?? item.costs?.total);
  if (Number.isFinite(cost) && item.annual > 0) {
    item.margin = Math.round(((item.annual - cost) / item.annual) * 1000) / 1000;
    item.marginFloorOk = item.margin >= marginFloor;
  }
}

function applyRecurringRaise(item, raiseAmount, reason, marginFloor = MARGIN_FLOOR_DEFAULT) {
  const visits = resolveRecurringVisits(item);
  const before = { perApp: resolveRecurringPerApp(item), annual: Number(item.annual), monthly: Number(item.monthly) };
  const tiers = Array.isArray(item.tiers) ? item.tiers : [];
  for (const tier of tiers) liftTierRow(tier, raiseAmount);
  const selected = item.selected && typeof item.selected === 'object' ? item.selected : null;
  if (selected && !tiers.includes(selected)) liftTierRow(selected, raiseAmount);
  if (selected && Number(selected.annual) > 0) {
    item.annual = selected.annual;
    item.monthly = selected.monthly;
    if (Number.isFinite(Number(selected.perApp))) item.perApp = selected.perApp;
    if (Number.isFinite(Number(selected.perVisit))) item.perVisit = selected.perVisit;
  } else {
    if (Number.isFinite(Number(item.perApp))) item.perApp = roundMoney(Number(item.perApp) + raiseAmount);
    if (Number.isFinite(Number(item.perVisit))) item.perVisit = roundMoney(Number(item.perVisit) + raiseAmount);
    item.annual = roundMoney(before.annual + raiseAmount * visits);
    item.monthly = roundMoney(item.annual / 12);
  }
  syncRaisedRecurringDerivedFields(item, raiseAmount, visits, before.perApp, marginFloor);
  // Additive raises keep priceOverridden unset so guessed-footprint send holds remain enforced.
  Object.assign(item, {
    enginePerApp: before.perApp, engineAnnual: before.annual, engineMonthly: before.monthly,
    priceRaised: true, priceRaiseAmount: raiseAmount,
    priceRaiseUnit: 'per_application', priceOverrideReason: reason || null,
  });
}

function applyTermiteInstallRaise(item, raiseAmount, reason) {
  const before = Number(item.installation.price);
  item.installation.enginePrice = before;
  item.installation.price = roundMoney(before + raiseAmount);
  if (Number(item.installation.retailValue) > 0) {
    item.installation.retailValue = roundMoney(Number(item.installation.retailValue) + raiseAmount);
  }
  Object.assign(item.installation, {
    priceRaised: true, priceRaiseAmount: raiseAmount,
    priceRaiseUnit: 'installation', priceOverrideReason: reason || null,
  });
}

function hasNewOrChangedPriceOverrides(raw, storedRaw = null) {
  const nextMap = normalizeOverridesMap(raw);
  if (nextMap.size === 0) return false;
  const storedMap = normalizeOverridesMap(storedRaw);
  for (const [service, norm] of nextMap.entries()) {
    if (!isUnchangedStoredEntry(service, norm, storedMap)) return true;
  }
  return false;
}

function validateSingleNewOverride(norm, { gateOn, isAdmin }) {
  if (norm.hasRaise && norm.hasPrice) throw failClosedError('Send either a price raise amount or a price, not both.', 400, 'LINE_PRICE_RAISE_INVALID');
  if (!gateOn) {
    if (norm.hasRaise) throw failClosedError(RAISE_GATED_ERROR_MESSAGE, 403, 'ESTIMATE_PRICE_RAISE_GATED');
    return;
  }
  if (!isAdmin) throw failClosedError(RAISE_ADMIN_ONLY_MESSAGE, 403, 'ESTIMATE_PRICE_RAISE_FORBIDDEN');
  if (!norm.reason) throw failClosedError(RAISE_REASON_REQUIRED_MESSAGE, 400, 'LINE_PRICE_RAISE_REASON_REQUIRED');
  if (!isPositiveMoney(norm.hasRaise ? norm.rawRaise : norm.rawPrice)) {
    throw failClosedError(RAISE_ONLY_ERROR_MESSAGE, 400, 'LINE_PRICE_RAISE_NOT_HIGHER');
  }
}

function validateNewLinePriceOverridesInput(raw, { gateOn, isAdmin, storedRaw = null } = {}) {
  const nextMap = normalizeOverridesMap(raw);
  if (nextMap.size === 0) return;
  const storedMap = normalizeOverridesMap(storedRaw);
  for (const [service, norm] of nextMap.entries()) {
    if (!isUnchangedStoredEntry(service, norm, storedMap)) validateSingleNewOverride(norm, { gateOn, isAdmin });
  }
}

function findAppliedTarget(lineItems, service) {
  if (service === 'termite_bait_installation') {
    const tb = (lineItems || []).find((li) => li && li.service === 'termite_bait');
    return tb?.installation?.priceRaisable === true ? tb.installation : null;
  }
  return (lineItems || []).find((li) => li && li.service === service) || null;
}

function assertSingleAppliedRaise(lineItems, service, norm) {
  const target = findAppliedTarget(lineItems, service);
  const eligible = target && (target.priceRaisable === true || target.priceOverridable === true);
  const applied = target && (target.priceRaised === true || target.priceOverridden === true);
  if (!eligible || !applied) throw failClosedError(RAISE_NOT_RAISABLE_MESSAGE, 400, 'LINE_PRICE_RAISE_NOT_RAISABLE');
  if (!norm.hasPrice) return;
  const engineNum = Number(target.enginePrice ?? target.engineTotal);
  const nextNum = Number(target.price ?? target.total);
  if (!(Number.isFinite(engineNum) && Number.isFinite(nextNum) && nextNum > engineNum)) {
    throw failClosedError(RAISE_ONLY_ERROR_MESSAGE, 400, 'LINE_PRICE_RAISE_NOT_HIGHER');
  }
}

function assertRaiseOnlyApplied(lineItems, raw, { gateOn, storedRaw = null } = {}) {
  if (!gateOn) return;
  const nextMap = normalizeOverridesMap(raw);
  if (nextMap.size === 0) return;
  const storedMap = normalizeOverridesMap(storedRaw);
  for (const [service, norm] of nextMap.entries()) {
    if (!isUnchangedStoredEntry(service, norm, storedMap)) assertSingleAppliedRaise(lineItems, service, norm);
  }
}

function stripOverrideReasonsForReplay(raw) {
  const map = normalizeOverridesMap(raw);
  if (map.size === 0) return null;
  const out = {};
  for (const [service, norm] of map.entries()) {
    const val = norm.hasRaise ? norm.rawRaise : norm.rawPrice;
    if (!isPositiveMoney(val)) continue;
    out[service] = norm.hasRaise ? { raiseAmount: roundMoney(val) } : { price: roundMoney(val) };
  }
  return Object.keys(out).length ? out : null;
}

function applyReplayLinePriceOverrides(out, estData) {
  const raw = storedLinePriceOverridesOf(estData);
  const cleaned = raw ? stripOverrideReasonsForReplay(raw) : null;
  if (cleaned) out.linePriceOverrides = cleaned;
  else delete out.linePriceOverrides;
}

function guardRecomputePriceOverridesBefore(v1Input, { enforce, isAdmin, storedEstimateData }) {
  if (!enforce) return { gateOn: false, storedRaw: null };
  const gateOn = isEstimatePriceRaiseGateOn();
  const storedRaw = storedLinePriceOverridesOf(storedEstimateData);
  validateNewLinePriceOverridesInput(v1Input?.linePriceOverrides, { gateOn, isAdmin, storedRaw });
  return { gateOn, storedRaw };
}

function guardNonRecomputedPriceRaises(estimateData, { enforce, isAdmin, storedEstimateData, quoteRequired = false }) {
  canonicalizePersistedLinePriceOverrides(estimateData);
  if (!enforce) return;
  const posted = storedLinePriceOverridesOf(estimateData);
  const saved = storedLinePriceOverridesOf(storedEstimateData);
  if (!hasNewOrChangedPriceOverrides(posted, saved)) return;
  const gateOn = isEstimatePriceRaiseGateOn();
  validateNewLinePriceOverridesInput(posted, { gateOn, isAdmin, storedRaw: saved });
  if (gateOn) {
    const msg = quoteRequired
      ? 'Quote-required estimates cannot carry a price raise until priced.'
      : 'Server pricing is required to save a price raise. Retry the save.';
    throw failClosedError(msg, 400, quoteRequired ? 'LINE_PRICE_RAISE_NOT_RAISABLE' : 'LINE_PRICE_RAISE_REQUIRES_SERVER_PRICING');
  }
}

function termiteInstallRaiseMappedFields(inst) {
  if (!inst || typeof inst !== 'object') return {};
  const out = {};
  if (inst.priceRaisable === true) Object.assign(out, { priceRaisable: true, priceRaiseUnit: inst.priceRaiseUnit || 'installation' });
  if (inst.priceRaised === true) {
    Object.assign(out, {
      priceRaised: true, priceRaiseAmount: inst.priceRaiseAmount,
      enginePrice: inst.enginePrice, priceOverrideReason: inst.priceOverrideReason || null,
    });
  }
  return out;
}

function summarizeRaisedLineItem(item) {
  const isRecurring = item.priceRaiseUnit === 'per_application';
  const enginePrice = isRecurring ? Number(item.enginePerApp) : Number(item.enginePrice ?? item.engineTotal);
  const raisedPrice = isRecurring ? resolveRecurringPerApp(item) : Number(item.price ?? item.total);
  return {
    service: item.service,
    unit: item.priceRaiseUnit || 'one_time',
    enginePrice,
    raisedPrice,
    raiseAmount: item.priceRaised === true ? Number(item.priceRaiseAmount) : roundMoney(raisedPrice - enginePrice),
    reason: item.priceOverrideReason || '',
  };
}

function extractAppliedRaisesFromEngine(rawEngineResult) {
  const raises = [];
  for (const item of Array.isArray(rawEngineResult?.lineItems) ? rawEngineResult.lineItems : []) {
    if (item?.priceRaised === true) {
      raises.push(summarizeRaisedLineItem(item));
    } else if (item?.priceOverridden === true) {
      const s = summarizeRaisedLineItem(item);
      if (s.raiseAmount > 0) raises.push(s);
    }
    if (item?.installation?.priceRaised === true) {
      raises.push({
        service: 'termite_bait_installation', unit: 'installation',
        enginePrice: Number(item.installation.enginePrice), raisedPrice: Number(item.installation.price),
        raiseAmount: Number(item.installation.priceRaiseAmount), reason: item.installation.priceOverrideReason || '',
      });
    }
  }
  return raises;
}

function applySingleRaiseOverride(item, rawRaise, reason, { overrideLinePrice, marginFloor, uniqueStrings, addRoutingWarning }) {
  if (!isPositiveMoney(rawRaise)) {
    item.warnings = uniqueStrings([
      ...(Array.isArray(item.warnings) ? item.warnings : []),
      `Ignoring invalid price raise for ${item.service} — the engine price applies. Enter a positive dollar raise.`,
    ]);
    return;
  }
  const rounded = roundMoney(rawRaise);
  if (item.priceRaiseUnit === 'per_application') return applyRecurringRaise(item, rounded, reason, marginFloor);
  if (item.priceOverridable === true) {
    const base = Number(item.price) > 0 ? Number(item.price) : Number(item.total);
    overrideLinePrice(item, roundMoney(base + rounded), reason, { additive: true });
    Object.assign(item, { priceRaised: true, priceRaiseAmount: rounded, priceRaiseUnit: 'one_time' });
    return;
  }
  addRoutingWarning(`Price raise for ${item.service} ignored — that line cannot be raised.`);
}

function applyTermiteInstallOverride(lineItems, entry, { uniqueStrings, addRoutingWarning }) {
  const tb = lineItems.find((li) => li && li.service === 'termite_bait');
  if (!tb || tb.installation?.priceRaisable !== true) {
    addRoutingWarning('Price raise for termite_bait_installation ignored — no raisable termite installation line on this estimate.');
    return;
  }
  if (!entry.hasRaise) {
    addRoutingWarning('Price override for termite_bait_installation ignored — use a positive raise amount.');
    return;
  }
  if (!isPositiveMoney(entry.rawRaise)) {
    tb.warnings = uniqueStrings([
      ...(Array.isArray(tb.warnings) ? tb.warnings : []),
      'Ignoring invalid price raise for termite_bait_installation — the engine price applies. Enter a positive dollar raise.',
    ]);
    return;
  }
  applyTermiteInstallRaise(tb, roundMoney(entry.rawRaise), entry.reason);
}

function floorLawnBeforeRaises(lineItems, lawnFloorCtx, floorFn) {
  if (!lawnFloorCtx || lawnFloorCtx.legacyRaiseList) return;
  for (const li of lineItems) {
    if (li?.service === 'lawn_care' && li.annual) floorFn(li, lawnFloorCtx.minPerVisit);
  }
}

const effectiveOverridesRaw = (raw, ctx) => (ctx?.operatorAdjustmentsAllowed === false ? null : raw);

function applyAllLinePriceOverrides(lineItems, raw, ctx) {
  const { linePriceOverrideEligible, overrideLinePrice, floorLawnListToRealMinimum, lawnFloorCtx, marginFloor, uniqueStrings, addRoutingWarning } = ctx;
  floorLawnBeforeRaises(lineItems, lawnFloorCtx, floorLawnListToRealMinimum);
  const serviceLineCounts = new Map();
  for (const item of lineItems) serviceLineCounts.set(item?.service, (serviceLineCounts.get(item?.service) || 0) + 1);
  for (const item of lineItems) {
    if (linePriceOverrideEligible(item, serviceLineCounts)) item.priceOverridable = true;
  }
  stampRaisableMarkers(lineItems, serviceLineCounts);
  const overrides = normalizeOverridesMap(effectiveOverridesRaw(raw, ctx));
  if (overrides.size === 0) return;
  const matched = new Set();
  if (overrides.has('termite_bait_installation')) {
    matched.add('termite_bait_installation');
    applyTermiteInstallOverride(lineItems, overrides.get('termite_bait_installation'), { uniqueStrings, addRoutingWarning });
  }
  for (const item of lineItems) {
    if (!overrides.has(item?.service)) continue;
    matched.add(item.service);
    applyLineEntryOverride(item, overrides.get(item.service), { overrideLinePrice, marginFloor, uniqueStrings, addRoutingWarning });
  }
  overrides.forEach((_entry, service) => {
    if (!matched.has(service)) addRoutingWarning(`Price override for ${service} ignored — no priced line with that service key on this estimate.`);
  });
}

function applyLineEntryOverride(item, entry, ctx) {
  const { overrideLinePrice, marginFloor, uniqueStrings, addRoutingWarning } = ctx;
  if (entry.hasRaise) {
    if (item.priceRaisable !== true) return addRoutingWarning(`Price raise for ${item.service} ignored — that line cannot be raised.`);
    return applySingleRaiseOverride(item, entry.rawRaise, entry.reason, { overrideLinePrice, marginFloor, uniqueStrings, addRoutingWarning });
  }
  if (item.priceOverridable !== true) {
    return addRoutingWarning(`Price override for ${item.service} ignored — only a priced one-time or specialty line with its own service key can be overridden.`);
  }
  if (!isPositiveMoney(entry.rawPrice)) {
    item.warnings = uniqueStrings([
      ...(Array.isArray(item.warnings) ? item.warnings : []),
      `Ignoring invalid price override for ${item.service} — the engine price applies. Enter a positive dollar amount to override.`,
    ]);
    return;
  }
  overrideLinePrice(item, roundMoney(entry.rawPrice), entry.reason);
}

function isAdminForPriceRaise({ waiveSetupFeeAllowed, moveAllowed, technician, priceRaiseAllowed } = {}) {
  return priceRaiseAllowed === true || waiveSetupFeeAllowed === true || moveAllowed === true || String(technician?.role || '').toLowerCase() === 'admin';
}

function attachAdminPriceRaiseFlag(mapped, officePrices) {
  if (mapped && officePrices && isEstimatePriceRaiseGateOn()) mapped.priceRaiseAvailable = true;
}

function generateWithPriceRaiseGuard(generateWithFleaRecord, generateEstimate, v1Input, fleaRecord, guardOpts = {}) {
  const enforce = guardOpts.enforce === true
    || (guardOpts.replaySavedPricingKnobs !== true && guardOpts.enforcePriceRaisePolicy === true);
  const isAdmin = guardOpts.isAdmin === true || guardOpts.priceRaiseAllowed === true;
  const guard = guardRecomputePriceOverridesBefore(v1Input, {
    enforce, isAdmin, storedEstimateData: guardOpts.storedEstimateData,
  });
  const v1 = generateWithFleaRecord(generateEstimate, v1Input, fleaRecord);
  assertRaiseOnlyApplied(v1.lineItems, v1Input?.linePriceOverrides, guard);
  return v1;
}

function termiteInstallDetailText(tbLI, isSetup) {
  if (!isSetup) return `${tbLI.stations} stations · ${tbLI.perimeter} linear ft perimeter`;
  if (tbLI.installation?.priceRaised === true || tbLI.setup?.waived === true) return `${tbLI.stations} stations · Waves-owned`;
  const { perStation = '', perStationAfter = perStation, firstStations } = tbLI.setup || {};
  const rate = perStationAfter !== perStation && tbLI.stations > firstStations
    ? `$${perStation} each for the first ${firstStations}, $${perStationAfter} for each after`
    : `$${perStation} per station`;
  return `${tbLI.stations} stations · ${rate} · Waves-owned`;
}

module.exports = {
  INTERNAL_PRICE_OVERRIDE_KEYS, LINE_PRICE_OVERRIDE_REASON_MAX,
  RAISE_ONLY_ERROR_MESSAGE, RAISE_REASON_REQUIRED_MESSAGE, RAISE_GATED_ERROR_MESSAGE,
  RAISE_ADMIN_ONLY_MESSAGE, RAISE_NOT_RAISABLE_MESSAGE,
  isEstimatePriceRaiseGateOn, isAdminPriceRaiseAvailable, isAdminForPriceRaise, attachAdminPriceRaiseFlag,
  storedLinePriceOverridesOf, canonicalizePersistedLinePriceOverrides, applyReplayLinePriceOverrides,
  guardRecomputePriceOverridesBefore, guardNonRecomputedPriceRaises, generateWithPriceRaiseGuard,
  termiteInstallRaiseMappedFields, termiteInstallDetailText, resolveRecurringVisits, resolveRecurringPerApp,
  isRecurringRaiseEligible, isTermiteInstallRaiseEligible, stampRaisableMarkers,
  normalizeOverrideEntry, normalizeOverridesMap, applyRecurringRaise, applyTermiteInstallRaise,
  applySingleRaiseOverride, applyTermiteInstallOverride, floorLawnBeforeRaises, applyAllLinePriceOverrides,
  hasNewOrChangedPriceOverrides, validateNewLinePriceOverridesInput, assertRaiseOnlyApplied,
  stripOverrideReasonsForReplay, extractAppliedRaisesFromEngine,
};
