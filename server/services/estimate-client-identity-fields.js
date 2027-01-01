'use strict';

// Engine input keys that are SERVER-DERIVED only — recurring-customer
// identity (priorQualifyingServices, recurringCustomer…), transient catalog
// pricing, and the
// stored-estimate replay stamps (treeShrubPricingKnobs, termitePricingKnobs,
// rodent/palm/commercial replay signals). The authoritative replay paths
// inject them from the SAVED estimate row; a posted or model-supplied copy
// is never trusted. ONE list, one sanitizer: the persistence save path, the
// admin pricing sandbox and the Intelligence Bar estimate tools all read it
// from here, so a new posted-input door reuses this rather than growing its
// own denylist (pre-push audit #4424 P1).
const CLIENT_IDENTITY_FIELDS = Object.freeze([
  'priorQualifyingServices',
  'setupWaiverPriorQualifyingServices',
  'recurringCustomer',
  'isRecurringCustomer',
  'noInCartRecurringPerk',
  'treeShrubPricingKnobs',
  'termitePricingKnobs',
  // Staff-entered termite terms (no setup, their yearly price): the saved row is the only source.
  'operatorTermiteTerms',
  'mistingPricingKnobs',
  'preSlabTermiticidePricingKnobs',
  'preSlabLargeRulesReplay',
  'trenchingTermiticidePricingKnobs',
  'trenchingRenewalReplay',
  'boraCarePricingKnobs',
  'foamPricingKnobs',
  'foamRecurringPricingKnobs',
  'areaAddOnPricingKnobs',
  'bedWeedPlanKnobs',
  // Flea interior size basis a stored estimate replays under (estimate-flea-size-replay): a posted copy would pick the retired
  // ground-floor price.
  'fleaSizeBasisReplay',
  // The price and visits a saved German roach cleanout was sold with (estimate-german-roach-replay).
  'germanRoachReplay',
  // The price a saved stand-alone cockroach treatment was sold at (same module).
  'cockroachReplay',
  // Route-set flea inputs of the public website quote (the server lookup's measured home beside the substituted 2,000 default).
  'fleaMeasuredHomeSqFt',
  'homeSqFtIsDefault',
  'palmAnnualRounding',
  'commercialFloorsArmedServices',
  'commercialFloorsArmed',
  'legacyCommercialAutoPrice',
  'legacyCommercialAutoPriceServices',
  'rodentBaitLegacyReplay',
  'rodentWaveguardPostureReplay',
  'wholeHomeSealReplay',
  'roofStyleReplay',
  // GATE_EXCLUSION_PRICING_V2 replay & same-day eligibility state: server-derived only.
  'exclusionPricingV2Replay',
  'exclusionPricingV2',
  'sameDayWholeHomeEligible',
  'exclusionSameDayCreditDateEt',
  'oneTimePestNoHomeAgeReplay',
  'pestLargeHomeBracketsReplay',
  'pestPlanLargeHomeBracketsReplay',
  'oneTimePestLargeHomeBracketsReplay',
  'oneTimePestMemberPerkUnclampedReplay',
  'catalogPricing',
  // The saved-quote replay (GATE_ESTIMATOR_NEW_SERVICES_V1 among its readers):
  // a stored estimate replayed as sold (savedEstimateReplay), minus the service lines that same replay ADDS
  // (addedServiceKeys), scoped to the new-service keys already saved on the row (savedNewServicesV1Keys).
  // Only the server replay branches set them.
  'savedEstimateReplay',
  'addedServiceKeys',
  'savedNewServicesV1Keys',
  'savedStandaloneFireAntPrice',
  // Lawn cost-plus list replay state and its knob snapshot: written by the
  // engine's pricingMetadata stamp and injected by the saved-estimate replay.
  // A posted copy (here or as services.lawn.costPlusList) must never arm it.
  'lawnCostPlusList',
  'lawnCostPlusListBasis',
  // The lawn minimum per visit after discounts a saved quote was priced with
  // (owner 2026-11-06): a posted 0 must never switch the $55 minimum off.
  'lawnMinimumPerVisitAfterDiscount',
  // Which price rules a saved quote was priced with (the 2026-11-26 fixes): server-derived from its own stamp, so a
  // posted false must never switch a sent quote onto the new rules, nor a posted true freeze a new one.
  'legacyPricingRules',
  // Two-story roof-point stamp (rodent exclusion, 2026-11-26): server-derived from its own stamp, same rule.
  'legacyTwoStoryRoof',
  // Rodent suite audit cleanup stamp (2026-12-02): server-derived from its own stamp, same rule.
  'legacyRodentAudit1202',
  'rodentAudit1202CurrentServices',
  // WDO size + construction stamp (2026-11-26): server-derived from its own stamp, same rule.
  'legacyWdoFlat',
  // One-time pest rule (new quotes only, 2026-11-26): server-derived from its own stamp, same rule.
  'legacyOneTimePestBuffer',
  // Pest above the 5,500 sq ft table (new quotes only, 2026-11-26): server-derived from its own stamp, same rule.
  'legacyPestAboveTable',
  // Whole-home sizing stamp (bed bug, rodent guarantee on total living area; 2026-11-26): server-derived, same rule.
  'legacyWholeHomeSizing',
  // One lawn price lane (new quotes only, owner 2026-11-26): server-derived from its own stamp, same rule.
  'legacyLawnOneLane',
  // Bahia on the one lawn price (new quotes only, owner 2026-12-30): server-derived from its own stamp, same rule.
  'legacyBahiaLawnPrice',
  // Specialty prices stamp (bed bug rooms, mosquito above 2 acres, wasp level; 2026-11-26): server-derived from its own stamp, same rule.
  'legacySpecialty1126',
  'specialty1126CurrentServices',
  'oneTimePestCurrentServices',
  // The per-visit palm minimum, quote-time frequency, and retired combo flag a saved quote was priced with:
  // server-derived from its own saved palm row (never trusted from client input).
  'palmMinPerVisitReplay',
  'palmAppsPerYearReplay',
  'palmLegacyComboReplay',
  'palmLegacyComboPricePerPalmReplay',
  'palmPricingV2Replay',
  'palmLegacyNutritionReplay',
  'palmLabTestFeeReplay',
  'palmLabTestModeReplay',
  'palmLabTestPalmCountReplay',
  // The services a legacy estimate priced under the current rules (added by a revision): server-derived from its stamp.
  'currentRulesServices',
  // Year-1 no-5% annual prepay policy (GATE_NO_YEAR1_PREPAY_DISCOUNT, 2026-11-27): server-derived from the gate or saved stamp.
  'year1PrepayNoPercent',
  // Termite bait % discount exclusion (new quotes only, owner 2026-11-28): server-derived from its own stamp, same rule.
  'legacyTermiteBaitPercentDiscount',
  // Lawn $55/application minimum shown honestly (new quotes only, owner 2026-11-28): server-derived from its own stamp, same rule.
  'legacyLawnMinRaiseList',
  // Mosquito flat +10% yard-touching water rule (new quotes only, owner 2026-12-01): server-derived from its own stamp, same rule.
  'legacyMosquitoWaterFlat',
  // Mosquito plan prices by lot size (new quotes only, owner 2026-12-25): server-derived from its own stamp, same rule.
  'legacyMosquitoPlanPrices',
  // Spot sealing at $175 (new quotes only, owner 2026-12-25): server-derived from its own stamp, same rule.
  'legacySealSpotPrice',
  // Bird box prices (new quotes only, owner 2027-01-01): server-derived from its own stamp, same rule.
  'legacyBirdBoxPrices',
  // The plan customer's $149 one-time minimum (new quotes only, owner 2026-12-28): server-derived from their own stamps, same rule.
  ...require('./pricing-engine/one-time-minimum').STAMPS,
  // Lawn Plugging V2 replay state (GATE_TURF_PRICING_V2, owner 2026-12-02): server-derived from stored rows only.
  'pluggingV2Replay',
  'pluggingPricingKnobs',
  // Bed bug subcontract 1.25x vendor floor after size modifiers (new quotes only, 2026-12-02): server-derived from its own stamp.
  'legacyBedBugSubcontractFloor',
  // Bed bug heat by sq ft and the $549 first chemical room (new quotes only, owner 2026-12-28): server-derived from its own stamp, same rule.
  'legacyBedBugPrices1228',
  // Existing recurring pest member free Tier-1 Paper Wasp / Mud Dauber (GATE_MEMBER_FREE_TIER1_WASP, 2026-12-02): server-derived stamps & usage only.
  'memberFreeTier1Wasp',
  'legacyMemberFreeTier1Wasp',
  'memberFreeTier1WaspUsage',
  'sameDayInspectionFeeRestored',
]);

