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

function walkupOptions(options) {
  const clean = stripDisallowedKeys(options || {});
  if (clean.palmInjection && typeof clean.palmInjection === 'object') clean.palmInjection = stripDisallowedKeys(clean.palmInjection);
  return clean;
}

// A discount from the list travels by its key alone; the server reads the amount (GATE_TECH_ESTIMATE_DISCOUNTS).
function catalogDiscountKey(inputs) {
  const key = inputs?.manualDiscountPreset;
  return key && key !== '__custom__' && inputs.manualDiscountType !== 'NONE' ? { catalogDiscountKey: key } : {};
}

export function sanitizeWalkupCalculateBody(body) {
  const src = body || {};
  const picked = src.options?.manualDiscount;
  return {
    profile: stripDisallowedKeys(src.profile || {}),
    selectedServices: Array.isArray(src.selectedServices) ? src.selectedServices : [],
    options: { ...walkupOptions(src.options), ...(picked?.source === 'catalog_preset' && picked.presetKey ? { catalogDiscountKey: picked.presetKey } : {}) },
  };
}

export function sanitizeWalkupSavePayload(payload, opts) {
  const src = payload || {};
  const ed = src.estimateData || {};
  const estimateData = {
    engineRequest: ed.engineRequest ? { ...sanitizeWalkupCalculateBody(ed.engineRequest), options: walkupOptions(ed.engineRequest.options) } : null,
    ...catalogDiscountKey(ed.inputs),
  };
  if (ed.inputs) {
    estimateData.inputs = stripDisallowedKeys({ ...ed.inputs, billByInvoice: false });
  }
  const out = {
    estimateData,
    notes: src.notes || '',
    satelliteUrl: src.satelliteUrl || null,
    showOneTimeOption: Boolean(src.showOneTimeOption),
    offerTiers: Boolean(src.offerTiers),
    offerTiersDeclined: Boolean(src.offerTiersDeclined),
  };
  if (src.expectedEditVersion) out.expectedEditVersion = src.expectedEditVersion;
  if ((opts && opts.dryRun) || src.dryRun) out.dryRun = true;
  return out;
}

function rewriteWalkupUrl(url, prefix) {
  if (url === '/api/admin/estimator/property-lookup') return `${prefix}/property-lookup`;
  if (url === '/api/admin/estimator/turf-preview') return `${prefix}/turf-preview`;
  if (url === '/api/admin/estimator/calculate-estimate') return `${prefix}/calculate-estimate`;
  if (url === '/api/admin/estimates') return `${prefix}/estimates`;
  if (url.startsWith('/api/admin/estimates/')) return `${prefix}/estimates/${url.slice('/api/admin/estimates/'.length)}`;
  return url;
}

function rewriteWalkupInit(url, init) {
  if (!init || typeof init.body !== 'string') return init;
  if (url === '/api/admin/estimator/calculate-estimate') {
    return { ...init, body: JSON.stringify(sanitizeWalkupCalculateBody(JSON.parse(init.body))) };
  }
  if (url === '/api/admin/estimates' || (url.startsWith('/api/admin/estimates/') && !url.endsWith('/edit-source'))) {
    return { ...init, body: JSON.stringify(sanitizeWalkupSavePayload(JSON.parse(init.body))) };
  }
  return init;
}

export function createEstimateTransport(walkupScope, officeOpenSend) {
  const intakeId = walkupScope ? walkupScope.intakeId : null;
  const isWalkupScope = Boolean(intakeId);
  const prefix = isWalkupScope ? `/api/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}` : null;
  return {
    isWalkupScope,
    discountsPath: isWalkupScope ? '/tech/walkup-estimates/discounts' : '/admin/discounts',
    pricingConfigPrefix: isWalkupScope ? '/tech/walkup-estimates/pricing-config' : '/admin/pricing-config',
    fetch: (url, init) => (
      isWalkupScope ? fetch(rewriteWalkupUrl(url, prefix), rewriteWalkupInit(url, init)) : fetch(url, init)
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
