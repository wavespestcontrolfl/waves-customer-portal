'use strict';

/**
 * Canonical registry of operator price-adjustment inputs across the pricing
 * engine (`generateEstimate` / `translateV2CallToV1Input`) and estimate
 * persistence (`admin-estimate-persistence`).
 *
 * Scoped non-admin flows (such as Quote QR walk-up tech estimates) reuse the
 * full office preview and persistence pipelines without field-by-field input
 * copying, and enforce tech pricing policy by refusing any active adjustment
 * carrier listed here on both raw and V2-translated engine inputs.
 */

const { storedManualDiscountCandidates } = require('../estimate-manual-discount-replay');
const { isApprovedCatalogDiscount } = require('./tech-catalog-discount');

const ENGINE_PRICE_ADJUSTMENT_KEYS = Object.freeze({
  objectCarriers: Object.freeze([
    'manualDiscount',
    'linePriceOverrides',
    'operatorPriceAdjustment',
    'firstVisitDiscount',
    'operatorFirstVisitDiscount',
    'operatorSetupFeeWaiver',
    'operatorTermiteTerms',
    'setupFeeQuote',
    'proposal',
  ]),
  arrayCarriers: Object.freeze([
    'serviceSpecificDiscounts',
    'serviceSpecificCredits',
    'serviceSpecificDiscountKeys',
    'customLines',
    'customItems',
  ]),
  booleanFlags: Object.freeze([
    'waiveSetupFee',
    'waiveWaveGuardSetupFee',
    'waiveInspection',
    'exclWaiveInspection',
    'hasServiceOptIn',
    'managerApproved',
    'managerApprovalTrusted',
    'useLawnCostFloor',
    'costPlusList',
    'lawnCostPlusList',
    'beetlePriceReviewed',
    'priceReviewed',
  ]),
  valueCarriers: Object.freeze([
    'priceOverride',
    'approvedTotal',
    'specialtyCustomTotal',
    'costPlusListBasis',
    'lawnCostPlusListBasis',
    'routeDriveMinutes',
    'initialRoachPriceOverride',
    'standaloneRoachPriceOverride',
    'roachFeeOverride',
    'standaloneRoachFeeOverride',
    'customPricePerPalm',
    'palmCustomPricePerPalm',
    'subcontractCost',
    'bedbugSubcontractCost',
    'beetleSubcontractCost',
    'targetLawnGrossMargin',
    'lawnMaterialCostPerK',
    'lawnLaborMinutesBase',
    'lawnLaborMinutesPerK',
    'programMinimumMonthly',
    'lawnProgramMinimumMonthly',
    'pestProgramFloorPerVisit',
    'manualDiscountPreset',
    'manualDiscountValue',
    'firstVisitDiscountAmount',
    'managerApprovalReason',
  ]),
});

