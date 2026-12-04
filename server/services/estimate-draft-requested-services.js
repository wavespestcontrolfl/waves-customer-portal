'use strict';

/**
 * Pure mapper from automated/external draft estimate data (where builder `inputs`
 * is null — e.g. lead_webhook, quote_wizard, or estimator_engine drafts) to the
 * Admin Estimate Builder's `svc*` service checkbox flags.
 *
 * Priority:
 *   1. Structured service objects (`estimate_data.services`,
 *      `estimate_data.automation.draftEstimateAutomation.services`,
 *      `estimate_data.engineInput.services`) and `manualQuoteLines`.
 *   2. Text fallback on `estimate.service_interest` ONLY when structured sources
 *      yield no flags.
 *
 * Returns a plain object like `{ svcLawn: true, svcPest: true }` or `null` when
 * no service can be inferred.
 */

const STRUCTURED_SERVICE_KEY_MAP = Object.freeze({
  pest: 'svcPest',
  pest_control: 'svcPest',
  commercial_pest: 'svcPest',
  onetimepest: 'svcOnetimePest',
  one_time_pest: 'svcOnetimePest',
  onetime_pest: 'svcOnetimePest',
  lawn: 'svcLawn',
  lawn_care: 'svcLawn',
  commercial_lawn: 'svcLawn',
  onetimelawn: 'svcOnetimeLawn',
  one_time_lawn: 'svcOnetimeLawn',
  onetime_lawn: 'svcOnetimeLawn',
  lawnpestcontrol: 'svcOnetimeLawn',
  lawn_pest_control: 'svcOnetimeLawn',
  treeshrub: 'svcTs',
  tree_shrub: 'svcTs',
  commercial_tree_shrub: 'svcTs',
  palminjection: 'svcInjection',
  palm_injection: 'svcInjection',
  mosquito: 'svcMosquito',
  mosquito_control: 'svcMosquito',
  commercial_mosquito: 'svcMosquito',
  onetimemosquito: 'svcOnetimeMosquito',
  one_time_mosquito: 'svcOnetimeMosquito',
  onetime_mosquito: 'svcOnetimeMosquito',
  termitebait: 'svcTermiteBait',
  termite_bait: 'svcTermiteBait',
  commercial_termite_bait: 'svcTermiteBait',
  wdo: 'svcWdo',
  wdo_inspection: 'svcWdo',
  trenching: 'svcTrenching',
  onetime_trenching: 'svcTrenching',
  boracare: 'svcBoracare',
  bora_care: 'svcBoracare',
  preslabtermiticide: 'svcPreslab',
  pre_slab_termiticide: 'svcPreslab',
  preslab: 'svcPreslab',
  pre_slab: 'svcPreslab',
  foam: 'svcFoam',
  termite_foam: 'svcFoam',
  foamrecurring: 'svcFoamRecurring',
  termite_foam_recurring: 'svcFoamRecurring',
  rodentbait: 'svcRodentBait',
  rodent_bait: 'svcRodentBait',
  commercial_rodent_bait: 'svcRodentBait',
  rodenttrapping: 'svcRodentTrap',
  rodent_trapping: 'svcRodentTrap',
  rodentexclusion: 'svcExclusion',
  rodent_exclusion: 'svcExclusion',
  exclusion: 'svcExclusion',
  rodentsanitation: 'svcRodentSanitation',
  rodent_sanitation: 'svcRodentSanitation',
  deadanimal: 'svcRodentDeadAnimal',
  dead_animal: 'svcRodentDeadAnimal',
  germanroach: 'svcRoach',
  german_roach: 'svcRoach',
  flea: 'svcFlea',
  flea_elimination: 'svcFlea',
  fireant: 'svcFireAnt',
  fire_ant: 'svcFireAnt',
  tickcontrol: 'svcTickControl',
  tick_control: 'svcTickControl',
  bedbug: 'svcBedbug',
  bed_bug: 'svcBedbug',
  stinginginsect: 'svcWasp',
  stinging_insect: 'svcWasp',
  plugging: 'svcPlugging',
  lawn_plugging: 'svcPlugging',
  topdressing: 'svcTopdress',
  top_dressing: 'svcTopdress',
  dethatching: 'svcDethatch',
});

const INTEREST_TEXT_RULES = Object.freeze([
  [/\b(pre[\s-]*slab|pre[\s-]*construction)\b/, () => 'svcPreslab'],
  [/\bwdo\b/, () => 'svcWdo'],
  [/\bbora[\s-]*care\b/, () => 'svcBoracare'],
  [/\btrench(ing)?\b/, () => 'svcTrenching'],
  [/\btermite\b/, () => 'svcTermiteBait'],
  [/\b(tree|shrub|ornamental)\b/, () => 'svcTs'],
  [/\bpalm\b/, () => 'svcInjection'],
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

function normalizeKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function mapKeyToCheckbox(rawKey) {
  const norm = normalizeKey(rawKey);
  if (!norm) return null;
  return STRUCTURED_SERVICE_KEY_MAP[norm] || STRUCTURED_SERVICE_KEY_MAP[norm.replace(/_/g, '')] || null;
}

function collectFromServiceMap(obj, flags) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  for (const [key, val] of Object.entries(obj)) {
    if (!val || val === false || (typeof val === 'object' && val.enabled === false)) continue;
    const cb = mapKeyToCheckbox(key);
    if (cb) flags[cb] = true;
  }
}

function collectFromLineArray(arr, flags) {
  if (!Array.isArray(arr)) return;
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const cb = mapKeyToCheckbox(item.service || item.serviceKey || item.key);
    if (cb) flags[cb] = true;
  }
}

function collectFromInterestSegment(segment, flags) {
  const s = String(segment || '').trim().toLowerCase();
  if (!s) return;
  for (const [pattern, pick] of INTEREST_TEXT_RULES) {
    if (pattern.test(s)) {
      flags[pick(s)] = true;
      return;
    }
  }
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

  const lists = [
    data.manualQuoteLines,
    data.result && data.result.recurring && data.result.recurring.services,
    data.result && data.result.oneTime && data.result.oneTime.items,
    data.engineResult && data.engineResult.recurring && data.engineResult.recurring.services,
    data.engineResult && data.engineResult.oneTime && data.engineResult.oneTime.items,
  ];
  for (const list of lists) collectFromLineArray(list, flags);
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
