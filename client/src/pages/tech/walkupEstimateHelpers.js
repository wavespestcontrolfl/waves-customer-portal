// Scoped transport and engine-inputs-only payload shaping for Quote QR walk-up estimates.

const DISALLOWED_WALKUP_KEYS = [
  'manualDiscount', 'manualDiscountPreset', 'manualDiscountValue', 'manualDiscountLabel',
  'manualDiscountInternalReason', 'linePriceOverrides', 'operatorPriceAdjustment',
  'firstVisitDiscount', 'firstVisitDiscountAmount', 'operatorFirstVisitDiscount',
  'operatorSetupFeeWaiver', 'operatorTermiteTerms', 'serviceSpecificDiscounts', 'serviceSpecificCredits',
  'serviceSpecificDiscountKeys', 'customLines', 'customItems', 'waiveSetupFee',
  'waiveWaveGuardSetupFee', 'waiveInspection', 'exclWaiveInspection',
  'managerApproved',
  'managerApprovalReason', 'initialRoachPriceOverride', 'standaloneRoachPriceOverride',
  'roachFeeOverride', 'standaloneRoachFeeOverride', 'customPricePerPalm',
  'palmCustomPricePerPalm', 'bedbugSubcontractCost', 'subcontractCost', 'beetleSubcontractCost', 'beetlePriceReviewed', 'priceReviewed', 'priceOverride',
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

// A client's estimate: the office's own price controls. The server keeps every other price as the office saved it.
function clientCalculateBody({ profile, selectedServices, options, operatorSetupFeeWaiver, operatorFirstVisitDiscount }) {
  return { profile: profile || {}, selectedServices: selectedServices || [], options: options || {}, operatorSetupFeeWaiver, operatorFirstVisitDiscount };
}

function clientSavePayload(payload) {
  const { engineRequest, inputs, operatorPriceAdjustment, firstVisitDiscount } = payload.estimateData || {};
  const { estimateData: _estimateData, ...rest } = sanitizeWalkupSavePayload(payload);
  return {
    ...rest,
    // What the technician answered when the server asked (SAVE_QUESTIONS). JSON leaves out one that was not asked.
    priceChangeReason: payload.priceChangeReason,
    acknowledgeEngineReview: payload.acknowledgeEngineReview,
    estimateData: { engineRequest: engineRequest || null, inputs: { ...inputs, billByInvoice: false }, operatorPriceAdjustment, firstVisitDiscount },
  };
}

function rewriteWalkupUrl(url, prefix) {
  if (url === '/api/admin/estimator/property-lookup') return `${prefix}/property-lookup`;
  if (url === '/api/admin/estimator/turf-preview') return `${prefix}/turf-preview`;
  if (url === '/api/admin/estimator/calculate-estimate') return `${prefix}/calculate-estimate`;
  if (url === '/api/admin/estimates') return `${prefix}/estimates`;
  if (url.startsWith('/api/admin/estimates/')) return `${prefix}/estimates/${url.slice('/api/admin/estimates/'.length)}`;
  return url;
}

function rewriteWalkupInit(url, init, isClient) {
  if (!init || typeof init.body !== 'string') return init;
  const [calculateBody, savePayload] = isClient ? [clientCalculateBody, clientSavePayload] : [sanitizeWalkupCalculateBody, sanitizeWalkupSavePayload];
  if (url === '/api/admin/estimator/calculate-estimate') {
    return { ...init, body: JSON.stringify(calculateBody(JSON.parse(init.body))) };
  }
  if (url === '/api/admin/estimates' || (url.startsWith('/api/admin/estimates/') && !url.endsWith('/edit-source'))) {
    return { ...init, body: JSON.stringify(savePayload(JSON.parse(init.body))) };
  }
  return init;
}

export function createEstimateTransport(walkupScope, officeOpenSend) {
  const intakeId = walkupScope ? walkupScope.intakeId : null;
  const isWalkupScope = Boolean(intakeId);
  const client = walkupScope?.intake?.clientEstimate ? walkupScope.intake : null;
  const givesDiscounts = client?.canDiscount === true;
  const prefix = isWalkupScope ? `/api/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}` : null;
  return {
    isWalkupScope,
    // On a client's estimate a technician raises lines and gives discounts as the office does, each with a reason.
    canRaisePrices: !isWalkupScope || client?.canRaisePrices === true,
    canDiscount: !isWalkupScope || givesDiscounts,
    everyDiscountNeedsReason: givesDiscounts,
    discountNeedsReason: (isCustom) => isCustom || givesDiscounts,
    discountReasonHint: givesDiscounts ? 'Required' : 'Required for custom discounts',
    // A reason belongs to the discount it was given for.
    discountReason: (reason) => (givesDiscounts ? { manualDiscountInternalReason: reason } : {}),
    // The setup fee and the first-visit discount.
    canWaive: (isAdminOperator) => isAdminOperator || givesDiscounts,
    discountsPath: isWalkupScope ? '/tech/walkup-estimates/discounts' : '/admin/discounts',
    pricingConfigPrefix: isWalkupScope ? '/tech/walkup-estimates/pricing-config' : '/admin/pricing-config',
    fetch: (url, init) => (
      isWalkupScope ? fetch(rewriteWalkupUrl(url, prefix), rewriteWalkupInit(url, init, Boolean(client))) : fetch(url, init)
    ),
    openSend: (id, opts) => (
      isWalkupScope
        ? (walkupScope.openWalkupSend ? walkupScope.openWalkupSend(id, opts) : Promise.resolve(null))
        : officeOpenSend(id, opts)
    ),
    canAddressMatch: (alreadyLinked) => !isWalkupScope && !alreadyLinked,
    restoreSavedDraft: (seedForm) => !isWalkupScope && !seedForm,
    isAdminOperator: (checkFn) => !isWalkupScope && Boolean(checkFn()),
    pickOffice: (val, fallback = undefined) => (isWalkupScope ? fallback : val),
    onAddressChange: (setFn, value) => { if (!isWalkupScope) setFn('address', value); },
    lookupGridClass: isWalkupScope ? 'grid grid-cols-1 gap-2 mb-2' : 'grid grid-cols-2 gap-2 mb-2',
  };
}
