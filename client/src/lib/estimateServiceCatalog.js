// Every service the estimate tool prices, by the names people use for it. One list drives both the
// search list in the box and what the box understands when somebody talks (lib/estimateSpeech.js).
// Prices never live here: the server prices the form these keys switch on.
//
// key      the form switch the estimate tool already uses
// lines    the server's line names for this service, to find its price
// short    its name inside its own group's list, where the group already says the rest
// say      other words for it; the label itself always counts
// ask      what the server cannot price without, asked one at a time
// change   what a tap on the row offers; with `spokenOnly` the row does not ask, and saying the count still sets it
// size     'home' or 'lawn': the measurement this price needs
// details  true when the full form holds more than the row can show
// plan     true for a plan with no one-time version
// once     the one-time version of a plan ("just one time")
// commercial  what differs on a commercial property (flat plans with their own line names and visit counts)
// flag     the availability switch that must be on for this service to be offered

import { ONE_TIME_LAWN_TREATMENTS } from './oneTimeLawnTreatment';
import { BEETLE_QUESTIONS, beetleSoldAsBoraCare } from './beetleEstimate';

const freq = (field, options) => ({ field, label: 'How many a year?', options });
// Pest, lawn and shrub plans at a home: the customer picks from the plans we sell on their own estimate.
const spokenFreq = (field, options) => ({ ...freq(field, options), spokenOnly: true });
const perYear = (...counts) => counts.map((n) => ({ value: String(n), label: String(n), count: n }));

const MOSQUITO_PROGRAM = {
  field: 'mosquitoProgram',
  label: 'How many a year?',
  options: [{ value: 'seasonal9', label: '9', count: 9 }, { value: 'monthly12', label: '12', count: 12 }],
};
const LAWN_TREATMENT = { field: 'otLawnType', label: 'Treatment', options: ONE_TIME_LAWN_TREATMENTS.map(({ value, label }) => ({ value, label })) };
const PALMS = { field: 'palmTreatmentCount', label: 'How many palms?', number: true, unless: (form) => Number(form.palmCount) > 0 };
const DRILL_POINTS = [['5', '1 to 5'], ['10', '6 to 10'], ['15', '11 to 15'], ['20', 'Over 15']].map(([value, label]) => ({ value, label }));
const NEEDS_DETAILS = (label, ready) => ({ label, details: true, ready });

// The visit counts of a commercial plan. Pest and rodent plans start from the kind of business.
const BUSINESS = { field: 'commercialRiskType', label: 'What kind of business?', options: [
  ['office_low', 'Office'], ['retail_standard', 'Retail'], ['restaurant_food', 'Restaurant'], ['warehouse_distribution', 'Warehouse'],
  ['healthcare_childcare', 'Health or childcare'], ['hotel_resort', 'Hotel'], ['multifamily', 'Apartments'], ['hoa_common_area', 'HOA'],
].map(([value, label]) => ({ value, label })) };
const COMMERCIAL_PEST = freq('commercialPestCadence', [['quarterly', 4], ['bimonthly', 6], ['monthly', 12]].map(([value, count]) => ({ value, label: String(count), count })));
const COMMERCIAL_LAWN = freq('commercialLawnCadence', perYear(4, 6, 8, 10, 12).map((option) => (option.count === 8 ? { ...option, value: '' } : option)));

export const SERVICE_GROUPS = ['Lawn', 'Mosquito', 'Pest', 'Rodent', 'Termite', 'Tree and shrub'];