const PRE_SLAB_SERVICE_KEYS = ['preSlabTermiticide', 'pre_slab_termiticide', 'preSlab', 'preSlabTermidor', 'pre_slab_termidor'];
const PALM_SERVICE_KEYS = ['palm', 'palmInjection', 'palm_injection'];
const PALM_SERVER_FIELDS = ['palmPricingV2', 'legacyNutritionReplay', 'legacyPalmCreditReplay', 'assessmentOnly', 'stackedWithScheduledVisit', 'labTestFeeReplay', 'labTestModeReplay', 'labTestPalmCountReplay'];

const EXCLUSION_SERVER_FIELDS = ['exclusionPricingV2', 'sameDayWholeHomeEligible', 'exclusionSameDayCreditDateEt', 'sameDayInspectionCreditApplied'];

function stripExclusionClientFields(obj) {
  if (obj.services && typeof obj.services === 'object') {
    for (const key of ['exclusion', 'rodentExclusion']) {
      const svc = obj.services[key];
      if (!svc || typeof svc !== 'object' || !EXCLUSION_SERVER_FIELDS.some((f) => f in svc)) continue;
      const cleanSvc = { ...svc };
      for (const f of EXCLUSION_SERVER_FIELDS) delete cleanSvc[f];
      obj.services = { ...obj.services, [key]: cleanSvc };
    }
  }
  if (obj.pricingMetadata && typeof obj.pricingMetadata === 'object' && ('exclusionPricingV2' in obj.pricingMetadata || 'exclusionSameDayCreditDateEt' in obj.pricingMetadata)) {
    const { exclusionPricingV2: _mv2, exclusionSameDayCreditDateEt: _mdt, ...cleanMeta } = obj.pricingMetadata;
    obj.pricingMetadata = cleanMeta;
  }
}