function isObj(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function policyError(message, statusCode, code) {
  const err = new Error(message);
  Object.assign(err, { statusCode, status: statusCode, code, failClosed: true });
  return err;
}

function hasActiveObjectAdjustment(key, val) {
  if (val == null || val === false || val === '') return false;
  if (Array.isArray(val)) return val.length > 0;
  if (!isObj(val)) return true;
  if (key === 'manualDiscount' && String(val.type || '').toUpperCase() === 'NONE' && !val.value) {
    return false;
  }
  return Object.keys(val).length > 0;
}

// Reject any truthy or malformed boolean carrier (including strings like 'false'
// or '0', which !!value coerces to true inside V2->V1 translators).
function hasActiveBooleanAdjustment(val) {
  return !(val === undefined || val === null || val === false || val === 0 || val === '');
}

function hasActiveValueAdjustment(val) {
  return val !== undefined && val !== null && String(val).trim() !== '';
}

function findContainerAdjustment(container) {
  if (!isObj(container)) return null;
  for (const key of ENGINE_PRICE_ADJUSTMENT_KEYS.objectCarriers) {
    if (hasActiveObjectAdjustment(key, container[key])) return key;
  }
  for (const key of ENGINE_PRICE_ADJUSTMENT_KEYS.arrayCarriers) {
    const val = container[key];
    if (Array.isArray(val) ? val.length > 0 : Boolean(val)) return key;
  }
  for (const key of ENGINE_PRICE_ADJUSTMENT_KEYS.booleanFlags) {
    if (hasActiveBooleanAdjustment(container[key])) return key;
  }
  if (typeof container.pestProgramFloorArmed === 'boolean') return 'pestProgramFloorArmed';
  for (const key of ENGINE_PRICE_ADJUSTMENT_KEYS.valueCarriers) {
    if (hasActiveValueAdjustment(container[key])) return key;
  }
  return null;
}

function findFormToggleAdjustment(inputs) {
  if (!isObj(inputs)) return null;
  const mdType = String(inputs.manualDiscountType ?? '').trim().toUpperCase();
  if (mdType && mdType !== 'NONE') return 'manualDiscountType';
  const exclWaive = String(inputs.exclWaive ?? '').trim().toUpperCase();
  if (exclWaive && exclWaive !== 'NO') return 'exclWaive';
  return null;
}

function nestedObj(parent, key) {
  return isObj(parent) && isObj(parent[key]) ? parent[key] : null;
}

function collectCandidateContainers(payload) {
  if (!isObj(payload)) return [];
  const opts = nestedObj(payload, 'options');
  const ed = nestedObj(payload, 'estimateData');
  const engReq = nestedObj(ed, 'engineRequest');
  const reqOpts = nestedObj(engReq, 'options');
  const engIn = nestedObj(ed, 'engineInputs');
  const servicesMap = nestedObj(engIn, 'services');
  return [
    payload,
    opts,
    nestedObj(payload, 'profile'),
    nestedObj(opts, 'palmInjection'),
    ed,
    nestedObj(ed, 'summary'),
    nestedObj(ed, 'inputs'),
    reqOpts,
    nestedObj(engReq, 'profile'),
    nestedObj(reqOpts, 'palmInjection'),
    engIn,
    nestedObj(engIn, 'property'),
    ...(servicesMap ? Object.values(servicesMap) : []),
  ];
}

function findResultSummaryAdjustment(ed) {
  if (!isObj(ed)) return null;
  if (storedManualDiscountCandidates(ed).some((c) => hasActiveObjectAdjustment('manualDiscount', c))) {
    return 'manualDiscount';
  }
  const creditLists = [
    ed.result?.serviceSpecificDiscounts,
    ed.result?.serviceSpecificCredits,
    ed.result?.totals?.serviceSpecificDiscounts,
    ed.result?.totals?.serviceSpecificCredits,
    ed.engineResult?.summary?.serviceSpecificDiscounts,
    ed.engineResult?.summary?.serviceSpecificCredits,
  ];
  if (creditLists.some((list) => Array.isArray(list) && list.length > 0)) {
    return 'serviceSpecificDiscounts';
  }
  return null;
}

function findTranslatedV2Adjustment(v2Req) {
  if (!isObj(v2Req)) return null;
  if (!v2Req.selectedServices && !v2Req.options && !v2Req.profile) return null;
  const { translateV2CallToV1Input } = require('../../routes/property-lookup-v2');
  const services = Array.isArray(v2Req.selectedServices) ? v2Req.selectedServices : [];
  const v1 = translateV2CallToV1Input(isObj(v2Req.profile) ? v2Req.profile : {}, services, isObj(v2Req.options) ? v2Req.options : {});
  const servicesMap = nestedObj(v1, 'services');
  for (const container of [v1, nestedObj(v1, 'property'), ...(servicesMap ? Object.values(servicesMap) : [])]) {
    const hit = findContainerAdjustment(container);
    if (hit) return hit;
  }
  return null;
}

function findActiveOperatorPriceAdjustment(payload) {
  for (const container of collectCandidateContainers(payload)) {
    const hit = findContainerAdjustment(container);
    if (hit) return hit;
  }
  const ed = isObj(payload?.estimateData) ? payload.estimateData : null;
  return findFormToggleAdjustment(ed?.inputs)
    || findFormToggleAdjustment(payload)
    || findResultSummaryAdjustment(ed)
    || findTranslatedV2Adjustment(payload)
    || findTranslatedV2Adjustment(ed?.engineRequest);
}

// The 4x tree & shrub program is the office's to offer (owner 2026-12-22): a
// technician can neither price it nor save it, alone or beside 6x.
function assertNoOfficeOnlyProgram(payload) {
  const { isOfficeOnlyTreeShrubTier } = require('./retired-sale-catalog');
  const data = payload?.estimateData;
  // Each place a request names the program, by whichever field names that place uses.
  const asks = [payload?.options, data?.engineRequest?.options, data?.engineInputs?.services?.treeShrub, data?.inputs]
    .filter(isObj);
  if (asks.some((ask) => [ask.treeShrubTier, ask.tier, ask.tsTier].some(isOfficeOnlyTreeShrubTier)
    || [ask.treeShrubOfferFourAndSix, ask.offerFourAndSix].includes(true))) {
    throw policyError('The 4x tree & shrub program is quoted by the office. Pick 6x, or ask the office.', 403, 'TECH_OFFICE_ONLY_PROGRAM');
  }
}

function assertNoOperatorPriceAdjustments(payload) {
  assertNoOfficeOnlyProgram(payload);
  const hit = findActiveOperatorPriceAdjustment(payload);
  if (!hit) return;
  throw policyError(
    `Technician estimates cannot include discounts, waivers, overrides, or custom lines (${hit}).`,
    403,
    'TECH_PRICE_ADJUSTMENT_FORBIDDEN',
  );
}

function resolveSavePolicyFlags(policyArg) {
  const nested = isObj(policyArg?.savePolicy) ? policyArg.savePolicy : {};
  return {
    requireServerPricing: policyArg?.requireServerPricing === true || nested.requireServerPricing === true,
    disallowPriceAdjustments: policyArg?.disallowPriceAdjustments === true || nested.disallowPriceAdjustments === true,
    disallowLeadDraftReuse: policyArg?.disallowLeadDraftReuse === true || nested.disallowLeadDraftReuse === true,
  };
}

function enforceEstimateSavePolicy(policyArg, body, trustedEstimateData) {
  const { requireServerPricing, disallowPriceAdjustments } = resolveSavePolicyFlags(policyArg);
  if (disallowPriceAdjustments) {
    assertNoOperatorPriceAdjustments({ ...(isObj(body) ? body : {}), estimateData: trustedEstimateData });
  }
  const operatorAdjustmentsAllowed = resolveSaveOperatorAdjustmentsAllowed(
    policyArg,
    policyArg?.operatorAdjustmentsAllowed,
  );
  sanitizePersistedEstimateDataForDisallowedAdjustments(trustedEstimateData, operatorAdjustmentsAllowed);
  if (!requireServerPricing) return;
  if (trustedEstimateData?.engineRequest != null && trustedEstimateData?.engineInputs != null) {
    throw policyError('Send either engineRequest or engineInputs, not both.', 400, 'AMBIGUOUS_ENGINE_INPUTS');
  }
  if (isObj(trustedEstimateData?.inputs) && trustedEstimateData.inputs.services !== undefined) {
    throw policyError('Builder form inputs cannot embed V1 engine service definitions.', 400, 'INVALID_BUILDER_INPUTS');
  }
}

function assertResolvedSavePolicy(policyArg, pricing) {
  const { requireServerPricing } = resolveSavePolicyFlags(policyArg);
  if (requireServerPricing && pricing?.audit?.pricing_authority !== 'SERVER') {
    throw policyError(
      'Technician estimates require server-calculated pricing. Generate the estimate again before saving.',
      422,
      'SERVER_PRICING_REQUIRED',
    );
  }
}

function assertLeadDraftReuseAllowed(policyArg, lead, clientDraftId) {
  const { disallowLeadDraftReuse } = resolveSavePolicyFlags(policyArg);
  if (!disallowLeadDraftReuse || !lead?.estimate_id) return;
  if (clientDraftId && String(lead.estimate_id) === String(clientDraftId)) return;
  throw policyError(
    'An estimate draft was attached to this lead concurrently. Refresh or detach before saving.',
    409,
    'LEAD_ALREADY_HAS_DRAFT',
  );
}

const PRICER_OVERRIDE_KEYS_BY_KIND = Object.freeze({
  pest: Object.freeze(['pestProgramFloorArmed', 'pestProgramFloorPerVisit']),
  initialRoach: Object.freeze([
    'priceOverride', 'initialRoachPriceOverride', 'standaloneRoachPriceOverride',
    'roachFeeOverride', 'standaloneRoachFeeOverride',
  ]),
  lawn: Object.freeze([
    'useLawnCostFloor', 'costPlusList', 'costPlusBasis', 'costPlusListBasis',
    'programMinimumMonthly', 'targetLawnGrossMargin', 'routeDriveMinutes',
    'lawnMaterialCostPerK', 'lawnLaborMinutesBase', 'lawnLaborMinutesPerK',
  ]),
  treeShrub: Object.freeze(['knobs', 'floorsArmed']),
  palm: Object.freeze([
    'customPricePerPalm', 'palmCustomPricePerPalm', 'legacyComboReplay',
    'legacyComboPricePerPalmReplay', 'labTestFeeReplay', 'labTestModeReplay',
    'labTestPalmCountReplay', 'legacyNutritionReplay', 'appsPerYearReplay',
  ]),
  mosquito: Object.freeze([]),
  termiteBait: Object.freeze(['knobs', 'operatorTerms']),
  trenching: Object.freeze([
    'customProductCost', 'customProductOzPerFinishedGallon', 'customContainerOz',
    'customContainerCost', 'customPriceOverride', 'allowWarrantyOverride',
    'managerOverride', 'customManagerOverride',
  ]),
  preSlab: Object.freeze([
    'customProductOzPer10SqFt', 'customContainerCost', 'customContainerOz',
    'customFloorBeforeVolumeDiscount', 'customFloorAfterVolumeDiscount',
    'customPriceOverride', 'knobs', 'preSlabLargeRules',
  ]),
  exclusion: Object.freeze([
    'waiveInspection', 'exclWaiveInspection', 'hasServiceOptIn',
    'approvedTotalForWaiver', 'approvedTotal', 'specialtyCustomTotal',
    'frozenMinimum', 'frozenRenewal', 'frozenTileMultiplier',
    'frozenBarrelPerFt', 'frozenBarrelMinimum',
  ]),
  foam: Object.freeze(['cansEstimated', 'knobs']),
});

const DISALLOWED_OPERATOR_INPUT_KEYS = Object.freeze([
  ...new Set([
    ...ENGINE_PRICE_ADJUSTMENT_KEYS.objectCarriers,
    ...ENGINE_PRICE_ADJUSTMENT_KEYS.arrayCarriers,
    ...ENGINE_PRICE_ADJUSTMENT_KEYS.booleanFlags,
    ...ENGINE_PRICE_ADJUSTMENT_KEYS.valueCarriers,
    ...Object.values(PRICER_OVERRIDE_KEYS_BY_KIND).flat(),
    'pestProgramFloorArmed',
    'modifiers',
    'modifierOverrides',
    'nearWaterManualOverride',
    'commercialPestCadence',
    'commercialLawnCadence',
    'lawnMinimumPerVisitAfterDiscount',
    'knobs',
    'pricingKnobs',
    'pluggingPricingKnobs',
    'floorsArmed',
    'legacyPriceReplay',
    'legacyBedBugSubcontractFloor',
    'legacyBedBugPrices1228',
    'storyMultiplier',
    'storyMult',
    'roofMultiplier',
    'roofMult',
    'constructionMultiplier',
    'constructionMult',
    'treeShrubPricingKnobs',
    'termitePricingKnobs',
    'mistingPricingKnobs',
    'preSlabTermiticidePricingKnobs',
    'preSlabLargeRulesReplay',
    'trenchingTermiticidePricingKnobs',
    'trenchingRenewalReplay',
    'boraCarePricingKnobs',
    'foamPricingKnobs',
    'foamRecurringPricingKnobs',
    'areaAddOnPricingKnobs',
    'pluggingV2Replay',
    'fleaSizeBasisReplay',
    'commercialFloorsArmedServices',
    'commercialFloorsArmed',
    'legacyCommercialAutoPrice',
    'legacyCommercialAutoPriceServices',
    'rodentBaitLegacyReplay',
    'rodentWaveguardPostureReplay',
    'wholeHomeSealReplay',
    'roofStyleReplay',
    'oneTimePestNoHomeAgeReplay',
    'pestLargeHomeBracketsReplay',
    'pestPlanLargeHomeBracketsReplay',
    'oneTimePestLargeHomeBracketsReplay',
    'oneTimePestMemberPerkUnclampedReplay',
    'savedEstimateReplay',
    'addedServiceKeys',
    'savedNewServicesV1Keys',
    'savedStandaloneFireAntPrice',
    'palmMinPerVisitReplay',
    'palmAppsPerYearReplay',
    'palmLegacyComboReplay',
    'palmLegacyComboPricePerPalmReplay',
    'palmPricingV2Replay',
    'palmLegacyNutritionReplay',
    'palmLabTestFeeReplay',
    'palmLabTestModeReplay',
    'palmLabTestPalmCountReplay',
    'legacyTermiteBaitPercentDiscount',
    'legacyLawnMinRaiseList',
    'legacyMosquitoWaterFlat',
    'legacyMosquitoPlanPrices',
    'legacySealSpotPrice',
    ...require('./one-time-minimum').STAMPS,
  ]),
]);

function isOperatorAdjustmentsAllowed(rawInput, opts) {
  if (isObj(opts) && opts.operatorAdjustmentsAllowed === false) return false;
  if (isObj(rawInput) && rawInput.operatorAdjustmentsAllowed === false) return false;
  return true;
}

function operatorInput(operatorAdjustmentsAllowed, value) {
  // The one exception: a discount the server itself read from the Discounts list (tech-catalog-discount.js).
  return operatorAdjustmentsAllowed === false && !isApprovedCatalogDiscount(value) ? undefined : value;
}

function allowedServiceSpecificCredits(operatorAdjustmentsAllowed, input) {
  if (operatorAdjustmentsAllowed === false || !isObj(input)) return [];
  return input.serviceSpecificDiscounts || input.serviceSpecificCredits || [];
}

function applyAllowedModifierOverrides(modifiers, rawOverrides, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed === false || !isObj(rawOverrides)) return;
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (key in modifiers && value != null && Number.isFinite(Number(value))) {
      modifiers[key] = Number(value);
    }
  }
}

