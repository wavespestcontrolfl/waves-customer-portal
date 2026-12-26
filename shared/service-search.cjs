'use strict';

// Canonical service-catalog search, curated search-only aliases, and picker
// ranking shared across Express (service-library.js) and React pickers.
//
// Aliases are search-only — never persisted to DB columns, snapshots, /book,
// estimator inputs, or the appointment tagger.
//
// Owner rulings 2026-09-28 / 2026-11-28 / 2026-12-02 ("all rec"):
// - Booking pickers drop hidden `description` and raw `service_key` from
//   matching so words like "annual inspection" inside bond descriptions never
//   hijack `termite insp` or `rodent insp`.
// - `wdo_inspection` matches `termite` searches via alias and ALWAYS carries a
//   display-only paid closing-report label (`Paid · Real Estate Form 13645`) so
//   paid WDO reports are never confused with the free WaveGuard member check.
// - Searching termite inspection also shows a non-clickable reminder that the
//   WaveGuard member free annual termite inspection stays on-request.

const {
  cleanSearchInput,
  normalizeSearchText,
  joinHyphenApostropheText,
  tokenizeSearch,
  matchesWordStartInOrder,
  matchesAllWordStarts,
  countWordStartHits,
  matchesAllTokensInText,
} = require('./search-query.cjs');

const SERVICE_SEARCH_ALIASES = Object.freeze({
  wdo_inspection: [
    'termite', 'termite letter', 'clearance letter', '13645',
    'real estate', 'closing', 'wood destroying', 'wdo',
  ],
  lawn_inspection: [
    'lawn', 'pest', 'inspection', 'walkthrough', 'estimate', 'consult', 'assessment',
  ],
  cockroach_control: ['roach', 'roaches', 'palmetto', 'american roach'],
  german_roach: ['cockroach', 'cockroaches', 'roach', 'roaches', 'cleanout'],
  vehicle_german_roach: ['car', 'truck', 'van', 'cockroach', 'auto'],
  vehicle_roach_addon: ['car', 'truck', 'van', 'cockroach', 'auto'],
  lawn_care_monthly: ['fert', 'fertilization', 'fertilizer', 'turf'],
  lawn_care_recurring: ['fert', 'fertilization', 'fertilizer', 'turf'],
  lawn_care_6week: ['fert', 'fertilization', 'fertilizer', 'turf'],
  lawn_care_quarterly: ['fert', 'fertilization', 'fertilizer', 'turf'],
  lawn_care_one_time: ['fert', 'fertilization', 'fertilizer', 'turf'],
  tree_shrub_program: ['t&s', 'ts', 'ornamental', 'shrubs', 'trees', 'fert'],
  tree_shrub_quarterly: ['t&s', 'ts', 'ornamental', 'shrubs', 'trees', 'fert'],
  tree_shrub_6week: ['t&s', 'ts', 'ornamental', 'shrubs', 'trees', 'fert'],
  area_addon_bed_pre_emergent: ['mulch', 'beds', 'landscape', 'preemergent', 'lawn', 'weeds'],
  area_addon_hardscape_weed: ['paver', 'pavers', 'shell', 'rock', 'driveway', 'patio', 'lawn', 'weeds'],
  area_addon_web_sweep: ['cobweb', 'cobwebs', 'spider', 'spiders', 'lanai', 'pool cage'],
  bee_wasp_removal: ['hornet', 'hornets', 'yellow jacket', 'yellowjacket', 'carpenter bee', 'wasp', 'bees'],
  rodent_bird_box: ['soffit', 'eave', 'roof', 'birdbox', 'exclusion'],
  rodent_exclusion: ['rat', 'rats', 'mice', 'mouse', 'trapping'],
  rodent_exclusion_only: ['rat', 'rats', 'mice', 'mouse'],
  rodent_trapping: ['rat', 'rats', 'mice', 'mouse'],
  rodent_inspection: ['rat', 'rats', 'mice', 'mouse'],
  rodent_dead_animal_removal: ['smell', 'odor', 'treatment', 'carcass', 'dead', 'animal', 'rat', 'rats', 'mice', 'mouse'],
  rodent_dead_animal_sanitation: ['smell', 'odor', 'cleanup', 'carcass', 'dead', 'animal', 'rat', 'rats', 'mice', 'mouse'],
  mosquito_misting_system: ['mist', 'misting', 'nozzle', 'tank'],
  mosquito_misting_install: ['mist', 'misting', 'nozzle', 'tank'],
  mosquito_misting_service: ['mist', 'misting', 'nozzle', 'tank'],
  mosquito_misting_refill: ['mist', 'misting', 'nozzle', 'tank'],
  bora_care: ['boracare', 'borate', 'wood', 'beetle', 'termite'],
  foam_drill: ['drywood', 'spot foam', 'drill'],
  foam_recurring: ['drywood', 'spot foam', 'drill'],
  termite_slab_pretreat: ['preslab', 'pre-slab', 'new construction', 'slab'],
  termite_pretreatment: ['preslab', 'pre-slab', 'new construction', 'slab'],
  flea_tick: ['fleas'],
  tick_control: ['ticks'],
  wildlife_trapping: ['raccoon', 'opossum', 'possum', 'armadillo', 'squirrel'],
  fire_ant: ['ants', 'mounds', 'fireants'],
  area_addon_fire_ant_yard: ['ants', 'mounds', 'fireants'],
  palm_injection: ['palms', 'lethal bronzing', 'trunk'],
  palm_injection_semiannual: ['palms', 'lethal bronzing', 'trunk'],
  dethatching: ['turf', 'grass', 'sod'],
  plugging: ['turf', 'grass', 'sod'],
  top_dressing: ['turf', 'grass', 'sod'],
  lawn_soil_test: ['turf', 'grass', 'sod'],
  waveguard_membership: ['wg', 'bundle', 'bronze', 'silver', 'gold', 'platinum'],
  waveguard_initial_setup: ['wg', 'bundle', 'bronze', 'silver', 'gold', 'platinum'],
});

