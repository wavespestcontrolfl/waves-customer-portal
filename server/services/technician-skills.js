/**
 * Staff > Skills, by job (owner 2026-12-26). Each of the six groups (the capability categories of
 * auto-dispatch/service-category.js) holds jobs, and each job has a technician_capabilities row of its own beside
 * the group's: service_category '<group>.<job>' ("general.bed_bugs").
 *
 * A visit needs its JOB and its group. The group's own row is worked out at every save, never picked by hand
 * (technician-capabilities.js groupState): the jobs' own setting while they all agree, else Needs review. So a
 * group reads Off only when every job in it is Off, and never blocks a job that is on. Alone, it answers for a
 * service that fits no job and for a question about the whole group (who covers a territory line).
 *
 * WDO inspection and Arborjet injection are the two clearances. They sit under Termite and Lawn on the screen and
 * keep their own rows; such a visit needs its group and its clearance, not a job.
 *
 * Pure module: no database.
 */
const {
  CAPABILITY_CATEGORIES, CLEARANCE_CATEGORIES, clearanceFor, lineForCatalogRow, classifyServiceCategory,
} = require('./auto-dispatch/service-category');

// Group -> its jobs in screen order: [job, label, the words that name it]. A new job is a migration
// (technician_capabilities_category_check), not just a line here.
const JOBS = Object.freeze({
  general: [
    ['general_pest', 'General pest', /\bpests?\b|\bgeneral\b|waveguard|web sweep|(?:native|palmetto) roach|property inspection/],
    ['cleanout', 'Initial cleanout', /clean ?out/],
    ['german_roach', 'German roach', /german|roach/],
    ['bed_bugs', 'Bed bugs', /bed ?bugs?\b/],
    ['fleas_ticks', 'Fleas & ticks', /\bfleas?\b|\bticks?\b/],
    ['fire_ants', 'Fire ants', /fire ants?\b/],
    ['bees_wasps', 'Bees & wasps', /\bbees?\b|\bwasps?\b|hornet|yellow ?jacket|mud dauber|stinging/],
  ],
  mosquito: [
    ['recurring', 'Recurring mosquito', /mosquito|no ?see ?um|midge/],
    ['event', 'Event spray', /\bevent\b|one ?time/],
    ['misting', 'Misting systems', /misting/],
  ],
  lawn: [
    ['lawn_care', 'Lawn care', /lawn|turf|grass|fertiliz/],
    ['weeds', 'Weed control', /weed|pre ?emergent/],
    ['fungus', 'Fungus', /fung/],
    ['insects', 'Lawn insects', /insect|fire ants?\b|lawn pest/],
    ['tree_shrub', 'Tree & shrub', /\btrees?\b|shrub|\bpalms?\b|ornamental|\bt ?& ?s\b/],
    ['aeration', 'Aeration', /aerat|de ?thatch/],
    ['plugging', 'Plugging', /plug|top ?dress/],
  ],
  rodent: [
    ['trapping', 'Trapping', /trap/],
    ['trap_checks', 'Trap checks', /trap ?check|follow ?up/],
    ['bait_stations', 'Bait stations', /bait|monitor|station|pest ?(?:&|and)? ?rodent/],
  ],
  exclusion: [
    ['sealing', 'Sealing', /exclusion|\bseal|\bplug|guarantee/],
    ['mesh_covers', 'Wire mesh & roof covers', /wire ?mesh|bird ?box|roof ?entry/],
    ['cleanup', 'Cleanup & sanitation', /sanitation|clean ?up|\bdead\b/],
    ['inspection', 'Rodent inspection', /inspect|general|rodent (?:pest )?control/],
  ],
  termite: [
    ['bait_stations', 'Bait stations', /bait|station|monitor|cartridge|installation setup|termite active/],
    ['liquid', 'Liquid & trenching', /liquid|trench|foam|spot/],
    ['bora_care', 'Bora-Care', /bora/],
    ['slab', 'Slab pre-treat', /slab|pre ?treat|pre ?construction|soil/],
    // A bond or warranty visit is the yearly inspection.
    ['inspection', 'Termite inspection', /inspect|\bbond\b|warranty|renewal/],
  ],
});

