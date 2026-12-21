/**
 * Explicit allowlist builders for scoped technician walk-up estimate previews and saves.
 *
 * Non-admin technician payloads are rebuilt strictly from allowlisted engine inputs
 * (service selections + physical property facts), serviceInterest, and showOneTimeOption.
 * All client-computed results/totals/prices, discounts, waivers, credits, line overrides,
 * cost/margin overrides, group IDs, and move IDs are dropped by construction.
 */

const ALLOWED_PROFILE_KEYS = new Set([
  '_homeSqFtManuallyEdited',
  'attachedGarage',
  'atticAreaSqFt',
  'atticSqFt',
  'bedAreaSource',
  'buildingSlabSqFt',
  'category',
  'commercialInteriorService',
  'commercialLawnCadence',
  'commercialPestCadence',
  'commercialRiskType',
  'commercialSubtype',
  'constructionMaterial',
  'countyTurfCeilingSf',
  'countyTurfPriorSf',
  'estimatedBedAreaPercent',
  'estimatedBedAreaSf',
  'estimatedHedgeLinearFt',
  'estimatedPalmCount',
  'estimatedTreeCount',
  'fenceType',
  'footprint',
  'footprintSqFt',
  'footprintUnknown',
  'foundationSqFt',
  'foundationType',
  'hasDock',
  'hedgeLinearFt',
  'hoaFee',
  'homeSqFt',
  'imperviosSurfacePercent',
  'imperviousSurfacePercent',
  'injectablePalms',
  'irrigation',
  'isHOA',
  'isNewHomeowner',
  'isRental',
  'landscapeComplexity',
  'largePalmCount',
  'lawnSqFt',
  'lotSqFt',
  'maintenanceCondition',
  'measuredTurfSf',
  'mosquitoPressure',
  'nearWater',
  'nearWaterManualOverride',
  'newConstructionSlabSqFt',
  'outbuildingCount',
  'overallPestPressure',
  'palmCount',
  'palmCountTrusted',
  'palmInventory',
  'palmSize',
  'perimeter',
  'perimeterLF',
  'perimeterLf',
  'perimeterSource',
  'pool',
  'poolCage',
  'poolCageSize',
  'poolCageSizeInferred',
  'propertyType',
  'rawWoodSqFt',
  'residentialUnitLookup',
  'roofType',
  'shrubDensity',
  'slabSqFt',
  'squareFootage',
  'stories',
  'storiesSource',
  'suiteSize',
  'treeCount',
  'treeDensity',
  'treeShrubDensity',
  'turfCappedToParcel',
  'turfObservation',
  'waterDistance',
  'waterProximity',
  'woodTreatmentSqFt',
  'yearBuilt',
]);