function stripDisallowedKeysFromObject(target) {
  for (const key of DISALLOWED_OPERATOR_INPUT_KEYS) delete target[key];
  return target;
}

function cloneWithoutDisallowedKeys(obj, extraProps = null) {
  const clean = extraProps ? { ...obj, ...extraProps } : { ...obj };
  return stripDisallowedKeysFromObject(clean);
}

function sanitizeServiceEntry(svcVal, stampRuntimeFlag) {
  if (Array.isArray(svcVal)) {
    return svcVal.map((item) => (isObj(item) ? sanitizeServiceEntry(item, stampRuntimeFlag) : item));
  }
  if (!isObj(svcVal)) return svcVal;
  return cloneWithoutDisallowedKeys(svcVal, stampRuntimeFlag ? { operatorAdjustmentsAllowed: false } : null);
}

function sanitizeServicesMap(rawServices, stampRuntimeFlag) {
  if (!isObj(rawServices)) return {};
  const out = {};
  for (const [svcKey, svcVal] of Object.entries(rawServices)) {
    if (svcKey === 'customLines' || svcKey === 'customItems') continue;
    out[svcKey] = sanitizeServiceEntry(svcVal, stampRuntimeFlag);
  }
  return out;
}

function sanitizeV1CarrierObject(base, stampRuntimeFlag) {
  const clean = cloneWithoutDisallowedKeys(base, stampRuntimeFlag ? { operatorAdjustmentsAllowed: false } : null);
  if (isObj(clean.property)) clean.property = cloneWithoutDisallowedKeys(clean.property);
  if (isObj(clean.options)) clean.options = sanitizeRequestOptionsObject(clean.options);
  if (isObj(base.services)) clean.services = sanitizeServicesMap(base.services, stampRuntimeFlag);
  return clean;
}