// The order the jobs of a group are tried in when a name fits more than one ("German Roach Cleanout", "Wire Mesh
// Exclusion"): the more exact word first. A group not listed is tried in reverse screen order.
const MATCH_ORDER = Object.freeze({
  // A native roach is general pest work, so it is tried before the German roach word.
  general: ['bed_bugs', 'fleas_ticks', 'fire_ants', 'bees_wasps', 'native_roach', 'german_roach', 'cleanout', 'general_pest'],
  lawn: ['tree_shrub', 'fertilization', 'weeds', 'fungus', 'insects', 'aeration', 'plugging', 'lawn_care'],
  exclusion: ['mesh_covers', 'sealing', 'cleanup', 'inspection'],
  termite: ['bait_stations', 'slab', 'bora_care', 'liquid', 'inspection'],
});
// Two services a broader word would take: "Fertilization & Weed Control" is the lawn care visit.
const EXTRA_WORDS = Object.freeze({
  general: { native_roach: ['general_pest', /native roach|palmetto/] },
  lawn: { fertilization: ['lawn_care', /fertiliz/] },
});

const matchersOf = (group) => {
  const words = Object.fromEntries(JOBS[group].map(([job, , re]) => [job, [job, re]]));
  Object.assign(words, EXTRA_WORDS[group]);
  return (MATCH_ORDER[group] || JOBS[group].map(([job]) => job).reverse()).map((name) => words[name]);
};
const MATCHERS = Object.freeze(Object.fromEntries(CAPABILITY_CATEGORIES.map((group) => [group, matchersOf(group)])));

const JOB_LABELS = Object.freeze(Object.fromEntries(
  Object.entries(JOBS).flatMap(([group, jobs]) => jobs.map(([job, label]) => [`${group}.${job}`, label])),
));
const JOB_SKILLS = Object.freeze(Object.keys(JOB_LABELS));
// Where each clearance sits on the screen.
const CLEARANCE_GROUPS = Object.freeze({ wdo: 'termite', arborjet: 'lawn' });

/** The group of a skill: 'general.bed_bugs' -> 'general', 'general' -> 'general'. */
const groupOf = (skill) => String(skill).split('.')[0];
const jobsOf = (group) => JOB_SKILLS.filter((skill) => groupOf(skill) === group);

const plainWords = (text) => String(text || '').toLowerCase().replace(/[_\-/]+/g, ' ').replace(/\s+/g, ' ').trim();

function jobIn(group, text) {
  const words = plainWords(text);
  if (!words) return null;
  const hit = MATCHERS[group].find(([, re]) => re.test(words));
  return hit ? `${group}.${hit[0]}` : null;
}

/** The jobs of `group` a text names. A combined visit ("Lawn Care + Tree & Shrub") names one for each of its parts in the group. */
function jobsIn(group, text) {
  const parts = String(text || '').split('+');
  const own = parts.length > 1 ? parts.filter((part) => part.trim() && [part, plainWords(part)].some((name) => classifyServiceCategory(name) === group)) : [];
  return [...new Set((own.length ? own : [text]).map((part) => jobIn(group, part)).filter(Boolean))];
}

// The free Waves Assessment kept its first key. It is a look at the lawn, not lawn care, so it follows the group.
const NO_JOB_KEY = 'lawn_inspection';

/**
 * The jobs of a service inside `group`, none when it fits none. The library's own key and name decide before the
 * visit's name, so a visit staff renamed keeps its job.
 */
function jobsNeeded(group, { catalog, serviceKey, serviceType }) {
  const texts = [catalog && catalog.service_key, serviceKey, catalog && catalog.name, serviceType];
  if (!JOBS[group] || texts.includes(NO_JOB_KEY)) return [];
  return texts.map((text) => jobsIn(group, text)).find((jobs) => jobs.length) || [];
}

/**
 * The skills a service needs, the most exact first: [job, group] (more than one job for a combined visit), [group] when it fits no job, or
 * [group, clearance] for WDO and Arborjet work.
 * `line` = the group when the caller has settled it; without one, the library row, else the name.
 */
function skillNeeds({ catalog = null, serviceKey = null, serviceType = null, line = null } = {}) {
  const group = line || lineForCatalogRow(catalog) || classifyServiceCategory(serviceType);
  const clearance = clearanceFor({ catalog, serviceKey, serviceType });
  return clearance ? [group, clearance] : [...jobsNeeded(group, { catalog, serviceKey, serviceType }), group];
}

module.exports = {
  JOBS, JOB_LABELS, JOB_SKILLS, CLEARANCE_GROUPS, CLEARANCE_CATEGORIES, groupOf, jobsOf, skillNeeds,
};
