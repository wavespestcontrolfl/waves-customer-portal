// Scoped transport and engine-inputs-only payload shaping for Quote QR walk-up estimates.

const DISALLOWED_WALKUP_KEYS = [
  'manualDiscount',
  'manualDiscountPreset',
  'manualDiscountValue',
  'manualDiscountLabel',
  'manualDiscountInternalReason',
  'linePriceOverrides',
  'operatorPriceAdjustment',
  'firstVisitDiscount',
  'firstVisitDiscountAmount',
  'operatorFirstVisitDiscount',
  'operatorSetupFeeWaiver',
  'serviceSpecificDiscounts',
  'serviceSpecificCredits',
  'serviceSpecificDiscountKeys',
  'customLines',
  'customItems',
  'waiveSetupFee',
  'waiveWaveGuardSetupFee',
  'waiveInspection',
  'exclWaiveInspection',
  'dethatchingManagerApproved',
  'dethatchingManagerApprovalReason',
  'managerApproved',
  'managerApprovalReason',
  'initialRoachPriceOverride',
  'standaloneRoachPriceOverride',
  'roachFeeOverride',
  'standaloneRoachFeeOverride',
  'customPricePerPalm',
  'palmCustomPricePerPalm',
  'bedbugSubcontractCost',
  'subcontractCost',
  'priceOverride',
  'approvedTotal',
  'specialtyCustomTotal',
  'pestProgramFloorArmed',
  'pestProgramFloorPerVisit',
];

function stripDisallowedKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const clean = { ...obj };
  for (const key of DISALLOWED_WALKUP_KEYS) delete clean[key];
  if (clean.manualDiscountType) clean.manualDiscountType = 'NONE';
  if (clean.exclWaive) clean.exclWaive = 'NO';
  return clean;
}

export function sanitizeWalkupCalculateBody(body) {
  const cleanOptions = stripDisallowedKeys(body?.options || {});
  if (cleanOptions?.palmInjection && typeof cleanOptions.palmInjection === 'object') {
    cleanOptions.palmInjection = stripDisallowedKeys(cleanOptions.palmInjection);
  }
  return {
    profile: stripDisallowedKeys(body?.profile || {}),
    selectedServices: Array.isArray(body?.selectedServices) ? body.selectedServices : [],
    options: cleanOptions,
  };
}

export function sanitizeWalkupSavePayload(payload, { dryRun = false } = {}) {
  const engineRequest = payload?.estimateData?.engineRequest
    ? sanitizeWalkupCalculateBody(payload.estimateData.engineRequest)
    : null;
  const inputs = payload?.estimateData?.inputs
    ? stripDisallowedKeys({ ...payload.estimateData.inputs, notes: '', billByInvoice: false })
    : undefined;
  return {
    ...(payload?.expectedEditVersion ? { expectedEditVersion: payload.expectedEditVersion } : {}),
    ...(dryRun || payload?.dryRun ? { dryRun: true } : {}),
    estimateData: {
      ...(inputs ? { inputs } : {}),
      engineRequest,
    },
    satelliteUrl: payload?.satelliteUrl || null,
    showOneTimeOption: Boolean(payload?.showOneTimeOption),
    offerTiers: Boolean(payload?.offerTiers),
    offerTiersDeclined: Boolean(payload?.offerTiersDeclined),
  };
}

export function createEstimateTransport(walkupScope, officeOpenSend) {
  const intakeId = walkupScope?.intakeId || null;
  if (!intakeId) {
    return {
      isWalkupScope: false,
      pricingConfigPrefix: '/admin/pricing-config',
      turfPreviewUrl: '/api/admin/estimator/turf-preview',
      propertyLookupUrl: '/api/admin/estimator/property-lookup',
      calculateEstimateUrl: '/api/admin/estimator/calculate-estimate',
      editSourceUrl: (id) => `/api/admin/estimates/${id}/edit-source`,
      saveUrl: (id) => (id ? `/api/admin/estimates/${id}` : '/api/admin/estimates'),
      buildCalculateBody: (body) => body,
      buildSaveBody: (payload, opts) => (opts?.dryRun ? { ...payload, dryRun: true } : payload),
      openSend: officeOpenSend,
    };
  }
  const prefix = `/api/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}`;
  return {
    isWalkupScope: true,
    pricingConfigPrefix: '/tech/walkup-estimates/pricing-config',
    turfPreviewUrl: `${prefix}/turf-preview`,
    propertyLookupUrl: `${prefix}/property-lookup`,
    calculateEstimateUrl: `${prefix}/calculate-estimate`,
    editSourceUrl: (id) => `${prefix}/estimates/${id}/edit-source`,
    saveUrl: (id) => (id ? `${prefix}/estimates/${id}` : `${prefix}/estimates`),
    buildCalculateBody: sanitizeWalkupCalculateBody,
    buildSaveBody: sanitizeWalkupSavePayload,
    openSend: (id, opts) => walkupScope.openWalkupSend?.(id, opts) ?? Promise.resolve(null),
  };
}