export const ESTIMATE_SERVICES = [
  { key: 'svcPest', label: 'Recurring pest control', group: 'Pest', lines: ['pest_control'], size: 'home',
    say: ['pest control', 'pest', 'pests', 'general pest', 'bugs', 'bug spray', 'insects', 'ants', 'ant', 'spiders', 'spider', 'silverfish', 'earwigs'],
    change: spokenFreq('pestFreq', perYear(4, 6, 12)), once: 'svcOnetimePest',
    commercial: { lines: ['commercial_pest'], ask: [BUSINESS], change: COMMERCIAL_PEST } },
  { key: 'svcOnetimePest', label: 'One-time pest control', group: 'Pest', lines: ['one_time_pest'], size: 'home',
    say: ['one time pest', 'one time spray', 'single pest treatment', 'just once pest'] },
  { key: 'svcRoach', label: 'Cockroach treatment', short: 'Cockroaches', group: 'Pest', lines: ['german_roach', 'german_roach_initial', 'pest_initial_roach', 'vehicle_german_roach'], size: 'home',
    change: { field: 'roachPlace', label: 'Where?', options: [{ value: 'HOME', label: 'Home' }, { value: 'VEHICLE', label: 'Vehicle' }] },
    say: ['roach', 'roaches', 'cockroach', 'cockroaches', 'german roach', 'german roaches', 'palmetto bugs'],
    commercial: { change: null, ask: [
      { field: 'roachType', label: 'Which roach?', always: true, options: [{ value: 'GERMAN', label: 'German' }, { value: 'REGULAR', label: 'Other' }] },
    ] } },
  { key: 'svcFlea', label: 'Flea control', short: 'Fleas', group: 'Pest', lines: ['flea_package'], size: 'home', details: true,
    say: ['flea', 'fleas'] },
  { key: 'svcBedbug', label: 'Bed bug treatment', short: 'Bed bugs', group: 'Pest', lines: ['bed_bug'], details: true,
    say: ['bed bug', 'bed bugs', 'bedbug', 'bedbugs'],
    ask: [{ field: 'bedbugRooms', label: 'How many rooms?', always: true, number: true }] },
  { key: 'svcBeetle', label: 'Powderpost beetle treatment', short: 'Powderpost beetles', group: 'Pest', lines: ['powderpost_beetle'], details: true,
    linesFor: (form) => (beetleSoldAsBoraCare(form) ? ['bora_care'] : ['powderpost_beetle']),
    say: ['powderpost beetle', 'powderpost beetles', 'powder post beetle', 'powder post beetles', 'wood beetles'],
    ask: BEETLE_QUESTIONS },
  { key: 'svcWasp', label: 'Bee and wasp nest removal', short: 'Bees and wasps', group: 'Pest', lines: ['stinging_insect'], details: true,
    say: ['bee', 'bees', 'wasp', 'wasps', 'hornet', 'hornets', 'yellow jackets', 'nest removal', 'wasp nest', 'stinging insects', 'mud daubers'] },
  { key: 'svcFireAnt', label: 'Fire ant yard treatment', group: 'Pest', lines: ['area_addon_fire_ant_yard'], flag: 'notSold', details: true, size: 'lawn',
    say: ['fire ant', 'fire ants'] },
  { key: 'svcTickControl', label: 'Tick control', group: 'Pest', lines: ['tick_control'], flag: 'notSold', details: true, size: 'lawn',
    say: ['tick', 'ticks'] },

  { key: 'svcLawn', label: 'Recurring lawn care', group: 'Lawn', lines: ['lawn_care'], size: 'lawn',
    say: ['lawn care', 'lawn', 'grass', 'turf', 'fertilizer program', 'weeds', 'weed control', 'lawn program'],
    change: spokenFreq('lawnFreq', perYear(9, 12)), once: 'svcOnetimeLawn',
    commercial: { lines: ['commercial_lawn'], change: COMMERCIAL_LAWN } },
  { key: 'svcOnetimeLawn', label: 'One-time lawn care', group: 'Lawn', lines: ['one_time_lawn'], size: 'lawn',
    say: ['one time lawn', 'one time fertilizer', 'single lawn treatment'],
    ask: [LAWN_TREATMENT], change: LAWN_TREATMENT, commercial: { ask: [], change: null } },
  { key: 'svcPlugging', label: 'Lawn plugging', group: 'Lawn', lines: ['plugging'], details: true,
    say: ['plugging', 'plugs', 'sod plugs', 'grass plugs'],
    ask: [{ field: 'plugArea', label: 'How many sq ft to plug?', number: true }] },
  { key: 'svcTs', plan: true, label: 'Tree and shrub care', group: 'Tree and shrub', lines: ['tree_shrub'], details: true,
    say: ['tree and shrub', 'trees and shrubs', 'tree shrub', 'trees', 'shrubs', 'shrub', 'bushes', 'hedges', 'ornamentals', 'landscape beds'],
    change: spokenFreq('tsTier', [{ value: 'standard', label: '6', count: 6 }]),
    commercial: { lines: ['commercial_tree_shrub'], change: null } },
  { key: 'svcBedWeedPlan', plan: true, label: 'Bed weed control', group: 'Tree and shrub', lines: ['bed_weed_control'], flag: 'bedWeeds',
    say: ['bed weed control', 'bed weeds', 'weeds in the beds', 'flower bed weeds'],
    ask: [{ field: 'bedArea', label: 'How many sq ft are the beds?', number: true }] },
  { key: 'svcInjection', plan: true, label: 'Palm injection', group: 'Tree and shrub', lines: ['palm_injection'], details: true,
    say: ['palm', 'palms', 'palm injections', 'palm tree', 'palm trees', 'inject the palms'], ask: [PALMS] },

  { key: 'svcMosquito', label: 'Recurring mosquito control', group: 'Mosquito', lines: ['mosquito'], details: true,
    say: ['mosquito control', 'mosquito', 'mosquitoes', 'mosquitos', 'skeeters', 'no see ums', 'mosquito program'],
    ask: [{ ...MOSQUITO_PROGRAM, always: true }], change: MOSQUITO_PROGRAM, once: 'svcOnetimeMosquito',
    commercial: { lines: ['commercial_mosquito'], ask: [], change: null } },
  { key: 'svcOnetimeMosquito', label: 'One-time mosquito control', group: 'Mosquito', lines: ['one_time_mosquito'],
    say: ['one time mosquito', 'event mosquito', 'party spray', 'single mosquito treatment'] },
  { key: 'svcMisting', plan: true, label: 'Mosquito misting system', group: 'Mosquito', lines: ['mosquito_misting', 'mosquito_misting_installation'], flag: 'misting', details: true,
    say: ['misting', 'misting system', 'mister'] },

  { key: 'svcTermiteBait', plan: true, label: 'Termite bait stations', short: 'Bait stations', group: 'Termite', lines: ['termite_bait', 'termite_station_rental'], size: 'home', details: true,
    say: ['termite', 'termites', 'termite bait', 'termite stations', 'termite control', 'trelona', 'advance stations'],
    commercial: { lines: ['commercial_termite_bait'] } },
  { key: 'svcWdo', label: 'WDO inspection', group: 'Termite', lines: ['wdo_inspection'], size: 'home',
    say: ['wdo', 'w d o', 'termite inspection', 'wood destroying organism', 'termite letter', 'real estate inspection'] },
  { key: 'svcTrenching', label: 'Termite trenching', short: 'Trenching', group: 'Termite', lines: ['trenching'], details: true,
    say: ['trenching', 'trench', 'liquid termite', 'termidor treatment'],
    ask: [NEEDS_DETAILS('Trenching needs the length of the trench', (form) => Number(form.trenchingPerimeterLF) > 0 || form.trenchingEstimateFromFootprint === true)] },
  { key: 'svcBoracare', label: 'Bora-Care wood treatment', short: 'Bora-Care', group: 'Termite', lines: ['bora_care'], details: true,
    say: ['bora care', 'boracare', 'wood treatment'],
    ask: [NEEDS_DETAILS('Bora-Care needs the attic or wood size', (form) => Number(form.boracareSqft) > 0 || Number(form.boracareSurfaceLinearFt) > 0)] },
  { key: 'svcPreslab', label: 'Slab pre-treat', group: 'Termite', lines: ['pre_slab_termiticide'], details: true,
    say: ['pre slab', 'preslab', 'pre treat', 'pretreat', 'slab treatment', 'new construction termite'],
    ask: [
      { field: 'preslabSqft', label: 'How many sq ft is the slab?', number: true, when: (form) => form.preslabJobType !== 'footers' },
      { field: 'preslabFooterFt', label: 'How many ft of footer?', number: true, when: (form) => form.preslabJobType === 'footers' },
    ] },
  { key: 'svcFoam', label: 'Termite foam', short: 'Foam', group: 'Termite', lines: ['foam_drill'], details: true,
    say: ['foam', 'foam treatment', 'drill and foam', 'termite foam'],
    ask: [{ field: 'foamPoints', label: 'How many drill points?', always: true, options: DRILL_POINTS }] },
  { key: 'svcFoamRecurring', plan: true, label: 'Recurring termite foam', short: 'Recurring foam', group: 'Termite', lines: ['foam_recurring'], details: true,
    say: ['recurring foam', 'foam plan'],
    ask: [{ field: 'foamRecurringPoints', label: 'How many drill points?', always: true, options: DRILL_POINTS }] },

  { key: 'svcRodentBait', plan: true, label: 'Rodent bait stations', short: 'Bait stations', group: 'Rodent', lines: ['rodent_bait'], size: 'home',
    say: ['rodent', 'rodents', 'rodent bait', 'rat bait', 'mouse bait', 'bait boxes', 'rodent stations', 'rodent control'],
    commercial: { lines: ['commercial_rodent_bait'], ask: [BUSINESS] } },
  { key: 'svcRodentTrap', label: 'Rodent trapping', short: 'Trapping', group: 'Rodent', lines: ['rodent_trapping', 'rodent_trapping_emergency_surcharge', 'rodent_trapping_followup'], size: 'home', details: true,
    say: ['trapping', 'traps', 'rat', 'rats', 'mouse', 'mice', 'rat traps', 'mouse traps', 'trap only', 'trap monitoring', 'declined exclusion'] },
  { key: 'svcTrapOnlyRetainer', plan: true, label: 'Trap-only monitoring', group: 'Rodent', lines: ['trap_only_retainer'], flag: 'notSold', details: true, say: [] },
  { key: 'svcExclusion', label: 'Rodent exclusion', short: 'Exclusion', group: 'Rodent', lines: ['rodent_exclusion'], details: true,
    say: ['exclusion', 'seal up', 'seal the house', 'close the holes', 'rodent proofing', 'entry points'],
    ask: [NEEDS_DETAILS('Exclusion needs the openings to seal', hasExclusionScope)] },
  { key: 'svcRodentSanitation', label: 'Rodent sanitation', short: 'Sanitation', group: 'Rodent', lines: ['rodent_sanitation'], details: true,
    say: ['sanitation', 'droppings cleanup', 'attic cleanup', 'rodent cleanup'],
    ask: [{ field: 'sanitationArea', label: 'How many sq ft to clean?', number: true },
      { field: 'sanitationDebris', label: 'How many cubic feet of debris to haul away? Enter 0 for none.', number: true, zero: true }] },
  { key: 'svcRodentDeadAnimal', label: 'Dead rodent removal', group: 'Rodent', lines: ['rodent_dead_animal_removal', 'rodent_dead_animal_sanitation'], flag: 'deadAnimal', details: true,
    say: ['dead animal', 'dead rat', 'dead rodent', 'dead mouse'],
    ask: [NEEDS_DETAILS('Dead rodent removal needs where it is', (form) => Boolean(form.deadAnimalAccess))] },
  { key: 'svcRodentGuarantee', label: 'Rodent guarantee', short: 'Guarantee', group: 'Rodent', lines: ['rodent_guarantee'], details: true,
    say: ['rodent warranty'],
    ask: [NEEDS_DETAILS('The guarantee needs three checks first', (form) => Boolean(form.rgTrappingCompleted && form.rgExclusionCompleted && form.rgNoActivityAfterFinalCheck))] },
];

