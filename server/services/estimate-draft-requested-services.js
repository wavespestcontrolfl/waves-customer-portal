'use strict';

/**
 * Pure mapper from automated/external draft estimate data (where builder `inputs`
 * is null — e.g. lead_webhook, quote_wizard, or estimator_engine drafts) to the
 * Admin Estimate Builder's `svc*` checkboxes, `otLawnType`, and `areaAddOns`.
 */

// Canonical alphanumeric-only keys (lowercased, punctuation/underscores stripped).
const STRUCTURED_SERVICE_KEY_MAP = Object.freeze({
  pest: 'svcPest',
  pestcontrol: 'svcPest',
  commercialpest: 'svcPest',
  onetimepest: 'svcOnetimePest',
  lawn: 'svcLawn',
  lawncare: 'svcLawn',
  commerciallawn: 'svcLawn',
  onetimelawn: 'svcOnetimeLawn',
  lawnpestcontrol: 'svcOnetimeLawn',
  treeshrub: 'svcTs',
  commercialtreeshrub: 'svcTs',
  palm: 'svcInjection',
  palminjection: 'svcInjection',
  palmlethalbronzinglabtest: 'svcInjection',
  mosquito: 'svcMosquito',
  mosquitocontrol: 'svcMosquito',
  commercialmosquito: 'svcMosquito',
  mosquitomisting: 'svcMisting',
  onetimemosquito: 'svcOnetimeMosquito',
  termite: 'svcTermiteBait',
  termitebait: 'svcTermiteBait',
  termitebaitinstall: 'svcTermiteBait',
  termitebond: 'svcTermiteBait',
  termitestationrental: 'svcTermiteBait',
  commercialtermitebait: 'svcTermiteBait',
  wdo: 'svcWdo',
  wdoinspection: 'svcWdo',
  trenching: 'svcTrenching',
  onetimetrenching: 'svcTrenching',
  boracare: 'svcBoracare',
  preslabtermiticide: 'svcPreslab',
  preslabtermidor: 'svcPreslab',
  preslab: 'svcPreslab',
  foam: 'svcFoam',
  foamdrill: 'svcFoam',
  termitefoam: 'svcFoam',
  foamrecurring: 'svcFoamRecurring',
  termitefoamrecurring: 'svcFoamRecurring',
  rodentbait: 'svcRodentBait',
  rodentbaitsetup: 'svcRodentBait',
  commercialrodentbait: 'svcRodentBait',
  rodenttrapping: 'svcRodentTrap',
  rodenttrappingfollowup: 'svcRodentTrap',
  rodenttrappingfollowups: 'svcRodentTrap',
  rodenttrappingemergencysurcharge: 'svcRodentTrap',
  traponlyretainer: 'svcTrapOnlyRetainer',
  traponlysetup: 'svcTrapOnlyRetainer',
  traponlyextracallback: 'svcTrapOnlyRetainer',
  rodentexclusion: 'svcExclusion',
  exclusion: 'svcExclusion',
  exclusionv2: 'svcExclusion',
  rodentwiremesh: 'svcExclusion',
  rodentbirdboxes: 'svcExclusion',
  rodentbirdbox: 'svcExclusion',
  rodentplugging: 'svcExclusion',
  rodentguarantee: 'svcRodentGuarantee',
  rodentguaranteecombo: 'svcRodentGuarantee',
  sanitation: 'svcRodentSanitation',
  rodentsanitation: 'svcRodentSanitation',
  deadanimal: 'svcRodentDeadAnimal',
  deadanimalremoval: 'svcRodentDeadAnimal',
  rodentdeadanimalremoval: 'svcRodentDeadAnimal',
  germanroach: 'svcRoach',
  germanroachinitial: 'svcRoach',
  pestinitialroach: 'svcRoach',
  flea: 'svcFlea',
  fleapackage: 'svcFlea',
  fleaelimination: 'svcFlea',
  fleaexterior: 'svcFleaExterior',
  fireant: 'svcFireAnt',
  tickcontrol: 'svcTickControl',
  bedbug: 'svcBedbug',
  stinging: 'svcWasp',
  stingingv2: 'svcWasp',
  stinginginsect: 'svcWasp',
  stinginginsectv2: 'svcWasp',
  wasp: 'svcWasp',
  plugging: 'svcPlugging',
  lawnplugging: 'svcPlugging',
  topdressing: 'svcTopdress',
  dethatching: 'svcDethatch',
});

const ONE_TIME_LAWN_TYPE_MAP = Object.freeze({
  fert: 'FERT',
  fertilizer: 'FERT',
  fertilization: 'FERT',
  weed: 'WEED',
  pest: 'PEST',
  lawnpest: 'PEST',
  fungicide: 'FUNGICIDE',
});