function sanitizeRequestOptionsObject(rawOptions) {
  const cleanOpts = cloneWithoutDisallowedKeys(rawOptions);
  if (isObj(cleanOpts.palmInjection)) {
    cleanOpts.palmInjection = cloneWithoutDisallowedKeys(cleanOpts.palmInjection);
  }
  return cleanOpts;
}

function sanitizeEngineRequestCarrier(rawReq) {
  const cleanReq = cloneWithoutDisallowedKeys(rawReq);
  if (isObj(cleanReq.profile)) cleanReq.profile = cloneWithoutDisallowedKeys(cleanReq.profile);
  if (isObj(cleanReq.options)) cleanReq.options = sanitizeRequestOptionsObject(cleanReq.options);
  if (isObj(cleanReq.services)) cleanReq.services = sanitizeServicesMap(cleanReq.services, false);
  return cleanReq;
}

function sanitizeFormInputsCarrier(rawInputs) {
  const cleanInputs = sanitizeV1CarrierObject(rawInputs, false);
  if (String(cleanInputs.manualDiscountType ?? '').trim().toUpperCase() !== 'NONE') {
    delete cleanInputs.manualDiscountType;
  }
  if (String(cleanInputs.exclWaive ?? '').trim().toUpperCase() !== 'NO') {
    delete cleanInputs.exclWaive;
  }
  return cleanInputs;
}