// What the price request sends: whole spots and feet, and eave footage only while the roof is barrel tile.
function hasExclusionScope(form) {
  return form.exclSealScope === 'whole_home' || (form.exclRoofStyle === 'barrel_tile' && Number(form.exclBarrelEaveFt) > 0)
    || Object.keys(form).some((key) => /^excl(Standard|Advanced|TileHigh|Custom|Mesh)/.test(key) && parseInt(form[key], 10) > 0);
}

export const serviceByKey = (key) => ESTIMATE_SERVICES.find((service) => service.key === key);

// The service as it is sold at this property.
export const serviceAt = (service, commercial) => (commercial && service.commercial ? { ...service, ...service.commercial } : service);

// What this estimate may offer now. A service already on the estimate always stays in the list, one no longer sold (`notSold`) too.
export function offeredServices(flags = {}, form = {}) {
  return ESTIMATE_SERVICES.filter((service) => !service.flag || flags[service.flag] === true || form[service.key] === true);
}

export const selectedServices = (form, commercial) => ESTIMATE_SERVICES.filter((service) => form[service.key] === true
  || (service.key === 'svcFlea' && form.svcFleaExterior === true))
  .map((service) => serviceAt(service.linesFor ? { ...service, lines: service.linesFor(form) } : service, commercial));