const INTEREST_TEXT_RULES = Object.freeze([
  [/\b(pre[\s-]*slab|pre[\s-]*construction)\b/, () => 'svcPreslab'],
  [/\bwdo\b/, () => 'svcWdo'],
  [/\bbora[\s-]*care\b/, () => 'svcBoracare'],
  [/\btrench(ing)?\b/, () => 'svcTrenching'],
  [/\btermite\b/, () => 'svcTermiteBait'],
  [/\b(tree|shrub|ornamental)\b/, () => 'svcTs'],
  [/\bpalm\b/, () => 'svcInjection'],
  [/\b(mosquito\s*misting|misting\s*system)\b/, () => 'svcMisting'],
  [/\bmosquito\b/, (s) => (/\bone[\s-]*time\b/.test(s) ? 'svcOnetimeMosquito' : 'svcMosquito')],
  [/\b(german\s*roach|roach\s*cleanout)\b/, () => 'svcRoach'],
  [/\bbed\s*bug\b/, () => 'svcBedbug'],
  [/\b(wasp|hornet|yellow\s*jacket|stinging)\b/, () => 'svcWasp'],
  [/\bflea\b/, () => 'svcFlea'],
  [/\bfire\s*ant\b/, () => 'svcFireAnt'],
  [/\btick\b/, () => 'svcTickControl'],
  [/\bexclusion\b/, () => 'svcExclusion'],
  [/\b(rodent|rat|mice|mouse)\b/, (s) => (/\b(bait|monitor|station)\w*\b/.test(s) ? 'svcRodentBait' : 'svcRodentTrap')],
  [/\b(lawn|turf|fertiliz|weed|chinch|grass)\b/, (s) => (/\bone[\s-]*time\b/.test(s) ? 'svcOnetimeLawn' : 'svcLawn')],
  [/\b(pest|ant|spider|roach|cockroach|bug|insect|general)\b/, (s) => (/\bone[\s-]*time\b/.test(s) ? 'svcOnetimePest' : 'svcPest')],
]);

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

function applyOneTimeLawnSubtype(key, val, flags) {
  if (key === 'lawnpestcontrol') {
    flags.otLawnType = 'PEST';
    return;
  }
  if (key !== 'onetimelawn' || !val || typeof val !== 'object') return;
  const mapped = ONE_TIME_LAWN_TYPE_MAP[canonicalKey(val.treatmentType || val.type)];
  if (mapped && !flags.otLawnType) flags.otLawnType = mapped;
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
    const cb = STRUCTURED_SERVICE_KEY_MAP[key];
    if (cb) {
      flags[cb] = true;
      applyOneTimeLawnSubtype(key, val, flags);
    }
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
    if (key === 'areaaddonfireantyard') {
      flags.svcFireAnt = true;
      continue;
    }
    const cb = STRUCTURED_SERVICE_KEY_MAP[key];
    if (cb) {
      flags[cb] = true;
      applyOneTimeLawnSubtype(key, item, flags);
    }
  }
}

function applyOneTimeLawnTextSubtype(s, flags) {
  if (flags.otLawnType) return;
  if (/\b(pest|chinch|bug|insect|grub|webworm)\b/.test(s)) flags.otLawnType = 'PEST';
  else if (/\bweed\b/.test(s)) flags.otLawnType = 'WEED';
  else if (/\bfung/.test(s)) flags.otLawnType = 'FUNGICIDE';
}

function collectFromInterestSegment(segment, flags) {
  const s = String(segment || '').trim().toLowerCase();
  if (!s) return;
  for (const [pattern, pick] of INTEREST_TEXT_RULES) {
    if (pattern.test(s)) {
      const cb = pick(s);
      flags[cb] = true;
      if (cb === 'svcOnetimeLawn') applyOneTimeLawnTextSubtype(s, flags);
      return;
    }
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

function draftRequestedServicesFromEstimate(estimate, estData, inputs = null) {
  if (inputs) return null;
  const data = estData && typeof estData === 'object' ? estData : {};
  const flags = {};
  collectStructuredServices(data, flags);

  if (Object.keys(flags).length === 0) {
    const rawInterest = fallbackInterestText(estimate, data);
    if (rawInterest) {
      for (const segment of rawInterest.split(/[+,;/]|(?:\band\b)/i)) {
        collectFromInterestSegment(segment, flags);
      }
    }
  }

  return Object.keys(flags).length > 0 ? flags : null;
}

module.exports = {
  draftRequestedServicesFromEstimate,
  STRUCTURED_SERVICE_KEY_MAP,
};