// Service/property scope options read by translateV2CallToV1Input.
// Deliberately excludes every discount, waiver, price/cost/margin override,
// manager approval, group/move linkage, and caller-claimed customer status key.
const ALLOWED_ENGINE_OPTION_KEYS = new Set([
  'access',
  'activeTrappingClosedAt',
  'afterHours',
  'applicationRate',
  'atticSqFt',
  'bedbugEquipment',
  'bedbugHeatScope',
  'bedbugMethod',
  'bedbugOccupancyType',
  'bedbugPrepStatus',
  'bedbugRooms',
  'bedbugSeverity',
  'bermudaSuppression',
  'bifenthrinLabelBottle',
  'birdBoxQuantity',
  'birdBoxType',
  'boraCareAtticDifficulty',
  'boraCareAtticHeight',
  'boraCareSqFt',
  'boraCareSurfaceHeightFt',
  'boraCareSurfaceLinearFt',
  'boraCareTreatmentType',
  'boraCareWallHeightFt',
  'boraCareWallLinearFt',
  'boracareAtticDifficulty',
  'boracareAtticHeight',
  'boracareSqft',
  'boracareSurfaceHeightFt',
  'boracareSurfaceLinearFt',
  'boracareTreatmentType',
  'boracareWallHeightFt',
  'boracareWallLinearFt',
  'callbacksUsed',
  'category',
  'cleanupLevel',
  'commercialInteriorService',
  'commercialLawnCadence',
  'commercialPestCadence',
  'commercialPricingMode',
  'commercialRiskType',
  'commercialSubtype',
  'concreteLF',
  'concretePct',
  'concreteVolumePadPct',
  'deadAnimalAccess',
  'debrisRemovalIncluded',
  'dethatchingAccess',
  'dethatchingAccessDifficulty',
  'dethatchingCleanupLevel',
  'dethatchingDebrisRemovalIncluded',
  'dethatchingThatchDepthInches',
  'dethatchingThatchMeasurementSource',
  'dethatchingThatchProbe1Inches',
  'dethatchingThatchProbe2Inches',
  'dethatchingThatchProbe3Inches',
  'dirtLF',
  'exclAdvanced',
  'exclAdvancedWireMesh',
  'exclCustomBirdBox',
  'exclMeshConcreteLF',
  'exclMeshSoftLF',
  'exclModerate',
  'exclSimple',
  'exclStandardBirdBox',
  'exclStandardWireMesh',
  'exclTileHighBirdBox',
  'extraCallbackCount',
  'fireAntAreaSqFt',
  'fleaComplexity',
  'fleaExterior',
  'fleaExteriorAreaSource',
  'fleaExteriorAreaSqFt',
  'fleaExteriorSourceSuspected',
  'fleaExteriorZones',
  'fleaOffer',
  'fleaOfferKey',
  'foamPoints',
  'foamRecurringFreq',
  'foamRecurringPoints',
  'footprintSqFt',
  'germanRoachCleanoutSelected',
  'germanRoachSeverity',
  'grassType',
  'includePreSlabWarrantyExtended',
  'labelConfirmed',
  'lawnFreq',
  'meshLinearFeet',
  'meshMeasuredOrEstimated',
  'meshSubstrate',
  'mosquitoDunkCount',
  'mosquitoPressure',
  'mosquitoProgram',
  'mosquitoStationCount',
  'offerKey',
  'oneTimeMosquitoDunkCount',
  'oneTimeMosquitoStationCount',
  'onetimeLawnType',
  'palmAppsPerYear',
  'palmDbhInches',
  'palmDiagnosisConfirmed',
  'palmHighDose',
  'palmInjection',
  'palmInjectionPalmCount',
  'palmIntervalMonths',
  'palmLabTestMode',
  'palmLargeDiameter',
  'palmLicensedApplicator',
  'palmNonstandardProduct',
  'palmProduct',
  'palmSelectedProduct',
  'palmSize',
  'palmStatus',
  'palmTreatmentCount',
  'palmTreatmentType',
  'palmsToTreat',
  'perimeterLF',
  'pestFreq',
  'plugArea',
  'plugSpacing',
  'preSlabJobContext',
  'preSlabLabelConfirmed',
  'preSlabProductKey',
  'preSlabSqFt',
  'preslabJobContext',
  'preslabLabelConfirmed',
  'preslabProductKey',
  'preslabSqft',
  'preslabVolume',
  'preslabWarranty',
  'productKey',
  'rawWoodSqFt',
  'recurringRoachSeverity',
  'recurringRoachType',
  'rgExclusionCompleted',
  'rgNoActivityAfterFinalCheck',
  'rgTrappingCompleted',
  'roachModifier',
  'roachSeverity',
  'roachType',
  'rodentTrappingEmergency',
  'rodentTrappingPlan',
  'routeDriveMinutes',
  'sanitationAccess',
  'sanitationArea',
  'sanitationDebris',
  'sanitationTier',
  'slabSqFt',
  'standaloneRoachSeverity',
  'standaloneRoachTreatment',
  'stingAggressive',
  'stingConfined',
  'stingHeight',
  'stingRemoval',
  'stingSpecies',
  'stingTier',
  'surfaceHeightFt',
  'surfaceLinearFt',
  'termiteFootprint',
  'termiteFootprintSqFt',
  'termiteOwnership',
  'termitePerimeter',
  'termitePerimeterLF',
  'termitePerimeterLf',
  'termiteScope',
  'thatchDepthInches',
  'thatchMeasurementSource',
  'thatchProbe1Inches',
  'thatchProbe2Inches',
  'thatchProbe3Inches',
  'tickAreaSqFt',
  'topDressArea',
  'trapOnlyActivationDate',
  'trapOnlyAttachedToCompletedTrappingJob',
  'trapOnlyExtraCallbackCount',
  'trapOnlyRenewalDate',
  'trapOnlyResponseCallbacksUsed',
  'trapOnlyRetainerBilling',
  'trapOnlyRetainerPlan',
  'treeShrubAccess',
  'treeShrubDensity',
  'treeShrubTier',
  'trenchDepthFt',
  'trenchingApplicationRate',
  'trenchingConcreteLF',
  'trenchingConcreteLf',
  'trenchingConcretePct',
  'trenchingConcreteVolumePadPct',
  'trenchingDepthFt',
  'trenchingDirtLF',
  'trenchingDirtLf',
  'trenchingEstimateFromFootprint',
  'trenchingLabelConfirmed',
  'trenchingPerimeterLF',
  'trenchingPerimeterLf',
  'trenchingProductKey',
  'trenchingTermiticideProductKey',
  'trenchingWarrantyTier',
  'upgradeToUnlimited',
  'urgency',
  'wallHeightFt',
  'wallLinearFt',
  'warrantyTier',
]);