function sanitizePersistedEstimateDataForDisallowedAdjustments(estimateData, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed !== false || !isObj(estimateData)) return estimateData;
  stripDisallowedKeysFromObject(estimateData);
  delete estimateData.engineInput;
  delete estimateData.serviceOptOut;
  delete estimateData.sendSnapshot;
  if (isObj(estimateData.engineInputs)) {
    estimateData.engineInputs = sanitizeV1CarrierObject(estimateData.engineInputs, false);
  }
  if (isObj(estimateData.inputs)) {
    estimateData.inputs = sanitizeFormInputsCarrier(estimateData.inputs);
  }
  if (isObj(estimateData.engineRequest)) {
    estimateData.engineRequest = sanitizeEngineRequestCarrier(estimateData.engineRequest);
  }
  if (isObj(estimateData.summary)) estimateData.summary = cloneWithoutDisallowedKeys(estimateData.summary);
  if (isObj(estimateData.pricingMetadata)) {
    estimateData.pricingMetadata = cloneWithoutDisallowedKeys(estimateData.pricingMetadata);
  }
  return estimateData;
}

function prepareEngineInputForAdjustments(rawInput, opts) {
  const base = isObj(rawInput) ? rawInput : {};
  if (isOperatorAdjustmentsAllowed(base, opts)) {
    return { input: base, services: isObj(base.services) ? base.services : {}, operatorAdjustmentsAllowed: true };
  }
  const clean = sanitizeV1CarrierObject(base, true);
  if (!isObj(clean.services)) clean.services = {};
  if (isApprovedCatalogDiscount(base.manualDiscount)) clean.manualDiscount = base.manualDiscount;
  return { input: clean, services: clean.services, operatorAdjustmentsAllowed: false };
}

