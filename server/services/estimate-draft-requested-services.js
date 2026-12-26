'use strict';

/**
 * Pure mapper from automated/external draft estimate data (where builder `inputs`
 * is null — e.g. lead_webhook, quote_wizard, or estimator_engine drafts) to the
 * Admin Estimate Builder's `svc*` checkboxes, treatment subtypes, and `areaAddOns`.
 */

const { LAWN_TREATMENT_NOT_PICKED, mapServiceInterestToEstimateServices } = require('./lead-estimate-automation');
const { NEW_TERMITE_BAIT_OFFER } = require('./pricing-engine/new-termite-bait-offer');

// Canonical alphanumeric-only keys (lowercased, punctuation/underscores stripped), grouped by checkbox.
const SERVICE_KEY_GROUPS = Object.freeze([
  ['svcPest', ['pest', 'pestcontrol', 'commercialpest']],
  ['svcOnetimePest', ['onetimepest']],
  ['svcLawn', ['lawn', 'lawncare', 'commerciallawn']],
  ['svcOnetimeLawn', ['onetimelawn', 'lawnpestcontrol']],
  ['svcTs', ['treeshrub', 'commercialtreeshrub']],
  ['svcInjection', ['palm', 'palminjection', 'palmlethalbronzinglabtest']],
  ['svcMosquito', ['mosquito', 'mosquitocontrol', 'commercialmosquito']],
  ['svcMisting', ['mosquitomisting']],
  ['svcOnetimeMosquito', ['onetimemosquito']],
  ['svcTermiteBait', ['termite', 'termitebait', 'termitebaitinstall', 'termitebond', 'termitestationrental', 'commercialtermitebait']],
  ['svcWdo', ['wdo', 'wdoinspection']],
  ['svcTrenching', ['trenching', 'onetimetrenching']],
  ['svcBoracare', ['boracare']],
  ['svcPreslab', ['preslabtermiticide', 'preslabtermidor', 'preslab']],
  ['svcFoam', ['foam', 'foamdrill', 'termitefoam']],
  ['svcFoamRecurring', ['foamrecurring', 'termitefoamrecurring']],
  ['svcRodentBait', ['rodentbait', 'rodentbaitsetup', 'commercialrodentbait']],
  ['svcRodentTrap', ['rodenttrapping', 'rodenttrappingfollowup', 'rodenttrappingfollowups', 'rodenttrappingemergencysurcharge']],
  ['svcTrapOnlyRetainer', ['traponlyretainer', 'traponlysetup', 'traponlyextracallback']],
  ['svcExclusion', ['rodentexclusion', 'exclusion', 'exclusionv2', 'rodentwiremesh', 'rodentbirdboxes', 'rodentbirdbox', 'rodentplugging']],
  ['svcRodentGuarantee', ['rodentguarantee', 'rodentguaranteecombo']],
  ['svcRodentSanitation', ['sanitation', 'rodentsanitation']],
  ['svcRodentDeadAnimal', ['deadanimal', 'deadanimalremoval', 'rodentdeadanimalremoval', 'rodentdeadanimalsanitation']],
  ['svcRoach', ['germanroach', 'germanroachinitial']],
  ['svcFlea', ['flea', 'fleapackage', 'fleaelimination']],
  ['svcFleaExterior', ['fleaexterior']],
  ['svcFireAnt', ['fireant']],
  ['svcTickControl', ['tickcontrol']],
  ['svcBedbug', ['bedbug']],
  ['svcWasp', ['stinging', 'stingingv2', 'stinginginsect', 'stinginginsectv2', 'wasp']],
  ['svcPlugging', ['plugging', 'lawnplugging']],
  ['svcTopdress', ['topdressing']],
  ['svcDethatch', ['dethatching']],
]);
const STRUCTURED_SERVICE_KEY_MAP = Object.freeze(
  Object.fromEntries(SERVICE_KEY_GROUPS.flatMap(([cb, keys]) => keys.map((k) => [k, cb]))),
);

const ONE_TIME_LAWN_TYPE_MAP = Object.freeze({
  fert: 'FERT',
  fertilizer: 'FERT',
  fertilization: 'FERT',
  weed: 'WEED',
  pest: 'PEST',
  lawnpest: 'PEST',
  fungicide: 'FUNGICIDE',
});