const WDO_PICKER_SUBTITLE = 'Paid · Real Estate Form 13645';
const MEMBER_TERMITE_INSPECTION_HINT =
  'WaveGuard member free annual termite inspection stays on-request (not directly bookable yet).';

const TERMITE_INSPECTION_WORDS = ['inspection', 'inspect', 'check', 'member', 'free'];

function aliasesForServiceKey(serviceKey) {
  return SERVICE_SEARCH_ALIASES[serviceKey] || [];
}

function servicePickerSubtitle(service) {
  if (!service) return null;
  if (service.service_key === 'wdo_inspection') return WDO_PICKER_SUBTITLE;
  return null;
}

function isTermiteInspectionSearch(query) {
  const tokens = tokenizeSearch(query);
  if (tokens.length < 2) return false;
  const hasTermite = tokens.some(
    (tok) => (tok.length >= 4 && 'termite'.startsWith(tok)) || tok.startsWith('termite'),
  );
  if (!hasTermite) return false;
  return tokens.some(
    (tok) => tok.length >= 3 && TERMITE_INSPECTION_WORDS.some((w) => w.startsWith(tok)),
  );
}

function buildServiceHaystack(service, includeDescription) {
  const nameNorm = normalizeSearchText(service?.name);
  const nameJoined = joinHyphenApostropheText(service?.name);
  const nameWords = nameNorm ? nameNorm.split(' ') : [];
  const nameJoinedWords = nameJoined ? nameJoined.split(' ') : [];
  const shortNorm = normalizeSearchText(service?.short_name);
  const shortJoined = joinHyphenApostropheText(service?.short_name);
  const catNorm = normalizeSearchText(service?.category);
  const aliasRaw = aliasesForServiceKey(service?.service_key).join(' ');
  const aliasNorm = normalizeSearchText(aliasRaw);
  const aliasJoined = joinHyphenApostropheText(aliasRaw);
  const coreText = [nameNorm, nameJoined, shortNorm, shortJoined, catNorm].filter(Boolean).join(' ');
  const pickerText = [coreText, aliasNorm, aliasJoined].filter(Boolean).join(' ');
  const descNorm = includeDescription ? normalizeSearchText(service?.description) : '';
  const keyNorm = includeDescription ? normalizeSearchText(service?.service_key) : '';
  const subNorm = includeDescription ? normalizeSearchText(service?.subcategory) : '';
  const fullText = includeDescription
    ? [pickerText, descNorm, keyNorm, subNorm].filter(Boolean).join(' ')
    : pickerText;
  return { nameNorm, nameJoined, nameWords, nameJoinedWords, coreText, pickerText, fullText };
}

