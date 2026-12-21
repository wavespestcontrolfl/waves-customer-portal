// Scoped transport and engine-inputs-only payload shaping for Quote QR walk-up estimates.

const DISALLOWED_WALKUP_KEYS = [
  'manualDiscount', 'manualDiscountPreset', 'manualDiscountValue', 'manualDiscountLabel',
  'manualDiscountInternalReason', 'linePriceOverrides', 'operatorPriceAdjustment',
  'firstVisitDiscount', 'firstVisitDiscountAmount', 'operatorFirstVisitDiscount',
  'operatorSetupFeeWaiver', 'serviceSpecificDiscounts', 'serviceSpecificCredits',
  'serviceSpecificDiscountKeys', 'customLines', 'customItems', 'waiveSetupFee',
  'waiveWaveGuardSetupFee', 'waiveInspection', 'exclWaiveInspection',
  'dethatchingManagerApproved', 'dethatchingManagerApprovalReason', 'managerApproved',
  'managerApprovalReason', 'initialRoachPriceOverride', 'standaloneRoachPriceOverride',
  'roachFeeOverride', 'standaloneRoachFeeOverride', 'customPricePerPalm',
  'palmCustomPricePerPalm', 'bedbugSubcontractCost', 'subcontractCost', 'priceOverride',
  'approvedTotal', 'specialtyCustomTotal', 'pestProgramFloorArmed', 'pestProgramFloorPerVisit',
];

export function OfficeOnly({ hide, children }) {
  return hide ? null : children;
}

function stripDisallowedKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const clean = { ...obj };
  for (const key of DISALLOWED_WALKUP_KEYS) delete clean[key];
  if (clean.manualDiscountType) clean.manualDiscountType = 'NONE';
  if (clean.exclWaive) clean.exclWaive = 'NO';
  return clean;
}

export function sanitizeWalkupCalculateBody(body) {
  const src = body || {};
  const cleanOptions = stripDisallowedKeys(src.options || {});
  if (cleanOptions.palmInjection && typeof cleanOptions.palmInjection === 'object') {
    cleanOptions.palmInjection = stripDisallowedKeys(cleanOptions.palmInjection);
  }
  return {
    profile: stripDisallowedKeys(src.profile || {}),
    selectedServices: Array.isArray(src.selectedServices) ? src.selectedServices : [],
    options: cleanOptions,
  };
}

export function sanitizeWalkupSavePayload(payload, opts) {
  const src = payload || {};
  const ed = src.estimateData || {};
  const estimateData = {
    engineRequest: ed.engineRequest ? sanitizeWalkupCalculateBody(ed.engineRequest) : null,
  };
  if (ed.inputs) {
    estimateData.inputs = stripDisallowedKeys({ ...ed.inputs, notes: '', billByInvoice: false });
  }
  const out = {
    estimateData,
    satelliteUrl: src.satelliteUrl || null,
    showOneTimeOption: Boolean(src.showOneTimeOption),
    offerTiers: Boolean(src.offerTiers),
    offerTiersDeclined: Boolean(src.offerTiersDeclined),
  };
  if (src.expectedEditVersion) out.expectedEditVersion = src.expectedEditVersion;
  if ((opts && opts.dryRun) || src.dryRun) out.dryRun = true;
  return out;
}

export function createEstimateTransport(walkupScope, officeOpenSend) {
  const intakeId = walkupScope ? walkupScope.intakeId : null;
  const isWalkupScope = Boolean(intakeId);
  const prefix = isWalkupScope ? `/api/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}` : null;
  return {
    isWalkupScope,
    pricingConfigPrefix: isWalkupScope ? '/tech/walkup-estimates/pricing-config' : '/admin/pricing-config',
    turfPreviewUrl: isWalkupScope ? `${prefix}/turf-preview` : '/api/admin/estimator/turf-preview',
    propertyLookupUrl: isWalkupScope ? `${prefix}/property-lookup` : '/api/admin/estimator/property-lookup',
    calculateEstimateUrl: isWalkupScope ? `${prefix}/calculate-estimate` : '/api/admin/estimator/calculate-estimate',
    editSourceUrl: (id) => (isWalkupScope ? `${prefix}/estimates/${id}/edit-source` : `/api/admin/estimates/${id}/edit-source`),
    saveUrl: (id) => {
      const base = isWalkupScope ? `${prefix}/estimates` : '/api/admin/estimates';
      return id ? `${base}/${id}` : base;
    },
    buildCalculateBody: (body) => (isWalkupScope ? sanitizeWalkupCalculateBody(body) : body),
    buildSaveBody: (payload, opts) => (
      isWalkupScope
        ? sanitizeWalkupSavePayload(payload, opts)
        : (opts && opts.dryRun ? { ...payload, dryRun: true } : payload)
    ),
    openSend: (id, opts) => (
      isWalkupScope
        ? (walkupScope.openWalkupSend ? walkupScope.openWalkupSend(id, opts) : Promise.resolve(null))
        : officeOpenSend(id, opts)
    ),
    canAddressMatch: (alreadyLinked) => !isWalkupScope && !alreadyLinked,
    canPreviewCustomer: (savedViewUrl) => !isWalkupScope || Boolean(savedViewUrl),
    restoreSavedDraft: (seedForm) => !isWalkupScope && !seedForm,
    isAdminOperator: (checkFn) => !isWalkupScope && Boolean(checkFn()),
    pickOffice: (val, fallback = undefined) => (isWalkupScope ? fallback : val),
    onAddressChange: (setFn, value) => { if (!isWalkupScope) setFn('address', value); },
    backLabel: isWalkupScope ? '← Back to Today' : '← Back to Pipeline',
    lookupGridClass: isWalkupScope ? 'grid grid-cols-1 gap-2 mb-2' : 'grid grid-cols-2 gap-2 mb-2',
  };
}