const ALLOWED_PALM_INJECTION_SUBKEYS = new Set([
  'palmCount',
  'palmsToTreat',
  'palmTreatmentCount',
  'treatmentType',
  'product',
  'selectedProduct',
  'appsPerYear',
  'intervalMonths',
  'dbhInches',
  'largeDiameter',
  'highDose',
  'size',
  'status',
  'diagnosisConfirmed',
  'licensedApplicator',
  'nonstandardProduct',
  'labTestMode',
]);

const ALLOWED_V1_SERVICE_TOP_KEYS = new Set([
  'pest',
  'lawn',
  'treeShrub',
  'mosquito',
  'termiteBait',
  'termiteLiquid',
  'termiteAnnualPlan',
  'rodentBait',
  'rodentTrapping',
  'rodentExclusion',
  'rodentSanitation',
  'rodentDeadAnimal',
  'palmInjection',
  'foamRecurring',
  'misting',
  'onetimePest',
  'onetimeLawn',
  'onetimeFlea',
  'onetimeBoraCare',
  'onetimeBedBug',
  'onetimeFireAnt',
  'onetimeTick',
  'onetimeStinging',
  'onetimeRoach',
  'onetimeMosquito',
  'onetimePreSlab',
  'onetimeTrenching',
  'onetimeWdo',
  'dethatching',
  'topDressing',
  'plugging',
]);