function resolveTier(hay, queryNorm, tokens, includeDescription) {
  if (
    hay.nameNorm === queryNorm
    || hay.nameNorm.startsWith(queryNorm)
    || hay.nameJoined === queryNorm
    || hay.nameJoined.startsWith(queryNorm)
  ) return 0;
  if (
    matchesWordStartInOrder(hay.nameWords, tokens)
    || matchesWordStartInOrder(hay.nameJoinedWords, tokens)
  ) return 1;
  if (
    matchesAllWordStarts(hay.nameWords, tokens)
    || matchesAllWordStarts(hay.nameJoinedWords, tokens)
    || matchesAllTokensInText(hay.nameNorm, tokens)
    || matchesAllTokensInText(hay.nameJoined, tokens)
  ) return 2;
  if (matchesAllTokensInText(hay.coreText, tokens)) return 3;
  if (matchesAllTokensInText(hay.pickerText, tokens)) return 4;
  if (includeDescription && matchesAllTokensInText(hay.fullText, tokens)) return 5;
  return null;
}

function scoreServiceMatch(service, query, { includeDescription = false } = {}) {
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return { tier: 0, titleWordHits: 0 };
  const queryNorm = normalizeSearchText(cleaned);
  const tokens = queryNorm ? queryNorm.split(' ') : [];
  if (!tokens.length) return null;

  const hay = buildServiceHaystack(service, includeDescription);
  const tier = resolveTier(hay, queryNorm, tokens, includeDescription);
  if (tier == null) return null;
  const titleWordHits = Math.max(
    countWordStartHits(hay.nameWords, tokens),
    countWordStartHits(hay.nameJoinedWords, tokens),
  );
  return { tier, titleWordHits };
}

function compareCatalogOrder(a, b) {
  const orderA = a?.sort_order ?? 999;
  const orderB = b?.sort_order ?? 999;
  if (orderA !== orderB) return orderA - orderB;
  return String(a?.name || '').localeCompare(String(b?.name || ''));
}

function filterAndRankServices(services, query, { includeDescription = false } = {}) {
  const list = Array.isArray(services) ? services : [];
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return [...list].sort(compareCatalogOrder);
  const tokens = tokenizeSearch(cleaned);
  if (!tokens.length) return [];

  const scored = [];
  for (const service of list) {
    const score = scoreServiceMatch(service, cleaned, { includeDescription });
    if (score) scored.push({ service, score });
  }
  scored.sort(
    (a, b) => (a.score.tier - b.score.tier)
      || (b.score.titleWordHits - a.score.titleWordHits)
      || compareCatalogOrder(a.service, b.service),
  );
  return scored.map((entry) => entry.service);
}

module.exports = {
  SERVICE_SEARCH_ALIASES,
  WDO_PICKER_SUBTITLE,
  MEMBER_TERMITE_INSPECTION_HINT,
  aliasesForServiceKey,
  servicePickerSubtitle,
  isTermiteInspectionSearch,
  scoreServiceMatch,
  filterAndRankServices,
};