// The first thing the server cannot price this service without. `answered` holds the questions somebody
// answered on this screen ("svcMosquito.mosquitoProgram"), for fields the form fills with a guess.
export function openQuestion(service, form, answered) {
  return (service.ask || []).find((question) => {
    if (question.details) return !question.ready(form);
    if (question.when && !question.when(form)) return false;
    if (question.always && !answered.has(`${service.key}.${question.field}`)) return true;
    if (question.unless?.(form)) return false;
    if (question.zero) return String(form[question.field] ?? '').trim() === '';
    return question.number ? !(Number(form[question.field]) > 0) : !form[question.field];
  }) || null;
}

// The plan is priced from the size of the beds, and only a size somebody can see on the form.
export const bedWeedBlock = (form) => (form.svcBedWeedPlan && !(Number(form.bedArea) > 0) ? 'Enter the bed area for Bed Weed Control.' : '');
export const bedWeedOption = (form) => (form.svcBedWeedPlan ? { bedWeedAreaSqFt: Number(form.bedArea) } : {});

// Sanitation and exclusion get no price until their size is in (owner 2026-12-27, "these need to be mandated").
export function rodentDetailsBlock(form) {
  for (const service of ['svcRodentSanitation', 'svcExclusion'].filter((key) => form[key]).map(serviceByKey)) {
    const missing = openQuestion(service, form, new Set());
    if (missing) return missing.details ? missing.label : `${service.label}: ${missing.label}`;
  }
  return '';
}