function sanitizePricerOptions(kind, options, property = null, deriveModifiers = null) {
  if (!isObj(options)) return {};
  if (options.operatorAdjustmentsAllowed !== false) return options;
  const clean = { ...options };
  for (const key of PRICER_OVERRIDE_KEYS_BY_KIND[kind] || []) delete clean[key];
  if (typeof deriveModifiers === 'function') clean.modifiers = deriveModifiers(property || {});
  return clean;
}

function sanitizePreSlabOptions(options) {
  if (options && typeof options !== 'object') return { volumeDiscount: options };
  return sanitizePricerOptions('preSlab', options);
}

function sanitizeTrenchingCall(options, replay, renewalReplay) {
  if (!isObj(options) || options.operatorAdjustmentsAllowed !== false) {
    return [isObj(options) ? options : {}, replay, renewalReplay];
  }
  return [sanitizePricerOptions('trenching', options), null, null];
}

function resolveWireMeshMultipliers(options) {
  if (options?.operatorAdjustmentsAllowed === false) {
    return { storyMult: 1, roofMult: 1, constructionMult: 1 };
  }
  return {
    storyMult: options?.storyMultiplier || options?.storyMult || 1,
    roofMult: options?.roofMultiplier || options?.roofMult || 1,
    constructionMult: options?.constructionMultiplier || options?.constructionMult || 1,
  };
}