const GERMAN_SEVERITY_MAP = Object.freeze({
  light: 'light',
  moderate: 'moderate',
  medium: 'moderate',
  heavy: 'heavy',
});

function canonicalKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function addAreaAddOnEntry(flags, entry) {
  const key = entry && typeof entry.key === 'string' ? entry.key.trim() : '';
  if (!key) return;
  if (!Array.isArray(flags.areaAddOns)) flags.areaAddOns = [];
  if (flags.areaAddOns.some((e) => e.key === key)) return;
  const item = { key };
  const area = Number(entry.areaSqFt);
  if (Number.isFinite(area) && area > 0) item.areaSqFt = area;
  if (typeof entry.grassType === 'string' && entry.grassType) item.grassType = entry.grassType;
  flags.areaAddOns.push(item);
}

function normalizedRoachModifier(raw) {
  const k = canonicalKey(raw);
  if (k === 'german') return 'GERMAN';
  if (k === 'regular' || k === 'native') return 'REGULAR';
  return null;
}

function applyServiceSubtypes(key, val, flags) {
  if (key === 'lawnpestcontrol') {
    flags.otLawnType = 'PEST';
    return;
  }
  if (!val || typeof val !== 'object') return;
  if (key === 'onetimelawn') {
    const mapped = ONE_TIME_LAWN_TYPE_MAP[canonicalKey(val.treatmentType || val.type)];
    if (mapped && !flags.otLawnType) flags.otLawnType = mapped;
    return;
  }
  if (['pest', 'pestcontrol'].includes(key)) {
    const mod = normalizedRoachModifier(val.roachType);
    if (mod) flags.roachModifier = mod;
    return;
  }
  if (['termite', 'termitebait'].includes(key)) {
    // The form opens on today's plan, so say which plan this draft was priced on. A draft keeps several copies of its
    // request and the visitor's own has no plan: a stamp on any copy decides, and a price with no stamp is the older quarterly one.
    const { plan } = NEW_TERMITE_BAIT_OFFER;
    const pricedAs = [val.annual, val.ann, val.monthly, val.mo].some((price) => Number(price) > 0) ? 'quarterly' : undefined;
    flags.termitePlan = [plan, 'quarterly'].find((sold) => [val.plan, flags.termitePlan, pricedAs].includes(sold));
    return;
  }
  if (key === 'germanroach' || key === 'germanroachinitial') {
    flags.roachType = 'GERMAN';
    const sev = GERMAN_SEVERITY_MAP[canonicalKey(val.severity)];
    if (sev) flags.germanRoachSeverity = sev;
  }
}

function markService(cb, key, val, flags) {
  flags[cb] = true;
  // The cleanup sold with a dead rodent removal: lose it and a regenerated draft drops the sanitation price.
  if (key === 'rodentdeadanimalsanitation' || val?.sanitation === 'light') flags.deadAnimalSanitation = true;
  applyServiceSubtypes(key, val, flags);
}

function applyPestInitialRoach(val, flags, { fromRequestMap = false } = {}) {
  const obj = val && typeof val === 'object' ? val : {};
  const explicitMod = normalizedRoachModifier(obj.roachType);
  const isStandalone = obj.standalone === true
    || (fromRequestMap && obj.standalone !== false)
    || (!fromRequestMap && obj.standalone !== false && !flags.svcPest);
  if (isStandalone) {
    flags.svcRoach = true;
    flags.roachType = explicitMod || flags.roachType || 'REGULAR';
  } else {
    flags.roachModifier = explicitMod || flags.roachModifier || 'REGULAR';
  }
}

function collectFromServiceMap(obj, flags) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  if (Array.isArray(obj.areaAddOns)) {
    for (const entry of obj.areaAddOns) addAreaAddOnEntry(flags, entry);
  }
  if (typeof obj.areaAddOnVisit === 'string' && obj.areaAddOnVisit && !flags.areaAddOnVisit) {
    flags.areaAddOnVisit = obj.areaAddOnVisit;
  }
  for (const [rawKey, val] of Object.entries(obj)) {
    if (!val || val === false || (typeof val === 'object' && val.enabled === false)) continue;
    const key = canonicalKey(rawKey);
    if (key === 'pestinitialroach') {
      applyPestInitialRoach(val, flags, { fromRequestMap: true });
      continue;
    }
    const cb = STRUCTURED_SERVICE_KEY_MAP[key];
    if (cb) markService(cb, key, val, flags);
  }
}

