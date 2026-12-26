// ============================================================
// estimate-engine.js — Waves Estimate Engine (Orchestrator)
// Combines property calculation, service pricing, and discounts
// into a complete customer estimate
// ============================================================
const { GLOBAL, WAVEGUARD, URGENCY, TREE_SHRUB, PEST, LAWN_PRICING_V2, TERMITE, PALM } = require('./constants');
const { SAME_DAY_FEE_KEY } = require('./dead-rodent-lines');
const { termiteAnnualPlanSelectionEnabled } = require('../../config/feature-gates');
const { resolveLawnCostPlusBasis } = require('./lawn-cost-plus-knobs');

// Optional logger — the engine must stay requireable from CLI/test harnesses
// that don't carry the server logger, so binding events log best-effort.
let logger = null;
try { logger = require('../logger'); } catch { /* engine used outside the server */ }

// All-in annual cost (direct + admin) + margin floor for the guarded services,
// mirroring discount-engine.applyMarginGuard's per-service cost shapes. Returns
// null for services that don't expose a cost basis.
function guardedLineCost(item) {
  if (item.service === 'pest_control') {
    const cost = Number(item.costs?.annualCost);
    return Number.isFinite(cost) ? { cost, floor: Number(GLOBAL.MARGIN_FLOOR) } : null;
  }
  if (item.service === 'tree_shrub') {
    const direct = Number(item.costs?.directCost);
    const admin = Number(item.costs?.adminCost ?? GLOBAL.ADMIN_ANNUAL);
    return Number.isFinite(direct)
      ? { cost: direct + admin, floor: Number(TREE_SHRUB.marginFloor || GLOBAL.MARGIN_FLOOR) }
      : null;
  }
  if (item.service === 'lawn_care') {
    // Report-only lawn margin visibility for the manual-discount audit
    // (owner ruling 2026-07-17: margins surfaced, never enforced). With the
    // cost floor disarmed the allocation may spend lawn's full annual, so
    // the warn path must still price-check it — otherwise a below-margin
    // lawn manual discount gets neither a cap nor the promised "looks low"
    // warning while pest/tree lines do.
    const cost = Number(item.costs?.total);
    return Number.isFinite(cost)
      ? { cost, floor: Number(lawnMarginTarget(item) ?? GLOBAL.MARGIN_FLOOR) }
      : null;
  }
  const reportOnlyCost = reportOnlyLineCost(item);
  return reportOnlyCost === null ? null : { cost: reportOnlyCost, floor: Number(GLOBAL.MARGIN_FLOOR) };
}