function allowedPricerKnobs(options, key = 'knobs') {
  if (!isObj(options) || options.operatorAdjustmentsAllowed === false) return null;
  return isObj(options[key]) ? options[key] : null;
}

function allowedPricerFlag(options, key) {
  return isObj(options) && options.operatorAdjustmentsAllowed !== false && Boolean(options[key]);
}

function allowedPricerValue(options, key) {
  if (!isObj(options) || options.operatorAdjustmentsAllowed === false) return undefined;
  return options[key];
}

function allowedBedBugSubcontractCost(options) {
  if (!isObj(options) || options.operatorAdjustmentsAllowed === false) return undefined;
  return options.subcontractCost ?? options.bedbugSubcontractCost;
}

function bindGenerateEstimateAdjustments(generateEstimateFn, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed !== false) return generateEstimateFn;
  return (inp, opts) => generateEstimateFn(inp, {
    ...(isObj(opts) ? opts : {}),
    operatorAdjustmentsAllowed: false,
  });
}

function resolveSaveOperatorAdjustmentsAllowed(policyArg, explicitFlag) {
  if (explicitFlag === false) return false;
  const { disallowPriceAdjustments } = resolveSavePolicyFlags(policyArg);
  if (disallowPriceAdjustments) return false;
  return true;
}

function applyAllowedOperatorReplayDiscounts(v1Input, estimateData, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed === false || !isObj(v1Input) || !isObj(estimateData)) return;
  const opAdj = estimateData.operatorPriceAdjustment;
  if (isObj(opAdj) && !v1Input.manualDiscount && Number(opAdj.value) > 0) {
    v1Input.manualDiscount = {
      source: 'agent_operator',
      type: opAdj.type === 'PERCENT' ? 'PERCENT' : 'FIXED',
      value: Number(opAdj.value),
      label: opAdj.label || 'Discount',
      eligibility: null,
      eligibilityConfirmed: true,
      floorBreachAcknowledged: opAdj.floorBreachAcknowledged === true,
    };
  }
  if (!v1Input.manualDiscount) {
    const { storedManualDiscountForReplay } = require('../estimate-manual-discount-replay');
    const storedManual = storedManualDiscountForReplay(estimateData);
    if (storedManual) v1Input.manualDiscount = storedManual;
  }
}

function isOperatorSetupFeeWaived(storedReturning, estimateData, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed === false || storedReturning) return false;
  const opAdj = estimateData?.operatorPriceAdjustment;
  return Boolean(isObj(opAdj) && opAdj.waiveSetupFee === true);
}

function allowedFirstVisitDiscount(estimateData, operatorAdjustmentsAllowed = true) {
  if (operatorAdjustmentsAllowed === false) return null;
  return estimateData?.firstVisitDiscount;
}

module.exports = {
  ENGINE_PRICE_ADJUSTMENT_KEYS,
  DISALLOWED_OPERATOR_INPUT_KEYS,
  findActiveOperatorPriceAdjustment,
  assertNoOfficeOnlyProgram,
  assertNoOperatorPriceAdjustments,
  enforceEstimateSavePolicy,
  assertResolvedSavePolicy,
  assertLeadDraftReuseAllowed,
  isOperatorAdjustmentsAllowed,
  operatorInput,
  allowedServiceSpecificCredits,
  applyAllowedModifierOverrides,
  sanitizePersistedEstimateDataForDisallowedAdjustments,
  prepareEngineInputForAdjustments,
  sanitizePricerOptions,
  sanitizePreSlabOptions,
  sanitizeTrenchingCall,
  resolveWireMeshMultipliers,
  allowedPricerKnobs,
  allowedPricerFlag,
  allowedPricerValue,
  allowedBedBugSubcontractCost,
  bindGenerateEstimateAdjustments,
  resolveSaveOperatorAdjustmentsAllowed,
  applyAllowedOperatorReplayDiscounts,
  isOperatorSetupFeeWaived,
  allowedFirstVisitDiscount,
};