function collectAreaAddOnFromLine(item, flags) {
  const addOnKey = typeof item.addOnKey === 'string' ? item.addOnKey.trim() : '';
  if (!addOnKey) return false;
  if (addOnKey === 'fire_ant_yard' && flags.svcFireAnt) return true;
  addAreaAddOnEntry(flags, { key: addOnKey, areaSqFt: item.areaSqFt, grassType: item.grassType });
  if (typeof item.visitContext === 'string' && item.visitContext && !flags.areaAddOnVisit) {
    flags.areaAddOnVisit = item.visitContext;
  }
  return true;
}

function collectFromLineArray(arr, flags) {
  if (!Array.isArray(arr)) return;
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    if (collectAreaAddOnFromLine(item, flags)) continue;
    const key = canonicalKey(item.service || item.serviceKey || item.key);
    if (key === 'pestinitialroach') {
      applyPestInitialRoach(item, flags);
      continue;
    }
    if (key === 'areaaddonfireantyard') {
      flags.svcFireAnt = true;
      continue;
    }
    const cb = STRUCTURED_SERVICE_KEY_MAP[key];
    if (cb) markService(cb, key, item, flags);
  }
}

function collectStructuredLineLists(data, flags) {
  const result = data.result || {};
  const engResult = data.engineResult || {};
  const lists = [
    data.manualQuoteLines,
    result.lineItems,
    result.recurring && result.recurring.services,
    result.oneTime && result.oneTime.items,
    engResult.lineItems,
    engResult.recurring && engResult.recurring.services,
    engResult.oneTime && engResult.oneTime.items,
  ];
  for (const list of lists) collectFromLineArray(list, flags);
}

function collectStructuredServices(data, flags) {
  const auto = data.automation && data.automation.draftEstimateAutomation;
  const maps = [
    data.services,
    auto && auto.services,
    auto && auto.engineInput && auto.engineInput.services,
    data.engineInput && data.engineInput.services,
    data.engineInputs && data.engineInputs.services,
  ];
  for (const map of maps) collectFromServiceMap(map, flags);
  collectStructuredLineLists(data, flags);
}

function fallbackInterestText(estimate, data) {
  const auto = data.automation || {};
  const raw = (estimate && estimate.service_interest)
    || (auto.draftEstimateAutomation && auto.draftEstimateAutomation.serviceInterest)
    || (auto.leadEstimateAutomation && auto.leadEstimateAutomation.serviceInterest)
    || '';
  return String(raw).trim();
}

function collectFromInterestFallback(rawInterest, flags) {
  if (!rawInterest) return;
  // Mosquito misting system is distinct from recurring mosquito spray;
  // mapServiceInterestToEstimateServices does not model misting systems.
  if (/\b(mosquito\s*misting|misting\s*system)\b/i.test(rawInterest)
    && !/\b(no|not|without|don'?t\s+want|except)\s+(?:a\s+)?(?:mosquito\s*)?misting\b/i.test(rawInterest)) {
    flags.svcMisting = true;
    const remainder = rawInterest.replace(/\b(?:mosquito\s*)?misting(?:\s*system)?\b/gi, '').trim();
    if (!remainder) return;
    rawInterest = remainder;
  }
  const mapped = mapServiceInterestToEstimateServices(rawInterest);
  // A one-time lawn request with no treatment named still opens the form on that service, with the treatment to pick.
  if (mapped?.services && (mapped.supported === true || mapped.unsupportedReason === LAWN_TREATMENT_NOT_PICKED)) {
    collectFromServiceMap(mapped.services, flags);
  }
}

function draftRequestedServicesFromEstimate(estimate, estData, inputs = null) {
  if (inputs) return null;
  const data = estData && typeof estData === 'object' ? estData : {};
  const flags = {};
  collectStructuredServices(data, flags);

  if (Object.keys(flags).length === 0) {
    collectFromInterestFallback(fallbackInterestText(estimate, data), flags);
  }
  // Bait asked for and never priced (a quote on request): a new quote, so today's plan.
  if ('termitePlan' in flags) flags.termitePlan ||= NEW_TERMITE_BAIT_OFFER.plan;

  return Object.keys(flags).length > 0 ? flags : null;
}

module.exports = {
  draftRequestedServicesFromEstimate,
  STRUCTURED_SERVICE_KEY_MAP,
};
