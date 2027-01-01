/**
 * Which service a saved estimate row is. The estimate page (routes/estimate-public.js) and acceptance
 * (services/estimate-converter.js) both key rows here, so what the customer is quoted is what acceptance creates.
 *
 * Leaf module: estimate-public.js is imported by dozens of services, so this file must never import a route or a service.
 */
const { isMistingSystemIdentity } = require('../../utils/mosquito-misting-system');
const { isBedWeedPlan } = require('../../utils/bed-weed-plan-identity');

const STATION_PROGRAM = /bait|station|monitor/;
const TREE_WORK = /tree|shrub|ornamental/;

// Rules are [key, test] in precedence order; the first match wins. `raw` is the lower-cased identity, `words` is the same
// text with _ and - as spaces.
const PALM = ['palm_injection', ({ raw, words }) => /palm_injection|palm_treatment/.test(raw) || /\bpalms?\b/.test(words)];
// Never commercial: commercial_rodent_bait keeps its own key, which takes no WaveGuard discount.
const RODENT_BAIT = ['rodent_bait', ({ raw, commercial }) => !commercial && raw.includes('rodent') && STATION_PROGRAM.test(raw)];
// The misting SYSTEM plan is never the barrier mosquito program, residential or commercial.
const MISTING = ['mosquito_misting', ({ raw }) => isMistingSystemIdentity(raw)];
const BED_WEEDS = ['bed_weed_control', ({ raw }) => isBedWeedPlan(raw)];
// Commercial auto-priced lines keep distinct keys: lawn_care / tree_shrub would earn the WaveGuard discount on a flat
// commercial price. Termite and rodent count only as bait/monitoring/station programs; commercial trenching, WDO, trapping
// and exclusion are one-time work and must not inherit a recurring line's discount, tax or schedule.
const COMMERCIAL = [
  ['commercial_lawn', ({ raw }) => /lawn|turf/.test(raw)],
  ['commercial_tree_shrub', ({ raw }) => TREE_WORK.test(raw)],
  ['commercial_mosquito', ({ raw }) => raw.includes('mosquito')],
  ['commercial_termite_bait', ({ raw }) => raw.includes('termite') && STATION_PROGRAM.test(raw)],
  ['commercial_rodent_bait', ({ raw }) => raw.includes('rodent') && STATION_PROGRAM.test(raw)],
  ['commercial_pest', ({ raw }) => raw.includes('pest')],
].map(([key, test]) => [key, (id) => id.commercial && test(id)]);
const RESIDENTIAL = [
  ['foam_recurring', ({ words, commercial }) => !commercial && /\b(?:foam\s*recurring|recurring\s*(?:termite\s*)?foam)\b/.test(words)],
  ['pest_control', ({ raw }) => raw.includes('pest')],
  ['lawn_care', ({ raw }) => raw.includes('lawn')],
  ['tree_shrub', ({ raw }) => TREE_WORK.test(raw)],
  ['mosquito', ({ raw }) => raw.includes('mosquito')],
  ['termite_bait', ({ raw }) => raw.includes('termite') && raw.includes('bait')],
];

// The estimate page also keys ONE-TIME rows, and groups them under these families for copy, labels and visit adoption.
// Acceptance must not: it schedules rodent_trapping, rodent_exclusion and trenching work by their own identity. None of
// the three takes a tier or percentage discount.
const PAGE_RODENT = ['rodent', ({ words, commercial }) => !commercial && /\brodent\b|\brat\b|\bmouse\b|\bmice\b/.test(words)];
const PAGE_TERMITE = [
  ['pre_slab_termiticide', ({ raw, words }) => /pre[_-]?slab|slab_pretreat/.test(raw) || /\bpre\s+slab\b|\bslab\s+pre\s?treat\b/.test(words)],
  ['termite_trenching', ({ raw }) => raw.includes('termite') && /trench|liquid|barrier|termidor|treatment/.test(raw)],
];

const ACCEPTANCE_RULES = [BED_WEEDS, PALM, RODENT_BAIT, MISTING, ...COMMERCIAL, ...RESIDENTIAL];
const PAGE_RULES = [BED_WEEDS, PALM, RODENT_BAIT, PAGE_RODENT, MISTING, ...COMMERCIAL, ...RESIDENTIAL, ...PAGE_TERMITE];

// The first field with a value names the row. The page does not read serviceKey / service_key: its pest split, frozen
// prices and visit sizing still go by the row's name, so reading them only here would misprice such a row. No saved quote
// has a service row that relies on them (0 of about 1,250, 2026-12-22).
const ACCEPTANCE_FIELDS = ['service', 'serviceKey', 'service_key', 'key', 'name', 'label', 'displayName'];
const PAGE_FIELDS = ['service', 'key', 'name', 'label', 'displayName'];

function keyByRules(rules, fields, svc) {
  const field = fields.find((name) => svc[name]);
  const raw = String(field ? svc[field] : '').toLowerCase();
  const id = { raw, words: raw.replace(/[_-]+/g, ' '), commercial: raw.includes('commercial') };
  const rule = rules.find(([, test]) => test(id));
  return rule ? rule[0] : raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// Two one-argument functions, not an options argument: callers pass these straight to .map(), which hands over an index.
function recurringServiceKey(svc = {}) {
  return keyByRules(ACCEPTANCE_RULES, ACCEPTANCE_FIELDS, svc);
}

function estimatePageServiceKey(svc = {}) {
  return keyByRules(PAGE_RULES, PAGE_FIELDS, svc);
}

module.exports = { recurringServiceKey, estimatePageServiceKey };
