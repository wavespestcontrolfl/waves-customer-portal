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
  palm: 'svcInjection',
  palminjection: 'svcInjection',
  palm_injection: 'svcInjection',
  palm_lethal_bronzing_lab_test: 'svcInjection',
  mosquito: 'svcMosquito',
  mosquito_control: 'svcMosquito',
  commercial_mosquito: 'svcMosquito',
  onetimemosquito: 'svcOnetimeMosquito',
  one_time_mosquito: 'svcOnetimeMosquito',
  onetime_mosquito: 'svcOnetimeMosquito',
  termite: 'svcTermiteBait',
  termitebait: 'svcTermiteBait',
  termite_bait: 'svcTermiteBait',
  termite_bait_install: 'svcTermiteBait',
  termite_bond: 'svcTermiteBait',
  termite_station_rental: 'svcTermiteBait',
  commercial_termite_bait: 'svcTermiteBait',
  wdo: 'svcWdo',
  wdo_inspection: 'svcWdo',
  trenching: 'svcTrenching',
  onetime_trenching: 'svcTrenching',
  boracare: 'svcBoracare',
  bora_care: 'svcBoracare',
  preslabtermiticide: 'svcPreslab',
  pre_slab_termiticide: 'svcPreslab',
  preslabtermidor: 'svcPreslab',
  pre_slab_termidor: 'svcPreslab',
  preslab: 'svcPreslab',
  pre_slab: 'svcPreslab',
  foam: 'svcFoam',
  foamdrill: 'svcFoam',
  foam_drill: 'svcFoam',
  termite_foam: 'svcFoam',
  foamrecurring: 'svcFoamRecurring',
  foam_recurring: 'svcFoamRecurring',
  termite_foam_recurring: 'svcFoamRecurring',
  rodentbait: 'svcRodentBait',
  rodent_bait: 'svcRodentBait',
  rodent_bait_setup: 'svcRodentBait',
  commercial_rodent_bait: 'svcRodentBait',
  rodenttrapping: 'svcRodentTrap',
  rodent_trapping: 'svcRodentTrap',
  rodent_trapping_followup: 'svcRodentTrap',
  rodent_trapping_followups: 'svcRodentTrap',
  rodent_trapping_emergency_surcharge: 'svcRodentTrap',
  traponlyretainer: 'svcTrapOnlyRetainer',
  trap_only_retainer: 'svcTrapOnlyRetainer',
  trap_only_setup: 'svcTrapOnlyRetainer',
  trap_only_extra_callback: 'svcTrapOnlyRetainer',
  rodentexclusion: 'svcExclusion',
  rodent_exclusion: 'svcExclusion',
  exclusion: 'svcExclusion',
  exclusionv2: 'svcExclusion',
  exclusion_v2: 'svcExclusion',
  rodentwiremesh: 'svcExclusion',
  rodent_wire_mesh: 'svcExclusion',
  rodentbirdboxes: 'svcExclusion',
  rodent_bird_boxes: 'svcExclusion',
  rodent_bird_box: 'svcExclusion',
  rodentplugging: 'svcExclusion',
  rodent_plugging: 'svcExclusion',
  rodentguarantee: 'svcRodentGuarantee',
  rodent_guarantee: 'svcRodentGuarantee',
  rodentguaranteecombo: 'svcRodentGuarantee',
  rodent_guarantee_combo: 'svcRodentGuarantee',
  sanitation: 'svcRodentSanitation',
  rodentsanitation: 'svcRodentSanitation',
  rodent_sanitation: 'svcRodentSanitation',
  deadanimal: 'svcRodentDeadAnimal',
  dead_animal: 'svcRodentDeadAnimal',
  deadanimalremoval: 'svcRodentDeadAnimal',
  dead_animal_removal: 'svcRodentDeadAnimal',
  rodent_dead_animal_removal: 'svcRodentDeadAnimal',
  germanroach: 'svcRoach',
  german_roach: 'svcRoach',
  germanroachinitial: 'svcRoach',
  german_roach_initial: 'svcRoach',
  pestinitialroach: 'svcRoach',
  pest_initial_roach: 'svcRoach',
  flea: 'svcFlea',
  flea_package: 'svcFlea',
  flea_elimination: 'svcFlea',
  fleaexterior: 'svcFleaExterior',
  flea_exterior: 'svcFleaExterior',
  fireant: 'svcFireAnt',
  fire_ant: 'svcFireAnt',
  area_addon_fire_ant_yard: 'svcFireAnt',
  tickcontrol: 'svcTickControl',
  tick_control: 'svcTickControl',
  bedbug: 'svcBedbug',
  bed_bug: 'svcBedbug',
  stinging: 'svcWasp',
  stingingv2: 'svcWasp',
  stinging_v2: 'svcWasp',
  stinginginsect: 'svcWasp',
  stinging_insect: 'svcWasp',
  stinging_insect_v2: 'svcWasp',
  wasp: 'svcWasp',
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