// Deletes every server-owned field from `obj` IN PLACE (plain objects only;
// arrays and primitives pass through untouched) and returns it.
function sanitizeClientIdentityFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  for (const field of CLIENT_IDENTITY_FIELDS) delete obj[field];
  if (obj.services?.lawn && typeof obj.services.lawn === 'object' && 'costPlusList' in obj.services.lawn) {
    const { costPlusList: _posted, ...lawn } = obj.services.lawn;
    obj.services = { ...obj.services, lawn };
  }
  if (obj.services && typeof obj.services === 'object') {
    for (const key of PRE_SLAB_SERVICE_KEYS) {
      const svc = obj.services[key];
      if (svc && typeof svc === 'object' && 'preSlabLargeRules' in svc) {
        const { preSlabLargeRules: _discarded, ...cleanSvc } = svc;
        obj.services = { ...obj.services, [key]: cleanSvc };
      }
    }
    if (obj.services.plugging && typeof obj.services.plugging === 'object'
      && ('pluggingV2' in obj.services.plugging || 'pluggingPricingKnobs' in obj.services.plugging || 'pricingKnobs' in obj.services.plugging)) {
      const { pluggingV2: _pv2, pluggingPricingKnobs: _pk, pricingKnobs: _k, ...cleanPlugging } = obj.services.plugging;
      obj.services = { ...obj.services, plugging: cleanPlugging };
    }
    for (const key of PALM_SERVICE_KEYS) {
      const svc = obj.services[key];
      if (svc && typeof svc === 'object' && PALM_SERVER_FIELDS.some((f) => f in svc)) {
        const cleanSvc = { ...svc };
        for (const f of PALM_SERVER_FIELDS) delete cleanSvc[f];
        obj.services = { ...obj.services, [key]: cleanSvc };
      }
    }
  }
  stripExclusionClientFields(obj);
  return obj;
}

// Stamps the server-verified recurring-customer status onto a sanitized V1
// engine input. Verified active-plan members (or customers with prior
// qualifying services) get true; verified non-members on new saves get explicit
// false so generateEstimate does not fall back to in-cart
// activeServiceKeys.length > 0 and silently grant the 15% one-time perk.
// Replays of already-saved quotes (replaySavedPricingKnobs: true) enforce
// explicit false iff the quote was server-stamped with noInCartRecurringPerk
// (including when reconciliation omits recurringCustomer), while preserving
// grandfathered cart-derived pricing on older unstamped quotes (including
// Intelligence Bar quotes that persist engineResult without a mapped result).
function applyAuthoritativeRecurringCustomer(v1Input, {
  recurringCustomer,
  priorQualifyingServices = [],
  replaySavedPricingKnobs = false,
  estimateData,
} = {}) {
  if (recurringCustomer === true || priorQualifyingServices.length > 0) {
    v1Input.recurringCustomer = true;
    return;
  }
  if (replaySavedPricingKnobs === true) {
    if (estimateData?.noInCartRecurringPerk === true) {
      v1Input.recurringCustomer = false;
    }
    return;
  }
  if (recurringCustomer === false) {
    v1Input.recurringCustomer = false;
  }
}

// Persists the server-owned noInCartRecurringPerk stamp onto saved estimate_data
// for every newly server-priced quote (active membership overrides it while
// active, and if membership later lapses, reconciliation keeps the non-member
// rule). Fallback revisions preserve any stamp already stored on the row while
// stripping any client-posted value from unstamped quotes.
function stampStoredRecurringCustomerPolicy(trustedEstimateData, {
  repricedAtServer = false,
  storedEstimateData = null,
} = {}) {
  if (!trustedEstimateData || typeof trustedEstimateData !== 'object') return;
  delete trustedEstimateData.noInCartRecurringPerk;
  if (repricedAtServer || storedEstimateData?.noInCartRecurringPerk === true) {
    trustedEstimateData.noInCartRecurringPerk = true;
  }
}

// Preserves explicit non-member status during public-page and revision-draft
// replays on newly saved quotes stamped with noInCartRecurringPerk: true,
// while leaving older unstamped quotes and verified members untouched.
function preserveStoredNonMemberRecurringFlag(engineInputs, estData) {
  if (engineInputs.recurringCustomer !== undefined || engineInputs.isRecurringCustomer !== undefined) return;
  if (Array.isArray(engineInputs.priorQualifyingServices) && engineInputs.priorQualifyingServices.length) return;
  if (estData?.noInCartRecurringPerk === true) {
    engineInputs.recurringCustomer = false;
  }
}

module.exports = {
  CLIENT_IDENTITY_FIELDS,
  sanitizeClientIdentityFields,
  applyAuthoritativeRecurringCustomer,
  stampStoredRecurringCustomerPolicy,
  preserveStoredNonMemberRecurringFlag,
};