const DISALLOWED_V1_SERVICE_SUBKEYS = new Set([
  'initialRoachPriceOverride',
  'standaloneRoachPriceOverride',
  'waiveInspection',
  'exclWaiveInspection',
  'customPricePerPalm',
  'palmCustomPricePerPalm',
  'subcontractCost',
  'bedbugSubcontractCost',
  'targetLawnGrossMargin',
  'lawnLaborMinutesBase',
  'lawnLaborMinutesPerK',
  'lawnMaterialCostPerK',
  'useLawnCostFloor',
  'managerApproved',
  'managerApprovalReason',
  'manualDiscount',
  'linePriceOverrides',
  'priceOverride',
]);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function pickAllowedKeys(source, allowSet) {
  if (!isPlainObject(source)) return {};
  const out = {};
  for (const key of Object.keys(source)) {
    if (allowSet.has(key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
}

function pickAllowedProfile(rawProfile) {
  return pickAllowedKeys(rawProfile, ALLOWED_PROFILE_KEYS);
}

function pickAllowedOptions(rawOptions, intake) {
  const picked = pickAllowedKeys(rawOptions, ALLOWED_ENGINE_OPTION_KEYS);
  if (isPlainObject(picked.palmInjection)) {
    picked.palmInjection = pickAllowedKeys(picked.palmInjection, ALLOWED_PALM_INJECTION_SUBKEYS);
  }
  return {
    ...picked,
    address: intake.submitted_address,
    existingCustomerId: intake.customer_id || undefined,
  };
}

function pickAllowedEngineRequest(rawReq, intake) {
  if (!isPlainObject(rawReq) || !isPlainObject(rawReq.profile)) return null;
  const selectedServices = Array.isArray(rawReq.selectedServices)
    ? rawReq.selectedServices.filter((s) => typeof s === 'string' && s.trim().length > 0)
    : [];
  return {
    profile: pickAllowedProfile(rawReq.profile),
    selectedServices,
    options: pickAllowedOptions(rawReq.options, intake),
  };
}

function sanitizeV1ServiceEntry(entry) {
  if (!isPlainObject(entry)) return entry;
  const clean = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!DISALLOWED_V1_SERVICE_SUBKEYS.has(k) && v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function pickAllowedEngineInputs(rawInputs, intake) {
  if (!isPlainObject(rawInputs) || !isPlainObject(rawInputs.services)) return null;
  const services = {};
  for (const key of Object.keys(rawInputs.services)) {
    if (ALLOWED_V1_SERVICE_TOP_KEYS.has(key) && rawInputs.services[key] !== undefined) {
      services[key] = sanitizeV1ServiceEntry(rawInputs.services[key]);
    }
  }
  if (Object.keys(services).length === 0) return null;
  return {
    address: intake.submitted_address,
    property: pickAllowedProfile(rawInputs.property),
    services,
    ...(typeof rawInputs.urgency === 'string' ? { urgency: rawInputs.urgency } : {}),
    ...(rawInputs.afterHours === true ? { afterHours: true } : {}),
  };
}

function buildWalkupCalculateBody(intake, rawBody = {}) {
  const selectedServices = Array.isArray(rawBody?.selectedServices)
    ? rawBody.selectedServices.filter((s) => typeof s === 'string' && s.trim().length > 0)
    : [];
  return {
    profile: pickAllowedProfile(rawBody?.profile),
    selectedServices,
    options: pickAllowedOptions(rawBody?.options, intake),
  };
}

function pickOptionalSaveMeta(rawBody) {
  const out = {};
  if (typeof rawBody?.serviceInterest === 'string') out.serviceInterest = rawBody.serviceInterest;
  if (typeof rawBody?.showOneTimeOption === 'boolean') out.showOneTimeOption = rawBody.showOneTimeOption;
  if (typeof rawBody?.expectedEditVersion === 'string') out.expectedEditVersion = rawBody.expectedEditVersion;
  if (typeof rawBody?.clientDraftId === 'string') out.clientDraftId = rawBody.clientDraftId;
  if (rawBody?.confirmAddress === true) out.confirmAddress = true;
  return out;
}

function buildWalkupTechSaveBody(intake, rawBody = {}, { leadIdForCreate = undefined } = {}) {
  const rawEd = isPlainObject(rawBody?.estimateData) ? rawBody.estimateData : {};
  const engineRequest = pickAllowedEngineRequest(rawEd.engineRequest, intake);
  const engineInputs = !engineRequest ? pickAllowedEngineInputs(rawEd.engineInputs, intake) : null;
  if (!engineRequest && !engineInputs) {
    return null;
  }
  return {
    customerId: intake.customer_id,
    leadId: leadIdForCreate,
    customerName: `${intake.submitted_first_name} ${intake.submitted_last_name}`.trim(),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || '',
    address: intake.submitted_address,
    billByInvoice: false,
    ...pickOptionalSaveMeta(rawBody),
    estimateData: engineRequest ? { engineRequest } : { engineInputs },
  };
}

module.exports = {
  ALLOWED_PROFILE_KEYS,
  ALLOWED_ENGINE_OPTION_KEYS,
  pickAllowedProfile,
  pickAllowedOptions,
  pickAllowedEngineRequest,
  pickAllowedEngineInputs,
  buildWalkupCalculateBody,
  buildWalkupTechSaveBody,
};
