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

const ENGINE_PRICE_ADJUSTMENT_KEYS = Object.freeze({
  objectCarriers: Object.freeze([
    'manualDiscount',
    'linePriceOverrides',
    'operatorPriceAdjustment',
    'firstVisitDiscount',
    'operatorFirstVisitDiscount',
    'operatorSetupFeeWaiver',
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
    'dethatchingManagerApproved',
    'useLawnCostFloor',
    'costPlusList',
    'lawnCostPlusList',
  ]),
  valueCarriers: Object.freeze([
    'priceOverride',
    'initialRoachPriceOverride',
    'standaloneRoachPriceOverride',
    'roachFeeOverride',
    'standaloneRoachFeeOverride',
    'customPricePerPalm',
    'palmCustomPricePerPalm',
    'subcontractCost',
    'bedbugSubcontractCost',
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
    'dethatchingManagerApprovalReason',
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

function assertNoOperatorPriceAdjustments(payload) {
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

function preserveWalkupPolicyMarkers(trustedEstimateData, storedEstimateData) {
  if (!isObj(trustedEstimateData) || !isObj(storedEstimateData)) return;
  if (storedEstimateData.walkupTypedByTechEmailOnly === true) {
    trustedEstimateData.walkupTypedByTechEmailOnly = true;
  }
  if (storedEstimateData.walkupIntakeId && !trustedEstimateData.walkupIntakeId) {
    trustedEstimateData.walkupIntakeId = storedEstimateData.walkupIntakeId;
  }
}

function enforceEstimateSavePolicy(policyArg, body, trustedEstimateData, storedEstimateData) {
  preserveWalkupPolicyMarkers(trustedEstimateData, storedEstimateData);
  const { requireServerPricing, disallowPriceAdjustments } = resolveSavePolicyFlags(policyArg);
  if (disallowPriceAdjustments) {
    assertNoOperatorPriceAdjustments({ ...(isObj(body) ? body : {}), estimateData: trustedEstimateData });
  }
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

module.exports = {
  ENGINE_PRICE_ADJUSTMENT_KEYS,
  findActiveOperatorPriceAdjustment,
  assertNoOperatorPriceAdjustments,
  enforceEstimateSavePolicy,
  assertResolvedSavePolicy,
  assertLeadDraftReuseAllowed,
};