// Annual cost basis for the recurring lines that carry a REPORT-ONLY margin
// signal against GLOBAL.MARGIN_FLOOR (owner approval 2026-11-01, audit D5):
// rodent bait and mosquito already return an all-in costs.annualCost
// (admin included); termite bait returns the monitoring-program cost model
// (service labor + cartridges + follow-up reserve, install excluded). The
// pricers' own numbers, read as-is. Null = no cost basis (legacy pinned
// replays, quote-required lines), so no signal is stamped.
function reportOnlyLineCost(item) {
  let raw;
  if (item.service === 'rodent_bait' || item.service === 'mosquito') raw = item.costs?.annualCost;
  else if (item.service === 'termite_bait') raw = item.costs?.annualTotal;
  else return null;
  const cost = Number(raw);
  return raw != null && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

// Report-only post-WaveGuard-discount margin signal for rodent bait, mosquito
// and termite bait: same item fields and warning shape as the lawn branch.
// Never moves annualAfterDiscount or any other price field.
function stampReportOnlyWaveGuardMargin(item, discount, warnings) {
  const cost = reportOnlyLineCost(item);
  const finalAnnual = Number(item.annualAfterDiscount);
  if (cost === null || !(finalAnnual > 0)) return;
  const marginFloor = Number(GLOBAL.MARGIN_FLOOR);
  const margin = (finalAnnual - cost) / finalAnnual;
  item.finalMargin = Math.round(margin * 1000) / 1000;
  item.belowMarginFloor = margin < marginFloor;
  if (!item.belowMarginFloor || !((discount?.effectiveDiscount || 0) > 0)) return;
  warnings.push({
    service: item.service,
    type: 'waveguard_discount_below_margin_floor',
    margin: item.finalMargin,
    marginFloor,
    finalAnnual,
    annualCost: Math.round(cost * 100) / 100,
    message: `${item.service} WaveGuard discount drops collected margin to ${(margin * 100).toFixed(1)}% (below the ${(marginFloor * 100).toFixed(0)}% review floor) — price stands as discounted`,
  });
}

// The collected-margin target a lawn line reports against. A cost-plus line
// carries the target from its stamped cost basis, so a later config edit does
// not change what a saved quote reports; every other line reads the live value.
function lawnMarginTarget(item) {
  // priceLawnCare puts listMargin and costFloorDetails on the selected tier row.
  const row = item.selected || item;
  const stamped = row.listMargin != null ? row.costFloorDetails?.targetCollectedMarginFloor : undefined;
  return stamped ?? LAWN_PRICING_V2.targetCollectedMarginFloor;
}

// Post-discount protected annual for a lawn line: the greater of the program
// minimum and the line's own 35% collected-margin floor, never above the
// line's current annual (legacy below-floor lines stay merely undiscountable,
// they are never raised). Shared by the hard manual-discount guard and the
// per-line manual audit so the aggregate cap and the per-line allocation can
// never disagree about where lawn's floor sits.
// ENFORCEMENT helper only (owner ruling 2026-07-17: floors report, never
// enforce): the margin floor counts toward the protected annual solely when
// the caller passes marginFloorArmed (useLawnCostFloor re-armed) — the
// reporting fields (minimumCollectedAnnualPrice/costFloorAnnual) ride every
// quote regardless and must not arm this guard by their mere presence. The
// program minimum keeps its own kill value (0 = disarmed).
function lawnLineProtectedAnnual(item, { marginFloorArmed = false, programMinimumMonthly, minimumPerVisitAfterDiscount = 0 } = {}) {
  const minMonthly = programMinimumMonthly != null
    ? Number(programMinimumMonthly)
    : Number(LAWN_PRICING_V2.programMinimumMonthly);
  const programFloorAnnual = Number.isFinite(minMonthly) && minMonthly > 0
    ? roundMoney(minMonthly * 12)
    : 0;
  const rawMarginFloor = marginFloorArmed
    ? Number(item.minimumCollectedAnnualPrice ?? item.costFloorAnnual)
    : NaN;
  const marginFloorAnnual = Number.isFinite(rawMarginFloor) && rawMarginFloor > 0
    ? rawMarginFloor
    : 0;
  const lineAnnual = Number(item.annualAfterDiscount || item.annual || 0);
  return {
    lineAnnual,
    protectedAnnual: Math.min(lineAnnual, Math.max(programFloorAnnual, marginFloorAnnual, lawnPerVisitMinFloorAnnual(item, minimumPerVisitAfterDiscount))),
    marginFloorBinding: marginFloorAnnual > programFloorAnnual,
  };
}

// Report-only "looks low" signal for a lawn line (owner ruling 2026-07-17:
// margins surfaced, never enforced): armed or not, a WaveGuard-discounted
// lawn line that lands under the 35% collected-margin target emits the same
// belowMarginFloor / finalMargin signals pest and tree/shrub carry, plus a
// Pricing Review Note via marginWarnings. Cent-rounded floor prices sit
// within ~1e-5 of target, so an at-floor armed cap must not read as a breach
// (same 1e-4 tolerance as the floor pins and the manual-discount audit).
// Re-stamping (after a later list raise) replaces the line's earlier entry.
function stampLawnWaveGuardMargin(item, discount, warnings) {
  const prior = warnings.findIndex((w) => w.service === 'lawn_care' && w.type === 'waveguard_discount_below_margin_floor');
  if (prior >= 0) warnings.splice(prior, 1);
  const lawnCostTotal = Number(item.costs?.total);
  const finalLawnAnnual = Number(item.annualAfterDiscount);
  if (!(Number.isFinite(lawnCostTotal) && lawnCostTotal >= 0 && finalLawnAnnual > 0)) return;
  const lawnMargin = (finalLawnAnnual - lawnCostTotal) / finalLawnAnnual;
  const lawnTarget = Number(lawnMarginTarget(item) ?? 0.35);
  item.finalMargin = Math.round(lawnMargin * 1000) / 1000;
  item.belowMarginFloor = lawnMargin < lawnTarget - 1e-4;
  if (item.belowMarginFloor && (discount.effectiveDiscount || 0) > 0) {
    warnings.push({
      service: 'lawn_care',
      type: 'waveguard_discount_below_margin_floor',
      margin: item.finalMargin,
      marginFloor: lawnTarget,
      finalAnnual: finalLawnAnnual,
      annualCost: Math.round(lawnCostTotal * 100) / 100,
      message: `lawn_care WaveGuard discount drops collected margin to ${(lawnMargin * 100).toFixed(1)}% (below the ${(lawnTarget * 100).toFixed(0)}% review floor) — price stands as discounted`,
    });
  }
}

// Lawn minimum per application, honest display (owner 2026-11-28), NEW quotes only: the $55 minimum caps the DISCOUNTED price
// (the customer's net per application), and the crossed-out list stays the real list price instead of being inflated until
// list x discount lands on $55. Quotes saved Nov 6-28 replay the inflated list (input.legacyLawnMinRaiseList, derived from the
// quote's own stamp in estimate-floor-signal-replay.js). 0 = no per-application minimum (legacy replay, rule off, no cadence).
function lawnPerVisitMinFloorAnnual(item, minPerVisit) {
  const min = Number(minPerVisit);
  const visits = Number(item?.selected?.visits ?? item?.frequency);
  return min > 0 && visits > 0 ? roundMoney(min * visits) : 0;
}

// The list is only lifted when the real market list is itself under the minimum (no discount involved): a lawn never lists, or
// sells, under $55 an application. Never inflated beyond that.
function floorLawnListToRealMinimum(item, minPerVisit) {
  if (!(minPerVisit > 0)) return;
  const lift = (row) => {
    const visits = Number(row.visits ?? row.freq);
    const target = lawnPerVisitMinFloorAnnual({ frequency: visits }, minPerVisit);
    if (!(target > 0) || !(Number(row.annual) > 0) || Number(row.annual) >= target) return false;
    row.annual = target;
    row.monthly = roundMoney(target / 12);
    row.perApp = roundMoney(target / visits);
    row.minimumAfterDiscountApplied = true;
    row.minimumAfterDiscountPerVisit = minPerVisit;
    return true;
  };
  for (const tier of Array.isArray(item.tiers) ? item.tiers : []) lift(tier);
  const selected = item.selected && typeof item.selected === 'object' ? item.selected : null;
  if (selected && !(Array.isArray(item.tiers) && item.tiers.includes(selected))) lift(selected);
  if (!(selected?.minimumAfterDiscountApplied)) return;
  item.annual = selected.annual;
  item.monthly = selected.monthly;
  item.perApp = selected.perApp;
  item.wgMonthly = selected.monthly;
  item.minimumAfterDiscountApplied = true;
  item.minimumAfterDiscountPerVisit = minPerVisit;
  const cost = Number(item.costs?.total);
  if (Number.isFinite(cost) && item.annual > 0) {
    item.margin = Math.round(((item.annual - cost) / item.annual) * 1000) / 1000;
    item.marginFloorOk = item.margin >= GLOBAL.MARGIN_FLOOR;
  }
}

// Lawn minimum per visit AFTER discounts (owner 2026-11-06): a residential
// recurring lawn customer never pays less than minPerVisit an application
// once the WaveGuard tier % and a typed discount come off (a dollar
// discount: raiseLawnListForFixedDiscount below). The LIST
// price (the crossed-out number) is raised instead of the discount shrinking,
// so the customer still sees the full discount: list = minimum / (1 - discount).
// Every sold cadence is raised with the same discount, so the public page,
// which re-applies the discount to the stored list rows, shows the same $55.
// keepFraction = the share of list the customer pays (0.9 for Silver).
// alsoCovers = dollars a year still to come off after keepFraction (the lawn's
// share of a typed dollar discount, plus any flat credit), so the list covers
// them too.
function raiseLawnListForMinimumAfterDiscount(item, keepFraction, minPerVisit, alsoCovers = 0) {
  if (!(minPerVisit > 0) || !(keepFraction > 0) || keepFraction > 1) return;
  const raise = (row) => {
    const visits = Number(row.visits ?? row.freq);
    const annual = Number(row.annual);
    if (!(visits > 0) || !(annual > 0)) return false;
    const target = roundMoney(minPerVisit * visits + alsoCovers);
    const paid = (list) => roundMoney(list * keepFraction);
    if (paid(annual) >= target) return false;
    let list = roundMoney(target / keepFraction);
    while (paid(list) < target) list = roundMoney(list + 0.01);
    row.annual = list;
    row.monthly = roundMoney(list / 12);
    row.perApp = roundMoney(list / visits);
    row.minimumAfterDiscountApplied = true;
    row.minimumAfterDiscountPerVisit = minPerVisit;
    return true;
  };
  for (const tier of Array.isArray(item.tiers) ? item.tiers : []) raise(tier);
  // item.selected / item.recommended are the same row objects as one of the
  // tiers; the line's own annual/monthly/perApp mirror the selected row.
  const selected = item.selected && typeof item.selected === 'object' ? item.selected : null;
  if (selected && !(Array.isArray(item.tiers) && item.tiers.includes(selected))) raise(selected);
  if (selected?.minimumAfterDiscountApplied) {
    item.annual = selected.annual;
    item.monthly = selected.monthly;
    item.perApp = selected.perApp;
    item.wgMonthly = selected.monthly;
    item.minimumAfterDiscountApplied = true;
    item.minimumAfterDiscountPerVisit = minPerVisit;
    const cost = Number(item.costs?.total);
    if (Number.isFinite(cost) && item.annual > 0) {
      item.margin = Math.round(((item.annual - cost) / item.annual) * 1000) / 1000;
      item.marginFloorOk = item.margin >= GLOBAL.MARGIN_FLOOR;
    }
  } else {
    raise(item);
  }
}

// Typed DOLLAR discount on a lawn quote (owner 2026-11-06): the same $55
// minimum. generateEstimate spreads the dollar amount across the
// discountable estimate in proportion to price, so the lawn's share grows as
// its price does; find the after-WaveGuard lawn amount whose remainder after
// its share is the minimum, then raise every cadence by that share (the
// public page takes the same dollar slice off whichever cadence is picked).
// otherDiscountable = the rest of the discountable estimate. Returns the
// change in the lawn's after-WaveGuard annual (0 when nothing moved).
function raiseLawnListForFixedDiscount(item, fixedAmount, otherDiscountable, minPerVisit) {
  const paidNow = Number(item.annualAfterDiscount);
  const visits = Number(item.selected?.visits ?? item.frequency);
  const keep = 1 - (item.discount?.effectiveDiscount || 0);
  if (!(minPerVisit > 0) || !(fixedAmount > 0) || !(paidNow > 0) || !(visits > 0) || !(keep > 0)) return 0;
  // A dollar amount that covers the whole estimate is a free plan, not a price.
  if (fixedAmount >= paidNow + otherDiscountable) return 0;
  const target = roundMoney(minPerVisit * visits);
  const shareAt = (a) => roundMoney(fixedAmount * (a / (a + otherDiscountable)));
  let paid = paidNow;
  for (let i = 0; i < 25 && roundMoney(paid - shareAt(paid)) < target; i += 1) {
    paid = roundMoney(target + shareAt(paid) + (i > 10 ? 0.01 * (i - 10) : 0));
  }
  // A flat credit already taken off this line comes off the raised list too.
  const credit = Math.max(0, roundMoney(roundMoney(Number(item.annual) * keep) - paidNow));
  // Every cadence is checked even when the selected one already clears the
  // minimum: the public page takes the same dollar slice off whichever
  // cadence the customer picks (codex #7709 P1).
  const listBefore = Number(item.annual);
  raiseLawnListForMinimumAfterDiscount(item, keep, minPerVisit, roundMoney(shareAt(paid) + credit));
  if (Number(item.annual) === listBefore) return 0;
  item.annualBeforeDiscount = item.annual;
  const newPaid = roundMoney(roundMoney(item.annual * keep) - credit);
  const delta = roundMoney(newPaid - paidNow);
  item.annualAfterDiscount = newPaid;
  item.monthlyAfterDiscount = roundMoney(newPaid / 12);
  return delta;
}
const { calculatePropertyProfile } = require('./property-calculator');
const { deriveModifiers, deriveNotes } = require('./modifiers');
const { trustedUnitBand } = require('./unit-band-pricing');
const { oneTimePestNoHomeAgeLive, quarterlyPerAppWithoutHomeAge } = require('./one-time-pest-home-age');

// GATE_ONE_TIME_PEST_NO_HOME_AGE (owner 2026-11-26): whether this pricing run
// keeps the home-age adjustment out of one-time pest prices. A stored estimate
// replayed as sold keeps the rule it was priced on (input.oneTimePestNoHomeAgeReplay,
// read from the saved plan line by the server), whatever the gate says today.
function oneTimePestHomeAgeExcluded(input) {
  return input.savedEstimateReplay === true
    ? input.oneTimePestNoHomeAgeReplay === true
    : oneTimePestNoHomeAgeLive();
}
const {
  pricePestControl, pricePestInitialRoach, priceLawnCare, priceTreeShrub,
  priceCommercialLawn, priceCommercialTreeShrub, priceCommercialPest,
  priceCommercialMosquito, priceCommercialTermiteBait, priceCommercialRodentBait, pricePalmInjection,
  priceMosquito, priceMosquitoMisting, priceTermiteBait, priceTermiteBond, priceTermiteStationRental,
  priceRodentBait, priceRodentTrapping,
  priceRodentTrappingFollowups, priceSanitation, priceBaitSetup,
  priceRodentInspection, priceTrapOnlyRetainer, priceRodentWireMesh, priceRodentBirdBoxes,
  selectRodentBundle, applyRodentBundle,
  priceOneTimePest, priceOneTimeLawn, priceOneTimeMosquito,
  pricePestControlUnitBand, priceOneTimePestUnitBand, unitBandQuoteRequiredLine,
  priceTrenching, priceBoraCare, pricePreSlabTermiticide, pricePreSlabTermidor, normalizePreSlabTermiticideProduct,
  priceGermanRoach, priceCommercialGermanRoach, priceGermanRoachInitial,
  priceFireAntYardStandalone, priceTickControl, priceBedBugTreatment, priceWDO, priceFlea,
  priceTopDressing, priceDethatching, priceAreaAddOnList, assertAreaAddOnHostVisit,
  pricePlugging, pluggingAreaRequiredLine, priceFoamDrill, priceRecurringFoam, priceStingingInsect, priceExclusion, priceRodentExclusionV2, priceRodentGuarantee, barrelMeasurementHold,
  calculatePluggingPrice, calculateFoamPrice, calculateStingingPrice,
  calculateExclusionPrice, calculateRodentGuaranteeCombo,
  resolvePalmCount, resolveGuaranteeHomeSize,
  normalizeRoachType, assertFinitePriceFields,
  priceDeadAnimalRemoval, readDeadAnimalInput, withSameDayFee, buildPricingError,
} = require('./service-pricing');
const {
  determineWaveGuardTier, getEffectiveDiscount, applyDiscount, applyMarginGuard, lineFlagsBlockPercentDiscount,
  pestProgramFloorAnnual, validateEstimateDiscounts,
  serviceManualRecurringDiscountEligible,
} = require('./discount-engine');
const {
  isCommercialProperty,
  buildCommercialManualQuoteResult,
  COMMERCIAL_SCOPED_ONETIME_SERVICES,
  markCommercialOneTimeLine,
} = require('./commercial-helpers');
const { resolveCommercialCadence, resolveCommercialPestCadenceOverride, resolveCommercialLawnCadenceOverride } = require('./commercial-risk-type');

// Every top dressing line is quote-only: the office prices it by hand (owner 2026-10-29).
const TOP_DRESSING_QUOTE_ONLY_REASON = 'top_dressing_quote_only';

function isUnpricedQuoteOnlyLine(item) {
  if (!item) return false;
  if (item.quoteRequired === true) return true;
  return item.service === 'top_dressing' && item.requiresCustomQuote === true;
}

function shouldShareFireAntVisitCharges(input) {
  return !(input && input.areaAddOnPricingKnobs && input.areaAddOnPricingKnobs.shareFireAntVisitCharges === false);
}

function fireAntVisitContextForEstimate(faOpts, services, input) {
  const replayedCtx = input?.areaAddOnPricingKnobs?.standaloneFireAntVisitContext;
  if (replayedCtx === 'sameTripAddOn') return services.lawn ? 'sameTripAddOn' : 'standalone';
  if (replayedCtx === 'standalone') return 'standalone';
  const { turfPricingV2Live } = require('../../config/feature-gates');
  if (turfPricingV2Live && turfPricingV2Live() && services.lawn && faOpts.visitContext === 'sameTripAddOn' && input?.savedEstimateReplay !== true) {
    return 'sameTripAddOn';
  }
  return 'standalone';
}

function buildPluggingEstimateLine(services, input) {
  const plugArea = services.plugging.area;
  const plugAreaEntered = plugArea !== undefined && plugArea !== null && plugArea !== '' && Number(plugArea) !== 0;
  const plugSpacing = services.plugging.spacing || 12;
  const pluggingV2 = typeof input.pluggingV2Replay === 'boolean' ? input.pluggingV2Replay : undefined;
  const pluggingPricingKnobs = input.pluggingPricingKnobs;
  return plugAreaEntered
    ? pricePlugging(plugArea, plugSpacing, {
      urgency: services.plugging.urgency || 'ROUTINE',
      afterHours: services.plugging.afterHours || false,
      legacyUrgency: legacyPricingRules(input),
      ...(typeof pluggingV2 === 'boolean' ? { pluggingV2 } : {}),
      ...(pluggingPricingKnobs ? { pluggingPricingKnobs } : {}),
    })
    : pluggingAreaRequiredLine(plugSpacing, typeof pluggingV2 === 'boolean' ? { pluggingV2 } : {});
}

function fireAntCarriedCharges(input, result) {
  if (!shouldShareFireAntVisitCharges(input) || !result) {
    return { driveAlreadyCarried: false, adminAlreadyCarried: false };
  }
  return {
    driveAlreadyCarried: Boolean(result.carriesVisitDrive),
    adminAlreadyCarried: Boolean(result.carriesJobAdmin),
  };
}

function serviceSelected(value) {
  if (value === true) return true;
  if (!value || typeof value !== 'object') return false;
  return value.selected === true || value.enabled === true || value.value === true;
}

function serviceOptions(value) {
  return value && typeof value === 'object' ? value : {};
}

// A replayed quote keeps the container cost its stored pre-slab row priced with (input.preSlabTermiticidePricingKnobs, set by
// the server replay paths from estimate-tree-shrub-knob-replay), for the product that row quoted only, on either pricer: the
// legacy wrapper (services.preSlabTermidor) resolves its product as a legacy payload, as pricePreSlabTermidor does. A cost set
// on the service itself still wins.
function withPreSlabReplayCost(options, knobs, legacyWrapper = false, preSlabLargeRulesReplay = undefined) {
  const { preSlabLargeRules: _discardClientRule, ...cleanOptions } = options && typeof options === 'object' ? options : {};
  let out = typeof preSlabLargeRulesReplay === 'boolean'
    ? { ...cleanOptions, preSlabLargeRules: preSlabLargeRulesReplay }
    : cleanOptions;
  if (!knobs || typeof knobs !== 'object') return out;
  const { productKey } = legacyWrapper
    ? normalizePreSlabTermiticideProduct(out.productKey || 'termidor_sc', { legacyPayload: true })
    : normalizePreSlabTermiticideProduct(out.productKey, { legacyPayload: !!out.legacyPayload });
  if (productKey !== knobs.productKey) return out;
  const replayed = { ...out };
  if (!(Number(out.customContainerCost) > 0)) replayed.customContainerCost = knobs.containerCost;
  if (!(Number(out.customContainerOz) > 0)) replayed.customContainerOz = knobs.containerOz;
  return replayed;
}

// Server-owned Bora-Care replay knobs + surface measurement fallbacks. Always
// overwrites `knobs` (undefined when no replay knobs were supplied) so client-
// supplied `services.boraCare.knobs` can never override live or replayed pricing.
function withBoraCareReplayOptions(boraCareOptions, input) {
  const knobs = input.boraCarePricingKnobs && typeof input.boraCarePricingKnobs === 'object' && !Array.isArray(input.boraCarePricingKnobs)
    ? input.boraCarePricingKnobs
    : undefined;
  const atticV2 = knobs
    ? knobs.atticV2 === true
    : require('../../config/feature-gates').boraCareAtticV2Live?.() === true;
  return {
    ...boraCareOptions,
    knobs,
    atticV2,
    surfaceLinearFt: boraCareOptions.surfaceLinearFt ?? boraCareOptions.wallLinearFt
      ?? input.boraCareSurfaceLinearFt ?? input.boraCareWallLinearFt,
    surfaceHeightFt: boraCareOptions.surfaceHeightFt ?? boraCareOptions.wallHeightFt
      ?? input.boraCareSurfaceHeightFt ?? input.boraCareWallHeightFt,
    treatmentType: boraCareOptions.treatmentType
      ?? input.boracareTreatmentType ?? input.boraCareTreatmentType,
    atticHeight: boraCareOptions.atticHeight
      ?? input.boracareAtticHeight ?? input.boraCareAtticHeight,
    atticDifficulty: boraCareOptions.atticDifficulty
      ?? input.boracareAtticDifficulty ?? input.boraCareAtticDifficulty,
  };
}

function uniqueStrings(values = []) {
  return [...new Set((values || []).filter(Boolean))];
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// ── Per-line operator price override / upward price raise ──
// Owner ask 2026-10-09 (one-time/specialty overrides) + owner rulings
// 2026-12-19 (upward-only raises across recurring, termite install, and
// one-time/specialty lines via `{ raiseAmount, reason }`). Engine always
// honors saved overrides/raises on replay even if GATE_ESTIMATE_PRICE_RAISE
// is turned off; write-time guards in line-price-raises.js enforce gate, role,
// strict raise-only (4B), and required internal reason on new/changed writes.

// An override is keyed by service, so it must name exactly one line: a key
// several lines share (every area add-on is `area_addon`) would reprice the
// siblings too. Area add-ons stay out even alone: the add-on table prices
// them and a booked visit re-checks the sold add-on price. The same-day fee is a flat charge.
function linePriceOverrideEligible(item, serviceLineCounts) {
  if (!item || typeof item !== 'object') return false;
  if (item.annual || item.quoteRequired || item.requiresCustomQuote) return false;
  if (item.retainerBilling || item.trapOnlyRetainerBilling) return false;
  if (['area_addon', SAME_DAY_FEE_KEY].includes(item.service) || serviceLineCounts.get(item.service) > 1) return false;
  if (item.service === 'pest_initial_roach' || item.priceOverridden === true) return false;
  return (Number(item.price) > 0) || (Number(item.total) > 0);
}

// A detail the pricer built from its own amounts ("$225 initial + $125
// follow-up", "+ $75 inspect", "One-time $99 setup") would contradict the
// typed price on the customer estimate, so an overridden line drops those
// figures and keeps the words. A rate for extra work the override does not
// cover ("Additional trap checks are $95 each") stays. `(?![\d,.])` makes the
// rate check see the whole number, never a backtracked prefix of it.
const OVERRIDDEN_LINE_PRICE_FIGURE = /\$\s?\d[\d,]*(?:\.\d+)?(?![\d,.])(?!\s*(?:each\b|per\b|\/))\s?/g;

function withoutPriceFigures(text) {
  if (typeof text !== 'string') return text;
  const out = text.replace(OVERRIDDEN_LINE_PRICE_FIGURE, '').replace(/\s{2,}/g, ' ').trim();
  if (out === text) return text;
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : out;
}

// What a validated override does to its line: the typed amount replaces the
// engine number (kept as enginePrice / engineTotal for the audit trail) and
// the engine's dollar figures leave the detail text.
function overrideLinePrice(item, price, reason, { additive = false } = {}) {
  if (Number(item.price) > 0) {
    item.enginePrice = item.price;
    item.price = price;
  }
  if (Number(item.total) > 0) {
    item.engineTotal = item.total;
    item.total = price;
  }
  if (typeof item.detail === 'string') item.detail = withoutPriceFigures(item.detail);
  if (typeof item.invoiceDescription === 'string') item.invoiceDescription = withoutPriceFigures(item.invoiceDescription);
  if (item.display && typeof item.display.detail === 'string') {
    item.display = { ...item.display, detail: withoutPriceFigures(item.display.detail) };
  }
  item.discountHandledByPricingFunction = true;
  item.subtotalBeforeRecurringCustomerDiscount = price;
  item.recurringCustomerDiscountAmount = 0;
  item.recurringCustomerDiscountRate = 0;
  if (!additive) item.priceOverridden = true;
  item.priceOverrideReason = reason || null;
}

const { applyAllLinePriceOverrides } = require('./line-price-raises');
const {
  operatorInput,
  allowedServiceSpecificCredits,
  applyAllowedModifierOverrides,
  prepareEngineInputForAdjustments,
} = require('./operator-price-adjustments');

function applyLinePriceOverrides(lineItems, raw, addRoutingWarning, lawnFloorCtx = null, operatorAdjustmentsAllowed = true) {
  applyAllLinePriceOverrides(lineItems, raw, {
    linePriceOverrideEligible, overrideLinePrice, floorLawnListToRealMinimum,
    lawnFloorCtx, marginFloor: GLOBAL.MARGIN_FLOOR, uniqueStrings, addRoutingWarning, operatorAdjustmentsAllowed,
  });
}

function buildPalmCountError(resolution) {
  const err = new Error('Palm count is required for palm injection pricing.');
  err.name = 'PricingError';
  err.status = 400;
  err.statusCode = 400;
  err.code = 'PALM_COUNT_REQUIRED';
  err.isOperational = true;
  err.metadata = resolution;
  return err;
}

function attachPalmCountMetadata(result, resolution) {
  result.measurements = {
    ...(result.measurements || {}),
    palmCount: {
      value: resolution.palmCount,
      source: resolution.source,
    },
  };
  result.palmCountSource = resolution.source;
  result.palmCountWasManualOverride = !!resolution.wasManualOverride;
  result.palmCountWasDefaulted = !!resolution.wasDefaulted;
  result.servicePalmCountDiffersFromPropertyPalmCount = !!resolution.servicePalmCountDiffersFromPropertyPalmCount;
  result.measurementWarnings = uniqueStrings([
    ...(result.measurementWarnings || []),
    ...(resolution.warnings || []),
  ]);
  result.requiresMeasurement = !!result.requiresMeasurement || !!resolution.requiresMeasurement;
  result.requiresManualReview = !!result.requiresManualReview || !!resolution.requiresManualReview;
  result.manualReviewReasons = uniqueStrings([
    ...(result.manualReviewReasons || []),
    ...(resolution.manualReviewReasons || []),
  ]);
  return result;
}

function isManualRecurringDiscountEligible(item) {
  return serviceManualRecurringDiscountEligible(resolveDiscountKey(item));
}

// Effective (post-WaveGuard, post-service-credit) price of a one-time or
// specialty line, used as the base for the one-time slice of a manual discount.
function manualOneTimeLinePrice(item = {}) {
  const value = item.priceAfterDiscount ?? item.totalAfterDiscount ?? item.price ?? item.total ?? 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

// One-time / specialty lines a manual or custom discount may reduce. Honors the
// full set of line-level discount-exclusion flags (e.g. the trap-only retainer
// is priced as a one-time line but is explicitly discountEligible:false /
// excludedFromCoupons:true) and skips quote-required / measurement-pending /
// zero-price lines (no firm price to discount yet).
function isManualOneTimeDiscountEligible(item) {
  if (!item) return false;
  if (item.discountable === false || item.discount?.discountable === false) return false;
  if (item.discountEligible === false || item.nonDiscountable === true) return false;
  if (item.excludedFromCoupons === true || item.excludedFromBundleDiscounts === true) return false;
  if (item.quoteRequired || item.requiresCustomQuote || item.requiresMeasurement) return false;
  return manualOneTimeLinePrice(item) > 0;
}

function normalizedDiscountText(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeServiceCreditServiceKey(value) {
  return normalizedDiscountText(value).replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function serviceCreditTargetsLine(credit = {}, item = {}) {
  const targetKeys = [
    credit.service,
    credit.serviceKey,
    credit.service_key,
    credit.serviceKeyFilter,
    credit.service_key_filter,
    credit.eligibility?.serviceKeyFilter,
  ].map(normalizeServiceCreditServiceKey).filter(Boolean);
  const itemService = normalizeServiceCreditServiceKey(item.service);
  const itemName = normalizedDiscountText(item.displayName || item.label || item.name || item.service);
  if (targetKeys.length > 0) {
    // No cross-aliasing: the WaveGuard member perk is a free annual termite
    // inspection and never zeroes a real-estate WDO inspection, or the
    // reverse (owner 2026-09-28).
    return targetKeys.includes(itemService);
  }
  const creditName = normalizedDiscountText(credit.catalogName || credit.label || credit.name);
  const creditIsWdo = creditName.includes('wdo');
  const itemIsWdo = itemService === 'wdo_inspection' || itemName.includes('wdo');
  const itemIsTermiteInspection = itemService === 'termite_inspection' || (!itemIsWdo && itemName.includes('termite inspection'));
  if (creditIsWdo) return itemIsWdo;
  if (creditName.includes('termite inspection')) return itemIsTermiteInspection;
  return false;
}

function serviceCreditLinePrice(item = {}) {
  const value = item.priceAfterDiscount ?? item.totalAfterDiscount ?? item.price ?? item.total;
  const amount = Number(value);
  return Number.isFinite(amount) ? roundMoney(amount) : 0;
}

// ── Rodent package (bundle) helpers ─────────────────────────────
// The V2 exclusion pricer emits one 'rodent_exclusion' row per section
// (mesh points, linear mesh, bird boxes, job-minimum / urgency / inspect
// deltas); the legacy pricer emits one 'exclusion' row. Every priced row
// counts toward the package. A quote-required or non-finite row neither
// qualifies the package nor adds dollars.
function isPricedRodentExclusionRow(item) {
  return (item.service === 'rodent_exclusion' || item.service === 'exclusion')
    && !item.quoteRequired && Number.isFinite(item.price);
}

function rodentBundleComponents(lineItems) {
  return {
    trap: lineItems.find((i) => i.service === 'rodent_trapping'),
    exclusion: lineItems.filter(isPricedRodentExclusionRow),
    sanitation: lineItems.find((i) => i.service === 'rodent_sanitation'),
  };
}

function buildRodentBundleLine(bundle, componentTotal, discounted, savings) {
  return {
    service: 'rodent_bundle_discount',
    name: `Rodent ${bundle.kind} bundle`,
    price: -savings,
    bundleKind: bundle.kind,
    discount: bundle.discount,
    floor: bundle.floor,
    bundledTotal: discounted,
    componentTotal,
    detail: `${bundle.kind} bundle: $${componentTotal} → $${discounted} (saves $${savings})`,
  };
}

// The package is priced ONCE, after the percentage pass, any staff price
// override and any staff service credit, from each component's final net.
// A component at $0 net no longer counts, so a credit that zeroes a component
// drops to the right smaller package (or none). Savings are taken to the cent
// from the bundled total because applyRodentBundle rounds them to dollars.
function applyRodentPackage(lineItems, { commercial = false, exclusionPricingV2 = false } = {}) {
  if (commercial) return;
  const { trap, exclusion, sanitation } = rodentBundleComponents(lineItems);
  const net = (item) => Math.max(0, serviceCreditLinePrice({ price: item?.priceAfterDiscount ?? item?.price }));
  const exclusionNet = exclusion.reduce((sum, i) => sum + net(i), 0);
  // GATE_EXCLUSION_PRICING_V2 replaces 7%-10% rodent exclusion percentage bundle cuts
  // (trap_exclusion, full_remediation) with the $75 same-day whole-home inspection credit.
  if (exclusionPricingV2 && exclusionNet > 0) return;
  const bundle = selectRodentBundle({
    hasTrapping: net(trap) > 0,
    hasExclusion: exclusionNet > 0,
    hasSanitation: net(sanitation) > 0,
    sanitationTier: sanitation?.tier,
  });
  if (!bundle) return;
  const componentTotal = roundMoney(net(trap) + exclusionNet + net(sanitation));
  const { discounted } = applyRodentBundle(componentTotal, bundle);
  const savings = Math.max(0, roundMoney(componentTotal - discounted));
  if (!(savings > 0)) return;
  lineItems.push({
    ...buildRodentBundleLine(bundle, componentTotal, discounted, savings),
    priceBeforeDiscount: -savings,
    priceAfterDiscount: -savings,
  });
}

function applyServiceSpecificCredits(lineItems = [], serviceSpecificDiscounts = []) {
  const credits = Array.isArray(serviceSpecificDiscounts)
    ? serviceSpecificDiscounts.filter(Boolean)
    : [];
  if (!credits.length) return [];

  const appliedByService = new Set();
  const applied = [];

  for (const credit of credits) {
    const warnings = uniqueStrings(credit.warnings || []);
    // Every row sharing the target service, not just the first: an
    // itemized V2 exclusion quote carries one row per section (wire mesh /
    // bird boxes / linear mesh), and a credit for the SERVICE must cover
    // the service's whole price, allocated across its rows in order.
    // Aggregate ONLY the component rows of one itemized job (V2 exclusion
    // sections all carry `component`); distinct paid products can share a
    // key on purpose (one-time lawn treatment + lawn pest knockdown both
    // emit one_time_lawn), and there a free credit must stay a single-line
    // credit, not zero both (uncapped audit P0 on #3521).
    const matches = lineItems.filter((item) => serviceCreditTargetsLine(credit, item));
    const targets = matches.length > 1 && matches.every((item) => item && item.component)
      ? matches
      : matches.slice(0, 1);
    const target = targets[0];
    const targetService = target?.service || credit.service || credit.serviceKey || credit.service_key || null;

    if (!target) {
      applied.push({
        source: credit.source || 'catalog_preset',
        presetId: credit.presetId || null,
        presetKey: credit.presetKey || null,
        catalogName: credit.catalogName || credit.name || null,
        catalogCategory: 'service_specific_credit',
        discountType: credit.discountType || credit.discount_type || 'free_service',
        service: targetService,
        serviceLineId: null,
        requestedAmount: 0,
        amount: 0,
        label: credit.label || credit.catalogName || credit.name || 'Service credit',
        eligibility: credit.eligibility || null,
        capped: true,
        capReason: 'service_line_not_present',
        warnings: uniqueStrings([...warnings, 'service_specific_discount_service_not_present']),
      });
      continue;
    }

    if (appliedByService.has(target.service)) {
      applied.push({
        source: credit.source || 'catalog_preset',
        presetId: credit.presetId || null,
        presetKey: credit.presetKey || null,
        catalogName: credit.catalogName || credit.name || null,
        catalogCategory: 'service_specific_credit',
        discountType: credit.discountType || credit.discount_type || 'free_service',
        service: target.service,
        serviceLineId: target.id || target.service,
        requestedAmount: 0,
        amount: 0,
        label: credit.label || credit.catalogName || credit.name || 'Service credit',
        eligibility: credit.eligibility || null,
        capped: true,
        capReason: 'duplicate_service_line_credit',
        warnings: uniqueStrings([...warnings, 'service_specific_discount_duplicate_skipped']),
      });
      continue;
    }

    if (target.discountable === false || target.discount?.discountable === false) {
      applied.push({
        source: credit.source || 'catalog_preset',
        presetId: credit.presetId || null,
        presetKey: credit.presetKey || null,
        catalogName: credit.catalogName || credit.name || null,
        catalogCategory: 'service_specific_credit',
        discountType: credit.discountType || credit.discount_type || 'free_service',
        service: target.service,
        serviceLineId: target.id || target.service,
        requestedAmount: roundMoney(credit.requestedAmount ?? 0),
        amount: 0,
        label: credit.label || credit.catalogName || credit.name || 'Service credit',
        eligibility: credit.eligibility || null,
        capped: true,
        capReason: 'non_discountable_service',
        warnings: uniqueStrings([...warnings, 'service_specific_discount_service_not_discountable']),
      });
      continue;
    }

    const currentPrice = roundMoney(targets.reduce((sum, row) => sum + serviceCreditLinePrice(row), 0));
    const requestedAmount = roundMoney(credit.requestedAmount ?? currentPrice);
    const amount = Math.min(requestedAmount, currentPrice);
    let remaining = amount;
    for (const row of targets) {
      const rowPrice = serviceCreditLinePrice(row);
      const rowAmount = roundMoney(Math.min(remaining, rowPrice));
      remaining = roundMoney(remaining - rowAmount);
      if (row.price !== undefined || row.priceAfterDiscount !== undefined) {
        row.priceBeforeServiceSpecificDiscount = row.priceBeforeServiceSpecificDiscount ?? (row.priceAfterDiscount ?? row.price ?? 0);
        row.priceAfterDiscount = roundMoney(rowPrice - rowAmount);
      } else if (row.total !== undefined || row.totalAfterDiscount !== undefined) {
        row.totalBeforeServiceSpecificDiscount = row.totalBeforeServiceSpecificDiscount ?? (row.totalAfterDiscount ?? row.total ?? 0);
        row.totalAfterDiscount = roundMoney(rowPrice - rowAmount);
      }
      // The flag means "this row is INCLUDED" downstream (estimate-public
      // renders it as Included with no dollars), so it is only true when the
      // credit actually zeroes the row — a partially credited or untouched
      // row keeps its (net) price on the page (uncapped audit r2 P0).
      row.serviceSpecificDiscountApplied = roundMoney(rowPrice - rowAmount) === 0 && rowAmount > 0;
      row.serviceSpecificDiscounts = [
        ...(row.serviceSpecificDiscounts || []),
        {
          presetId: credit.presetId || null,
          presetKey: credit.presetKey || null,
          catalogName: credit.catalogName || credit.name || null,
          amount: rowAmount,
        },
      ];
    }

    appliedByService.add(target.service);
    applied.push({
      source: credit.source || 'catalog_preset',
      presetId: credit.presetId || null,
      presetKey: credit.presetKey || null,
      catalogName: credit.catalogName || credit.name || null,
      catalogCategory: 'service_specific_credit',
      discountType: credit.discountType || credit.discount_type || 'free_service',
      service: target.service,
      serviceLineId: target.id || target.service,
      requestedAmount,
      amount,
      label: credit.label || credit.catalogName || credit.name || 'Service credit',
      eligibility: credit.eligibility || null,
      capped: true,
      capReason: 'service_line_price',
      warnings,
    });
  }

  return applied;
}

function isAnnualPrepayBilling(input = {}) {
  const candidates = [
    input.billingMode,
    input.billingTerm,
    input.paymentPreference,
    input.paymentMethodPreference,
    input.billing_mode,
    input.billing_term,
    input.payment_preference,
    input.payment_method_preference,
  ].map(normalizedDiscountText);
  return candidates.some((value) => value === 'prepay_annual' || value === 'annual' || value === 'prepay' || value === 'annual_prepay');
}

// Eligibility requirements on a discount are informational only — the
// requires_* warning lanes annotate the estimate for the operator, but they
// never block applying the discount (owner directive 2026-07-24: no
// confirmation/approval step on discounts).
function manualDiscountEligibilityWarnings(md = {}, input = {}) {
  const eligibility = md.eligibility || {};
  const warnings = [...(md.warnings || [])];
  const annualPrepay = isAnnualPrepayBilling(input);
  const add = (warning) => warnings.push(warning);

  const requiresPrepay = !!eligibility.requiresPrepayment;
  const requiresReferral = !!eligibility.requiresReferral;
  const requiresMultiHome = !!eligibility.requiresMultiHome;
  const requiresWaveGuardTier = !!eligibility.requiresWaveGuardTier;
  const requiresCustomerStatus = !!(
    eligibility.requiresMilitary ||
    eligibility.requiresSenior ||
    eligibility.requiresNewCustomer
  );

  if (requiresPrepay && !annualPrepay) add('manual_discount_requires_prepay');
  if (requiresReferral) add('manual_discount_requires_referral');
  if (requiresMultiHome) add('manual_discount_requires_multi_home');
  if (requiresCustomerStatus) add('manual_discount_requires_customer_status');
  if (requiresWaveGuardTier) add('manual_discount_requires_waveguard_tier');

  return uniqueStrings(warnings);
}

function normalizeCommercialFlag(value) {
  if (value === true) return true;
  const raw = String(value || '').trim().toLowerCase();
  return raw === 'true' || raw === 'yes' || raw === 'commercial';
}

function hasCommercialFlagInput(value) {
  if (value === true || value === false) return true;
  return String(value ?? '').trim() !== '';
}

function commercialSubtypeFromInput(input = {}, services = {}) {
  return input.commercialSubtype ||
    input.commercial_subtype ||
    services.commercialPest?.commercialSubtype ||
    services.commercialLawn?.commercialSubtype ||
    services.pest?.commercialSubtype ||
    services.lawn?.commercialSubtype ||
    null;
}

function normalizeMosquitoProgram(value) {
  if (value == null || String(value).trim() === '') return null;
  const raw = String(value).trim().toLowerCase();
  if (raw === 'seasonal9' || raw === 'monthly12') return raw;
  if (raw === 'seasonal') return 'seasonal9';
  if (raw === 'monthly') return 'monthly12';
  if (raw === 'residual_seasonal' || raw === 'scion_seasonal' || raw === 'upgraded_seasonal' || raw === 'upgrade_seasonal') return 'seasonal9';
  if (raw === 'residual_monthly' || raw === 'scion_monthly' || raw === 'scion' || raw === 'upgraded' || raw === 'upgrade') return 'monthly12';
  // Migration shim only: older saved estimate inputs may still contain the
  // retired mosquito tier names. Do not expose these as product options.
  if (raw === 'bronze') return 'seasonal9';
  if (raw === 'silver' || raw === 'gold' || raw === 'platinum') return 'monthly12';
  return raw;
}

function shouldIncludeInternalPricing(input = {}, serviceOptions = {}) {
  return !!(
    input.includeInternalPricing ||
    input.debugPricing ||
    serviceOptions.includeInternalPricing ||
    serviceOptions.debug ||
    serviceOptions.isInternal ||
    serviceOptions.admin ||
    serviceOptions.isAdmin
  );
}

function stripBedBugInternalPricing(result) {
  if (!result || result.service !== 'bed_bug') return result;
  const clean = { ...result };
  delete clean.directCostEstimate;
  delete clean.costRatio;
  delete clean.actualCostRatio;
  delete clean.estimatedGrossMargin;
  delete clean.pricingModel;
  delete clean.targetCostRatio;
  delete clean.internalCostBasis;

  clean.treatmentLines = (result.treatmentLines || []).map((line) => {
    const {
      directCostEstimate,
      costRatio,
      actualCostRatio,
      estimatedGrossMargin,
      ...publicLine
    } = line;
    return publicLine;
  });

  return clean;
}

// Whole-home rodent seal (GATE_EXCLUSION_WHOLE_HOME): the V2 pricer inputs for a request that asks for it,
// else null (a spot seal, or the gate off). The home size is the request's, else the property's TOTAL living
// area (input homeSqFt), and only then its footprint (the ground floor: a two-story home would tier too low).
// With none of them it stays 0: the pricer then flags its rows footprintWasDefaulted (a guessed size).
//
// THE one GATE_EXCLUSION_WHOLE_HOME decision for pricing. A NEW request that asks for a whole-home seal while the
// gate is off is refused (fail closed, like a gated misting pick): pricing it as a spot seal would silently drop the
// included guarantee and cut the price. A stored estimate re-priced as sold (input.savedEstimateReplay, set by
// extractEngineInputs and the persisted-estimate replay) keeps the terms it was quoted after a rollback. The
// pricer and the routes read no gate of their own. Checked BEFORE the pricing-version branch: a whole-home pick
// only exists on the V2 shape, so any other shape is refused rather than priced as a legacy line.
//
// A stored estimate re-priced as sold also restores its quote-time minimum and renewal price (input
// .wholeHomeSealReplay, read from the saved priced rows by estimate-whole-home-replay.js and honored only on a
// replay): a Settings change never moves a quoted price. A NEW quote reads the live Settings table.
function twoStoryWholeHomeFootprint(exclusion, property, input, stories, rawLivingSqFt) {
  if (legacyRodentAudit1202(input, 'rodent_exclusion') || stories < 2) return rawLivingSqFt;
  if (Number(exclusion.footprint) > 0) return Number(exclusion.footprint);
  const explicitPropFp = Number(input?.footprintSqFt ?? input?.footprint ?? 0);
  if (explicitPropFp > 0 && property.footprintUnknown !== true && input.footprintUnknown !== true) {
    return explicitPropFp;
  }
  const basisLiving = Number(exclusion.homeSqFt) > 0 ? Number(exclusion.homeSqFt) : Number(rawLivingSqFt || 0);
  return basisLiving > 0 ? Math.max(1, Math.round(basisLiving / stories)) : rawLivingSqFt;
}

function twoStoryWholeHomeGuaranteeArea(exclusion, property, input, stories, rawLivingSqFt, selectedFootprint) {
  if (legacyRodentAudit1202(input, 'rodent_exclusion') || stories < 2) return rawLivingSqFt;
  if (Number(exclusion.homeSqFt) > 0 || Number(property.homeSqFt) > 0) return rawLivingSqFt;
  const fp = Number(selectedFootprint) > 0 ? Number(selectedFootprint) : Number(property.footprint || 0);
  return fp > 0 ? Math.round(fp * stories) : rawLivingSqFt;
}

function wholeHomeSealInputs(exclusion, property, input) {
  if (exclusion.sealScope !== 'whole_home') return null;
  const replay = input.savedEstimateReplay === true;
  if (require('../../config/feature-gates').exclusionWholeHomeLive?.() !== true && !replay) {
    throw wholeHomeInputError('The whole-home seal is not enabled on this environment (GATE_EXCLUSION_WHOLE_HOME). Choose Spot seal for Seal scope and reprice.', 'EXCLUSION_WHOLE_HOME_GATED');
  }
  if (exclusion.pricingVersion !== 'v2') {
    throw wholeHomeInputError('A whole-home seal needs the per-point exclusion (pricingVersion v2). Choose Spot seal or reprice from the estimate tool.', 'EXCLUSION_WHOLE_HOME_INCOMPATIBLE');
  }
  const frozen = replay ? input.wholeHomeSealReplay : null;
  const stories = Number(exclusion.stories || property.stories || 1) || 1;
  const rawLivingSqFt = exclusion.homeSqFt || property.homeSqFt || property.footprint || 0;
  const selectedFootprint = twoStoryWholeHomeFootprint(exclusion, property, input, stories, rawLivingSqFt);
  return {
    sealScope: 'whole_home',
    homeSqFt: selectedFootprint,
    guaranteeHomeSqFt: twoStoryWholeHomeGuaranteeArea(exclusion, property, input, stories, rawLivingSqFt, selectedFootprint),
    stories,
    roofType: exclusion.roofType || property.roofType || 'shingle',
    ...(frozen ? { frozenMinimum: frozen.minimum, frozenRenewal: frozen.renewal } : {}),
  };
}

// Roof style (GATE_EXCLUSION_ROOF_STYLE_PRICING, owner 2026-11-19 choice 2A): the technician's one-tap answer on site, as V2
// pricer inputs, else null (no pick). THE one gate decision for roof-style pricing, shaped like wholeHomeSealInputs and read
// for EVERY exclusion shape: a NEW request with a pick while the gate is off is refused (fail closed), never priced as if
// nothing was tapped; a stored estimate re-priced as sold (input.savedEstimateReplay) keeps its quote-time multiplier and
// per-foot rate (input.roofStyleReplay, read from its own saved rows and honored only on a replay). The pick never changes
// the shape: it prices only the V2 per-point model, and measured barrel feet on a request that is not V2-shaped are refused.
const ROOF_STYLES = ['shingle', 'flat_tile', 'barrel_tile', 'metal', 'other'];

// Is this exclusion V2-shaped AND carrying priced work: a whole-home seal, or at least one finite positive point, bird box
// or mesh quantity? Read with the pricer's own coercion (Number(x) || 0, negatives clamp to 0), so a '0', negative or NaN
// count never counts: the pricing version alone does not make a closure-only quote.
const V2_QUANTITY_KEYS = ['standardWireMeshPoints', 'advancedWireMeshPoints', 'standardBirdBoxes', 'tileHighBirdBoxes',
  'customBirdBoxes', 'meshSoftLF', 'meshConcreteLF'];
function pricesV2Work(exclusion) {
  if (exclusion.pricingVersion !== 'v2') return false;
  if (exclusion.sealScope === 'whole_home') return true;
  return V2_QUANTITY_KEYS.some((key) => {
    const quantity = Number(exclusion[key]) || 0;
    return Number.isFinite(quantity) && quantity > 0;
  });
}

// THE one roof type for exclusion and rodent guarantee work: the technician's confirmed roof style when there is one
// (tile = 'tile', the tier and multiplier key every pricer reads), else the lookup's roof type, untouched.
function effectiveExclusionRoofType(lookupRoofType, roofStyle) {
  if (!roofStyle) return lookupRoofType;
  return ['flat_tile', 'barrel_tile'].includes(roofStyle) ? 'tile' : roofStyle;
}
function roofStyleInputs(exclusion, input) {
  const style = exclusion.roofStyle;
  if (style === undefined || style === null || style === '') return null;
  const replay = input.savedEstimateReplay === true;
  if (require('../../config/feature-gates').exclusionRoofStylePricingLive?.() !== true && !replay) {
    throw wholeHomeInputError('Roof style pricing is not enabled on this environment (GATE_EXCLUSION_ROOF_STYLE_PRICING). Clear the roof style and reprice.', 'EXCLUSION_ROOF_STYLE_GATED');
  }
  if (!ROOF_STYLES.includes(style)) {
    throw wholeHomeInputError('The roof style must be shingle, flat tile, barrel tile, metal or other.', 'EXCLUSION_ROOF_STYLE_INVALID');
  }
  // Barrel feet are validated before any coercion (the route runs the same check); other styles carry none.
  const { parseBarrelEaveFt, invalidBarrelEaveFtError } = require('../estimate-roof-style-replay');
  const barrelEaveFt = style === 'barrel_tile' ? parseBarrelEaveFt(exclusion.barrelEaveFt) : 0;
  if (barrelEaveFt === null) throw invalidBarrelEaveFtError();
  if (barrelEaveFt > 0 && !pricesV2Work(exclusion)) {
    throw wholeHomeInputError('Count the entry points, or choose Whole home, before adding the barrel eave closure.', 'EXCLUSION_ROOF_STYLE_NEEDS_COUNTS');
  }
  const frozen = replay ? input.roofStyleReplay : null;
  return {
    roofStyle: style,
    barrelEaveFt,
    ...(frozen ? { frozenTileMultiplier: frozen.multiplier, frozenBarrelPerFt: frozen.perFt, frozenBarrelMinimum: frozen.minimum } : {}),
    // A stored estimate re-priced as sold keeps the terms it was sent with: no new barrel hold on replay. A draft never
    // issued is held at send time from its stored roof pick (assertEstimateSendable), so replay cannot send it unheld.
    ...(replay ? { legacyBarrelUnmeasured: true } : {}),
  };
}

// A fail-closed 400 for a whole-home pick that cannot be priced as asked (never silently priced another way).
function wholeHomeInputError(message, code) {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  err.code = code;
  err.failClosed = true;
  err.isOperational = true;
  return err;
}

// A priced exclusion result that already includes the 1-year re-entry guarantee.
const includesReentryGuarantee = (result) => result?.includesReentryGuarantee === true;

// ── Generate Complete Estimate ────────────────────────────────
// GATE_PEST_PRICE_PHOTO_FACTS (owner 2026-11-21, "1, 2"): the customer price
// path may hand the recurring pest line three photo facts beside `features`
// (input.pestPhotoFacts; services/customer-pricing-ai.js sets it when the
// property lookup's only doubt is the lawn area). The recurring pest step is
// the one reader. Every other line prices on `features`, where that lookup
// flag keeps the neutral defaults, so a mosquito, lawn, tree or termite price
// does not move.
//
// What follows the pest line, by the existing rule and on purpose: a one-time
// pest price is the recurring QUARTERLY rate times a multiplier. So a
// one-time pest line on the same estimate (its recurringPestPerApp anchor,
// below) and the public estimate's one-time choice (routes/estimate-public.js,
// from the quarterly tier) are computed from this line's rate and move with
// it, exactly as they do when `features` carries the same facts on a staff
// estimate. One rate for the plan and for the one-time price beside it. A
// one-time pest job priced with no recurring pest line never reads the key.
//
// Known values only: anything else leaves the feature as it was. The key is
// no new power for a caller that controls the input: `features` already
// carries the same three facts.
const PEST_PHOTO_FACT_VALUES = {
  shrubs: ['light', 'moderate', 'heavy'],
  complexity: ['simple', 'moderate', 'complex'],
};
function pestPropertyWithPhotoFacts(property, facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return property;
  const features = { ...(property.features || {}) };
  for (const [key, allowed] of Object.entries(PEST_PHOTO_FACT_VALUES)) {
    if (allowed.includes(facts[key])) features[key] = facts[key];
  }
  if (typeof facts.nearWater === 'boolean') features.nearWater = facts.nearWater;
  return { ...property, features };
}

// Price rules fixed 2026-11-26 (owner, "fix all seven"): the palm credit minimum, the one-time lawn flat-stretch rise,
// the barrel hold, commercial interior area and the urgent removal.
// An estimate priced BEFORE them keeps its price on every replay: the saved-estimate readers derive
// input.legacyPricingRules from the estimate's own pricingMetadata stamp (estimate-floor-signal-replay.js), and an
// estimate with priced lines but no stamp was priced before the fixes. A fresh quote never sets it, and the engine
// stamps pricingMetadata.legacyPricingRules on every run, so a quote priced under the fixes replays under them.
const PRICE_RULE_FIX_SERVICES = new Set([
  'palm_injection', 'one_time_lawn', 'rodent_exclusion', 'exclusion', 'commercial_pest', 'stinging_insect',
  'plugging', 'foam_drill',
]);
function legacyPricingRules(input, serviceKey = null) {
  // A service this very revision ADDS (input.addedServiceKeys, the add-service rail) was never quoted: current rules.
  // So is one an earlier revision added (input.currentRulesServices, replayed from the saved stamp).
  return input?.legacyPricingRules === true
    && !(serviceKey && [input.addedServiceKeys, input.currentRulesServices].some((list) => Array.isArray(list) && list.includes(serviceKey)));
}

// Two-story roof points (owner 2026-11-26 "fix this"): the rodent exclusion's roof/high points take the two-story factor.
// It rides the same replay mechanism as the rules above with its own stamp (pricingMetadata.legacyTwoStoryRoof), because
// quotes priced after the seven fixes and before this rule carry legacyPricingRules false yet were sold without the factor.
// input.legacyTwoStoryRoof is derived from the estimate's own stamp (estimate-floor-signal-replay.js
// savedLegacyTwoStoryRoofSignal): a priced estimate with no stamp predates the rule and keeps its price. A fresh quote never sets it.
const TWO_STORY_ROOF_SERVICES = new Set(['rodent_exclusion']);
function legacyTwoStoryRoof(input, serviceKey = null) {
  return input?.legacyTwoStoryRoof === true
    && !(serviceKey && [input.addedServiceKeys, input.currentRulesServices].some((list) => Array.isArray(list) && list.includes(serviceKey)));
}

// Rodent full-suite audit cleanup (owner 2026-12-02, new quotes only):
// two-story whole-home exclusion footprint sizing, $995 standalone inspection waiver,
// and free WaveGuard member rodent assessment ($0 inspection / exclusion inspect fee).
const RODENT_AUDIT_1202_SERVICES = new Set(['rodent_exclusion', 'exclusion', 'rodent_inspection', 'rodent_bait_setup']);
function legacyRodentAudit1202(input, serviceKey = null) {
  const keysToCheck = serviceKey === 'rodent_bait_setup'
    ? ['rodent_bait_setup', 'rodent_bait', 'commercial_rodent_bait']
    : (serviceKey ? [serviceKey] : []);
  return input?.legacyRodentAudit1202 === true
    && !(keysToCheck.length && [input.addedServiceKeys, input.rodentAudit1202CurrentServices].some((list) => Array.isArray(list) && keysToCheck.some((k) => list.includes(k))));
}

function rodentAudit1202MetadataFields(input) {
  const legacy = legacyRodentAudit1202(input);
  return {
    legacyRodentAudit1202: legacy,
    ...(legacy ? { rodentAudit1202CurrentServices: [...new Set([...(input.rodentAudit1202CurrentServices || []), ...(input.addedServiceKeys || [])])] } : {}),
  };
}

function stampRodentAudit1202OnLine(line, input) {
  if (line && RODENT_AUDIT_1202_SERVICES.has(line.service)) {
    line.legacyRodentAudit1202 = legacyRodentAudit1202(input, line.service);
  }
}

function isNonBaitWaveGuardMember(activeServiceKeys, priorQualifyingServices, setupWaiverPriorQualifyingServices, propertyIsCommercial) {
  if (propertyIsCommercial) return false;
  const otherQualifiers = [...new Set([...activeServiceKeys, ...priorQualifyingServices, ...setupWaiverPriorQualifyingServices])]
    .filter((key) => key !== 'rodent_bait');
  return determineWaveGuardTier(otherQualifiers).qualifyingCount > 0;
}

function pushBaitSetupIfOwed(lineItems, rodentPriced, isWaveGuardMember, propertyIsCommercial, property, commercialSubtype, input) {
  if (!rodentPriced || isWaveGuardMember) return;
  const setup = priceBaitSetup({ waived: false });
  if (setup.price <= 0) return;
  const markCommercialTaxable = propertyIsCommercial && !legacyRodentAudit1202(input, 'rodent_bait_setup');
  lineItems.push(markCommercialTaxable ? markCommercialOneTimeLine(setup, property, { commercialSubtype }) : setup);
}

// WDO inspection by home size and construction (owner 2026-11-26: $150 to $275, new quotes only). It rides the same replay
// mechanism with its own stamp (pricingMetadata.legacyWdoFlat): input.legacyWdoFlat is derived from the estimate's own stamp
// (estimate-floor-signal-replay.js savedLegacyWdoFlatSignal), a priced estimate with no stamp (or inputs asking for a WDO
// inspection) predates the rule and keeps the $250 flat price. A fresh quote never sets it. The size and construction the
// table reads are the stored inputs' own, so a replay never re-reads a live lookup.
const WDO_FLAT_SERVICES = new Set(['wdo_inspection']);
function legacyWdoFlat(input, serviceKey = null) {
  return input?.legacyWdoFlat === true
    && !(serviceKey && [input.addedServiceKeys, input.currentRulesServices].some((list) => Array.isArray(list) && list.includes(serviceKey)));
}

// One-time pest for NEW quotes (owner 2026-11-26, "only new estimtes": 1.8x the quarterly visit, a 10% minimum over the first visit
// of a plan, no home-age step in any pest price). It rides the same replay mechanism with its own stamp
// (pricingMetadata.legacyOneTimePestBuffer): input.legacyOneTimePestBuffer is derived from the estimate's own stamp
// (estimate-floor-signal-replay.js savedLegacyOneTimePestBufferSignal), a priced estimate with no stamp predates the rule, and a
// legacy quote runs the existing code path unchanged (the 2.2 multiple, the plan's age step). A fresh quote never sets it.
// A service is current for THIS rule only on evidence it was priced under it: this revision adds it (addedServiceKeys), or its
// saved line carries legacyOneTimePestBuffer=false (input.oneTimePestCurrentServices, read from those line stamps). The flat
// currentRulesServices history predates the rule and is never read here (an older revision's entry is no evidence).
const ONE_TIME_PEST_RULE_SERVICES = new Set(['pest_control', 'one_time_pest']);
function legacyOneTimePestBuffer(input, serviceKey = null) {
  return input?.legacyOneTimePestBuffer === true
    && !(serviceKey && [input.addedServiceKeys, input.oneTimePestCurrentServices].some((list) => Array.isArray(list) && list.includes(serviceKey)));
}

// Pest above the 5,500 sq ft footprint table (owner 2026-11-26: +$8 per visit at quarterly for each 1,000 sq ft above it, no cap),
// new quotes only. Its own stamp (pricingMetadata.legacyPestAboveTable), same replay mechanism: input.legacyPestAboveTable is derived
// from the estimate's own stamp (estimate-floor-signal-replay.js savedLegacyPestAboveTableSignal), a priced estimate with no stamp
// predates the rule, and a legacy quote runs the existing flat code unchanged. A fresh quote never sets it. Plan-wide (no per-service
// marker): a pest service added to a legacy estimate stays on the old rule, so a replay never raises a sold price.
const PEST_ABOVE_TABLE_SERVICES = new Set(['pest_control', 'one_time_pest']);
function legacyPestAboveTable(input) {
  return input?.legacyPestAboveTable === true;
}

function resolveNewServicesV1ReplayState(input, newServicesV1Live) {
  const { turfPricingV2Live } = require('../../config/feature-gates');
  const turfV2Live = Boolean(turfPricingV2Live && turfPricingV2Live());
  const isAdded = (key) => Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes(key);
  const replayAllows = (key, requireExplicitKey = false) => {
    if (input?.savedEstimateReplay !== true) return false;
    if (Array.isArray(input.savedNewServicesV1Keys)) {
      return input.savedNewServicesV1Keys.includes(key);
    }
    return !requireExplicitKey;
  };
  const fireAntAllowed = newServicesV1Live
    || turfV2Live
    || (!isAdded('area_addon_fire_ant_yard') && replayAllows('area_addon_fire_ant_yard'));
  const legacyPrice = Number(input?.savedStandaloneFireAntPrice);
  const legacyFireAntPriceReplay = input?.savedEstimateReplay === true
    && !isAdded('area_addon_fire_ant_yard')
    && Number.isFinite(legacyPrice)
    && legacyPrice > 0
    ? legacyPrice
    : undefined;
  return {
    commercialGermanRoachAllowed: newServicesV1Live
      || (!isAdded('german_roach') && replayAllows('commercial_german_roach', true)),
    fireAntAllowed,
    tickControlAllowed: newServicesV1Live
      || (!isAdded('tick_control') && replayAllows('tick_control')),
    legacyFireAntPriceReplay,
  };
}

// Whole-home sizing (owner 2026-11-26 "whole home"): the bed bug treatment and the yearly rodent guarantee price on the home's
// TOTAL living area, as flea does, new quotes only. The cockroach treatment went back to the ground-floor footprint (owner
// 2026-11-27 "skip the cockroach"; no quote was ever priced on its whole-home basis), so it reads no stamp. Its own stamp
// (pricingMetadata.legacyWholeHomeSizing), same replay mechanism: input.legacyWholeHomeSizing is derived from the estimate's own
// stamp (estimate-floor-signal-replay.js savedLegacyWholeHomeSizingSignal), a priced estimate with no stamp, or one that kept only
// inputs asking for one of the two, predates the rule, and a legacy quote runs the existing ground-floor code unchanged. A fresh
// quote never sets it. Plan-wide (no per-service marker): a service a revision adds to a legacy estimate stays on the old rule, so
// a replay never raises a sold price.
const WHOLE_HOME_SIZING_SERVICES = new Set(['bed_bug', 'rodent_guarantee']);
function legacyWholeHomeSizing(input) {
  return input?.legacyWholeHomeSizing === true;
}

// One lawn price lane (owner 2026-11-26, "make these one type of grass"), new quotes only: a bermuda or zoysia lawn plan reads the
// St. Augustine rows of the market table, and a one-time lawn treatment is 1.8 x the St. Augustine 6-visit per-application price
// for every grass, +20% for insect or fungus work. Its own stamp (pricingMetadata.legacyLawnOneLane), same replay mechanism:
// input.legacyLawnOneLane is derived from the estimate's own stamp (estimate-floor-signal-replay.js savedLegacyLawnOneLaneSignal), a
// priced estimate with no stamp, or one that kept only inputs asking for lawn, predates the rule, and a legacy quote runs the
// existing code unchanged (its own grass's rows, the Settings multiple and treatment factors). A fresh quote never sets it.
// Plan-wide (no per-service marker): a lawn service a revision adds to a legacy estimate stays on the old rule.
const LAWN_ONE_LANE_SERVICES = new Set(['lawn_care', 'one_time_lawn']);
function legacyLawnOneLane(input) {
  return input?.legacyLawnOneLane === true;
}

// Lawn $55/application minimum shown honestly (new quotes only, owner 2026-11-28): see lawnPerVisitMinFloorAnnual. Its own
// stamp (pricingMetadata.legacyLawnMinRaiseList), same replay mechanism as the rules above: true = the quote was saved Nov 6-28
// and keeps its inflated crossed-out list; a fresh quote never sets it.
function legacyLawnMinRaiseList(input) {
  return input?.legacyLawnMinRaiseList === true;
}
function lawnNetMinimumPerVisitFor(input, resolvedMinPerVisit) {
  return legacyLawnMinRaiseList(input) ? 0 : resolvedMinPerVisit;
}
function stampLawnMinRaiseOnLine(line, input) {
  if (line && line.service === 'lawn_care') line.legacyLawnMinRaiseList = legacyLawnMinRaiseList(input);
}
// The list-price rule for the lawn line: legacy quotes raise the list, new quotes only floor it at the real minimum.
// Marks a lawn line the $55/application net minimum clamped (the customer page says so beside the price).
function stampLawnNetMinimumApplied(item, minPerVisit, floorAnnual, perVisitMinFloorAnnual) {
  if (!(perVisitMinFloorAnnual > 0) || floorAnnual !== perVisitMinFloorAnnual) return;
  item.minimumAfterDiscountApplied = true;
  item.minimumAfterDiscountPerVisit = minPerVisit;
}
function applyLawnMinimumListRule(input, item, keepFraction, minPerVisit) {
  if (legacyLawnMinRaiseList(input)) raiseLawnListForMinimumAfterDiscount(item, keepFraction, minPerVisit);
  else floorLawnListToRealMinimum(item, minPerVisit);
}
// A typed dollar discount raises the list only on legacy quotes; a new quote's dollar discount is capped at the net minimum.
function raiseLawnListForFixedDiscountLegacyOnly(input, ...args) {
  return legacyLawnMinRaiseList(input) ? raiseLawnListForFixedDiscount(...args) : 0;
}

// Termite bait excluded from WaveGuard % discounts (new quotes only, owner 2026-11-28):
// termite_bait still counts toward WaveGuard tier (stays in WAVEGUARD.qualifyingServices)
// but receives 0% tier/bundle discount on fresh quotes. Saved quotes priced before the rule
// replay with input.legacyTermiteBaitPercentDiscount === true (derived from their own stamp
// via estimate-floor-signal-replay.js savedLegacyTermiteBaitPercentDiscountSignal).
const TERMITE_BAIT_PCT_EXCL_SERVICES = new Set(['termite_bait']);
function legacyTermiteBaitPercentDiscount(input) {
  return input?.legacyTermiteBaitPercentDiscount === true
    && !(Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('termite_bait'));
}

function termiteBaitPercentDiscountOption(item, input) {
  return item.service === 'termite_bait' && legacyTermiteBaitPercentDiscount(input)
    ? { ignorePercentExclusion: true }
    : {};
}

function applyTermiteBaitPercentDiscountPolicy(item, input) {
  if (!item || item.service !== 'termite_bait') return;
  const legacyTb = legacyTermiteBaitPercentDiscount(input);
  item.countsTowardWaveGuardTier = true;
  item.waveGuardTierEligible = true;
  item.discountable = legacyTb;
  item.discountEligible = legacyTb;
  item.waveGuardDiscountEligible = legacyTb;
  item.excludeFromPctDiscount = !legacyTb;
  item.legacyTermiteBaitPercentDiscount = legacyTb;
  if (!legacyTb && item.discount) item.discount.discountable = false;
}

function stampTermiteBaitRuleOnLine(line, input) {
  if (line && TERMITE_BAIT_PCT_EXCL_SERVICES.has(line.service)) {
    line.legacyTermiteBaitPercentDiscount = legacyTermiteBaitPercentDiscount(input);
  }
}

// The plan line's quarterly per-app rate without its home-age step (a new one-time visit has none): the one shared helper
// (one-time-pest-home-age.js quarterlyPerAppWithoutHomeAge), also used by the estimate page, with the quote-time floor.
function ageFreeQuarterly(planLine, floor) {
  return quarterlyPerAppWithoutHomeAge(planLine?.basePrice, planLine?.pestAgeAdj, floor);
}

// Specialty prices of 2026-11-26 (owner, evening): bed bug chemical $349 for each added room, a mosquito lot above 2 acres priced
// ($85 per visit per added acre) instead of held for a hand price, and the wasp / hornet / yellow jacket second level $275.
// ONE estimate-level stamp (pricingMetadata.legacySpecialty1126) rides the same replay mechanism as the rules above:
// input.legacySpecialty1126 is derived from the estimate's own stamp (estimate-floor-signal-replay.js
// savedLegacySpecialty1126Signal), a priced estimate with no stamp, or one that kept only inputs asking for one of the three
// services, predates the rule, and a legacy quote runs the old code path unchanged. A fresh quote never sets it. A service this
// revision adds (input.addedServiceKeys), or whose saved line carries legacySpecialty1126=false (input.specialty1126CurrentServices,
// read from those line stamps), is on the new prices. The flat currentRulesServices history PREDATES this rule and is never read
// here (an older revision's entry is no evidence), the same as legacyOneTimePestBuffer.
const SPECIALTY_1126_SERVICES = new Set(['bed_bug', 'mosquito', 'stinging_insect']);
function legacySpecialty1126(input, serviceKey = null) {
  return input?.legacySpecialty1126 === true
    && !(serviceKey && [input.addedServiceKeys, input.specialty1126CurrentServices].some((list) => Array.isArray(list) && list.includes(serviceKey)));
}

// Mosquito flat +10% yard-touching water rule (new quotes only, owner 2026-12-01 "mosquito flat 10"):
// retires the graduated mosquitoWaterMult (1.20x-1.75x) and irrigation (+0.08) pressure factor on new
// quotes and applies a flat +10% when water touches the yard (ON_PROPERTY / ADJACENT / county dock /
// manual override). Quotes priced before 2026-12-01 replay their exact original price through
// pricingMetadata.legacyMosquitoWaterFlat (true = legacy graduated water + irrigation, false = flat 10).
const memberWaspOutcome = (overrides = {}) => ({ eligible: false, capReached: false, usageUnavailable: false, stamp: false, legacy: false, ...overrides });
function liveMemberFreeWaspDecision(input, activeServiceKeys, isCommercial = false) {
  const gateOn = require('../../config/feature-gates').memberFreeTier1WaspLive?.() === true;
  const hasExistingPest = !activeServiceKeys.includes('pest_control') && !isCommercial
    && Array.isArray(input?.priorQualifyingServices) && input.priorQualifyingServices.includes('pest_control');
  if (!gateOn || !hasExistingPest) return memberWaspOutcome();
  const usage = input?.memberFreeTier1WaspUsage;
  if (!usage || usage.available !== true || !Number.isInteger(usage.usedCount)) return memberWaspOutcome({ usageUnavailable: usage?.available === false });
  const cap = Number.isInteger(usage.cap) && usage.cap > 0 ? usage.cap : 2;
  if (usage.usedCount >= cap) return memberWaspOutcome({ capReached: true, usage });
  return memberWaspOutcome({ eligible: true, stamp: true, usage });
}
function resolveMemberFreeTier1WaspDecision(input, activeServiceKeys = [], isCommercial = false) {
  if (isCommercial) return memberWaspOutcome();
  const addedStinging = Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('stinging_insect');
  if (!addedStinging && input?.legacyMemberFreeTier1Wasp === true) return memberWaspOutcome({ legacy: true });
  if (!addedStinging && typeof input?.memberFreeTier1Wasp === 'boolean') return memberWaspOutcome({ eligible: input.memberFreeTier1Wasp, stamp: input.memberFreeTier1Wasp });
  return liveMemberFreeWaspDecision(input, activeServiceKeys, isCommercial);
}
function stampMemberWaspMetadata(result, pricingMetadata, decision) {
  const applied = result.memberFreeTier1WaspApplied === true;
  result.memberFreeTier1Wasp = applied; result.legacyMemberFreeTier1Wasp = decision.legacy;
  pricingMetadata.memberFreeTier1Wasp = applied; pricingMetadata.legacyMemberFreeTier1Wasp = decision.legacy;
}

function legacyMosquitoWaterFlat(input, serviceKey = null) {
  return input?.legacyMosquitoWaterFlat === true
    && !(serviceKey === 'mosquito' && Array.isArray(input.addedServiceKeys) && input.addedServiceKeys.includes('mosquito'));
}

// Mosquito plan prices by lot size (owner 2026-12-25 "new prices", GATE_MOSQUITO_PLAN_PRICES, new quotes only): a saved quote replays the
// rule it was priced under; mosquito added to a quote that never had it, and every new quote, follow the live gate. true = the old prices.
function legacyMosquitoPlanPrices(input) {
  const quoted = input?.[require('./mosquito-plan-prices').QUOTED_ON_OLD_PRICES];
  const added = Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('mosquito');
  if (!added && typeof quoted === 'boolean') return quoted;
  if (!added && typeof input?.legacyMosquitoPlanPrices === 'boolean') return input.legacyMosquitoPlanPrices;
  return !require('../../config/feature-gates').mosquitoPlanPricesLive();
}

function legacyBedBugSubcontractFloor(input, serviceKey = null) {
  return input?.legacyBedBugSubcontractFloor === true
    && !(serviceKey === 'bed_bug' && Array.isArray(input.addedServiceKeys) && input.addedServiceKeys.includes('bed_bug'));
}

function stampMosquitoRulesOnLine(line, input) {
  if (line?.service !== 'mosquito') return;
  line.legacyMosquitoWaterFlat = legacyMosquitoWaterFlat(input, 'mosquito');
  line.legacyMosquitoPlanPrices = legacyMosquitoPlanPrices(input);
}

// Year-1 no-5% annual prepay policy (GATE_NO_YEAR1_PREPAY_DISCOUNT, owner 2026-11-05 + 2026-11-27):
// returns { year1PrepayNoPercent: true } only when active on a fresh quote or replayed from a stamped quote.
function year1PrepayStamp(input) {
  const stamped = input?.year1PrepayNoPercent === true
    || (input?.year1PrepayNoPercent !== false
      && !input?.savedEstimateReplay
      && require('../../config/feature-gates').noYear1PrepayDiscountLive());
  return stamped ? { year1PrepayNoPercent: true } : {};
}

// The same home on a lot of exactly 2 acres (87,120 sq ft), for the recurring mosquito price of a bigger lot: the lot is capped, an
// explicit treatable area is capped with it, and the profile re-derives hardscape, treatable area and category from there.
// Null when the lot is not above 2 acres. `base` is the input generateEstimate gave calculatePropertyProfile for the real property.
const MOSQUITO_TWO_ACRES_SQFT = 87120;
function mosquitoTwoAcreProperty(property, base) {
  const lot = Number(property?.lotSqFt ?? base?.lotSqFt) || 0;
  const treatable = Number(property?.mosquitoTreatableSqFt) || 0;
  if (!(Math.max(lot, treatable) > MOSQUITO_TWO_ACRES_SQFT)) return null;
  const explicit = Number(base.mosquitoTreatableSqFt);
  return calculatePropertyProfile({
    ...base,
    lotSqFt: Math.min(Number(base.lotSqFt) || 0, MOSQUITO_TWO_ACRES_SQFT),
    mosquitoTreatableSqFt: explicit > 0 ? Math.min(explicit, MOSQUITO_TWO_ACRES_SQFT) : base.mosquitoTreatableSqFt,
  });
}

function resolvePalmPricingV2(input) {
  const live = require('../../config/feature-gates').palmPricingV2Live?.() === true;
  if (Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('palm_injection')) {
    return live;
  }
  if (typeof input?.palmPricingV2Replay === 'boolean') return input.palmPricingV2Replay;
  return live;
}

function resolveTermiteBaitService(services) {
  return services?.termite || services?.termiteBait || services?.termite_bait || null;
}

function resolveMistingService(services) {
  const { isMistingSelection } = require('../../utils/mosquito-misting-system');
  return [services?.mosquitoMisting, services?.mosquito_misting].find(isMistingSelection) || null;
}

function resolveFoamRecurringService(services) {
  return services?.foamRecurring || services?.foam_recurring || null;
}

function isPalmStackedWithScheduledVisit(services) {
  const s = services && typeof services === 'object' ? services : {};
  const hasMisting = Boolean(
    resolveMistingService(s) && require('../../config/feature-gates').mosquitoMistingLive?.() === true
  );
  return Boolean(
    s.pest
    || serviceSelected(s.commercialPest)
    || s.lawn
    || serviceSelected(s.commercialLawn)
    || s.treeShrub
    || s.mosquito
    || resolveTermiteBaitService(s)
    || s.rodentBait
    || resolveFoamRecurringService(s)
    || hasMisting
  );
}

function buildPalmLabTestLine(palmLine) {
  const fee = Number(palmLine?.labTestFee || 0);
  if (!(fee > 0)) return null;
  const labelMode = palmLine.labTestMode === 'pool' ? 'Pool' : `${palmLine.palmCount} palms`;
  const perPalmRate = palmLine.labTestMode === 'individual' && Number(palmLine.palmCount) > 0
    ? roundMoney(fee / Number(palmLine.palmCount))
    : PALM.labTestPerPalmFee;
  return {
    service: 'palm_lethal_bronzing_lab_test',
    name: `UF Lethal Bronzing Lab Test (${labelMode})`,
    label: 'UF Lethal Bronzing Lab Test',
    price: fee,
    priceBeforeDiscount: fee,
    priceAfterDiscount: fee,
    discountable: false,
    tierDiscountable: false,
    countsTowardWaveGuardTier: false,
    taxable: false,
    labTestMode: palmLine.labTestMode,
    palmCount: palmLine.palmCount,
    detail: palmLine.labTestMode === 'pool' ? 'Pooled sample pass-through' : `${palmLine.palmCount} × $${perPalmRate}/palm UF IFAS sample`,
  };
}

function priceEstimatePalmLine(property, input, services, palmService) {
  const palmOptions = serviceOptions(palmService);
  const palmCountResolution = resolvePalmCount(property, palmOptions);
  if (!Number.isInteger(palmCountResolution.palmCount) || palmCountResolution.palmCount <= 0) {
    throw buildPalmCountError(palmCountResolution);
  }
  const palmPricingV2 = resolvePalmPricingV2(input);
  if (palmOptions.assessmentOnly === true) {
    const result = {
      service: 'palm_injection',
      treatmentType: palmOptions.treatmentType || null,
      treatmentLabel: 'Palm Injection Assessment',
      palmCount: palmCountResolution.palmCount,
      annual: null,
      monthly: null,
      perVisit: null,
      price: null,
      quoteBased: true,
      quoteRequired: true,
      requiresCustomQuote: true,
      requiresManualReview: true,
      customQuoteReason: 'palm_injection_assessment_required',
      reason: 'palm_injection_assessment_required',
      manualReviewReasons: ['palm_injection_assessment_required'],
      discountable: false,
      tierQualifier: false,
      excludeFromPctDiscount: true,
      palmPricingV2,
      warnings: [],
    };
    return [attachPalmCountMetadata(result, palmCountResolution)];
  }
  const result = pricePalmInjection(property, {
    ...palmOptions,
    // Do not default palmCount to 1. Service-level count prices the number of
    // palms treated for this line; property-level count is only a resolver fallback.
    palmCount: palmCountResolution.palmCount,
    stackedWithScheduledVisit: isPalmStackedWithScheduledVisit(services),
    // Replay preserves the quote-time per-visit minimum, frequency, and retired combo
    // pricing on persisted estimates (never set on fresh quotes or newly added palm lines).
    ...palmReplayOverridesFor(input),
  });
  attachPalmCountMetadata(result, palmCountResolution);
  if (result.quoteRequired === true || result.annual == null) return [result];
  // Historical quotes rounded this annualized value to whole dollars.
  // Replay derives that mode from saved output; fresh quotes retain cents.
  result.annualRounding = input.palmAnnualRounding === 'whole' ? 'whole' : 'cents';
  result.annual = result.annualRounding === 'whole' ? Math.round(result.annual) : roundMoney(result.annual);
  result.monthly = Math.round(result.annual / 12 * 100) / 100;
  result.annualBeforeCredits = result.annual;
  result.monthlyBeforeCredits = result.monthly;
  const labLine = buildPalmLabTestLine(result);
  return labLine ? [result, labLine] : [result];
}

function palmReplayOverridesFor(input) {
  const palmPricingV2 = resolvePalmPricingV2(input);
  if (Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('palm_injection')) {
    return {
      minPerVisit: undefined,
      legacyComboReplay: false,
      legacyComboPricePerPalmReplay: undefined,
      appsPerYearReplay: undefined,
      legacyNutritionReplay: false,
      labTestFeeReplay: undefined,
      labTestModeReplay: undefined,
      labTestPalmCountReplay: undefined,
      palmPricingV2,
    };
  }
  const legacyComboReplay = input?.palmLegacyComboReplay === true;
  return {
    minPerVisit: input?.palmMinPerVisitReplay,
    legacyComboReplay,
    ...(legacyComboReplay ? { treatmentType: 'combo', legacyComboPricePerPalmReplay: input?.palmLegacyComboPricePerPalmReplay } : {}),
    appsPerYearReplay: input?.palmAppsPerYearReplay,
    ...(input?.palmLegacyNutritionReplay === true ? { legacyNutritionReplay: true } : {}),
    labTestFeeReplay: input?.palmLabTestFeeReplay,
    labTestModeReplay: input?.palmLabTestModeReplay,
    labTestPalmCountReplay: input?.palmLabTestPalmCountReplay,
    palmPricingV2,
  };
}

function resolveTermiteBaitPlanAndRental(requestedPlan, ownership, replayed, { planGateOn, rentalGateOn }) {
  const replayedQuarterly = replayed?.plan === 'quarterly';
  if (!replayedQuarterly && (planGateOn || replayed?.plan === 'annual_protection') && requestedPlan === 'annual_protection') {
    return { plan: 'annual_protection', isAnnual: true, ownership: 'own' };
  }
  if (!replayedQuarterly && (replayed?.plan === 'annual_monitoring' || requestedPlan === 'annual_monitoring')) {
    return { plan: 'annual_monitoring', isAnnual: true, ownership: 'own' };
  }
  return {
    plan: null,
    isAnnual: false,
    ownership: rentalGateOn && String(ownership || '').toLowerCase() === 'rent' ? 'rent' : 'own',
  };
}

function buildTermiteBaitPricingArgs(termiteOptions, input, modifiers, { activeServiceKeys, ...gates }) {
  const replayed = input?.termitePricingKnobs && typeof input.termitePricingKnobs === 'object' ? input.termitePricingKnobs : null;
  const resolved = resolveTermiteBaitPlanAndRental(String(termiteOptions.plan || '').toLowerCase(), termiteOptions.ownership, replayed, gates);
  const quarterlyPestQuoted = activeServiceKeys.includes('pest_control')
    && require('./service-pricing').normalizePestFrequency(input.services?.pest?.frequency).frequency === 'quarterly';
  return {
    ...termiteOptions,
    system: resolved.isAnnual ? 'trelona' : (termiteOptions.system || 'trelona'),
    monitoringTier: termiteOptions.monitoringTier || 'basic',
    ownership: resolved.ownership,
    plan: resolved.plan,
    modifiers,
    knobs: replayed,
    operatorTerms: require('./termite-operator-terms').termiteTermsForPricing(input, resolved.plan, quarterlyPestQuoted),
  };
}

function resolvePestGateFlags(input = {}) {
  const fg = require('../../config/feature-gates');
  const liveLarge = Boolean(fg.pestLargeHomeBracketsLive?.());
  const livePerk = Boolean(fg.oneTimePestMemberPerkUnclampLive?.());
  const added = new Set(Array.isArray(input.addedServiceKeys) ? input.addedServiceKeys : []);
  const sharedLarge = typeof input.pestLargeHomeBracketsReplay === 'boolean'
    ? input.pestLargeHomeBracketsReplay
    : liveLarge;
  return {
    usePestLargeHomeBracketsForPlan: added.has('pest_control')
      ? liveLarge
      : (typeof input.pestPlanLargeHomeBracketsReplay === 'boolean'
        ? input.pestPlanLargeHomeBracketsReplay
        : sharedLarge),
    usePestLargeHomeBracketsForOneTime: added.has('one_time_pest')
      ? liveLarge
      : (typeof input.oneTimePestLargeHomeBracketsReplay === 'boolean'
        ? input.oneTimePestLargeHomeBracketsReplay
        : sharedLarge),
    unclampOneTimePestMemberPerk: added.has('one_time_pest')
      ? livePerk
      : (typeof input.oneTimePestMemberPerkUnclampedReplay === 'boolean'
        ? input.oneTimePestMemberPerkUnclampedReplay
        : livePerk),
  };
}

function oneTimePestRecurringAnchor({
  services,
  planPestLine,
  property,
  input,
  modifiers,
  usePestLargeHomeBracketsForPlan,
  usePestLargeHomeBracketsForOneTime,
  pestProgramFloorArmed,
  pestProgramFloorPerVisitResolved,
}) {
  if (!services.pest) return null;
  const legacyBuf = legacyOneTimePestBuffer(input, 'one_time_pest');
  const anchorFromLine = (line) => (line?.oneTimeAnchorPerApp ?? (legacyBuf
    ? line?.basePrice
    : ageFreeQuarterly(line, pestProgramFloorPerVisitResolved)));
  if (usePestLargeHomeBracketsForOneTime === usePestLargeHomeBracketsForPlan) {
    return anchorFromLine(planPestLine);
  }
  const anchorLine = pricePestControl(pestPropertyWithPhotoFacts(property, input.pestPhotoFacts), {
    frequency: 'quarterly',
    pricingVersion: services.pest.version || undefined,
    roachType: services.pest.roachType || 'none',
    modifiers,
    legacyOneTimePestBuffer: legacyBuf,
    legacyPestAboveTable: legacyPestAboveTable(input),
    pestLargeHomeBrackets: usePestLargeHomeBracketsForOneTime,
    pestProgramFloorArmed,
    pestProgramFloorPerVisit: pestProgramFloorPerVisitResolved,
  });
  return anchorFromLine(anchorLine);
}

const COMMERCIAL_MANUAL_RECURRING_SPECS = Object.freeze({
  commercial_pest: {
    name: 'Commercial Pest Control',
    originalRequestedService: 'pest_control',
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
    reason: 'Commercial pest control requires a manual proposal.',
  },
  commercial_lawn: {
    name: 'Commercial Lawn Care',
    originalRequestedService: 'lawn_care',
    taxable: false,
    taxCategory: 'lawn_spraying_or_treatment',
    reason: 'Commercial lawn care requires a manual proposal.',
  },
  commercial_tree_shrub: {
    name: 'Commercial Tree & Shrub',
    originalRequestedService: 'tree_shrub',
    taxable: false,
    taxCategory: 'lawn_spraying_or_treatment',
    reason: 'Commercial tree & shrub care requires a manual proposal.',
  },
  commercial_mosquito: {
    name: 'Commercial Mosquito Control',
    originalRequestedService: 'mosquito',
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
    reason: 'Commercial mosquito control requires a manual proposal.',
  },
  commercial_termite_bait: {
    name: 'Commercial Termite Bait Monitoring',
    originalRequestedService: 'termite_bait',
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
    reason: 'Commercial termite bait monitoring requires a manual proposal.',
  },
  commercial_rodent_bait: {
    name: 'Commercial Rodent Bait Stations',
    originalRequestedService: 'rodent_bait',
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
    reason: 'Commercial rodent bait stations require a manual proposal.',
  },
});

function buildCommercialManualRecurringLine(service, property, commercialSubtype) {
  const spec = COMMERCIAL_MANUAL_RECURRING_SPECS[service];
  return {
    service,
    name: spec.name,
    originalRequestedService: spec.originalRequestedService,
    propertyType: 'commercial',
    isCommercial: true,
    commercialSubtype: commercialSubtype || property.commercialSubtype || null,
    commercialPricingMode: 'manual_quote',
    commercialManualScope: 'recurring',
    estimatedPricing: false,
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: true,
    requiresManualReview: true,
    autoQuoteRequiresAdminApproval: true,
    manualReviewReasons: ['commercial_property_manual_quote_required'],
    reason: spec.reason,
    detail: spec.reason,
    taxable: spec.taxable,
    taxCategory: spec.taxCategory,
    price: null,
    monthly: null,
    annual: null,
    perApp: null,
    pricingConfidence: 'LOW',
  };
}

function addCommercialRecurringResult({
  service,
  lineItems,
  activeServiceKeys,
  property,
  commercialSubtype,
  manualOnly,
  priceFn,
  onManualPestFallback,
}) {
  if (manualOnly) {
    const manualExists = (line) => line.service === service
      && line.quoteRequired === true
      && line.commercialManualScope === 'recurring';
    if (!lineItems.some(manualExists)) {
      lineItems.push(buildCommercialManualRecurringLine(service, property, commercialSubtype));
    }
    return;
  }
  const result = priceFn();
  if (result.quoteRequired && onManualPestFallback) {
    onManualPestFallback();
    return;
  }
  if (!lineItems.some((line) => line.service === result.service)) {
    lineItems.push(result);
    if (!result.quoteRequired) activeServiceKeys.push(result.service);
  }
}

// Trapping or a sanitation on the estimate waives the exclusion inspection fee, however the sanitation is sold.
const waivesExclusionInspectFee = ({ rodentTrapping, sanitation, deadAnimalRemoval }) => Boolean(
  rodentTrapping || sanitation || deadAnimalRemoval?.sanitation === 'light',
);

function generateEstimate(rawInput, opts) {
  const { input, services, operatorAdjustmentsAllowed } = prepareEngineInputForAdjustments(rawInput, opts);
  // Lawn cost-floor ENFORCEMENT arm state (owner ruling 2026-07-17: floors
  // report, never enforce). One resolution shared by the lawn pricer, the
  // WaveGuard post-discount guard, and the manual-discount guard so
  // selection and enforcement can never disagree. Re-arm = explicit input
  // flag or the lawn_pricing_v2.useLawnCostFloor DB key (db-bridge resets
  // it to false on every sync when absent, same kill-value pattern as
  // programMinimumMonthly).
  // Cost-plus list price (saved-quote replay only; live env gate retired after
  // owner 2026-11-06 ruled cost-plus list OFF for new quotes). Runs only when
  // replaying a saved quote via services.lawn.costPlusList / input.lawnCostPlusList.
  // The mode no longer arms the cost floor (owner 2026-11-02, "remove this" on
  // the lawn's 35% margin after discounts): WaveGuard and manual discounts on a
  // cost-plus lawn line apply in full, and the 35% is a review line
  // (belowMarginFloor, finalMargin, marginWarnings) like pest and tree & shrub.
  // A saved quote still replays with its stamped lawnCostFloorArmed
  // (savedFloorReplaySignals).
  const lawnCostPlusListArmed = !!(
    operatorInput(operatorAdjustmentsAllowed, services.lawn?.costPlusList ?? input.lawnCostPlusList) ?? false
  );
  // The cost basis this run prices with (every non-property number behind the
  // cost-plus annual cost, list price and discount floor), stamped beside the
  // mode so a saved quote replays at the basis it was priced with
  // (input.lawnCostPlusListBasis is the server-only replay snapshot). Only a
  // usable basis is stamped; an unusable one fails closed in priceLawnCare
  // when a lawn line is priced.
  const lawnCostPlusListBasisResolved = lawnCostPlusListArmed ? resolveLawnCostPlusBasis(operatorInput(operatorAdjustmentsAllowed, input.lawnCostPlusListBasis)) : null;
  const lawnCostPlusListBasisStamp = lawnCostPlusListBasisResolved && !lawnCostPlusListBasisResolved.error
    ? lawnCostPlusListBasisResolved.basis
    : null;
  const lawnCostFloorArmed = !!(
    operatorInput(operatorAdjustmentsAllowed, services.lawn?.useLawnCostFloor ?? input.useLawnCostFloor) ?? LAWN_PRICING_V2.useLawnCostFloor ?? false
  );
  // Lawn program minimum resolved once per run and shared by the lawn
  // pricer, the WaveGuard lawn guard, and the manual-discount protection
  // (0 = disarmed). An explicit input override wins — estimate-public's
  // replay paths (extractEngineInputs) thread a stored estimate's saved
  // minimum back in so re-running the engine after a global re-arm/disarm
  // reprices the quote exactly as saved. Stamped into pricingMetadata below
  // (pre-push codex P0s, round 9 on #2827).
  const lawnProgramMinimumInput = operatorInput(operatorAdjustmentsAllowed, services.lawn?.programMinimumMonthly ?? input.lawnProgramMinimumMonthly);
  const lawnProgramMinimumMonthlyResolved = (() => {
    const override = Number(lawnProgramMinimumInput);
    if (lawnProgramMinimumInput != null && Number.isFinite(override) && override >= 0) return override;
    const n = Number(LAWN_PRICING_V2.programMinimumMonthly);
    return Number.isFinite(n) && n > 0 ? n : 0;
  })();
  // Pest post-discount floor: same replay rule. The arm state and the
  // per-visit floor VALUE resolve input-first (saved-estimate replays),
  // then the live DB-synced constants.
  const pestProgramFloorArmed = typeof operatorInput(operatorAdjustmentsAllowed, input.pestProgramFloorArmed) === 'boolean'
    ? input.pestProgramFloorArmed
    : PEST.enforceFloorPostDiscount === true;
  // Lawn minimum per visit after discounts (owner 2026-11-06). Replays thread
  // the value the saved quote was priced with (0 for quotes priced before
  // the rule), so only new quotes take it; otherwise the live DB-synced
  // value (0 turns the rule off with no deploy).
  const lawnMinimumPerVisitAfterDiscountResolved = (() => {
    const rawMin = operatorInput(operatorAdjustmentsAllowed, input.lawnMinimumPerVisitAfterDiscount);
    if (rawMin != null && Number.isFinite(Number(rawMin)) && Number(rawMin) >= 0) return Number(rawMin);
    const n = Number(LAWN_PRICING_V2.minimumPerVisitAfterDiscount);
    return Number.isFinite(n) && n > 0 ? n : 0;
  })();
  // New quotes cap the DISCOUNTED price at this per-application net (honest display, owner 2026-11-28); legacy replays raise the list instead.
  const lawnNetMinimumPerVisit = lawnNetMinimumPerVisitFor(input, lawnMinimumPerVisitAfterDiscountResolved);
  const pestProgramFloorPerVisitResolved = (() => {
    const override = Number(operatorInput(operatorAdjustmentsAllowed, input.pestProgramFloorPerVisit));
    if (Number.isFinite(override) && override > 0) return override;
    const n = Number(PEST.floor);
    return Number.isFinite(n) && n > 0 ? n : null;
  })();
  const commercialSubtype = commercialSubtypeFromInput(input, services);
  // Risk-type CADENCE (owner-locked): the commercial business-type bucket drives
  // pest/rodent visits-per-year. NULL/unrecognized → nulls, so the pricers keep
  // their program defaults (pest 12 / rodent 4) — backward compatible.
  const { pestVisits: riskTypePestVisits, rodentVisits: commercialRodentVisits } = resolveCommercialCadence(input.commercialRiskType);
  // Direct pest-cadence override (input.commercialPestCadence, admin estimator):
  // wins over the risk-type bucket for PEST visits only; rodent stays on the
  // bucket. Unset → bucket cadence → pricer program default.
  const commercialPestVisits = resolveCommercialPestCadenceOverride(operatorInput(operatorAdjustmentsAllowed, input.commercialPestCadence)) ?? riskTypePestVisits;
  // Direct lawn-cadence override (input.commercialLawnCadence, admin estimator):
  // apps/year for the commercial turf program. Not risk-typed — lawn cadence is
  // agronomic, not business-type-driven. Unset → the pricer's programVisits (8).
  const commercialLawnVisits = resolveCommercialLawnCadenceOverride(operatorInput(operatorAdjustmentsAllowed, input.commercialLawnCadence));
  // Saved-estimate floor replay, PER SERVICE (savedFloorReplayOverrides /
  // serverRecomputeFromEstimateData): re-arms the disarmed commercial minimum
  // only for services whose stored row shows floor-bound evidence — a
  // whole-estimate boolean would let one line's coincidental exact-minimum
  // price re-arm and RAISE a different line on replay (codex #3432 r3 P0).
  const commercialFloorArmedFor = (serviceKey) => Array.isArray(input.commercialFloorsArmedServices)
    && input.commercialFloorsArmedServices.includes(serviceKey);
  const hasExplicitCommercialFlag = hasCommercialFlagInput(input.isCommercial);
  const inputIsCommercial = normalizeCommercialFlag(input.isCommercial);
  const commercialContext = {
    services,
    isCommercial: hasExplicitCommercialFlag ? inputIsCommercial : undefined,
    propertyType: input.propertyType,
    category: input.category,
    commercialSubtype,
  };
  const profileCommercialDetectionProperty = {
    propertyType: input.propertyType,
    category: input.category,
    isCommercial: hasExplicitCommercialFlag ? inputIsCommercial : input.isCommercial,
    commercialSubtype,
  };
  const profileIsCommercial = isCommercialProperty(profileCommercialDetectionProperty, commercialContext);

  // ── 1. Calculate property profile ──────────────────────────
  const propertyTypeForProfile = profileIsCommercial ? 'commercial' : input.propertyType;
  const propertyProfileInput = {
    homeSqFt: input.homeSqFt,
    stories: input.stories,
    storiesSource: input.storiesSource,
    lotSqFt: input.lotSqFt,
    // A replayed T&S quote keeps the lot-based bed basis it was sent with
    // (stamped knob; 'gross_lot' before the 2026-10-21 audit) — the profile
    // computes the lot-based bed, so the knob has to reach it here too.
    lotBedBasis: input.treeShrubPricingKnobs && typeof input.treeShrubPricingKnobs === 'object'
      ? input.treeShrubPricingKnobs.lotBedBasis
      : undefined,
    footprintSqFt: input.footprintSqFt ?? input.footprint,
    // The footprint the T&S open-parcel basis may use when the caller does
    // not trust its own homeSqFt (public quote: server-measured only), and
    // whether such a footprint exists at all (Codex #6398 security r11).
    treeShrubFootprintSqFt: input.treeShrubFootprintSqFt,
    treeShrubFootprintTrusted: input.treeShrubFootprintTrusted,
    footprintUnknown: input.footprintUnknown === true,
    unitScoped: input.unitScoped === true,
    perimeterLF: input.perimeterLF ?? input.perimeterLf ?? input.perimeter,
    buildingSqFt: input.buildingSqFt,
    livingAreaSqFt: input.livingAreaSqFt,
    lawnSqFt: input.lawnSqFt,
    measuredTurfSf: input.measuredTurfSf,
    // Explicit outdoor treatable area (unobservable-imagery profiles) — see
    // calculatePropertyProfile; undefined lets the lot-geometry derivation run.
    mosquitoTreatableSqFt: input.mosquitoTreatableSqFt,
    estimatedTurfSf: input.estimatedTurfSf,
    turfSource: input.turfSource,
    countyTurfPriorSf: input.countyTurfPriorSf,
    countyTurfCeilingSf: input.countyTurfCeilingSf, pixelTurfStripSf: input.pixelTurfStripSf,
    turfCappedToParcel: input.turfCappedToParcel,
    imperviousSurfacePercent: input.imperviousSurfacePercent,
    imperviosSurfacePercent: input.imperviosSurfacePercent,
    estimatedBedAreaSf: input.estimatedBedAreaSf,
    estimatedBedArea: input.estimatedBedArea,
    estimatedBedAreaPercent: input.estimatedBedAreaPercent,
    bedArea: input.bedArea,
    bedAreaSource: input.bedAreaSource,
    // Hedge / bed linear feet: persisted on the profile for the spray-volume
    // material model (owner 2026-10-21); no pricer reads it yet.
    hedgeLinearFt: input.hedgeLinearFt,
    hedgeLinearFtSource: input.hedgeLinearFtSource,
    palmCount: input.palmCount,
    palmInventory: input.palmInventory,
    propertyType: propertyTypeForProfile,
    pool: input.pool,
    hasPool: input.hasPool,
    poolCage: input.poolCage,
    hasPoolCage: input.hasPoolCage,
    poolCageSize: input.poolCageSize,
    shrubDensity: input.shrubDensity,
    treeDensity: input.treeDensity,
    landscapeComplexity: input.landscapeComplexity,
    features: input.features || {},
    // v2 enriched fields (optional — null-safe)
    yearBuilt: input.yearBuilt,
    constructionMaterial: input.constructionMaterial,
    foundationType: input.foundationType,
    // The lookup's trust verdict on those two (false = the record's own evidence marks the value weak), and on the home size (false =
    // a wrong-premise lookup's size no person confirmed): only the WDO price reads them.
    constructionTrusted: input.constructionTrusted,
    foundationTrusted: input.foundationTrusted,
    homeSizeTrusted: input.homeSizeTrusted,
    roofType: input.roofType,
    nearWater: input.nearWater,
    waterProximity: input.waterProximity,
    waterDistance: input.waterDistance,
    hasDock: input.hasDock,
    nearWaterManualOverride: operatorInput(operatorAdjustmentsAllowed, input.nearWaterManualOverride),
    isHOA: input.isHOA,
    hoaFee: input.hoaFee,
    isRental: input.isRental,
    isNewHomeowner: input.isNewHomeowner,
    fenceType: input.fenceType,
    outbuildingCount: input.outbuildingCount,
    attachedGarage: input.attachedGarage,
    maintenanceCondition: input.maintenanceCondition,
    overallPestPressure: input.overallPestPressure,
    atticSqFt: input.atticSqFt,
    atticAreaSqFt: input.atticAreaSqFt,
    rawWoodSqFt: input.rawWoodSqFt,
    woodTreatmentSqFt: input.woodTreatmentSqFt,
    slabSqFt: input.slabSqFt,
    foundationSqFt: input.foundationSqFt,
    buildingSlabSqFt: input.buildingSlabSqFt,
    newConstructionSlabSqFt: input.newConstructionSlabSqFt, termiteBaitWalls: input.termiteBaitWalls,
  };
  const property = calculatePropertyProfile(propertyProfileInput);

  // ── 2. Derive property-driven pricing modifiers (v2 port) ─
  const modifiers = deriveModifiers(property);
  // Caller-supplied overrides for modifiers the caller computed from richer
  // data than the profile carries — e.g. the property lookup's graduated
  // mosquitoWaterMult (POND_ON_PROPERTY 1.75 … vs the profile scale's
  // ADJACENT 1.35 ceiling). Only keys deriveModifiers already emits apply;
  // unknown keys are ignored, and each pricer still normalizes its value.
  applyAllowedModifierOverrides(modifiers, input.modifierOverrides, operatorAdjustmentsAllowed);
  const structuralNotes = deriveNotes(property);

  // ── 3. Price each requested service ────────────────────────
  const lineItems = [];
  const activeServiceKeys = [];
  const inputPricingMetadata = input.pricingMetadata || {};
  const pricingMetadata = {
    warnings: uniqueStrings(inputPricingMetadata.warnings),
    manualReviewReasons: uniqueStrings(inputPricingMetadata.manualReviewReasons),
    skippedServices: Array.isArray(inputPricingMetadata.skippedServices)
      ? [...inputPricingMetadata.skippedServices]
      : [],
    // Resolved lawn cost-floor arm state for THIS pricing run — persisted
    // with the result so view/accept replays clamp exactly as the estimate
    // was priced even if the global switch flips between save and view
    // (estimate-public estimateLawnFloorArmed reads it first; codex P2
    // round 8 on #2827).
    lawnCostFloorArmed,
    // Same replay rule for the cost-plus list mode: an estimate priced ON
    // replays ON after the gate goes off, and one priced OFF stays OFF.
    lawnCostPlusList: lawnCostPlusListArmed,
    ...(lawnCostPlusListBasisStamp ? { lawnCostPlusListBasis: lawnCostPlusListBasisStamp } : {}),
    // Resolved program minimum + pest floor state for THIS run — same
    // replay rule as the arm state: a later global re-arm/disarm must never
    // re-price a sent quote (estimate-public reads the stamps first and
    // threads them back into engine-input replays; pre-push codex P0s,
    // round 9).
    lawnProgramMinimumMonthly: lawnProgramMinimumMonthlyResolved,
    // Same replay rule: a quote keeps the lawn minimum it was priced with.
    lawnMinimumPerVisitAfterDiscount: lawnMinimumPerVisitAfterDiscountResolved,
    // Which price rules THIS run used (2026-11-26 fixes, see legacyPricingRules above): true = the rules before them.
    // Persisted so a replay of a quote priced under the fixes prices under them, and an older quote keeps its price.
    legacyPricingRules: legacyPricingRules(input),
    // Two-story roof-point stamp (see legacyTwoStoryRoof above): true = priced before the rule, no factor.
    legacyTwoStoryRoof: legacyTwoStoryRoof(input),
    ...rodentAudit1202MetadataFields(input),
    // Standalone Fire Ant + Area Add-On shared visit-charge stamp: true = priced with shared drive/admin.
    shareFireAntVisitCharges: shouldShareFireAntVisitCharges(input),
    // WDO size + construction stamp (see legacyWdoFlat above): true = priced before the rule, the $250 flat price.
    legacyWdoFlat: legacyWdoFlat(input, 'wdo_inspection'),
    // One-time pest stamp (see legacyOneTimePestBuffer above): true = priced before the rule (2.2 multiple, plan age step).
    legacyOneTimePestBuffer: legacyOneTimePestBuffer(input),
    // Pest-above-table stamp (see legacyPestAboveTable above): true = priced before the rule (flat above 5,500 sq ft).
    legacyPestAboveTable: legacyPestAboveTable(input),
    // Whole-home sizing stamp (see legacyWholeHomeSizing above): true = priced before the rule (the ground-floor footprint basis).
    legacyWholeHomeSizing: legacyWholeHomeSizing(input),
    // One lawn price lane stamp (see legacyLawnOneLane above): true = priced before the rule (each grass's own rows, 2.2 one-time).
    legacyLawnOneLane: legacyLawnOneLane(input),
    // Lawn $55/application minimum shown honestly stamp (see legacyLawnMinRaiseList above): true = priced Nov 6-28 with the inflated list.
    legacyLawnMinRaiseList: legacyLawnMinRaiseList(input),
    // Specialty prices stamp (see legacySpecialty1126 above): true = priced before them (old room curve, hand-priced lots above 2
    // acres, $250 wasp level).
    legacySpecialty1126: legacySpecialty1126(input),
    // Termite bait % discount exclusion stamp (owner 2026-11-28): true = priced before the exclusion (receives tier %).
    legacyTermiteBaitPercentDiscount: legacyTermiteBaitPercentDiscount(input),
    // Mosquito flat +10% water rule stamp (owner 2026-12-01): true = priced before flat-10 (graduated water + irrigation).
    legacyMosquitoWaterFlat: legacyMosquitoWaterFlat(input), legacyMosquitoPlanPrices: legacyMosquitoPlanPrices(input), legacySealSpotPrice: require('./seal-spot-price').legacySealSpotPrice(input),
    // Bed bug subcontract 1.25x vendor floor stamp (2026-12-02): true = priced before floor after size modifiers.
    legacyBedBugSubcontractFloor: legacyBedBugSubcontractFloor(input),
    palmPricingV2: resolvePalmPricingV2(input), ...require('./exclusion-pricing-v2').exclusionPricingV2MetadataFields(input),
    ...year1PrepayStamp(input),
    // On an estimate priced before the specialty prices: the services of the three priced under them (added by this or an earlier
    // revision), so the next revision and replay keep them there while the older lines keep theirs.
    ...(legacySpecialty1126(input)
      ? {
        specialty1126CurrentServices: [...new Set([...(input.specialty1126CurrentServices || []), ...(input.addedServiceKeys || [])]
          .filter((key) => SPECIALTY_1126_SERVICES.has(key)))],
      }
      : {}),
    // On a legacy estimate: the services priced under the CURRENT rules (added by this or an earlier revision), so the
    // next revision and replay keep them there while the older lines keep theirs.
    ...(legacyPricingRules(input) || legacyTwoStoryRoof(input) || legacyWdoFlat(input)
      ? { currentRulesServices: [...new Set([...(input.currentRulesServices || []), ...(input.addedServiceKeys || [])])] }
      : {}),
    pestProgramFloorArmed,
    ...(pestProgramFloorPerVisitResolved != null
      ? { pestProgramFloorPerVisit: pestProgramFloorPerVisitResolved }
      : {}),
    ...(inputPricingMetadata.skippedDuplicateRoachLine
      ? {
          skippedDuplicateRoachLine: true,
          skippedService: inputPricingMetadata.skippedService,
          skippedReason: inputPricingMetadata.skippedReason,
        }
      : {}),
  };
  const addManualReviewReason = (reason) => {
    pricingMetadata.manualReviewReasons = uniqueStrings([...pricingMetadata.manualReviewReasons, reason]);
  };
  const addRoutingWarning = (warning) => {
    pricingMetadata.warnings = uniqueStrings([...pricingMetadata.warnings, warning]);
  };
  const addSkippedService = (skipped) => {
    if (!skipped) return;
    const exists = pricingMetadata.skippedServices.some((item) => (
      item.skippedService === skipped.skippedService &&
      item.skippedReason === skipped.skippedReason
    ));
    if (!exists) pricingMetadata.skippedServices.push(skipped);
    if (skipped.skippedDuplicateRoachLine) {
      pricingMetadata.skippedDuplicateRoachLine = true;
      pricingMetadata.skippedService = skipped.skippedService;
      pricingMetadata.skippedReason = skipped.skippedReason;
    }
  };
  const {
    usePestLargeHomeBracketsForPlan,
    usePestLargeHomeBracketsForOneTime,
    unclampOneTimePestMemberPerk,
  } = resolvePestGateFlags(input);
  let recurringPestRoachType = 'none';
  if (profileIsCommercial) property.isCommercial = true;
  else if (hasExplicitCommercialFlag) property.isCommercial = inputIsCommercial;
  if (commercialSubtype) property.commercialSubtype = commercialSubtype;
  const propertyForCommercialDetection = { ...property };
  if (input.propertyType === undefined || input.propertyType === null || input.propertyType === '') {
    delete propertyForCommercialDetection.propertyType;
  }
  const propertyIsCommercial = profileIsCommercial || isCommercialProperty(propertyForCommercialDetection, commercialContext);
  // Whole-home sizing inputs for the flea package, bed bug treatment and rodent guarantee (the cockroach treatment prices on
  // the ground-floor footprint and never receives them).
  // calculatePropertyProfile clears footprintUnknown once a measured footprint exists and
  // derives footprint = homeSqFt / stories when none was supplied, so the pricers need the caller's original flag and footprint.
  // wholeHomeSizingLegacy: a quote priced before the rule keeps the ground-floor basis it was sold on.
  // wholeHomeSizingCommercial: the whole-home rule is for homes. A commercial building keeps the footprint path exactly (a
  // commercial caller sends a measured building footprint beside a placeholder homeSqFt, which is not a living area).
  const wholeHomeSizing = {
    wholeHomeFootprintUnknown: input.footprintUnknown === true,
    wholeHomeExplicitFootprint: input.footprintSqFt ?? input.footprint ?? null,
    wholeHomeSizingLegacy: legacyWholeHomeSizing(input),
    wholeHomeSizingCommercial: propertyIsCommercial,
    // Public website quote, no home size posted: the server lookup's measured whole home replaces the route's 2,000 default
    // (both keys are set by the route or restored by the replay from a stored row, never read from a client body). The input
    // keys keep the name flea gave them; resolveWholeHomeSize reads them for every whole-home service.
    fleaMeasuredHomeSqFt: input.fleaMeasuredHomeSqFt,
    fleaHomeSqFtIsDefault: input.homeSqFtIsDefault === true,
  };
  const addCommercialManualQuote = (service) => {
    const result = buildCommercialManualQuoteResult(service, property, { commercialSubtype });
    // Dedupe only against an existing MANUAL row of the same service. A priced
    // auto line (e.g. commercial_lawn from the auto-pricer) shares the service
    // key but must NOT suppress a manual lawn-adjacent add-on (palm / top
    // dressing / dethatching / plugging) — otherwise the requested add-on is
    // silently dropped while the estimate still looks priced.
    const alreadyHasManual = lineItems.some(
      (line) => line.service === result.service && line.quoteRequired === true
        // Keep separately requested one-time manual lines distinct from gated recurring manual lines.
        && line.commercialManualScope !== 'recurring'
        // A misting manual row shares commercial_pest's shape but is a different request: it neither hides nor is hidden by one.
        && (line.originalRequestedService === 'mosquito_misting') === (result.originalRequestedService === 'mosquito_misting')
    );
    if (!alreadyHasManual) {
      lineItems.push(result);
    }
  };
  // GATE_COMMERCIAL_ONETIME_SCOPED (read at call time, like
  // GATE_BERMUDA_SUPPRESSION): unit-scoped one-time services price identically
  // on commercial properties instead of collapsing to the generic manual line.
  // Call sites opt out with { scopedOneTime: true } and their priced lines are
  // re-marked commercial (tax family, flat/no-discount) by the post-pass below
  // — only services in COMMERCIAL_SCOPED_ONETIME_SERVICES are marked, so an
  // opted-out pricer emitting an unlisted key is a test failure, not a silent
  // residential line. Gate off → exactly today's manual-quote behavior.
  const commercialScopedOneTimeArmed = propertyIsCommercial
    && require('../../config/feature-gates').gateEnvValue('GATE_COMMERCIAL_ONETIME_SCOPED');
  const commercialAutoPricedSet = new Set(
    Array.isArray(input.legacyCommercialAutoPriceServices)
      ? input.legacyCommercialAutoPriceServices
      : [],
  );
  const commercialManualOnlyFlag = propertyIsCommercial
    && require('../../config/feature-gates').commercialManualOnlyLive?.() === true;
  const commercialManualOnlyFor = (serviceKey) => commercialManualOnlyFlag
    && !commercialAutoPricedSet.has(serviceKey);
  const useCommercialManualQuote = (selected, service = 'pest_control', opts = {}) => {
    if (!selected) return false;
    if (!propertyIsCommercial) return false;
    if (opts.scopedOneTime === true && commercialScopedOneTimeArmed) return false;
    addCommercialManualQuote(service);
    return true;
  };

  // Pest Control
  if (services.pest || serviceSelected(services.commercialPest)) {
    if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_pest',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_pest'),
        onManualPestFallback: () => addCommercialManualQuote('pest_control'),
        priceFn: () => priceCommercialPest(property, {
          commercialSubtype,
          buildingSizeMeasured: input.buildingSizeMeasured,
          allowEstimatedFootprint: input.footprintSizeEstimated === true,
          pestVisits: commercialPestVisits,
          interiorService: input.commercialInteriorService,
          floorsArmed: commercialFloorArmedFor('commercial_pest'),
          legacyInteriorFootprint: legacyPricingRules(input, 'pest_control'),
        }),
      });
    } else {
      // Residential-unit bedroom band (GATE_UNIT_BAND_PRICING): the
      // estimator engine resolved the band row into the input, so the
      // per-visit dollars come from the table and the footprint ladder
      // never runs for this line. Absent → today's pricer, untouched.
      // engineInputs are browser-controlled on the recompute paths, so
      // only a row the resolver SIGNED for this input's address is
      // honored (trustedUnitBand) — a hand-built or transplanted snapshot
      // prices on the standard ladder.
      const bandVerdict = trustedUnitBand(input, 'pest', {
        requestedFrequency: services.pest.frequency || 'quarterly',
        roachType: services.pest.roachType || 'none',
      });
      const result = bandVerdict.status === 'trusted'
        ? pricePestControlUnitBand(property, {
          band: bandVerdict.band,
          frequency: services.pest.frequency || 'quarterly',
          bedroomCount: input.unitBandPricing.bedroomCount,
        })
        : bandVerdict.status === 'untrusted'
        // Fail CLOSED: a snapshot that no longer verifies must not
        // re-price on the footprint ladder (stored quotes keep their
        // dollars or visibly stop).
        ? unitBandQuoteRequiredLine('pest_control', bandVerdict.reason)
        : pricePestControl(pestPropertyWithPhotoFacts(property, input.pestPhotoFacts), {
        frequency: services.pest.frequency || 'quarterly',
        // No caller-provided version → defer to pricePestControl's own live
        // default (v2 curve). The old `|| 'v1'` fallback silently pinned
        // EVERY engine quote to the retired curve since no caller sets
        // services.pest.version (codex #2966 P1). Explicit versions still
        // pass through — that is the legacy-replay channel.
        pricingVersion: services.pest.version || undefined,
        roachType: services.pest.roachType || 'none',
        modifiers,
        // A quote priced before the one-time pest rule keeps the home-age step it was sold with.
        legacyOneTimePestBuffer: legacyOneTimePestBuffer(input, 'pest_control'),
        legacyPestAboveTable: legacyPestAboveTable(input),
        pestLargeHomeBrackets: usePestLargeHomeBracketsForPlan,
        pestProgramFloorArmed,
        pestProgramFloorPerVisit: pestProgramFloorPerVisitResolved,
      });
      result.annual = Math.round(result.annual * 100) / 100;
      result.monthly = Math.round(result.annual / 12 * 100) / 100;
      result.perApp = Math.round(result.annual / result.visitsPerYear * 100) / 100;
      if (Array.isArray(result.tiers)) {
        result.tiers = result.tiers.map(t => {
          const annual = Math.round(t.annual * 100) / 100;
          return {
            ...t,
            perApp: Math.round(t.perApp * 100) / 100,
            annual,
            monthly: Math.round(annual / 12 * 100) / 100,
          };
        });
      }
      // The quarterly rate a one-time pest price is built from, with no home-age
      // adjustment (footprint-priced home plan only; the band has none). Saved on
      // the line: the one-time line below and the estimate page price from it.
      if (!['trusted', 'untrusted'].includes(bandVerdict.status) && result.service === 'pest_control' && oneTimePestHomeAgeExcluded(input)) {
        result.oneTimeAnchorPerApp = quarterlyPerAppWithoutHomeAge(result.basePrice, result.pestAgeAdj, pestProgramFloorPerVisitResolved);
      }
      lineItems.push(result);
      // A fail-closed band line (quoteRequired, $0) is not an active
      // recurring service: it must not grant the recurring-customer perk,
      // count toward the WaveGuard tier, or read as "recurring pest
      // present" to the one-time pricers (same rule as the commercial
      // manual-quote branches).
      if (!result.quoteRequired) activeServiceKeys.push('pest_control');
      recurringPestRoachType = result.roachType || 'none';

      // Auto-add the one-time Initial Roach Knockdown when recurring pest is
      // booked with a non-none roach type. Recovers the heavier visit-1 cost
      // upfront — replaces the old multiplicative roachModifier (now zeroed)
      // which only paid back if the customer stayed past visit ~3.
      if (result.roachType && result.roachType !== 'none') {
        const pestOptions = serviceOptions(services.pest);
        const initialRoach = pricePestInitialRoach(property, {
          roachType: result.roachType,
          standalone: false,
          autoFiredFromRecurringPest: true,
          source: 'recurring_pest_roach_activity',
          severity: pestOptions.roachSeverity || pestOptions.severity,
          severitySource: pestOptions.roachSeverity || pestOptions.severity ? 'admin' : undefined,
          priceOverride: pestOptions.initialRoachPriceOverride,
        });
        if (initialRoach) lineItems.push(initialRoach);
      }
    }
  }

  // Lawn Care
  if (services.lawn || serviceSelected(services.commercialLawn)) {
    if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_lawn',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_lawn'),
        priceFn: () => priceCommercialLawn(property, {
          commercialSubtype,
          lawnVisits: commercialLawnVisits,
          floorsArmed: commercialFloorArmedFor('commercial_lawn'),
        }),
      });
    } else {
      const result = priceLawnCare(property, {
        track: services.lawn.track || 'st_augustine',
        tier: services.lawn.tier || 'enhanced',
        lawnFreq: services.lawn.lawnFreq || input.lawnFreq,
        // Default false since the 2026-07-17 owner ruling ("forget all
        // floors") — callers can still opt in explicitly for previews.
        useLawnCostFloor: lawnCostFloorArmed,
        costPlusList: lawnCostPlusListArmed,
        costPlusListBasis: lawnCostPlusListBasisStamp ?? operatorInput(operatorAdjustmentsAllowed, input.lawnCostPlusListBasis),
        programMinimumMonthly: lawnProgramMinimumMonthlyResolved,
        targetLawnGrossMargin: operatorInput(operatorAdjustmentsAllowed, services.lawn.targetLawnGrossMargin ?? input.targetLawnGrossMargin),
        routeDriveMinutes: operatorInput(operatorAdjustmentsAllowed, services.lawn.routeDriveMinutes ?? input.routeDriveMinutes),
        lawnMaterialCostPerK: operatorInput(operatorAdjustmentsAllowed, services.lawn.lawnMaterialCostPerK ?? input.lawnMaterialCostPerK),
        lawnLaborMinutesBase: operatorInput(operatorAdjustmentsAllowed, services.lawn.lawnLaborMinutesBase ?? input.lawnLaborMinutesBase),
        lawnLaborMinutesPerK: operatorInput(operatorAdjustmentsAllowed, services.lawn.lawnLaborMinutesPerK ?? input.lawnLaborMinutesPerK),
        operatorAdjustmentsAllowed,
        bermudaSuppression: services.lawn.bermudaSuppression === true,
        // A quote priced before the one lawn price lane keeps its own grass's rows of the market table on replay.
        legacyLawnOneLane: legacyLawnOneLane(input),
        // A stored estimate replayed as sold (extractEngineInputs, the persisted-replay recompute)
        // keeps its price; only a fresh bahia quote is parked under GATE_LAWN_V13.
        // A lawn line this replay's mutation adds (addedServiceKeys) was never sold: it is reviewed.
        skipBahiaNoProgramReview: input.savedEstimateReplay === true
          && !(Array.isArray(input.addedServiceKeys) && input.addedServiceKeys.includes('lawn_care')),
      });
      lineItems.push(result);
      activeServiceKeys.push('lawn_care');
      // Operational visibility: floor/minimum binding and beyond-table
      // extrapolation were previously invisible at runtime.
      const nonMarket = (result.tiers || [])
        .filter((t) => t.pricingSource && t.pricingSource !== 'MARKET_TABLE')
        .map((t) => `${t.visits}x=${t.pricingSource}`);
      if (logger && nonMarket.length) {
        logger.info('[pricing-engine] lawn ladder priced off-market-table', {
          track: result.track,
          lawnSqFt: result.lawnSqFt,
          mechanisms: nonMarket.join(','),
          selected: `${result.frequency}x=${result.pricingSource}`,
        });
      }
    }
  }

  // Tree & Shrub
  if (services.treeShrub) {
    if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_tree_shrub',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_tree_shrub'),
        priceFn: () => {
          const commercialTreeCount = [services.treeShrub.treeCount, services.treeShrub.palmCount]
            .map(Number)
            .filter((n) => Number.isFinite(n) && n > 0)
            .reduce((sum, n) => sum + n, 0);
          return priceCommercialTreeShrub(property, {
            commercialSubtype,
            treeCount: commercialTreeCount > 0 ? commercialTreeCount : services.treeShrub.treeCount,
            treeShrubDensity: input.treeShrubDensity,
            floorsArmed: commercialFloorArmedFor('commercial_tree_shrub'),
            lotBedBasis: input.treeShrubPricingKnobs && typeof input.treeShrubPricingKnobs === 'object'
              ? input.treeShrubPricingKnobs.lotBedBasis
              : undefined,
          });
        },
      });
    } else {
      const result = priceTreeShrub(property, {
        tier: services.treeShrub.tier,
        access: services.treeShrub.access || 'easy',
        // No synthetic 0 here: pass the service-line override through and let
        // priceTreeShrub resolve property.treeCount / features.treeCount, then
        // fall back to the treeDensity estimate when no count exists at all
        // (v4.6 — a fabricated 0 would price the per-tree material term away).
        treeCount: services.treeShrub.treeCount,
        // v4.7: distinct palms-on-property count for the routine palm-care
        // reserve — a caller's "10 palms" must reach the reserve terms, not
        // masquerade as 10 generic trees. treeCount stays NON-palm.
        palmCount: services.treeShrub.palmCount,
        // Of those, the admin estimate's large palms (canopy wider than
        // ~15 ft) — each prices as TREE_SHRUB largePalmFactor palms.
        largePalmCount: services.treeShrub.largePalmCount,
        // Call pipeline: no stated or trusted lookup palm count (draft-builder
        // sets it); a zero-palm line then routes to review.
        palmCountUnverified: services.treeShrub.palmCountUnverified === true,
        // True when the palm count came from the lookup (draft-builder): the
        // density-estimated trees then stay, net of those palms.
        palmCountFromLookup: services.treeShrub.palmCountFromLookup === true,
        // Quote-time knob snapshot replayed from a stored estimate (see
        // estimate-public#savedFloorReplayOverrides). Absent on fresh
        // quotes, which resolve the live pricing_config values.
        knobs: input.treeShrubPricingKnobs,
      });
      result.annual = Math.round(result.annual);
      result.monthly = Math.round(result.annual / 12 * 100) / 100;
      result.internalPerVisitRevenue = Math.round(result.annual / result.frequency * 100) / 100;
      result.perApp = result.internalPerVisitRevenue;
      lineItems.push(result);
      activeServiceKeys.push('tree_shrub');
    }
  }

  // Palm Injection
  const palmService = services.palmInjection || services.palm;
  // Palm stays commercial-manual: it is an annual recurring program, and the
  // v1 legacy mapper rebuilds it as a plain residential palm_injection row
  // (commercial identity dropped), which can seed the residential semiannual
  // auto-schedule on accept (codex #3594 P1).
  if (palmService && !useCommercialManualQuote(palmService, 'lawn_care')) {
    lineItems.push(...priceEstimatePalmLine(property, input, services, palmService));
    // Palm does NOT add to activeServiceKeys for tier determination
  }

  // Mosquito
  if (services.mosquito) {
    if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_mosquito',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_mosquito'),
        priceFn: () => priceCommercialMosquito(property, {
          commercialSubtype,
          lotSizeMeasured: input.lotSizeMeasured,
          mosquitoPressure: input.mosquitoPressure,
          floorsArmed: commercialFloorArmedFor('commercial_mosquito'),
        }),
      });
    } else {
      const result = priceMosquito(property, {
        tier: normalizeMosquitoProgram(services.mosquito.tier || services.mosquito.program),
        modifiers,
        stationCount: services.mosquito.stationCount,
        dunkCount: services.mosquito.dunkCount,
        // Same caller contract as commercial + one-time mosquito (owner
        // ruling 2026-09-03: no mosquito quote prices off a guessed lot): a
        // synthesized lot arrives as lotSizeMeasured:false and routes the
        // line to review. Undefined = admin / measured lot, unchanged.
        lotSizeMeasured: input.lotSizeMeasured,
        // A quote priced before the specialty prices keeps the flat curve and the hand-price hold above 2 acres.
        legacySpecialty1126: legacySpecialty1126(input, 'mosquito'),
        // A quote priced before 2026-12-01 keeps graduated water multipliers and irrigation pressure.
        legacyMosquitoWaterFlat: legacyMosquitoWaterFlat(input, 'mosquito'), legacyMosquitoPlanPrices: legacyMosquitoPlanPrices(input),
        // A lot above 2 acres is priced from the SAME home at exactly 2 acres (its own hardscape, lot category and treatable area),
        // plus $85 per added acre. Built here because the profile owns those derivations.
        twoAcreProperty: mosquitoTwoAcreProperty(property, propertyProfileInput),
      });
      result.annual = Math.round(result.annual);
      result.monthly = Math.round(result.annual / 12 * 100) / 100;
      lineItems.push(result);
      activeServiceKeys.push('mosquito');
    }
  }

  // Termite Bait
  const termiteBaitService = resolveTermiteBaitService(services);
  if (termiteBaitService) {
    if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_termite_bait',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_termite_bait'),
        priceFn: () => {
          const termiteMeasurements = serviceOptions(termiteBaitService).measurements || {};
          return priceCommercialTermiteBait(property, {
            commercialSubtype,
            buildingSizeMeasured: input.buildingSizeMeasured,
            footprintSqFt: termiteMeasurements.footprintSqFt,
            perimeterLF: termiteMeasurements.perimeterLF,
            termiteScope: serviceOptions(termiteBaitService).scope,
            floorsArmed: commercialFloorArmedFor('commercial_termite_bait'),
          });
        },
      });
    } else {
      const termiteOptions = serviceOptions(termiteBaitService);
      const result = priceTermiteBait(
        property,
        buildTermiteBaitPricingArgs(termiteOptions, input, modifiers, {
          activeServiceKeys, planGateOn: termiteAnnualPlanSelectionEnabled(),
          rentalGateOn: ['1', 'true', 'on'].includes(String(process.env.GATE_TERMITE_STATION_RENTAL || '').toLowerCase()),
        }),
      );
      const wantsRental = result.ownership === 'rent';
      result.annual = Math.round(result.annual);
      result.monthly = Math.round(result.annual / 12 * 100) / 100;
      // perApp re-derives from the FINAL rounded annual so the displayed
      // per-application figure and the billing-cadence interval charge
      // (intervalPriceFromAnnual) agree to the cent even when a DB-tuned
      // monitoring monthly rounds at the annual step.
      if (Number(result.visitsPerYear) > 0) {
        result.perApp = Math.round((result.annual / result.visitsPerYear) * 100) / 100;
      }
      lineItems.push(result);
      if (!result.quoteRequired && !result.requiresMeasurement) {
        activeServiceKeys.push('termite_bait');
        // Station rental uplift — standalone recurring line beside the bond
        // rider, for the same reason: it is hardware cost recovery, so it is
        // NOT tier-counted and NOT bundle-discountable
        // (excludedFromPercentDiscount.termite_station_rental). Amortizes the
        // install price the customer did not pay at signing.
        if (wantsRental) {
          const rental = priceTermiteStationRental(result.installation?.retailValue);
          if (rental) {
            lineItems.push(rental);
            result.stationRental = {
              perApp: rental.perApp,
              annual: rental.annual,
              monthly: rental.monthly,
              retailValue: rental.retailValue,
              recoveryQuarters: rental.recoveryQuarters,
            };
          } else {
            // FAIL CLOSED (codex P1). The bait line has ALREADY been priced
            // as a rental — install zeroed — so simply omitting the recovery
            // line would hand over the stations for free AND collect nothing
            // back, forever. That is reachable from a legal admin config: an
            // absurd-but-accepted recovery_quarters makes
            // round(installPrice / quarters) zero. Revert the whole quote to
            // outright purchase (the install charge comes back) and flag it
            // for review rather than quietly selling free hardware.
            result.ownership = 'own';
            result.stationsOwnedBy = 'customer';
            result.installation.price = result.installation.retailValue;
            result.stationRental = null;
            result.requiresManualReview = true;
            result.manualReviewReasons = [...new Set([
              ...(result.manualReviewReasons || []),
              'termite_rental_uplift_unpriceable',
            ])];
          }
        }
        // Termite bond rider (owner 2026-07-20): only alongside a PRICED
        // bait program — the warranty rides the bait stations' quarterly
        // check. NOT added to activeServiceKeys (no WaveGuard tier) and
        // discount-exempt (excludedFromPercentDiscount.termite_bond).
        //
        // GATE_TERMITE_BOND_OPTION (default OFF) is the single choke point:
        // without the emitted bondOptions snapshot + bond line, the customer
        // selector never renders, PUT /:token/bond 400s (bond_not_available),
        // and the converter/billing paths see no bond rows — everything
        // downstream is payload-driven. Kill = unset the var. Gate-off
        // caveat: the ADMIN preview twin still prices a selected bond
        // client-side, so picking a term while dark trips the pricing-drift
        // flag on that draft (visible only to staff; harmless nudge that the
        // gate is off).
        const bondGateOn = result.plan !== 'annual_protection' && result.plan !== 'annual_monitoring' && ['1', 'true', 'on'].includes(String(process.env.GATE_TERMITE_BOND_OPTION || '').toLowerCase());
        if (bondGateOn) {
          const bond = termiteOptions.bondTerm ? priceTermiteBond(termiteOptions.bondTerm) : null;
          if (bond) lineItems.push(bond);
          // Quote-time snapshot of ALL bond options (rates locked when the
          // estimate is priced) — the customer-facing selector renders and
          // re-prices from these, never from live constants.
          result.bondOptions = Object.entries(TERMITE.bond).map(([term, cfg]) => ({
            key: term,
            label: cfg.label,
            years: cfg.years,
            quarterly: cfg.quarterly,
            perApp: cfg.quarterly,
            annual: Math.round(cfg.quarterly * 4 * 100) / 100,
            monthly: Math.round(((cfg.quarterly * 4) / 12) * 100) / 100,
            name: `Termite Bond (${cfg.label} Term)`,
            serviceKey: `termite_bond_${term}`,
          }));
        }
      }
    }
  }

  // Mosquito misting system (install + monthly plan + per-fill refills).
  // DARK behind GATE_MOSQUITO_MISTING, read at call time: with the gate off the
  // key is ignored entirely (output byte-identical). The line is NOT tier-counted
  // (not in WAVEGUARD.qualifyingServices) and NOT percent-discountable
  // (excludedFromPercentDiscount.mosquito_misting); its install price rides
  // line.installation.price into installationTotal / year1Total below.
  // ONE selection rule with the stored-estimate guards (isMistingSelection): only `true` or a plain object selects the system,
  // so a truthy string / number / list is neither priced here nor carried by the guard.
  const mistingService = resolveMistingService(services);
  const mistingReplayKnobs = input.mistingPricingKnobs && typeof input.mistingPricingKnobs === 'object' ? input.mistingPricingKnobs : null;
  if (mistingService && !require('../../config/feature-gates').mosquitoMistingLive() && mistingReplayKnobs) {
    // A STORED misting quote (the server-derived replay stamp rides only a replay) re-entering the engine while the gate is
    // off must fail closed, never silently reprice without the system (a fresh quote with the key is simply ignored).
    const err = new Error('The mosquito misting system is not enabled on this environment (GATE_MOSQUITO_MISTING) - remove it or flip the gate.');
    err.statusCode = 400;
    err.code = 'MOSQUITO_MISTING_GATED';
    err.reason = 'mosquito_misting_disabled';
    err.failClosed = true;
    throw err;
  }
  // A commercial property never auto-prices the residential misting plan (no commercial misting program exists):
  // it rides the existing commercial manual-quote rail, like every other residential-only pricer.
  if (mistingService && require('../../config/feature-gates').mosquitoMistingLive()
    && !useCommercialManualQuote(mistingService, 'mosquito_misting')) {
    // knobs: the quote-time snapshot replayed from a stored estimate (server-derived only, like the termite knobs).
    const result = priceMosquitoMisting(property, { ...serviceOptions(mistingService), knobs: mistingReplayKnobs });
    lineItems.push(result);
    if (!result.quoteRequired) activeServiceKeys.push('mosquito_misting');
  }

  // Rodent Bait
  // Saved-estimate legacy replay pin (codex #3591 r2 P0): a pre-2026-08-29
  // estimate replayed through the CURRENT engine must reproduce its
  // disclosed price, not the new bracket ladder. estimate-public's
  // savedFloorReplayOverrides derives the pin from stored row evidence
  // (a rodent line with no perApplicationBilled/stations marker) and
  // threads it in as an input-level override; fresh pricing never carries
  // it. A pinned line keeps the FULL legacy posture: monthly-billed, no
  // tier count, no % discount — otherwise the replay would also move the
  // OTHER lines' tier discounts on the same old quote.
  const rodentLegacyPin = input.rodentBaitLegacyReplay && typeof input.rodentBaitLegacyReplay === 'object'
    ? input.rodentBaitLegacyReplay
    : null;
  if (services.rodentBait) {
    if (propertyIsCommercial && !commercialManualOnlyFor('commercial_rodent_bait') && Number(rodentLegacyPin?.commercialAnnual) > 0) {
      const annual = Math.round(Number(rodentLegacyPin.commercialAnnual) * 100) / 100;
      const visits = Number(rodentLegacyPin.commercialVisits) > 0 ? Number(rodentLegacyPin.commercialVisits) : 4;
      lineItems.push({
        service: 'commercial_rodent_bait',
        name: 'Commercial Rodent Bait Stations',
        originalRequestedService: 'rodent_bait',
        propertyType: 'commercial',
        isCommercial: true,
        commercialPricingMode: 'auto_estimate',
        estimatedPricing: true,
        discountable: false,
        excludeFromPctDiscount: true,
        quoteRequired: false,
        requiresManualReview: false,
        detail: 'Commercial rodent bait-station program. Estimated from property data — final price confirmed on site.',
        disclaimer: 'Estimated from property data — final price confirmed on site.',
        frequency: visits,
        visitsPerYear: visits,
        annual,
        monthly: Math.round(annual / 12 * 100) / 100,
        perApp: Math.round(annual / visits * 100) / 100,
        perVisit: Math.round(annual / visits * 100) / 100,
        pricingBasis: 'LEGACY_PINNED_REPLAY',
        legacyPinnedReplay: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });
      activeServiceKeys.push('commercial_rodent_bait');
    } else if (!propertyIsCommercial && Number(rodentLegacyPin?.monthly) > 0) {
      const monthly = Math.round(Number(rodentLegacyPin.monthly) * 100) / 100;
      const annual = Math.round(monthly * 12 * 100) / 100;
      lineItems.push({
        service: 'rodent_bait',
        name: 'Rodent Bait Stations',
        monthly,
        annual,
        visitsPerYear: 4,
        legacyPinnedReplay: true,
        // Legacy posture in full: never tier-counted (no activeServiceKeys
        // push below), never % discounted.
        discountable: false,
        discountEligible: false,
        waveGuardDiscountEligible: false,
        countsTowardWaveGuardTier: false,
        excludeFromPctDiscount: true,
        tierQualifier: false,
      });
    } else if (propertyIsCommercial) {
      addCommercialRecurringResult({
        service: 'commercial_rodent_bait',
        lineItems,
        activeServiceKeys,
        property,
        commercialSubtype,
        manualOnly: commercialManualOnlyFor('commercial_rodent_bait'),
        priceFn: () => priceCommercialRodentBait(property, {
          commercialSubtype,
          buildingSizeMeasured: input.buildingSizeMeasured,
          rodentVisits: commercialRodentVisits,
          floorsArmed: commercialFloorArmedFor('commercial_rodent_bait'),
        }),
      });
    } else {
      const result = priceRodentBait(property, { modifiers });
      // Saved-replay posture freeze (codex #3591 r43 P1): the stored
      // new-model row carries the rodent_waveguard flags in force at save —
      // a replay re-stamps them so a later live-flag flip never moves a
      // sent quote's tier or % treatment. Fresh pricing injects nothing.
      const postureReplay = input.rodentWaveguardPostureReplay && typeof input.rodentWaveguardPostureReplay === 'object'
        ? input.rodentWaveguardPostureReplay
        : null;
      if (postureReplay) {
        result.tierQualifier = postureReplay.tierQualifier !== false;
        result.countsTowardWaveGuardTier = postureReplay.tierQualifier !== false;
        result.excludeFromPctDiscount = postureReplay.excludeFromPctDiscount === true;
        result.waveGuardDiscountEligible = postureReplay.excludeFromPctDiscount !== true;
      }
      lineItems.push(result);
      // WaveGuard member since 2026-08-29 (owner directive): counts toward
      // the tier and receives the tier % like the other recurring programs.
      // A frozen non-qualifying posture keeps the key OUT of the tier count.
      if (!postureReplay || postureReplay.tierQualifier !== false) activeServiceKeys.push('rodent_bait');
    }
  }

  // ── One-Time Services ──────────────────────────────────────
  // Explicit input.recurringCustomer (v2 vocab) or input.isRecurringCustomer
  // (v1 test vocab) overrides auto-derivation — matches v2 which takes the
  // flag straight from the UI toggle rather than inferring from cart contents.
  // priorQualifyingServices: WaveGuard-qualifying recurring services the
  // customer ALREADY has (passed when an estimate is priced for an existing
  // linked customer). They combine with this estimate's services to determine
  // the WaveGuard tier, and they make the customer a recurring customer for
  // the one-time perk even if this estimate has no recurring line.
  const priorQualifyingServices = Array.isArray(input.priorQualifyingServices)
    ? input.priorQualifyingServices
    : [];
  // Setup-waiver-ONLY prior services (codex #3591 r14 P1): the public quote
  // wizard prices before it links the customer, so it resolves the account's
  // canonical qualifying families up front and passes them here — they
  // decide the rodent bait-station setup waiver (owner rule: waived by any
  // OTHER qualifying recurring service, on the estimate or already active)
  // without changing the wizard's estimate-level tier pricing.
  const setupWaiverPriorQualifyingServices = Array.isArray(input.setupWaiverPriorQualifyingServices)
    ? input.setupWaiverPriorQualifyingServices
    : [];
  // A customer with prior qualifying recurring services IS a recurring customer,
  // so prior services force this true even when the form serialized an explicit
  // recurringCustomer:false (e.g. a one-time-only estimate for an existing
  // member still earns the recurring-customer one-time perk). With no prior
  // services, the explicit flag / auto-derivation behave exactly as before.
  const isExistingRecurringMember = priorQualifyingServices.length > 0
    || input.recurringCustomer === true
    || input.isRecurringCustomer === true;
  const isRecurringCustomer = isExistingRecurringMember
    ? true
    : input.recurringCustomer !== undefined
      ? !!input.recurringCustomer
      : input.isRecurringCustomer !== undefined
        ? !!input.isRecurringCustomer
        : activeServiceKeys.length > 0;

  // One-time and specialty services are zone-agnostic.
  if (services.oneTimePest) {
    if (propertyIsCommercial) {
      addCommercialManualQuote('pest_control');
    } else {
      const oneTimeVerdict = trustedUnitBand(input, 'oneTimePest', { roachType: services.oneTimePest.roachType || 'none' });
      const planPestLine = lineItems.find(l => l.service === 'pest_control');
      const result = oneTimeVerdict.status === 'trusted'
        ? priceOneTimePestUnitBand(property, {
          band: oneTimeVerdict.band,
          urgency: services.oneTimePest.urgency || 'NONE',
          afterHours: services.oneTimePest.afterHours || false,
          isRecurringCustomer,
          // Same incentive clamp anchor as the footprint pricer: the
          // band-priced recurring line's per-visit, when one was priced.
          recurringPerVisit: lineItems.find(l => l.service === 'pest_control' && l.pricingBasis === 'caller_stated_bedroom_count')?.basePrice ?? null,
          bedroomCount: input.unitBandPricing.bedroomCount,
        })
        : oneTimeVerdict.status === 'untrusted'
        ? unitBandQuoteRequiredLine('one_time_pest', oneTimeVerdict.reason)
        : priceOneTimePest(property, {
        urgency: services.oneTimePest.urgency || 'NONE',
        afterHours: services.oneTimePest.afterHours || false,
        isRecurringCustomer,
        isExistingRecurringMember,
        // Anchor on the QUARTERLY rate (basePrice), never the selected-frequency
        // perApp — a monthly/bimonthly perApp is discounted and would understate
        // the one-time price.
        // A one-time visit added to a plan saved before the rule anchors on the plan's age-free quarterly (the age step skipped for the
        // anchor only; the retained plan keeps its aged price). A legacy visit, and the gate's saved anchor, are the existing path.
        recurringPestPerApp: oneTimePestRecurringAnchor({
          services,
          planPestLine,
          property,
          input,
          modifiers,
          usePestLargeHomeBracketsForPlan,
          usePestLargeHomeBracketsForOneTime,
          pestProgramFloorArmed,
          pestProgramFloorPerVisitResolved,
        }),
        roachType: services.oneTimePest.roachType || 'none',
        // A quote priced before the rule keeps the 2.2 multiple (the existing path, unchanged). A bedroom-band plan's one-time visit
        // is never on the new rule: it keeps the existing band-anchored path whatever the stamp says (new rule = footprint-priced only).
        legacyOneTimePestBuffer: legacyOneTimePestBuffer(input, 'one_time_pest') || planPestLine?.pricingBasis === 'caller_stated_bedroom_count',
        // Only read when the visit prices its own quarterly baseline (no plan on the quote); with a plan it anchors on the plan line.
        legacyPestAboveTable: legacyPestAboveTable(input),
        pestLargeHomeBrackets: usePestLargeHomeBracketsForOneTime,
        oneTimePestMemberPerkUnclamped: unclampOneTimePestMemberPerk,
      });
      lineItems.push(result);
    }
  }

  if (services.oneTimeLawn) {
    if (propertyIsCommercial) {
      addCommercialManualQuote('lawn_care');
    } else {
      const result = priceOneTimeLawn(property, {
        treatmentType: services.oneTimeLawn.treatmentType || 'weed',
        urgency: services.oneTimeLawn.urgency || 'NONE',
        afterHours: services.oneTimeLawn.afterHours || false,
        isRecurringCustomer,
        track: services.oneTimeLawn.track || services.lawn?.track || 'st_augustine',
        tier: services.oneTimeLawn.tier || services.lawn?.tier || 'enhanced',
        lawnFreq: services.oneTimeLawn.lawnFreq || services.lawn?.lawnFreq || input.lawnFreq,
        // An estimate priced before the flat-stretch rise (2026-11-26) keeps its one-time price on replay.
        legacyOneTimePlateau: legacyPricingRules(input),
        // An estimate priced before the one lawn price lane keeps its grass's anchor, the 2.2 multiple and the old treatment factors.
        legacyLawnOneLane: legacyLawnOneLane(input),
      });
      lineItems.push(result);
    }
  }

  // Standalone one-time turf-pest knockdown (chinch bugs, sod webworms,
  // armyworms, grubs) — the ONE_TIME.lawn 'pest' treatment multiplier, priced
  // as its own line so it can coexist with a weed-type oneTimeLawn line
  // (owner decision 2026-07-05: lawn-pest-control sells the one-time
  // knockdown product, not a recurring program).
  if (services.lawnPestControl) {
    if (propertyIsCommercial) {
      addCommercialManualQuote('lawn_care');
    } else {
      const result = priceOneTimeLawn(property, {
        treatmentType: 'pest',
        urgency: services.lawnPestControl.urgency || 'NONE',
        afterHours: services.lawnPestControl.afterHours || false,
        isRecurringCustomer,
        track: services.lawnPestControl.track || services.lawn?.track || 'st_augustine',
        tier: services.lawnPestControl.tier || services.lawn?.tier || 'enhanced',
        lawnFreq: services.lawnPestControl.lawnFreq || services.lawn?.lawnFreq || input.lawnFreq,
        // An estimate priced before the flat-stretch rise (2026-11-26) keeps its one-time price on replay.
        legacyOneTimePlateau: legacyPricingRules(input),
        // The same for the one lawn price lane (the knockdown is the one-time lawn 'pest' treatment).
        legacyLawnOneLane: legacyLawnOneLane(input),
      });
      // Distinct display name: persistence compacts lines to service + name,
      // so without this a lawn-pest row renders as generic one_time_lawn (and
      // a mixed weed + pest quote loses which row is which).
      lineItems.push({ ...result, name: 'One-Time Lawn Pest Control Service' });
    }
  }

  if (services.oneTimeMosquito && !useCommercialManualQuote(services.oneTimeMosquito, 'pest_control')) {
    const result = priceOneTimeMosquito(property, {
      stationCount: services.oneTimeMosquito.stationCount,
      dunkCount: services.oneTimeMosquito.dunkCount,
      isRecurringCustomer,
      // Same caller contract as commercial mosquito: a synthesized lot
      // (public wizard sqft×4, lead automation default) arrives as
      // lotSizeMeasured:false and routes the line to review rather than
      // pricing a fabricated treatable area. Undefined = admin / measured.
      lotSizeMeasured: input.lotSizeMeasured,
    });
    lineItems.push(result);
  }

  // Specialty services
  if (services.rodentTrapping && !useCommercialManualQuote(services.rodentTrapping, 'pest_control')) {
    const opts = typeof services.rodentTrapping === 'object' ? services.rodentTrapping : {};
    const result = priceRodentTrapping(property, {
      plan: opts.plan || opts.rodentTrappingPlan,
      pressure: opts.pressure,
      emergency: !!opts.emergency,
      callbacksUsed: opts.callbacksUsed,
      extraCallbackCount: opts.extraCallbackCount,
      upgradeToUnlimited: !!opts.upgradeToUnlimited,
      // Server quote replays inject this from the active catalog row. Keeping
      // it request-scoped avoids relying on another process's mutable bridge
      // cache after a Service Library price edit.
      additionalCheckPrice: input.catalogPricing?.rodentAdditionalCheckPrice,
    });
    lineItems.push(result);
  }
  if (services.trenching && !useCommercialManualQuote(services.trenching, 'pest_control', { scopedOneTime: true })) {
    // A replayed trench quote keeps its stored product surcharge (input.trenchingTermiticidePricingKnobs, server-owned).
    const result = priceTrenching(property, serviceOptions(services.trenching), input.trenchingTermiticidePricingKnobs, input.trenchingRenewalReplay);
    lineItems.push(result);
  }
  const newServicesV1Live = require('../../config/feature-gates').estimatorNewServicesV1Live?.() === true;
  const newServicesV1Replay = resolveNewServicesV1ReplayState(input, newServicesV1Live);
  if (services.germanRoach && property.isCommercial && newServicesV1Replay.commercialGermanRoachAllowed) {
    const grOpts = serviceOptions(services.germanRoach);
    const hasBundledMonthlyCommercialPest = lineItems.some((line) => line
      && (line.service === 'pest_control' || line.service === 'commercial_pest')
      && !line.quoteRequired
      && !line.requiresCustomQuote
      && Number(line.visitsPerYear || line.visits || 0) >= 12);
    const hasMonthlyCommercialPest = hasBundledMonthlyCommercialPest
      || input.verifiedActiveMonthlyCommercialPestPlan === true;
    lineItems.push(priceCommercialGermanRoach(property, {
      ...grOpts,
      buildingSizeMeasured: input.buildingSizeMeasured,
      hasActiveCommercialPestPlan: hasMonthlyCommercialPest,
    }));
  } else if (services.germanRoach && !useCommercialManualQuote(services.germanRoach, 'pest_control')) {
    const result = priceGermanRoach(property, {
      ...serviceOptions(services.germanRoach),
      source: 'german_roach_cleanout_selected',
    });
    if (recurringPestRoachType === 'german') {
      const reason = 'german_roach_initial_and_cleanout_both_selected';
      const warning = 'German initial knockdown and German Roach Cleanout are both selected. Verify this is intentional.';
      result.requiresManualReview = true;
      result.manualReviewReasons = uniqueStrings([...(result.manualReviewReasons || []), reason]);
      result.warnings = uniqueStrings([...(result.warnings || []), warning]);
      addManualReviewReason(reason);
      addRoutingWarning(warning);
    }
    lineItems.push(result);
  }
  // Standalone Initial Roach Knockdown — fires when the customer wants the
  // single-visit knockdown without recurring pest. Priced higher than the
  // recurring auto-fire above (no future visits to amortize visit-1 burden
  // across) via the regular_standalone scale in constants.PEST.pestInitialRoach.
  // Translator skips this when recurring pest already auto-fires the same
  // knockdown via roachModifier, so no double-charge.
  if (services.pestInitialRoach && !useCommercialManualQuote(services.pestInitialRoach, 'pest_control')) {
    const pestInitialRoachOptions = serviceOptions(services.pestInitialRoach);
    const standaloneRoachMeta = normalizeRoachType(pestInitialRoachOptions.roachType || 'regular');
    if (recurringPestRoachType === 'regular' && standaloneRoachMeta.roachType === 'regular') {
      addSkippedService({
        skippedDuplicateRoachLine: true,
        skippedService: 'standalone_native_cockroach_treatment',
        skippedReason: 'recurring_pest_initial_roach_already_covers_regular_roach',
      });
    } else {
      const result = pricePestInitialRoach(property, {
        ...pestInitialRoachOptions,
        roachType: standaloneRoachMeta.roachType,
        standalone: true,
        buildingSizeMeasured: input.buildingSizeMeasured,
        source: pestInitialRoachOptions.source || 'standalone_native_cockroach_treatment',
      });
      if (result) lineItems.push(result);
    }
  }
  // Legacy explicit service for old callers. The current v2 adapter relies on
  // the recurring pest auto-fire above (`pest_initial_roach`) and does not
  // inject this line, which prevents duplicate German roach first-visit fees.
  if (services.germanRoachInitial && !useCommercialManualQuote(services.germanRoachInitial, 'pest_control')) {
    const opts = typeof services.germanRoachInitial === 'object'
      ? services.germanRoachInitial
      : {};
    const result = priceGermanRoachInitial({
      urgency: opts.urgency || 'NONE',
      afterHours: !!opts.afterHours,
      // Use the estimate's CANONICAL recurring-customer status (derived above
      // from prior qualifying services / an explicit flag / in-cart recurring
      // services), NOT the per-line nested opts flag. The nested flag was a
      // separate, directly-consumed input that a client could forge on the
      // SERVER-authoritative persistence path to steal this line's 15% perk
      // without being a recurring customer. Deriving it here keeps the line
      // consistent with the rest of the estimate: a member / prior-services /
      // in-cart-recurring customer still earns it; a one-time-only lead cannot.
      isRecurringCustomer,
    });
    lineItems.push(result);
  }
  if ((services.fireAnt && !newServicesV1Replay.fireAntAllowed) || (services.tickControl && !newServicesV1Replay.tickControlAllowed)) {
    throw buildPricingError(
      'Standalone Fire Ant and Tick Control pricing is currently disabled on the server.',
      400,
      'ESTIMATOR_NEW_SERVICES_DISABLED',
    );
  }
  if (services.fireAnt && Array.isArray(services.areaAddOns) && services.areaAddOns.some((entry) => entry && entry.key === 'fire_ant_yard')) {
    throw buildPricingError(
      'Select either standalone Fire Ant Yard Treatment or the Fire Ant Yard add-on, not both.',
      400,
      'DUPLICATE_FIRE_ANT_SELECTION',
    );
  }
  let fireAntVisitCarry = { driveAlreadyCarried: false, adminAlreadyCarried: false };
  if (services.fireAnt && !useCommercialManualQuote(services.fireAnt, 'lawn_care')) {
    const faOpts = serviceOptions(services.fireAnt);
    const explicitArea = Math.max(0, Number(faOpts.areaSqFt) || 0);
    const result = priceFireAntYardStandalone(property, {
      ...faOpts,
      visitContext: fireAntVisitContextForEstimate(faOpts, services, input),
      history: services.areaAddOnHistory,
      pricingKnobs: input.areaAddOnPricingKnobs,
      legacyPriceReplay: newServicesV1Replay.legacyFireAntPriceReplay,
    });
    if (explicitArea <= 0 && (property.turfConfidence === 'LOW' || (Array.isArray(property.turfFlags) && property.turfFlags.includes('FIELD_VERIFY_TURF_SQFT')))) {
      result.price = null;
      result.quoteRequired = true;
      result.requiresManualReview = true;
      result.manualReviewReasons = uniqueStrings([...(result.manualReviewReasons || []), 'low_confidence_turf_requires_field_verification']);
      result.requiresCustomQuote = true;
      result.carriesVisitDrive = false;
      result.carriesJobAdmin = false;
      if (!result.customQuoteReason) result.customQuoteReason = 'low_confidence_turf_requires_field_verification';
    }
    fireAntVisitCarry = fireAntCarriedCharges(input, result);
    lineItems.push(result);
  }
  if (services.tickControl && !useCommercialManualQuote(services.tickControl, 'pest_control')) {
    const tkOpts = serviceOptions(services.tickControl);
    const explicitArea = Math.max(0, Number(tkOpts.areaSqFt) || 0);
    const result = priceTickControl(property, tkOpts);
    if (explicitArea <= 0 && (property.turfConfidence === 'LOW' || (Array.isArray(property.turfFlags) && property.turfFlags.includes('FIELD_VERIFY_TURF_SQFT')))) {
      result.price = null;
      result.quoteRequired = true;
      result.requiresManualReview = true;
      result.manualReviewReasons = uniqueStrings([...(result.manualReviewReasons || []), 'low_confidence_turf_requires_field_verification']);
      result.requiresCustomQuote = true;
      if (!result.customQuoteReason) result.customQuoteReason = 'low_confidence_turf_requires_field_verification';
    }
    lineItems.push(result);
  }
  const boraCareService = services.boraCare || services.bora_care;
  if (boraCareService && !useCommercialManualQuote(boraCareService, 'pest_control', { scopedOneTime: true })) {
    const boraCareOptions = withBoraCareReplayOptions(serviceOptions(boraCareService), input);
    const result = priceBoraCare(property, boraCareOptions);
    lineItems.push(result);
  }
  const canonicalPreSlabService = services.preSlabTermiticide || services.pre_slab_termiticide || services.preSlab;
  const legacyPreSlabService = services.preSlabTermidor || services.pre_slab_termidor;
  const preSlabService = canonicalPreSlabService || legacyPreSlabService;
  if (preSlabService && !useCommercialManualQuote(preSlabService, 'pest_control', { scopedOneTime: true })) {
    const legacyWrapper = Boolean(legacyPreSlabService && !canonicalPreSlabService);
    const preSlabOptions = withPreSlabReplayCost(
      serviceOptions(preSlabService),
      input.preSlabTermiticidePricingKnobs,
      legacyWrapper,
      input.preSlabLargeRulesReplay,
    );
    const result = legacyWrapper
      ? pricePreSlabTermidor(property, preSlabOptions)
      : pricePreSlabTermiticide(property, preSlabOptions);
    lineItems.push(result);
  }
  // Commercial bed bug bypasses the manual lane only with EXPLICIT commercial
  // scope (codex #3594 r4 P1): a positive room count, a non-single-family
  // occupancy (the public quote defaults occupancy to singleFamily → 1.00×
  // instead of e.g. hotel 1.30×), and a real measured building — the public
  // route substitutes a synthetic 2,000 sqft (buildingSizeMeasured=false)
  // that the pricer would otherwise treat as a valid footprint.
  const bedBugScopeOpts = typeof services.bedBug === 'object' ? services.bedBug : {};
  const bedBugScoped = Number(bedBugScopeOpts.rooms) > 0
    && ['apartment', 'hotel', 'studentHousing'].includes(String(bedBugScopeOpts.occupancyType || ''))
    && input.buildingSizeMeasured !== false;
  if (services.bedBug && !useCommercialManualQuote(services.bedBug, 'pest_control', { scopedOneTime: bedBugScoped })) {
    const bedBugOptions = bedBugScopeOpts;
    const includeInternalPricing = shouldIncludeInternalPricing(input, bedBugOptions);
    const result = priceBedBugTreatment({ ...property, ...wholeHomeSizing }, {
      ...bedBugOptions,
      urgency: bedBugOptions.urgency ?? input.urgency ?? 'standard',
      afterHours: bedBugOptions.afterHours ?? input.afterHours ?? false,
      includeInternalCostBasis: includeInternalPricing && bedBugOptions.includeInternalCostBasis === true,
      isInternal: includeInternalPricing,
      // A quote priced before the specialty prices keeps the per-room cost curve it was sold with.
      legacySpecialty1126: legacySpecialty1126(input, 'bed_bug'),
      legacyBedBugSubcontractFloor: legacyBedBugSubcontractFloor(input, 'bed_bug'),
    });
    result.legacyBedBugSubcontractFloor = legacyBedBugSubcontractFloor(input, 'bed_bug');
    lineItems.push(includeInternalPricing ? result : stripBedBugInternalPricing(result));
  }
  // WDO stays commercial-manual: priceWDO brackets off resolvePestFootprint
  // (residential home-size brackets), and the public quote route can supply a
  // synthetic 2,000 sqft homeSqFt for an unmeasured commercial building —
  // an unmeasured warehouse would get a firm residential price (codex #3594 P1).
  if (services.wdo && !useCommercialManualQuote(services.wdo, 'pest_control')) {
    // Staff revisions re-price on current rules; customer replays keep the sent price (owner 09-26 ruling, same decision as #8626):
    // a revision posts fresh inputs with the server-derived stamp stripped (estimate-client-identity-fields), so a delivered $250
    // quote a staff member edits and re-sends prices off the table. Only a replay carries input.legacyWdoFlat from the saved stamp.
    // A service object can carry a staff-entered construction (like the exclusion's constructionType); the lookup's value and its
    // trust verdict ride the property profile. A quote saved before the rule keeps the flat price (input.legacyWdoFlat).
    const wdoOptions = typeof services.wdo === 'object' && services.wdo !== null ? services.wdo : {};
    const result = priceWDO(property, {
      legacyWdoFlat: legacyWdoFlat(input, 'wdo_inspection'),
      constructionType: wdoOptions.constructionType,
      constructionTrusted: wdoOptions.constructionType ? true : undefined,
      foundationType: wdoOptions.foundationType,
      foundationTrusted: wdoOptions.foundationType ? true : undefined,
    });
    lineItems.push(result);
  }
  if ((services.flea || services.fleaExterior) && !useCommercialManualQuote(services.flea || services.fleaExterior, 'pest_control')) {
    const fleaOptions = typeof services.flea === 'object' && services.flea !== null ? services.flea : {};
    const result = priceFlea({
      ...property,
      services: {
        ...(property.services || {}),
        flea: {
          // Passed through so priceFlea can route a retired single-visit
          // request to review (it never changes the priced offer).
          offerKey: fleaOptions.offerKey ?? fleaOptions.fleaOfferKey ?? services.fleaOfferKey ?? input.fleaOfferKey,
          fleaExterior: fleaOptions.fleaExterior ?? services.fleaExterior ?? input.fleaExterior,
          fleaComplexity: fleaOptions.fleaComplexity ?? services.fleaComplexity ?? input.fleaComplexity,
          exteriorSourceSuspected: fleaOptions.exteriorSourceSuspected ?? services.fleaExteriorSourceSuspected ?? input.fleaExteriorSourceSuspected,
        },
        fleaExterior: fleaOptions.fleaExterior ?? services.fleaExterior ?? input.fleaExterior,
      },
      fleaComplexity: fleaOptions.fleaComplexity ?? services.fleaComplexity ?? input.fleaComplexity,
      fleaExteriorSourceSuspected: fleaOptions.exteriorSourceSuspected ?? services.fleaExteriorSourceSuspected ?? input.fleaExteriorSourceSuspected,
      fleaExteriorAreaSqFt: fleaOptions.fleaExteriorAreaSqFt ?? services.fleaExteriorAreaSqFt ?? input.fleaExteriorAreaSqFt,
      fleaExteriorAreaSource: fleaOptions.fleaExteriorAreaSource ?? services.fleaExteriorAreaSource ?? input.fleaExteriorAreaSource,
      fleaExteriorZones: fleaOptions.fleaExteriorZones ?? services.fleaExteriorZones ?? input.fleaExteriorZones,
      urgency: fleaOptions.urgency ?? input.urgency ?? 'STANDARD',
      afterHours: fleaOptions.afterHours ?? input.afterHours ?? false,
      isRecurringCustomer,
      // Server-derived replay signal only (estimate-flea-size-replay.js): a stored estimate quoted on the
      // ground-floor footprint keeps that size basis. Absent = the live whole-home rule.
      fleaSizeBasis: input.fleaSizeBasisReplay,
      // The caller's original footprintUnknown flag, the footprint it supplied (the profile's own footprint is homeSqFt / stories
      // when none was supplied, so it cannot tell a measurement from a derivation) and the lookup's measured whole home.
      // priceFlea keeps its own basis key (fleaSizeBasis) and does not read wholeHomeSizingLegacy.
      ...wholeHomeSizing,
    });
    lineItems.push(result);
  }
  // Lawn add-ons priced from the DERIVED turf area inherit the lawn line's
  // review contract: a LOW/field-verify turf basis is a guess, and these
  // pricers are called directly so priceLawnCare's gate never runs for them
  // (GH codex P1). An explicitly entered area is exact and stays exempt.
  const turfDerivedNeedsReview = String(property.turfConfidence || '').toUpperCase() === 'LOW'
    || (Array.isArray(property.turfFlags) && property.turfFlags.includes('FIELD_VERIFY_TURF_SQFT'));
  const stampTurfReview = (line, usedDerivedArea) => {
    if (!turfDerivedNeedsReview || !usedDerivedArea) return line;
    line.requiresManualReview = true;
    line.manualReviewReasons = Array.from(new Set([
      ...(line.manualReviewReasons || []),
      'low_confidence_turf_requires_field_verification',
    ]));
    line.requiresCustomQuote = true;
    if (!line.customQuoteReason) line.customQuoteReason = 'low_confidence_turf_requires_field_verification';
    return line;
  };
  if (services.topDressing && !useCommercialManualQuote(services.topDressing, 'lawn_care')) {
    const topDressingOptions = serviceOptions(services.topDressing);
    const explicitArea = Math.max(0, Number(topDressingOptions.lawnSqFt) || 0);
    const result = priceTopDressing(
      explicitArea || property.lawnSqFt,
      services.topDressing.depth || 'eighth',
      // Full-lawn and partial top-dressing estimates both use the full 1.0x entered/measured area.
      explicitArea > 0 ? true : !!services.lawn
    );
    // Surface the scoped area on the customer-visible row so a partial quote
    // (front/back yard only) reads as such instead of a bare "Top Dressing".
    if (explicitArea > 0) {
      result.detail = `Covers ${Math.round(explicitArea).toLocaleString()} sq ft`;
    }
    stampTurfReview(result, explicitArea <= 0);
    // Quote-only (owner 2026-10-29): the formula price is a floor that loses
    // money on larger lawns, so the office prices every top dressing job by
    // hand. The line keeps the formula number for internal audit, but it
    // rides the existing custom-quote contract (requiresManualReview +
    // requiresCustomQuote), which every send, accept and public-quote gate
    // already reads. A turf-review reason set above stays the customQuoteReason.
    result.requiresManualReview = true;
    result.manualReviewReasons = Array.from(new Set([
      ...(result.manualReviewReasons || []),
      TOP_DRESSING_QUOTE_ONLY_REASON,
    ]));
    result.requiresCustomQuote = true;
    if (!result.customQuoteReason) result.customQuoteReason = TOP_DRESSING_QUOTE_ONLY_REASON;
    lineItems.push(result);
  }
  if (services.dethatching && !useCommercialManualQuote(services.dethatching, 'lawn_care')) {
    const dethatchingOptions = serviceOptions(services.dethatching);
    const result = priceDethatching(
      dethatchingOptions.lawnSqFt || property.lawnSqFt,
      {
        ...dethatchingOptions,
        grassType: dethatchingOptions.grassType
          ?? dethatchingOptions.track
          ?? services.lawn?.track
          ?? input.grassType
          ?? input.track
          ?? property.grassType,
        track: dethatchingOptions.track ?? services.lawn?.track ?? input.track,
        manuallyEnteredLawnSqFt: dethatchingOptions.manuallyEnteredLawnSqFt
          ?? input.measuredTurfSf
          ?? input.lawnSqFt
          ?? null,
      }
    );
    (result.manualReviewReasons || []).forEach(addManualReviewReason);
    (result.warnings || []).forEach(addRoutingWarning);
    // Exemption requires a POSITIVE explicit area — a negative or zero entry
    // is not an exact measurement (codex P1: negative was truthy-exempt).
    lineItems.push(stampTurfReview(result, !(Number(dethatchingOptions.lawnSqFt) > 0)));
  }
  // Area add-on treatments (GATE_AREA_ADDONS): one-time lines sold next to a
  // base program. priceAreaAddOnList owns validation, the one-row-per-key
  // rule, the gate and the commercial hand-off. Add-ons are discountable:false
  // and never reach activeServiceKeys, so they neither earn a discount nor
  // count toward the WaveGuard tier. The host-visit rule for a same-trip
  // add-on is checked below, once the final line list exists.
  const areaAddOns = priceAreaAddOnList(services.areaAddOns, {
    grassSources: [services.lawn, input, property],
    isCommercialManualQuote: useCommercialManualQuote,
    visit: services.areaAddOnVisit,
    // Injected by the route from the database (services/area-addon-limits.js); the engine never queries.
    history: services.areaAddOnHistory,
    // A stored estimate replays the price knobs it was priced with (server-derived, estimate-area-addon-knob-replay).
    pricingKnobs: input.areaAddOnPricingKnobs,
    ...fireAntVisitCarry,
  });
  areaAddOns.lines.forEach((line) => {
    line.manualReviewReasons.forEach(addManualReviewReason);
    lineItems.push(line);
  });
  if (services.plugging && !useCommercialManualQuote(services.plugging, 'lawn_care')) {
    // Priced only from the entered area to plug, never the whole lawn (owner
    // 2026-10-31). Under GATE_TURF_PRICING_V2, 12"-only whole 64-plug trays up to 4 trays (256 sq ft).
    lineItems.push(buildPluggingEstimateLine(services, input));
  }
  // Commercial bypass only with a POSITIVE explicit point count (pre-audit of
  // the codex #3594 r4 pattern): priceFoamDrill defaults to 5 points when the
  // count is absent, so an unscoped commercial request would get a firm
  // 5-point price. Residential keeps the default.
  const safeFoamEstimateLine = (service, name, hasPointsKey, rawPoints, runPricer) => {
    const manualReviewRow = () => ({
      service,
      name,
      price: null,
      ...(service === 'foam_recurring' ? {
        annual: null, monthly: null, perVisit: null, perTreatment: null, visitsPerYear: null,
        discountable: false,
      } : {}),
      quoteRequired: true,
      requiresMeasurement: false,
      requiresManualReview: true,
      manualReviewReasons: ['foam_points_out_of_range'],
      warnings: ['foam_points_out_of_range'],
      points: null,
      detail: 'Drill point count out of range (1–20) — manual review required',
    });
    const isOmitted = !hasPointsKey || rawPoints === undefined;
    if (!isOmitted && (rawPoints === null || String(rawPoints).trim() === '')) {
      return manualReviewRow();
    }
    const pointsArg = isOmitted ? undefined : rawPoints;
    try {
      return runPricer(pointsArg);
    } catch (err) {
      if (err && err.code === 'FOAM_POINTS_OUT_OF_RANGE') {
        return manualReviewRow();
      }
      throw err;
    }
  };
  const foamOptions = typeof services.foam === 'object' && services.foam !== null
    ? services.foam
    : {};
  const foamScoped = Number(foamOptions.points) > 0;
  if (services.foam && !useCommercialManualQuote(services.foam, 'pest_control', { scopedOneTime: foamScoped })) {
    const hasFoamPointsKey = Object.prototype.hasOwnProperty.call(foamOptions, 'points');
    const result = safeFoamEstimateLine('foam_drill', 'Termite Foam Service', hasFoamPointsKey, foamOptions.points, (pts) => priceFoamDrill(pts, {
      urgency: foamOptions.urgency || 'ROUTINE',
      afterHours: foamOptions.afterHours || false,
      legacyUrgency: legacyPricingRules(input),
      knobs: input.foamPricingKnobs && typeof input.foamPricingKnobs === 'object' ? input.foamPricingKnobs : undefined,
    }));
    lineItems.push(result);
  }
  // Recurring spot-foam termite program. Standalone recurring line: priced by
  // cadence multiplier, NOT added to activeServiceKeys (no WaveGuard tier) and
  // excluded from the bundle % discount via WAVEGUARD.excludedFromPercentDiscount.
  // Owner directive (2026-06-25): unlike other commercial services (which route
  // to a manual quote via the safety gate), recurring foam is auto-priced at the
  // cadence rate for commercial too — the feature was requested by commercial
  // clients, so it bypasses useCommercialManualQuote intentionally.
  const foamRecurringService = resolveFoamRecurringService(services);
  if (foamRecurringService) {
    const foamRecOptions = serviceOptions(foamRecurringService);
    const hasFoamRecPointsKey = Object.prototype.hasOwnProperty.call(foamRecOptions, 'points');
    const result = safeFoamEstimateLine('foam_recurring', 'Recurring Termite Foam Service', hasFoamRecPointsKey, foamRecOptions.points, (pts) => priceRecurringFoam(pts, {
      cadence: foamRecOptions.cadence || foamRecOptions.frequency,
      knobs: input.foamRecurringPricingKnobs && typeof input.foamRecurringPricingKnobs === 'object' ? input.foamRecurringPricingKnobs : undefined,
    }));
    lineItems.push(result);
    // foam_recurring does NOT add to activeServiceKeys for tier determination
  }
  if (services.stinging && !useCommercialManualQuote(services.stinging, 'pest_control', { scopedOneTime: true })) {
    const memberWaspDecision = resolveMemberFreeTier1WaspDecision(input, activeServiceKeys, propertyIsCommercial);
    const result = priceStingingInsect({
      species: services.stinging.species || 'PAPER_WASP',
      tier: services.stinging.tier || 2,
      removal: services.stinging.removal || 'NONE',
      aggressive: services.stinging.aggressive || 'NO',
      height: services.stinging.height || 'GROUND',
      confined: services.stinging.confined || 'NO',
      urgency: services.stinging.urgency || 'ROUTINE',
      afterHours: services.stinging.afterHours || false,
      hasRecurringPest: activeServiceKeys.includes('pest_control'),
      memberFreeTier1WaspEligible: memberWaspDecision.eligible,
      memberFreeTier1WaspCapReached: memberWaspDecision.capReached,
      memberFreeTier1WaspUsageUnavailable: memberWaspDecision.usageUnavailable,
      memberFreeTier1WaspUsage: memberWaspDecision.usage,
      legacyUrgentRemoval: legacyPricingRules(input),
      // A quote priced before the specialty prices keeps the $250 second level (and its species names).
      legacySpecialty1126: legacySpecialty1126(input, 'stinging_insect'),
    });
    stampMemberWaspMetadata(result, pricingMetadata, memberWaspDecision);
    lineItems.push(result);
  }
  // V2 exclusion summary — the guarantee block below needs the aggregate
  // (equivalent points, mesh LF) even though the estimate now carries the
  // V2 exclusion as per-section line items rather than one combined row.
  let rodentExclusionV2Summary = null;
  const wholeHomeSeal = wholeHomeSealInputs(services.exclusion || {}, property, input);
  const roofStyle = roofStyleInputs(services.exclusion || {}, input);
  // The technician's confirmed roof style beats the lookup's roof type for the rodent guarantee tier (whole-home renewal and
  // the separate guarantee line only). The legacy exclusion pricers and the guarantee combo keep reading the lookup, as before.
  const exclusionRoofType = (lookupRoofType) => effectiveExclusionRoofType(lookupRoofType, roofStyle?.roofStyle);
  // Only verified property-scoped active WaveGuard coverage qualifies for the $0 member assessment /
  // small exclusion inspection waiver — never unpurchased services on the current quote and never
  // cross-property/unenrolled setupWaiverPriorQualifyingServices.
  const hasRodentWaveGuardMember = isNonBaitWaveGuardMember(
    [],
    priorQualifyingServices,
    [],
    propertyIsCommercial,
  );
  if (services.exclusion && !useCommercialManualQuote(services.exclusion, 'pest_control', {
    // Only the V2 shape is unit-scoped (per point + per LF, no home-sqft
    // floors) — this is the LIVE producer shape (property-lookup-v2 sends
    // services.exclusion with pricingVersion:'v2'; codex #3594 P1). V1 keeps
    // the manual quote: its minimum floors key off HOME sqft.
    // V2 is per-point/per-LF scoped — but only when at least one section has
    // a positive count; an all-zero V2 request still prices the point-only
    // floor + inspection fee as a firm line (pre-audit of the codex #3594 r4
    // pattern). Unscoped → manual quote.
    // A whole-home seal (gate on) is priced from the HOME's size, which a commercial
    // property has no minimum table for: it never counts as a scoped one-time. Neither does a
    // roof-style pick (tile multiplier, barrel closure): commercial stays a manual quote.
    scopedOneTime: services.exclusion.pricingVersion === 'v2'
      && !wholeHomeSeal
      && !roofStyle
      && ['standardWireMeshPoints', 'advancedWireMeshPoints', 'standardBirdBoxes', 'tileHighBirdBoxes',
        'customBirdBoxes', 'meshSoftLF', 'meshConcreteLF']
        .some((k) => Number(services.exclusion[k]) > 0),
  })) {
    const hasRodentServiceOptIn = waivesExclusionInspectFee(services);
    if (services.exclusion.pricingVersion === 'v2') {
      const result = priceRodentExclusionV2({
        standardWireMeshPoints: services.exclusion.standardWireMeshPoints || 0,
        advancedWireMeshPoints: services.exclusion.advancedWireMeshPoints || 0,
        standardBirdBoxes: services.exclusion.standardBirdBoxes || 0,
        tileHighBirdBoxes: services.exclusion.tileHighBirdBoxes || 0,
        customBirdBoxes: services.exclusion.customBirdBoxes || 0,
        meshSoftLF: services.exclusion.meshSoftLF || 0,
        meshConcreteLF: services.exclusion.meshConcreteLF || 0,
        waiveInspection: require('./exclusion-pricing-v2').exclusionWaivesEmbeddedInspection(services, input),
        hasServiceOptIn: hasRodentServiceOptIn,
        waveGuardMember: hasRodentWaveGuardMember,
        approvedTotalForWaiver: services.exclusion.approvedTotal || 0,
        urgency: services.exclusion.urgency || 'ROUTINE',
        afterHours: services.exclusion.afterHours || false,
        stories: services.exclusion.stories || property.stories || 1,
        legacyTwoStory: legacyTwoStoryRoof(input, 'rodent_exclusion'), legacySealSpotPrice: require('./seal-spot-price').legacySealSpotPrice(input),
        legacyRodentAudit1202: legacyRodentAudit1202(input, 'rodent_exclusion'), exclusionPricingV2: require('./exclusion-pricing-v2').resolveExclusionPricingV2(input), sameDayWholeHomeEligible: require('./exclusion-pricing-v2').resolveSameDayWholeHomeEligible(input),
        ...wholeHomeSeal,
        ...(wholeHomeSeal ? { roofType: exclusionRoofType(wholeHomeSeal.roofType) } : {}),
        ...roofStyle,
        legacyUrgency: legacyPricingRules(input),
      });
      rodentExclusionV2Summary = result;
      // Per-section rows (wire mesh points / bird boxes / linear mesh, plus
      // job-minimum, urgency, and inspect-fee deltas) sum exactly to
      // result.price. Empty when nothing was quoted — fall back to the
      // combined summary row so the floor-only case still prices.
      if (Array.isArray(result.lineItems) && result.lineItems.length > 0) {
        lineItems.push(...result.lineItems);
      } else {
        lineItems.push(result);
      }
    } else {
      const result = priceExclusion({
        simple: services.exclusion.simple || 0,
        moderate: services.exclusion.moderate || 0,
        advanced: services.exclusion.advanced || 0,
        specialty: services.exclusion.specialty || 0,
        specialtyCustomTotal: services.exclusion.specialtyCustomTotal || 0,
        homeSqFt: services.exclusion.homeSqFt || property.footprint || 2000,
        stories: services.exclusion.stories || property.stories || 1,
        roofType: services.exclusion.roofType || property.roofType || 'shingle',
        constructionType: services.exclusion.constructionType
          || property.constructionMaterial || 'block',
        waiveInspection: require('./exclusion-pricing-v2').exclusionWaivesEmbeddedInspection(services, input),
        hasServiceOptIn: hasRodentServiceOptIn,
        waveGuardMember: hasRodentWaveGuardMember,
        approvedTotalForWaiver: services.exclusion.approvedTotal || 0,
        urgency: services.exclusion.urgency || 'ROUTINE',
        afterHours: services.exclusion.afterHours || false,
        legacyUrgency: legacyPricingRules(input),
        legacyRodentAudit1202: legacyRodentAudit1202(input, 'exclusion'),
      });
      // The legacy-shaped exclusion takes a barrel pick too: the same hold when no eave footage was entered.
      const barrelUnmeasured = roofStyle?.roofStyle === 'barrel_tile' && !(roofStyle.barrelEaveFt > 0)
        && roofStyle.legacyBarrelUnmeasured !== true;
      lineItems.push(barrelUnmeasured ? { ...result, ...barrelMeasurementHold({ legacyShape: true }) } : result);
    }
  }

  // Legacy separate wire mesh / bird box line items — skipped when V2
  // exclusion is active (V2 folds these into the unified calculation).
  const exclusionIsV2 = services.exclusion?.pricingVersion === 'v2';

  // Commercial bypass only with a POSITIVE measured length (codex #3594 r3
  // P1): the admin V2 adapter permits RODENT_WIRE_MESH with meshLinearFeet
  // absent, and priceRodentWireMesh would still return the substrate minimum
  // as a firm "0 LF" line. Unmeasured → manual quote.
  const wireMeshOpts = typeof services.rodentWireMesh === 'object' ? services.rodentWireMesh : {};
  const wireMeshScoped = Number(wireMeshOpts.meshLinearFeet) > 0;
  if (services.rodentWireMesh && !exclusionIsV2 && !useCommercialManualQuote(services.rodentWireMesh, 'pest_control', { scopedOneTime: wireMeshScoped })) {
    const opts = wireMeshOpts;
    lineItems.push(priceRodentWireMesh({
      meshLinearFeet: opts.meshLinearFeet,
      meshSubstrate: opts.meshSubstrate,
      measuredOrEstimated: opts.measuredOrEstimated || opts.meshMeasuredOrEstimated,
      storyMult: opts.storyMult,
      roofMult: opts.roofMult,
      constructionMult: opts.constructionMult,
    }));
  }

  // Commercial bypass only with a POSITIVE quantity (codex #3594 r4 P1): the
  // admin V2 adapter emits birdBoxQuantity: 0 when cleared, and
  // priceRodentBirdBoxes returns null for it — the selected service would
  // silently vanish instead of surfacing as a manual quote.
  const birdBoxOpts = typeof services.rodentBirdBoxes === 'object' ? services.rodentBirdBoxes : {};
  const birdBoxScoped = Number(birdBoxOpts.birdBoxQuantity) > 0;
  if (services.rodentBirdBoxes && !exclusionIsV2 && !useCommercialManualQuote(services.rodentBirdBoxes, 'pest_control', { scopedOneTime: birdBoxScoped })) {
    const opts = birdBoxOpts;
    const result = priceRodentBirdBoxes({
      birdBoxType: opts.birdBoxType,
      birdBoxQuantity: opts.birdBoxQuantity,
    });
    if (result) lineItems.push(result);
  }

  // Rodent sanitation (bleach + wipe; tier = light/standard/heavy)
  // Legacy 'medium' resolves to 'standard' inside priceSanitation.
  // Commercial bypass only with an EXPLICIT positive affected area (codex
  // #3594 r3 P1): the admin V2 adapter persists affectedSqFt: 0 when the
  // sanitation area is omitted, and the residential footprint fallback below
  // would then price a warehouse's whole building as the cleanup area.
  // Unscoped → manual quote; residential keeps the footprint fallback.
  const sanitationScopeSqFt = Number(services.sanitation?.affectedSqFt)
    || Number(services.sanitation?.atticSqFt) || 0;
  if (services.sanitation && !useCommercialManualQuote(services.sanitation, 'pest_control', { scopedOneTime: sanitationScopeSqFt > 0 })) {
    const result = priceSanitation({
      tier: services.sanitation.tier || 'standard',
      affectedSqFt: sanitationScopeSqFt
        || property.footprint || 0,
      insulationRemovalCuFt: services.sanitation.insulationRemovalCuFt || 0,
      accessType: services.sanitation.accessType || 'normal',
    });
    lineItems.push(result);
  }

  // Legacy explicit trap-check rows are included during the active window.
  if (services.rodentTrappingFollowups && !useCommercialManualQuote(services.rodentTrappingFollowups, 'pest_control')) {
    const followupOptions = typeof services.rodentTrappingFollowups === 'object'
      ? services.rodentTrappingFollowups
      : {};
    const count = typeof services.rodentTrappingFollowups === 'number'
      ? services.rodentTrappingFollowups
      : (followupOptions.count || 0);
    const result = priceRodentTrappingFollowups(count, followupOptions);
    if (result) lineItems.push(result);
  }

  // Standalone rodent inspection (paid diagnostic, creditable; free for active WaveGuard members)
  if (services.rodentInspection && !useCommercialManualQuote(services.rodentInspection, 'pest_control', { scopedOneTime: true })) {
    lineItems.push(priceRodentInspection({
      waveGuardMember: hasRodentWaveGuardMember,
      legacyRodentAudit1202: legacyRodentAudit1202(input, 'rodent_inspection'), wholeHomeExclusionCredit: require('./exclusion-pricing-v2').wholeHomeInspectionCreditApplies(require('./exclusion-pricing-v2').resolveExclusionPricingV2(input), rodentExclusionV2Summary, input),
    }));
  }

  if (services.trapOnlyRetainer && !useCommercialManualQuote(services.trapOnlyRetainer, 'pest_control')) {
    const opts = typeof services.trapOnlyRetainer === 'object' ? services.trapOnlyRetainer : {};
    lineItems.push(priceTrapOnlyRetainer(opts));
  }

  // Bait-station setup fee (owner directive 2026-08-29): $99 one-time for
  // NON-WaveGuard members only. "Member" = any OTHER qualifying recurring
  // service, on this estimate or already active (priorQualifyingServices) —
  // rodent bait itself doesn't self-waive its own setup. Commercial rodent
  // programs are never WaveGuard members, so a priced commercial line
  // carries the fee too (same pricing, owner directive). The old
  // rodentBaitSetupForce escape hatch is retired with the $199 fee.
  if (services.rodentBait && !rodentLegacyPin) {
    const rodentLine = lineItems.find((i) => i.service === 'rodent_bait' || i.service === 'commercial_rodent_bait');
    const rodentPriced = !!rodentLine && !rodentLine.quoteRequired;
    const isWaveGuardMember = isNonBaitWaveGuardMember(
      activeServiceKeys,
      priorQualifyingServices,
      setupWaiverPriorQualifyingServices,
      propertyIsCommercial,
    );
    pushBaitSetupIfOwed(lineItems, rodentPriced, isWaveGuardMember, propertyIsCommercial, property, commercialSubtype, input);
  }

  // Rodent guarantee — gated. Caller must pass eligibility flags explicitly;
  // we no longer auto-fire on any trap + exclusion presence. Caller signals
  // intent by setting services.rodentGuarantee = { eligibility: {...} }.
  // A whole-home exclusion already includes the 1-year re-entry guarantee: no second, paid line.
  if (services.rodentGuarantee && !includesReentryGuarantee(rodentExclusionV2Summary)
    && !useCommercialManualQuote(services.rodentGuarantee, 'pest_control')) {
    const opts = typeof services.rodentGuarantee === 'object' ? services.rodentGuarantee : {};
    // Prefer the V2 summary: the estimate carries V2 exclusion as per-section
    // rows, and a section row has no aggregate equivalent-point fields.
    const exclusionResult = rodentExclusionV2Summary
      || lineItems.find(li => li.service === 'rodent_exclusion' || li.service === 'exclusion');
    // One story count for the whole line: a count in the guarantee's own options scales a footprint and picks the tier alike.
    const guaranteeStories = opts.stories || property.stories || 1;
    // A caller's own homeSqFt is the total living area (the Admin V2 path passes it). The fallback is the home's TOTAL living
    // area too (owner 2026-11-26 "whole home"), with a review mark when that size may be the ground floor only; a quote priced
    // before that falls back to the ground-floor footprint, as sold (resolveGuaranteeHomeSize reads wholeHomeSizingLegacy).
    // The line records the size it tiered on and its source (lineFields), as the bed bug line does.
    const guaranteeSize = resolveGuaranteeHomeSize({ ...property, ...wholeHomeSizing, stories: guaranteeStories }, opts.homeSqFt);
    const guaranteeOpts = {
      homeSqFt: guaranteeSize.homeSqFt || 2000,
      stories: guaranteeStories,
      roofType: exclusionRoofType(opts.roofType || property.roofType || 'shingle'),
      eligibility: opts.eligibility || {},
    };
    if (exclusionResult?.pricingVersion === 'RODENT_EXCLUSION_V2_MESH_BIRD_BOX') {
      guaranteeOpts.equivalentExclusionPoints = exclusionResult.equivalentExclusionPoints || 0;
      guaranteeOpts.totalLinearMeshLF = exclusionResult.quantities?.totalLinearMeshLF || 0;
    } else {
      guaranteeOpts.sealedPoints = opts.sealedPoints || (
        (services.exclusion?.simple || 0)
        + (services.exclusion?.moderate || 0)
        + (services.exclusion?.advanced || 0)
        + (services.exclusion?.specialty || 0)
      );
    }
    const result = { ...priceRodentGuarantee(guaranteeOpts), ...guaranteeSize.lineFields };
    // A held exclusion (barrel footage pending) is not warranty eligible, so no separate guarantee is added either.
    if (result.eligible && exclusionResult?.warrantyEligible !== false) lineItems.push(result);
  }

  // ── Spec-version services (v2 missing-services spec, Apr 2026) ──
  if (services.rodentPlugging && !useCommercialManualQuote(services.rodentPlugging, 'pest_control')) {
    const result = calculatePluggingPrice(services.rodentPlugging);
    lineItems.push(result);
  }
  // Same rule: calculateFoamPrice bills ≥1 can even at 0 application points.
  const termiteFoamScoped = Number(services.termiteFoam?.applicationPoints) > 0;
  if (services.termiteFoam && !useCommercialManualQuote(services.termiteFoam, 'pest_control', { scopedOneTime: termiteFoamScoped })) {
    const result = calculateFoamPrice(services.termiteFoam);
    lineItems.push(result);
  }
  // calculateStingingPrice defaults nestCount to 1 and scales material +
  // labor by it — a commercial multi-nest job with no count would be
  // underquoted as one nest (codex #3594 r5 P1). Positive explicit count only.
  const stingingV2Scoped = Number(services.stingingV2?.nestCount) > 0;
  if (services.stingingV2 && !useCommercialManualQuote(services.stingingV2, 'pest_control', { scopedOneTime: stingingV2Scoped })) {
    const result = calculateStingingPrice(services.stingingV2);
    lineItems.push(result);
  }
  // services.exclusionV2 is NOT a scoped one-time (codex #3594 r2 P1):
  // calculateExclusionPrice is sqft-tiered (entry points inferred from sqft,
  // residential size-tier minimums, property.footprint fallback), so an
  // unmeasured commercial building would get a firm footprint-derived price.
  // Only the live per-point/per-LF services.exclusion{pricingVersion:'v2'}
  // shape (priceRodentExclusionV2, above) bypasses the manual quote.
  if (services.exclusionV2 && !useCommercialManualQuote(services.exclusionV2, 'pest_control')) {
    const result = calculateExclusionPrice({
      sqft: services.exclusionV2.sqft || property.footprint,
      stories: services.exclusionV2.stories || property.stories,
      roofType: services.exclusionV2.roofType || property.roofType,
      entryPointsFound: services.exclusionV2.entryPointsFound,
      includesScreening: services.exclusionV2.includesScreening,
      constructionType: services.exclusionV2.constructionType || property.constructionMaterial,
    });
    lineItems.push(result);
  }
  if (services.rodentGuaranteeCombo && !useCommercialManualQuote(services.rodentGuaranteeCombo, 'pest_control')) {
    const result = calculateRodentGuaranteeCombo({
      sqft: services.rodentGuaranteeCombo.sqft || property.footprint,
      stories: services.rodentGuaranteeCombo.stories || property.stories,
      roofType: services.rodentGuaranteeCombo.roofType || property.roofType,
      entryPointsFound: services.rodentGuaranteeCombo.entryPointsFound,
      includesScreening: services.rodentGuaranteeCombo.includesScreening,
      constructionType: services.rodentGuaranteeCombo.constructionType || property.constructionMaterial,
      baitStationTier: services.rodentGuaranteeCombo.baitStationTier,
      stationCount: services.rodentGuaranteeCombo.stationCount,
      guaranteeTerm: services.rodentGuaranteeCombo.guaranteeTerm || 12,
    });
    lineItems.push(result);
  }

  // Dead Rodent Removal (GATE_DEAD_ANIMAL_REMOVAL, NEW QUOTES
  // ONLY). One price per access tier (owner 2026-10-29): other rodent work on
  // this estimate does not change it; only `tier` and `sanitation` are read from the request;
  // staff discount on the estimate itself (manualDiscount). The gate is
  // enforced BEFORE the commercial hand-off so a commercial property cannot
  // swallow the input silently; a malformed envelope throws, never skips.
  // Commercial property: always a manual quote (no scopedOneTime opt-in, and the
  // key is not in COMMERCIAL_SCOPED_ONETIME_SERVICES).
  if (services.deadAnimalRemoval) {
    const deadAnimalInput = readDeadAnimalInput(services);
    if (!useCommercialManualQuote(services.deadAnimalRemoval, 'pest_control')) {
      const result = priceDeadAnimalRemoval(deadAnimalInput);
      (result.manualReviewReasons || []).forEach(addManualReviewReason);
      lineItems.push(...withSameDayFee(result, deadAnimalInput.sameDayDate));
    }
  }

  // Commercial re-marking for scoped one-time lines (GATE_COMMERCIAL_ONETIME_
  // SCOPED): lines priced by the { scopedOneTime: true } bypasses above carry
  // residential line identity — re-mark them with the commercial tax family and
  // the flat-commercial discount rules BEFORE the WaveGuard/discount passes so
  // discountable:false / excludeFromPctDiscount are in force when discounts
  // apply. Keyed by the allowlist (not by "was bypassed") so a pricer emitting
  // an unlisted service key is left untouched and visible in review, and
  // manual-quote lines (quoteRequired) are never re-marked.
  if (commercialScopedOneTimeArmed) {
    for (let i = 0; i < lineItems.length; i += 1) {
      const line = lineItems[i];
      if (line && line.quoteRequired !== true && COMMERCIAL_SCOPED_ONETIME_SERVICES.has(line.service)) {
        lineItems[i] = markCommercialOneTimeLine(line, property, { commercialSubtype });
      }
    }
  }

  // Prior services the customer already holds are not a host: that case
  // needs scheduling evidence and is not supported yet.
  assertAreaAddOnHostVisit(areaAddOns, lineItems);

  assertFinitePriceFields(lineItems);
  applyLinePriceOverrides(lineItems, operatorInput(operatorAdjustmentsAllowed, input.linePriceOverrides), addRoutingWarning, { legacyRaiseList: legacyLawnMinRaiseList(input), minPerVisit: lawnMinimumPerVisitAfterDiscountResolved }, operatorAdjustmentsAllowed);
  assertFinitePriceFields(lineItems);

  // ── 4. Determine WaveGuard tier ────────────────────────────
  // Combine this estimate's services with any prior qualifying services the
  // existing customer already holds, deduped by key so a re-quote of a service
  // they already have can't double-count toward the tier. determineWaveGuardTier
  // filters to qualifying services internally, so non-qualifying prior keys are
  // ignored in the count. When there are no prior services the original
  // activeServiceKeys is passed through unchanged, preserving legacy behavior.
  const tierServiceKeys = priorQualifyingServices.length
    ? [...new Set([...activeServiceKeys, ...priorQualifyingServices])]
    : activeServiceKeys;
  // Frozen-ON rodent posture with the live flag since turned OFF (codex
  // #3591 r43 P1): the key is in activeServiceKeys but the live filter would
  // drop it — assume it qualifying so the sent quote's tier holds.
  const rodentPostureReplay = input.rodentWaveguardPostureReplay && typeof input.rodentWaveguardPostureReplay === 'object'
    ? input.rodentWaveguardPostureReplay
    : null;
  const waveGuardTier = determineWaveGuardTier(tierServiceKeys,
    rodentPostureReplay && rodentPostureReplay.tierQualifier !== false && tierServiceKeys.includes('rodent_bait')
      ? { assumeQualifying: ['rodent_bait'] }
      : undefined);

  // ── 5. Apply discounts to each line item ───────────────────
  // paymentMethod is no longer a pricing input (ACH discount retired in an
  // earlier session) but is still echoed in the output payload below for
  // downstream card-processing-fee display.
  const paymentMethod = input.paymentMethod || 'card';

  // Report-only "looks low" entries from the automatic (WaveGuard) discount
  // pass — merged into marginWarnings alongside the manual-discount audit's
  // entries so the estimator's Pricing Review Notes surface them.
  const waveGuardMarginWarnings = [];

  for (const item of lineItems) {
    const serviceKey = resolveDiscountKey(item);
    const isOneTime = !item.annual; // One-time services have .price, not .annual

    if (item.discountHandledByPricingFunction) {
      const rate = Number(item.recurringCustomerDiscountRate || 0);
      const undiscounted = item.subtotalBeforeRecurringCustomerDiscount ?? item.price ?? item.total ?? 0;
      const actualOff = Number.isFinite(Number(item.recurringCustomerDiscountAmount))
        ? Number(item.recurringCustomerDiscountAmount)
        : Math.max(0, undiscounted - (item.price ?? item.total ?? 0));
      let effectiveRate = 0;
      if (rate > 0 && actualOff > 0) {
        effectiveRate = item.floorAppliedAfterDiscount
          ? Math.round((actualOff / undiscounted) * 10000) / 10000
          : rate;
      }
      item.discount = {
        serviceKey,
        waveGuardTier: waveGuardTier.tier,
        appliedDiscounts: effectiveRate > 0 ? [{
          type: 'recurring_customer_one_time_perk',
          amount: effectiveRate,
        }] : [],
        effectiveDiscount: effectiveRate,
        totalDiscount: effectiveRate,
      };
      if (item.price) {
        item.priceBeforeDiscount = item.subtotalBeforeRecurringCustomerDiscount ?? item.price;
        item.priceAfterDiscount = item.price;
      }
      if (item.total) {
        item.totalBeforeDiscount = item.subtotalBeforeRecurringCustomerDiscount ?? item.total;
        item.totalAfterDiscount = item.total;
      }
      continue;
    }

    // Flat-commercial guard (codex #3594 P1) + pinned legacy rodent replay
    // (codex #3591 r9 P0): getEffectiveDiscount resolves by service key +
    // customer status and cannot see per-line flags, so a commercial-marked
    // line whose KEY is discount-allowlisted (e.g. a scoped one-time
    // re-marked by the commercial post-pass) would still receive the 15%
    // recurring-customer perk, and a pinned $49/mo legacy rodent row would
    // replay at $529.20/yr under Silver+ now that rodent_bait's policy says
    // tier-discounted. Both carry discountable:false and skip the pass
    // entirely — the line keeps its amount. Guard on discountable:false ONLY
    // (plus the explicit pin marker): the weaker excludeFromPctDiscount flag
    // also rides on residential palm lines that still earn their FLAT
    // credits (Gold+ $10/palm) through getEffectiveDiscount — the flags
    // block the percentage, not the pass.
    // A new-model rodent row replayed under a frozen posture keeps its
    // frozen % treatment exactly like a pinned legacy row (codex #3591 r44
    // P1): the flags were re-stamped from the stored quote above, so the
    // interpreter — not the live service policy — decides.
    if (item.discountable === false
      || (item.legacyPinnedReplay === true && lineFlagsBlockPercentDiscount(item))
      || (item.service === 'rodent_bait' && input.rodentWaveguardPostureReplay && lineFlagsBlockPercentDiscount(item))) {
      item.discount = {
        serviceKey,
        waveGuardTier: waveGuardTier.tier,
        appliedDiscounts: [],
        effectiveDiscount: 0,
        totalDiscount: 0,
        discountable: false,
        lineFlagsBlocked: true,
      };
      if (item.annual) {
        item.annualBeforeDiscount = item.annual;
        item.annualAfterDiscount = item.annual;
        item.monthlyAfterDiscount = Number(item.monthly) > 0
          ? Math.round(Number(item.monthly) * 100) / 100
          : Math.round(item.annual / 12 * 100) / 100;
      } else if (item.price !== undefined && item.price !== null) {
        item.priceBeforeDiscount = item.price;
        item.priceAfterDiscount = item.price;
      } else if (item.total) {
        item.totalBeforeDiscount = item.total;
        item.totalAfterDiscount = item.total;
      }
      continue;
    }

    const discount = getEffectiveDiscount(serviceKey, waveGuardTier, {
      isRecurringCustomer,
      isOneTimeService: isOneTime,
      palmCount: item.palmCount,
      annualBeforeCredits: item.annualBeforeCredits ?? item.annual,
      // The $75 per-visit minimum holds after the per-palm credit (2026-11-26); an estimate priced before it replays without.
      palmAppsPerYear: item.service === 'palm_injection' && !legacyPricingRules(input)
        ? item.appsPerYear
        : undefined,
      palmMinPerVisit: item.service === 'palm_injection' ? item.minPerVisit : undefined,
      palmPricingV2: item.service === 'palm_injection' ? item.palmPricingV2 : undefined,
      legacyPalmCreditReplay: item.service === 'palm_injection' && item.palmPricingV2 === false ? true : undefined,
      // Frozen-ELIGIBLE rodent posture with the live map since flipped to
      // excluded (codex #3591 r44 P1): the sent quote's % holds.
      ...(item.service === 'rodent_bait'
        && input.rodentWaveguardPostureReplay
        && !lineFlagsBlockPercentDiscount(item)
        ? { ignorePercentExclusion: true }
        : {}),
      // Saved legacy termite_bait quote priced before the 2026-11-28 exclusion:
      // keeps its WaveGuard tier % on replay. Fresh quotes get 0%.
      ...termiteBaitPercentDiscountOption(item, input),
    });

    item.discount = discount;

    applyTermiteBaitPercentDiscountPolicy(item, input);

    if (item.service === 'lawn_care' && item.annual) {
      const md = operatorInput(operatorAdjustmentsAllowed, input.manualDiscount);
      const manualPct = md && md.type === 'PERCENT' && isManualRecurringDiscountEligible(item)
        ? Number(md.value) / 100
        : 0;
      applyLawnMinimumListRule(
        input,
        item,
        (1 - (discount.effectiveDiscount || 0)) * (1 - (Number.isFinite(manualPct) ? manualPct : 0)),
        lawnMinimumPerVisitAfterDiscountResolved,
      );
    }

    if (item.annual) {
      item.annualBeforeDiscount = item.annual;
      const discountedAnnual = applyDiscount(item.annual, discount);
      // AUTO (WaveGuard) discounts are capped at the margin floor for the
      // services that expose a cost basis: Tree & Shrub and Pest Control.
      if (item.service === 'tree_shrub' || item.service === 'pest_control') {
        const guarded = applyMarginGuard(item, discountedAnnual, discount.effectiveDiscount || 0, {
          pestProgramFloorArmed,
          pestProgramFloorPerVisit: pestProgramFloorPerVisitResolved,
        });
        item.preDiscountAnnual = item.annualBeforeDiscount;
        item.requestedDiscountPct = discount.effectiveDiscount || 0;
        item.actualDiscountPct = guarded.actualDiscountPct ?? (
          item.annualBeforeDiscount > 0
            ? Math.round((1 - guarded.finalAnnual / item.annualBeforeDiscount) * 1000) / 1000
            : 0
        );
        item.finalAnnual = guarded.finalAnnual;
        item.finalMonthly = Math.round(guarded.finalAnnual / 12 * 100) / 100;
        item.finalMargin = guarded.finalMargin;
        item.marginGuardApplied = guarded.marginGuardApplied;
        item.programFloorApplied = guarded.programFloorApplied === true;
        item.discountCapped = guarded.discountCapped;
        // Report-only flags (owner ruling 2026-07-17): "this looks low"
        // signals for the owner/estimator — nothing moves the price.
        item.belowMarginFloor = guarded.belowMarginFloor === true;
        item.belowProgramFloor = guarded.belowProgramFloor === true;
        if (guarded.minAnnualForMargin !== undefined) {
          item.minAnnualForMargin = guarded.minAnnualForMargin;
        }
        if (guarded.programFloorAnnual !== undefined) {
          item.programFloorAnnual = guarded.programFloorAnnual;
        }
        item.annualAfterDiscount = guarded.finalAnnual;
      } else if (item.service === 'lawn_care') {
        // Lawn's customer price is already built from BOTH the program
        // minimum and the 35% collected-margin floor. WaveGuard must not undo
        // either one. The old guard protected only the $50/mo program floor,
        // which let a line whose real cost floor was higher (for example
        // $630.82/yr) discount all the way to $600 and silently miss margin.
        // Never raise above the pre-discount line: a stale/legacy floor that
        // exceeds the authored price merely makes the line undiscountable.
        const minMonthly = lawnProgramMinimumMonthlyResolved;
        const programFloorAnnual = Number.isFinite(minMonthly) && minMonthly > 0
          ? Math.round(minMonthly * 12 * 100) / 100
          : 0;
        // Margin-floor leg armed only with the cost-floor machinery (owner
        // ruling 2026-07-17): the floor fields ride every quote for margin
        // REPORTING, so their presence alone must never cap a discount.
        const rawMarginFloorAnnual = lawnCostFloorArmed
          ? Number(item.minimumCollectedAnnualPrice ?? item.costFloorAnnual)
          : NaN;
        const marginFloorAnnual = Number.isFinite(rawMarginFloorAnnual) && rawMarginFloorAnnual > 0
          ? Math.round(rawMarginFloorAnnual * 100) / 100
          : 0;
        const perVisitMinFloorAnnual = lawnPerVisitMinFloorAnnual(item, lawnNetMinimumPerVisit);
        const floorAnnual = Math.min(
          Math.max(programFloorAnnual, marginFloorAnnual, perVisitMinFloorAnnual),
          item.annualBeforeDiscount,
        );
        if (floorAnnual > 0 && discountedAnnual < floorAnnual) {
          if (logger) {
            logger.info('[pricing-engine] lawn post-discount floor guard applied', {
              annualBeforeDiscount: item.annualBeforeDiscount,
              discountedAnnual,
              floorAnnual,
              programFloorAnnual,
              marginFloorAnnual,
            });
          }
          item.annualAfterDiscount = floorAnnual;
          item.discountCapped = true;
          item.programMinimumGuardApplied = programFloorAnnual > 0
            && floorAnnual <= programFloorAnnual;
          item.marginFloorGuardApplied = marginFloorAnnual > programFloorAnnual
            && floorAnnual <= marginFloorAnnual;
          item.postDiscountFloorAnnual = floorAnnual;
          stampLawnNetMinimumApplied(item, lawnNetMinimumPerVisit, floorAnnual, perVisitMinFloorAnnual);
          item.requestedDiscountPct = discount.effectiveDiscount || 0;
          item.actualDiscountPct = item.annualBeforeDiscount > 0
            ? Math.round((1 - floorAnnual / item.annualBeforeDiscount) * 1000) / 1000
            : 0;
        } else {
          item.annualAfterDiscount = discountedAnnual;
        }
        stampLawnWaveGuardMargin(item, discount, waveGuardMarginWarnings);
      } else {
        item.annualAfterDiscount = discountedAnnual;
        stampReportOnlyWaveGuardMargin(item, discount, waveGuardMarginWarnings);
      }
      // CEIL the monthly when the lawn floor binds: nearest-cent rounding of
      // floor/12 can rebuild an annual a cent BELOW the floor (630.85 →
      // 52.57/mo → 630.84/yr). The public ladder ceils this exact case
      // (clampLawnLadderEntry in estimate-public.js) — round() here would
      // have the operator confirm and store a monthly one cent under what
      // the customer is shown and accepts.
      item.monthlyAfterDiscount = item.postDiscountFloorAnnual !== undefined
        ? Math.ceil(item.annualAfterDiscount / 12 * 100) / 100
        : Math.round(item.annualAfterDiscount / 12 * 100) / 100;
      if (serviceKey === 'palm_injection') {
        item.annualBeforeCredits = item.annualBeforeCredits ?? item.annualBeforeDiscount;
        item.flatCreditAnnual = discount.flatCreditAnnual || 0;
        item.annualAfterCredits = item.annualAfterDiscount;
        item.monthlyAfterCredits = Math.round(item.annualAfterCredits / 12 * 100) / 100;
      }
    } else if (item.price) {
      item.priceBeforeDiscount = item.price;
      item.priceAfterDiscount = applyDiscount(item.price, discount);
    } else if (item.total) {
      item.totalBeforeDiscount = item.total;
      item.totalAfterDiscount = applyDiscount(item.total, discount);
    }
  }

  // ── 6. Calculate totals ────────────────────────────────────
  const serviceSpecificDiscounts = applyServiceSpecificCredits(lineItems, allowedServiceSpecificCredits(operatorAdjustmentsAllowed, input));
  // ── Rodent package discount ─────────────────────────────────
  // Apply a package discount when 2+ rodent service categories are present.
  // Replaces the old "auto-fire $199 guarantee on any trap+exclusion" behavior.
  // The package line carries the savings; the component lines keep their own
  // net prices. It runs here, after the percentage pass, staff overrides and
  // staff credits, so it is priced on what each component actually costs.
  applyRodentPackage(lineItems, { commercial: propertyIsCommercial, exclusionPricingV2: require('./exclusion-pricing-v2').resolveExclusionPricingV2(input) });
  const recurringItems = lineItems.filter(i => i.annual);
  const pricedNonRecurringItems = lineItems.filter(i => !i.annual && !isUnpricedQuoteOnlyLine(i));
  const oneTimeItems = pricedNonRecurringItems.filter(i => i.price && !i.total);
  const specialtyItems = pricedNonRecurringItems.filter(i => i.total);

  let recurringAnnualBefore = recurringItems.reduce((sum, i) => sum + (i.annualBeforeDiscount || 0), 0);
  let recurringAnnualAfterWG = recurringItems.reduce((sum, i) => sum + (i.annualAfterDiscount || i.annual || 0), 0);

  // Manual / custom estimate discount. Applies after WaveGuard to discountable
  // recurring annual services AND to one-time + specialty work (owner directive
  // 2026-06: a manual discount reduces the whole estimate, not just recurring).
  // It still skips palm flat-credit, termite/rodent recurring add-ons, and
  // quote-required / free-service-credit lines.
  let manualDiscountAmount = 0;          // recurring slice (margin logic + recurringAnnualAfter use this)
  let manualDiscountOneTimeAmount = 0;   // one-time slice
  let manualDiscountSpecialtyAmount = 0; // specialty slice
  let manualDiscountLawnCapReason = null; // recurring slice capped at lawn program/margin floor
  let manualDiscountLawnFloorPinned = false; // recurring slice left lawn sitting exactly on its floor
  let manualDiscountFloorBreach = null;  // operator-acknowledged bypass of the lawn floor caps
  let manualDiscountInfo = null;
  const manualEligibleItems = recurringItems.filter(isManualRecurringDiscountEligible);
  const manualExcludedItems = recurringItems.filter(i => !isManualRecurringDiscountEligible(i));
  let manualDiscountableRecurringAnnual = manualEligibleItems
    .reduce((sum, i) => sum + (i.annualAfterDiscount || i.annual || 0), 0);
  const manualOneTimeEligibleItems = oneTimeItems.filter(isManualOneTimeDiscountEligible);
  const manualSpecialtyEligibleItems = specialtyItems.filter(isManualOneTimeDiscountEligible);
  const manualOneTimeEligibleGross = manualOneTimeEligibleItems
    .reduce((sum, i) => sum + manualOneTimeLinePrice(i), 0);
  // The negative rodent package line is not itself discountable, but it
  // lowers what the customer owes, so a manual discount applies to the
  // package net of its savings (not to the full component total).
  const rodentPackageSavingsOneTime = oneTimeItems
    .filter((i) => i.service === 'rodent_bundle_discount')
    .reduce((sum, i) => sum + manualOneTimeLinePrice(i), 0);
  const manualDiscountableOneTime = manualOneTimeEligibleGross > 0
    ? Math.max(0, roundMoney(manualOneTimeEligibleGross + rodentPackageSavingsOneTime))
    : 0;
  const manualDiscountableSpecialty = manualSpecialtyEligibleItems
    .reduce((sum, i) => sum + manualOneTimeLinePrice(i), 0);
  let manualDiscountableTotal = roundMoney(
    manualDiscountableRecurringAnnual + manualDiscountableOneTime + manualDiscountableSpecialty,
  );
  const md = operatorInput(operatorAdjustmentsAllowed, input.manualDiscount);
  // A typed DOLLAR discount keeps the lawn at its minimum after discounts too
  // (owner 2026-11-06); the percent case was handled in the discount pass.
  // The lawn's list is raised here, before the dollar amount is spread, so
  // every base below already carries the raised lawn price.
  if (md && md.type !== 'PERCENT' && Number(md.value) > 0) {
    for (const lawnItem of manualEligibleItems.filter((i) => i.service === 'lawn_care')) {
      const listBefore = Number(lawnItem.annualBeforeDiscount) || 0;
      const lawnPaid = Number(lawnItem.annualAfterDiscount || lawnItem.annual || 0);
      const delta = raiseLawnListForFixedDiscountLegacyOnly(
        input, lawnItem, roundMoney(Number(md.value)), roundMoney(manualDiscountableTotal - lawnPaid), lawnMinimumPerVisitAfterDiscountResolved,
      );
      if (!(delta > 0)) continue;
      recurringAnnualBefore = roundMoney(recurringAnnualBefore + (lawnItem.annualBeforeDiscount - listBefore));
      recurringAnnualAfterWG = roundMoney(recurringAnnualAfterWG + delta);
      manualDiscountableRecurringAnnual = roundMoney(manualDiscountableRecurringAnnual + delta);
      manualDiscountableTotal = roundMoney(manualDiscountableTotal + delta);
      stampLawnWaveGuardMargin(lawnItem, lawnItem.discount || {}, waveGuardMarginWarnings);
    }
  }
  if (md && Number(md.value) > 0) {
    const v = Number(md.value);
    const manualWarnings = manualDiscountEligibilityWarnings(md, input);
    let requestedAmount;
    if (md.type === 'PERCENT') {
      if (v > 100) throw new Error('Manual percentage discount cannot exceed 100');
      manualDiscountAmount = roundMoney(manualDiscountableRecurringAnnual * (v / 100));
      manualDiscountOneTimeAmount = roundMoney(manualDiscountableOneTime * (v / 100));
      manualDiscountSpecialtyAmount = roundMoney(manualDiscountableSpecialty * (v / 100));
      requestedAmount = roundMoney(manualDiscountableTotal * (v / 100));
    } else {
      // FIXED: one dollar amount spread across the discountable estimate, capped
      // at the discountable total and allocated proportionally so each bucket
      // absorbs its fair share. Specialty takes the rounding remainder.
      requestedAmount = roundMoney(v);
      const applied = Math.min(requestedAmount, manualDiscountableTotal);
      if (manualDiscountableTotal > 0) {
        manualDiscountAmount = roundMoney(applied * (manualDiscountableRecurringAnnual / manualDiscountableTotal));
        manualDiscountOneTimeAmount = roundMoney(applied * (manualDiscountableOneTime / manualDiscountableTotal));
        manualDiscountSpecialtyAmount = roundMoney(applied - manualDiscountAmount - manualDiscountOneTimeAmount);
      }
    }
    // Lawn program and collected-margin floors are HARD post-discount
    // minimums. Enforce them here, before summary totals are persisted or
    // emailed; the public ladder re-clamps only as defense in depth. The
    // recurring slice may spend all non-lawn room plus lawn's above-floor
    // headroom, but never either protected floor. min(line, floor) protects
    // legacy below-floor lines in full without raising them.
    const manualLawnItems = manualEligibleItems.filter((i) => i.service === 'lawn_care');
    if (manualLawnItems.length) {
      let lawnMarginFloorBinding = false;
      const lawnFloorProtectedAnnual = roundMoney(manualLawnItems
        .reduce((sum, i) => {
          const line = lawnLineProtectedAnnual(i, { marginFloorArmed: lawnCostFloorArmed, programMinimumMonthly: lawnProgramMinimumMonthlyResolved, minimumPerVisitAfterDiscount: lawnNetMinimumPerVisit });
          if (line.marginFloorBinding) lawnMarginFloorBinding = true;
          return sum + line.protectedAnnual;
        }, 0));
      const recurringManualHeadroom = Math.max(0, roundMoney(manualDiscountableRecurringAnnual - lawnFloorProtectedAnnual));
      // Consuming ALL recurring headroom leaves lawn sitting exactly on its
      // protected floor — the summary monthly must then CEIL (same rule as
      // the WaveGuard floor guard above), or a floor like $630.85 rounds to
      // a monthly that rebuilds the annual a cent short.
      // Operator-acknowledged floor breach (owner decision 2026-07-23): the
      // caps below are skipped and the sub-floor result is recorded instead.
      // The acknowledgement is only ever set server-side from an operator's
      // explicit confirmation — the engine records what was authorized so the
      // public ladder / converter disarm their re-clamps for THIS estimate
      // (see pricingMetadata.manualDiscountFloorBreach stamp) and the margin
      // audit below reports the true breached per-line numbers.
      if (md.floorBreachAcknowledged === true) {
        // A discount that exactly consumes the headroom leaves lawn sitting
        // ON its floor without breaching — keep the pinned-CEIL contract so
        // the summary monthly can never rebuild an annual a cent below the
        // floor without a BELOW-FLOOR disclosure (codex P2 on #2947). A real
        // breach (>) deliberately skips the pin: monthly derives from the
        // authorized sub-floor annual with normal rounding.
        if (manualDiscountAmount === recurringManualHeadroom) manualDiscountLawnFloorPinned = true;
        if (manualDiscountAmount > recurringManualHeadroom) {
          manualDiscountFloorBreach = {
            acknowledged: true,
            bypassedCapReason: lawnMarginFloorBinding ? 'lawn_margin_floor' : 'lawn_program_minimum',
            breachedRecurringAnnual: roundMoney(manualDiscountAmount - recurringManualHeadroom),
            lawnFloorProtectedAnnual,
            lawnProgramMinimumMonthly: lawnProgramMinimumMonthlyResolved,
            lawnMarginFloorArmed: lawnCostFloorArmed,
          };
        }
      } else {
        if (manualDiscountAmount >= recurringManualHeadroom) manualDiscountLawnFloorPinned = true;
        if (manualDiscountAmount > recurringManualHeadroom) {
          const blockedRecurring = roundMoney(manualDiscountAmount - recurringManualHeadroom);
          manualDiscountAmount = recurringManualHeadroom;
          // FIXED discounts are one admin-entered dollar amount for the whole
          // estimate — dollars the lawn floor blocks from the recurring slice
          // move to the one-time/specialty buckets while they have room, so
          // the customer still receives the intended total wherever possible.
          // (PERCENT stays per-bucket by definition.) Only dollars that no
          // bucket can absorb count as capped.
          let stillBlocked = blockedRecurring;
          if (md.type !== 'PERCENT' && stillBlocked > 0) {
            const oneTimeRoom = Math.max(0, roundMoney(manualDiscountableOneTime - manualDiscountOneTimeAmount));
            const toOneTime = Math.min(stillBlocked, oneTimeRoom);
            manualDiscountOneTimeAmount = roundMoney(manualDiscountOneTimeAmount + toOneTime);
            stillBlocked = roundMoney(stillBlocked - toOneTime);
            if (stillBlocked > 0) {
              const specialtyRoom = Math.max(0, roundMoney(manualDiscountableSpecialty - manualDiscountSpecialtyAmount));
              const toSpecialty = Math.min(stillBlocked, specialtyRoom);
              manualDiscountSpecialtyAmount = roundMoney(manualDiscountSpecialtyAmount + toSpecialty);
              stillBlocked = roundMoney(stillBlocked - toSpecialty);
            }
          }
          if (stillBlocked > 0) {
            manualDiscountLawnCapReason = lawnMarginFloorBinding
              ? 'lawn_margin_floor'
              : 'lawn_program_minimum';
          }
        }
      }
    }
    const appliedTotal = roundMoney(
      manualDiscountAmount + manualDiscountOneTimeAmount + manualDiscountSpecialtyAmount,
    );
    const nonRecurringAmount = roundMoney(manualDiscountOneTimeAmount + manualDiscountSpecialtyAmount);
    manualDiscountInfo = {
      source: md.source || 'legacy_custom',
      presetId: md.presetId || null,
      presetKey: md.presetKey || null,
      catalogName: md.catalogName || null,
      catalogCategory: md.catalogCategory || null,
      type: md.type === 'PERCENT' ? 'PERCENT' : 'FIXED',
      value: v,
      requestedAmount,
      amount: appliedTotal,
      recurringAmount: manualDiscountAmount,
      oneTimeAmount: nonRecurringAmount,
      label: md.label || (md.type === 'PERCENT' ? `Discount (${v}%)` : `Discount -$${v.toFixed(2)}`),
      internalReason: md.internalReason || null,
      eligibility: md.eligibility || null,
      eligibilityConfirmed: md.eligibilityConfirmed === true,
      eligibilityOverrideReason: md.eligibilityOverrideReason || null,
      stack: md.stack || null,
      discountableBase: manualDiscountableTotal,
      recurringDiscountableBase: manualDiscountableRecurringAnnual,
      oneTimeDiscountableBase: roundMoney(manualDiscountableOneTime + manualDiscountableSpecialty),
      capped: requestedAmount > appliedTotal || !!manualDiscountLawnCapReason,
      capReason: manualDiscountLawnCapReason
        || (requestedAmount > appliedTotal ? 'discountable_base' : null),
      floorBreach: manualDiscountFloorBreach,
      scope: nonRecurringAmount > 0 ? 'recurring_and_one_time_after_waveguard' : 'recurring_annual_after_waveguard',
      stackingOrder: 'after_waveguard',
      eligibleServices: [
        ...manualEligibleItems.map(i => resolveDiscountKey(i)),
        ...manualOneTimeEligibleItems.map(i => resolveDiscountKey(i)),
        ...manualSpecialtyEligibleItems.map(i => resolveDiscountKey(i)),
      ],
      excludedServices: manualExcludedItems.map(i => resolveDiscountKey(i)),
      warnings: manualWarnings,
    };
  }
  // Stamp the acknowledged breach so the per-estimate floor resolvers
  // (estimate-converter / estimate-public) disarm their view/accept re-clamps
  // for this estimate only — without it the public ladder would silently
  // clamp the authorized sub-floor price back UP at render time.
  if (manualDiscountFloorBreach) pricingMetadata.manualDiscountFloorBreach = manualDiscountFloorBreach;

  // Warn-only margin check on the manual discount stack for services other
  // than lawn. Lawn's collected-margin floor is enforced above so stored/email
  // totals agree with the public ladder; other owner-entered loss-leader or
  // goodwill discounts remain allowed with a hard warning + per-line audit.
  // The pooled recurring slice is attributed NON-LAWN-FIRST, mirroring the
  // hard guard above: the public ladder re-clamps lawn at its floor at
  // view/accept time, so the dollars really come out of the non-lawn lines
  // first and lawn only absorbs the spill-over its above-floor headroom can
  // cover. A flat proportional split would attribute discount to a
  // floor-protected lawn line and publish below-floor manualFinalAnnual/
  // manualFinalMargin audit fields for a quote whose lawn price never moved.
  const manualMarginWarnings = [];
  if (manualDiscountAmount > 0 && manualDiscountableRecurringAnnual > 0) {
    const manualCutByItem = new Map();
    const nonLawnEligible = manualEligibleItems.filter((i) => i.service !== 'lawn_care');
    const nonLawnAnnual = nonLawnEligible
      .reduce((sum, i) => sum + (i.annualAfterDiscount || i.annual || 0), 0);
    const nonLawnCut = Math.min(manualDiscountAmount, nonLawnAnnual);
    if (nonLawnAnnual > 0) {
      for (const item of nonLawnEligible) {
        const lineAnnual = item.annualAfterDiscount || item.annual || 0;
        manualCutByItem.set(item, nonLawnCut * (lineAnnual / nonLawnAnnual));
      }
    }
    const lawnSpill = Math.max(0, manualDiscountAmount - nonLawnCut);
    if (lawnSpill > 0) {
      const lawnEligible = manualEligibleItems.filter((i) => i.service === 'lawn_care');
      if (manualDiscountFloorBreach) {
        // Acknowledged breach: the floor no longer bounds attribution, so
        // lawn absorbs its full spill proportionally to line size — the
        // manualFinalAnnual/manualFinalMargin audit fields and the margin
        // warnings below must report the real sub-floor numbers the
        // operator authorized, not a floor-capped fiction.
        const lawnAnnuals = lawnEligible.map((i) => i.annualAfterDiscount || i.annual || 0);
        const totalLawnAnnual = lawnAnnuals.reduce((sum, a) => sum + a, 0);
        if (totalLawnAnnual > 0) {
          lawnEligible.forEach((item, idx) => {
            manualCutByItem.set(item, lawnSpill * (lawnAnnuals[idx] / totalLawnAnnual));
          });
        }
      } else {
        const lawnHeadrooms = lawnEligible.map((i) => {
          const { lineAnnual, protectedAnnual } = lawnLineProtectedAnnual(i, { marginFloorArmed: lawnCostFloorArmed, programMinimumMonthly: lawnProgramMinimumMonthlyResolved, minimumPerVisitAfterDiscount: lawnNetMinimumPerVisit });
          return Math.max(0, lineAnnual - protectedAnnual);
        });
        const totalLawnHeadroom = lawnHeadrooms.reduce((sum, h) => sum + h, 0);
        if (totalLawnHeadroom > 0) {
          // The hard guard already capped the slice at non-lawn + lawn
          // headroom; min() is defense in depth so no lawn line is ever
          // attributed a cut below its floor.
          const lawnCut = Math.min(lawnSpill, totalLawnHeadroom);
          lawnEligible.forEach((item, idx) => {
            manualCutByItem.set(item, lawnCut * (lawnHeadrooms[idx] / totalLawnHeadroom));
          });
        }
      }
    }
    for (const item of manualEligibleItems) {
      const lineAnnualAfterWG = item.annualAfterDiscount || item.annual || 0;
      if (lineAnnualAfterWG <= 0) continue;
      const lineManualCut = manualCutByItem.get(item) || 0;
      const lineFinalAnnual = Math.round((lineAnnualAfterWG - lineManualCut) * 100) / 100;
      item.manualFinalAnnual = lineFinalAnnual;
      const guard = guardedLineCost(item);
      if (!guard || guard.cost < 0) continue;
      const { cost: allInCost, floor: marginFloor } = guard;
      const lineMargin = lineFinalAnnual > 0 ? (lineFinalAnnual - allInCost) / lineFinalAnnual : -1;
      item.manualFinalMargin = Math.round(lineMargin * 1000) / 1000;
      // Lawn floor prices are cent-rounded off the margin target, so a
      // re-armed cap can leave the line within ~1e-5 of 35% — the same
      // tolerance the floor pins use (0.35 - 0.0001). An at-floor cap must
      // not read as a breach; a real breach clears this epsilon easily.
      const marginEpsilon = item.service === 'lawn_care' ? 1e-4 : 0;
      if (lineMargin < marginFloor - marginEpsilon) {
        item.manualMarginWarning = true;
        manualMarginWarnings.push({
          service: item.service,
          type: 'manual_discount_below_margin_floor',
          margin: Math.round(lineMargin * 1000) / 1000,
          marginFloor,
          finalAnnual: lineFinalAnnual,
          annualCost: Math.round(allInCost * 100) / 100,
          manualDiscountShare: Math.round(lineManualCut * 100) / 100,
          message: `${item.service} manual discount drops margin to ${(lineMargin * 100).toFixed(1)}% (below ${(marginFloor * 100).toFixed(0)}% floor)`,
        });
      }
      // Pest program floor: manual owner discounts stay warn-only (deliberate
      // loss-leader pricing is an owner override), but surface a distinct
      // warning when the pest share of the pool cuts below the post-discount
      // program-floor reference. The comparison reports UNCONDITIONALLY —
      // signals are independent of the enforcement kill switch (codex P2 on
      // #2827); only the WaveGuard lift in applyMarginGuard re-arms with it.
      if (item.service === 'pest_control') {
        const floorAnnual = pestProgramFloorAnnual(item.freqMult, item.visitsPerYear, pestProgramFloorPerVisitResolved);
        if (floorAnnual !== null && lineFinalAnnual < floorAnnual) {
          item.manualPestFloorWarning = true;
          manualMarginWarnings.push({
            service: item.service,
            type: 'manual_discount_below_pest_program_floor',
            programFloorAnnual: floorAnnual,
            finalAnnual: lineFinalAnnual,
            manualDiscountShare: Math.round(lineManualCut * 100) / 100,
            message: `pest_control manual discount drops annual to $${lineFinalAnnual.toFixed(2)} (below the $${floorAnnual.toFixed(2)} program floor)`,
          });
        }
      }
    }
  }

  // Per-line audit stamps for the one-time/specialty slices — mirror of the
  // recurring attribution above. The summary subtracts these slices but the
  // line items keep their gross priceAfterDiscount/total, so a margin grader
  // reading lines alone would report a discounted cleanout/bed-bug quote at
  // its anchor margin. Proportional to each line's discountable price (no
  // floor system exists for one-time work; stamps are report-only).
  const stampOneTimeManualFinal = (items, poolBase, sliceAmount) => {
    if (!(sliceAmount > 0) || !(poolBase > 0)) return;
    for (const item of items) {
      const gross = manualOneTimeLinePrice(item);
      if (gross <= 0) continue;
      const lineFinal = Math.round((gross - sliceAmount * (gross / poolBase)) * 100) / 100;
      item.manualFinalOneTime = lineFinal;
      const cost = Number(item.costs?.oneTimeCost ?? item.costs?.total ?? item.oneTimeCost ?? item.estimatedCost);
      if (Number.isFinite(cost) && cost >= 0) {
        item.manualFinalMargin = lineFinal > 0
          ? Math.round(((lineFinal - cost) / lineFinal) * 1000) / 1000
          : -1;
      }
    }
  };
  // Stamp against the gross eligible lines: the package line carries its own savings.
  stampOneTimeManualFinal(manualOneTimeEligibleItems, manualOneTimeEligibleGross, manualDiscountOneTimeAmount);
  stampOneTimeManualFinal(manualSpecialtyEligibleItems, manualDiscountableSpecialty, manualDiscountSpecialtyAmount);

  const recurringAnnualAfter = Math.round((recurringAnnualAfterWG - manualDiscountAmount) * 100) / 100;
  // Summary monthly mirrors the per-line rule: CEIL whenever a lawn floor is
  // pinned (WaveGuard-capped line, or the manual slice consumed all recurring
  // headroom), so the stored/confirmed monthly never rebuilds an annual a
  // cent under the protected floor the public ladder collects.
  const lawnFloorPinned = manualDiscountLawnFloorPinned
    || recurringItems.some((i) => i.postDiscountFloorAnnual !== undefined);
  const recurringMonthlyAfter = lawnFloorPinned
    ? Math.ceil(recurringAnnualAfter / 12 * 100) / 100
    : Math.round(recurringAnnualAfter / 12 * 100) / 100;

  const oneTimeTotalGross = oneTimeItems.reduce((sum, i) => sum + (i.priceAfterDiscount ?? i.price ?? 0), 0);
  const specialtyTotalGross = specialtyItems.reduce((sum, i) => sum + (i.totalAfterDiscount ?? i.total ?? 0), 0);
  const oneTimeTotal = Math.max(0, roundMoney(oneTimeTotalGross - manualDiscountOneTimeAmount));
  const specialtyTotal = Math.max(0, roundMoney(specialtyTotalGross - manualDiscountSpecialtyAmount));
  // The $99 bait-station setup is INTRINSIC to a rodent bait plan, not
  // one-time work: it stays inside oneTimeTotal (converter/invoice/display
  // all read it there), but the self-serve mixed-billing gate
  // (booking-pay-at-visit.engineSummaryHasMixedBilling) subtracts this
  // share so a standalone rodent quote keeps its self-book funnel — the
  // plan and its setup fee ride staff conversion, exactly like the
  // WaveGuard setup fee on a solo mosquito self-book (codex #3591 r8).
  const rodentBaitSetupTotal = roundMoney(oneTimeItems
    .filter((i) => i.service === 'rodent_bait_setup')
    .reduce((sum, i) => sum + (i.priceAfterDiscount ?? i.price ?? 0), 0));

  // Installation costs (termite)
  const installationTotal = recurringItems
    .filter(i => i.installation)
    .reduce((sum, i) => sum + i.installation.price, 0);

  const year1Total = recurringAnnualAfter + oneTimeTotal + specialtyTotal + installationTotal;
  const year2Total = recurringAnnualAfter; // + trenching renewal if applicable
  const trenchingRenewal = lineItems.find(i => (
    i.service === 'trenching' &&
    !i.quoteRequired &&
    !i.requiresMeasurement &&
    Number.isFinite(i.renewal)
  ))?.renewal || 0;
  const year2WithRenewal = year2Total + trenchingRenewal;

  assertFinitePriceFields(lineItems);

  // A commercial suite sized off the business-type default (no DBPR
  // license, no operator measurement — server/services/commercial-suite-size/)
  // is a GUESS: every commercial line item derived from it is equally a
  // guess, not just commercial_pest. ONE pass at the chokepoint every
  // commercial pricer's output already passes through (post-discount, so a
  // later mutation can't quietly restore MEDIUM), rather than threading
  // footprintSizeEstimated into each pricer's own options (primary review
  // of PR #4840 r5 P1 — round r4's per-pricer fix left commercial
  // termite-bait/rodent-bait/etc. ungraded, so commercialLowConfidenceRange
  // let an exact-looking price through for them). Manual-quote lines are
  // untouched — they already carry their own review posture.
  if (input.footprintSizeEstimated === true) {
    lineItems.forEach((item) => {
      if (typeof item?.service === 'string' && item.service.startsWith('commercial_') && item.quoteRequired !== true) {
        item.pricingConfidence = 'LOW';
      }
    });
  }

  // ── 6b. Hoist per-line review reasons to the estimate level ─
  // Historically only dethatching hoisted its reasons, so missing-footprint,
  // proxy-mosquito, and fallback-bed reviews stayed buried on the line item
  // and never reached pricingMetadata (admin routing-notes box, win/loss
  // slicing). Surfacing metadata only — accept gating is unchanged.
  lineItems.forEach((item) => {
    (item.manualReviewReasons || []).forEach(addManualReviewReason);
    // The reason TOKENS hoisted above render as humanized labels ("Bed area
    // cap reached"). Each pricer also writes a prose sentence for this exact
    // reader — "Tree & Shrub bed area hit the estimator cap; manual review
    // recommended." — and those stayed on the line item, so the operator saw
    // the label without the explanation or the number behind it. Same
    // metadata-only surfacing, same box.
    (item.warnings || []).forEach(addRoutingWarning);
  });

  // ── 7. Validate margins ────────────────────────────────────
  const marginWarnings = [
    ...validateEstimateDiscounts(lineItems, waveGuardTier),
    ...waveGuardMarginWarnings,
    ...manualMarginWarnings,
  ];
  const notes = [];
  const lawnCustomQuoteLine = lineItems.find(i => i.customQuoteFlag);
  if (lawnCustomQuoteLine) {
    notes.push({
      type: 'LAWN_CUSTOM_QUOTE',
      text: 'Turf area exceeds 20,000 sq ft. Pricing was extrapolated and requires field verification/custom quote.',
      priority: 'HIGH',
    });
  }
  // Plugging is not here: it prices only from its own entered area.
  const turfPricedServicesSelected = !!(
    services.lawn ||
    services.oneTimeLawn ||
    services.lawnPestControl ||
    services.topDressing ||
    services.dethatching
  );

  // The lines the 2026-11-26 price rules touch carry their own stamp too (see legacyPricingRules above): a save path
  // that keeps the lines but drops pricingMetadata (the public wizard, the browser fallback) still replays them under
  // the rules that priced them.
  for (const line of lineItems) {
    if (line && TWO_STORY_ROOF_SERVICES.has(line.service)) Object.assign(line, { legacyTwoStoryRoof: legacyTwoStoryRoof(input, line.service), legacySealSpotPrice: require('./seal-spot-price').legacySealSpotPrice(input) });
    stampRodentAudit1202OnLine(line, input); require('./exclusion-pricing-v2').stampExclusionPricingV2OnLine(line, input);
    if (line && WDO_FLAT_SERVICES.has(line.service)) line.legacyWdoFlat = legacyWdoFlat(input, line.service);
    if (line && SPECIALTY_1126_SERVICES.has(line.service)) line.legacySpecialty1126 = legacySpecialty1126(input, line.service);
    if (line && ONE_TIME_PEST_RULE_SERVICES.has(line.service)) line.legacyOneTimePestBuffer = legacyOneTimePestBuffer(input, line.service);
    if (line && PEST_ABOVE_TABLE_SERVICES.has(line.service)) line.legacyPestAboveTable = legacyPestAboveTable(input);
    if (line && WHOLE_HOME_SIZING_SERVICES.has(line.service)) line.legacyWholeHomeSizing = legacyWholeHomeSizing(input);
    if (line && LAWN_ONE_LANE_SERVICES.has(line.service)) line.legacyLawnOneLane = legacyLawnOneLane(input);
    stampLawnMinRaiseOnLine(line, input);
    stampTermiteBaitRuleOnLine(line, input);
    stampMosquitoRulesOnLine(line, input);
    if (line && PRICE_RULE_FIX_SERVICES.has(line.service)) line.legacyPricingRules = legacyPricingRules(input, line.service === 'commercial_pest' ? 'pest_control' : null);
  }

  const { stampLineItemDurations, attachDurationLaborReports } = require('./service-duration'); require('./exclusion-pricing-v2').stampSameDayCreditOnEstimate(pricingMetadata, lineItems, rodentExclusionV2Summary);
  stampLineItemDurations(lineItems, property);
  attachDurationLaborReports(lineItems, {
    laborRate: GLOBAL.LABOR_RATE,
    driveMinutes: GLOBAL.REPORTING_DRIVE_MINUTES,
  });

  // ── 8. Build estimate output ───────────────────────────────
  return {
    // Property
    property,

    // WaveGuard
    waveGuard: {
      ...waveGuardTier,
      activeServices: activeServiceKeys,
    },

    // Line items
    lineItems,

    // Summary
    summary: {
      recurringAnnualBeforeDiscount: recurringAnnualBefore,
      recurringAnnualAfterDiscount: recurringAnnualAfter,
      recurringMonthlyAfterDiscount: recurringMonthlyAfter,
      // waveGuardSavings tracks tier-discount only (matches v2 wg.savings).
      // Manual discount surfaced separately via summary.manualDiscount.
      waveGuardSavings: recurringAnnualBefore - recurringAnnualAfterWG,
      manualDiscount: manualDiscountInfo,
      serviceSpecificDiscounts,
      oneTimeTotal,
      rodentBaitSetupTotal,
      specialtyTotal,
      installationTotal,
      year1Total: roundMoney(year1Total),
      year2Annual: roundMoney(year2WithRenewal),
      year2Monthly: Math.round(year2WithRenewal / 12 * 100) / 100,
    },

    // Payment — a credit card surcharge (up to 2.9%) is added at checkout for credit cards.
    // Debit/prepaid/ACH pay the quoted price with no surcharge.
    paymentMethod,
    cardProcessingFeeRate: 0.029,
    cardProcessingFeeEstimate: Math.round(year1Total * 0.029),
    achSavings: 0,

    // Warnings
    marginWarnings,
    pricingMetadata,
    routingMetadata: pricingMetadata,
    fieldVerify: turfPricedServicesSelected ? Array.from(new Set(property.turfFlags || [])) : [],

    // Property-driven modifiers & structural notes (v2 port)
    modifiers,
    structuralNotes,

    // Metadata
    generatedAt: new Date().toISOString(),
    pricingVersion: 'v4.2',
    notes,
  };
}

// ── Resolve discount key from service result ──────────────────
function resolveDiscountKey(item) {
  if (item.service === 'lawn_care') {
    const tier = item.tier || 'enhanced';
    if (tier === 'enhanced' || tier === 'premium') return `lawn_care_${tier}`;
    return 'lawn_care';
  }
  return item.service;
}

// ── Quick Quote (simplified for common scenarios) ─────────────
function quickQuote(input) {
  const estimate = generateEstimate(input);
  return {
    monthly: estimate.summary.recurringMonthlyAfterDiscount,
    annual: estimate.summary.recurringAnnualAfterDiscount,
    year1: estimate.summary.year1Total,
    tier: estimate.waveGuard.tier,
    savings: estimate.summary.waveGuardSavings,
    services: estimate.lineItems.map(i => ({
      name: i.service,
      monthly: i.monthlyAfterDiscount ?? null,
      price: i.totalAfterDiscount ?? i.total ?? i.priceAfterDiscount ?? i.price ?? null,
    })),
  };
}

const {
  ENGINE_PRICE_ADJUSTMENT_KEYS,
  assertNoOperatorPriceAdjustments,
} = require('./operator-price-adjustments');

module.exports = {
  generateEstimate,
  quickQuote,
  ENGINE_PRICE_ADJUSTMENT_KEYS,
  assertNoOperatorPriceAdjustments,
  _test: { serviceCreditTargetsLine },
};
