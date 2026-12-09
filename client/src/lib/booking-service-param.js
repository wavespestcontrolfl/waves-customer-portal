// Reads the /book `?service=` query param. Links built by the marketing site
// use website slugs (`mosquito-control`), not the booking catalog ids
// (`mosquito`); a part that matched nothing used to fall through to Pest
// Control, so a mosquito lead was shown (and, on an estimate link, locked
// into) the wrong service. Pure and network-free.

// Website / marketing names -> catalog id. Keys are the lowercase, hyphenated
// form (see slugify). Exact catalog ids need no entry: the generic
// hyphen -> underscore try below covers `pest_control`, `bora-care`, etc.
export const SERVICE_PARAM_ALIASES = Object.freeze({
  'pest-control': 'pest_control',
  'lawn-care': 'lawn_care',
  'mosquito-control': 'mosquito',
  'tree-shrub': 'tree_shrub',
  'tree-and-shrub': 'tree_shrub',
  'tree-shrub-care': 'tree_shrub',
  'termite-control': 'termite',
  'termite-inspection': 'termite',
  'rodent-control': 'rodent',
  'bora-care': 'bora_care',
  'cockroach-treatment': 'cockroach_control',
  'german-roach-cleanout': 'german_roach',
  'flea-and-tick': 'flea_tick',
  'wdo': 'wdo_inspection',
  'dead-rodent-removal': 'rodent_dead_animal_removal',
  'fire-ant-yard': 'area_addon_fire_ant_yard',
  'web-sweep': 'area_addon_web_sweep',
  'mud-dauber': 'mud_dauber_removal',
});

// Safe <=2h unlocked specialty services accepted by /book?service=<id> links
// (mirrors server/services/scheduling/service-booking-policy.js UNLOCKED_SHORT_FUNNEL_SPECS).
export const UNLOCKED_SPECIALTY_SERVICES = Object.freeze([
  Object.freeze({ id: 'cockroach_control', label: 'Cockroach Treatment Service', duration: 45, icon: 'bug', desc: 'Targeted 2-visit cockroach treatment package' }),
  Object.freeze({ id: 'german_roach', label: 'German Roach Cleanout Service', duration: 45, icon: 'bug', desc: 'Targeted German cockroach cleanout treatment' }),
  Object.freeze({ id: 'vehicle_german_roach', label: 'Vehicle German Roach Treatment', duration: 30, icon: 'bug', desc: '2-visit vehicle German cockroach treatment' }),
  Object.freeze({ id: 'flea_tick', label: 'Flea & Tick Treatment Service', duration: 45, icon: 'bug', desc: '2-visit flea and tick treatment package' }),
  Object.freeze({ id: 'tick_control', label: 'Tick Control Service', duration: 45, icon: 'bug', desc: 'Targeted yard tick control treatment' }),
  Object.freeze({ id: 'wdo_inspection', label: 'WDO Inspection Service', duration: 60, icon: 'shield', desc: 'Wood-destroying organism inspection and report' }),
  Object.freeze({ id: 'mud_dauber_removal', label: 'Mud Dauber Nest Removal', duration: 30, icon: 'bug', desc: 'Targeted mud dauber nest removal' }),
  Object.freeze({ id: 'rodent_dead_animal_removal', label: 'Dead Rodent Removal & Odor Control', duration: 45, icon: 'mouse', desc: 'Carcass location, removal, and odor control' }),
  Object.freeze({ id: 'area_addon_web_sweep', label: 'Web Sweep Service', duration: 30, icon: 'bug', desc: 'Exterior eaves and spider web sweep' }),
  Object.freeze({ id: 'area_addon_fire_ant_yard', label: 'Fire Ant Yard Treatment', duration: 30, icon: 'sprout', desc: 'Targeted fire ant mound and yard treatment' }),
  Object.freeze({ id: 'lawn_pest_knockdown', label: 'Lawn Pest Knockdown Service', duration: 30, icon: 'sprout', desc: 'Targeted lawn pest knockdown treatment' }),
  Object.freeze({ id: 'rodent_inspection', label: 'Rodent Inspection Service', duration: 45, icon: 'mouse', desc: 'Thorough interior, attic, and exterior rodent inspection' }),
  Object.freeze({ id: 'mosquito_misting_service', label: 'Mosquito Misting Service Plan', duration: 45, icon: 'bug', desc: 'Mosquito misting system maintenance and service' }),
  Object.freeze({ id: 'mosquito_misting_refill', label: 'Mosquito Misting Refill', duration: 30, icon: 'bug', desc: 'Mosquito misting tank refill and check' }),
]);

export const PACKAGE_SERVICE_IDS = new Set(['cockroach_control', 'german_roach', 'flea_tick', 'vehicle_german_roach']);
export const isSingleSelectBooking = ({ tokenEntry, quotedServiceLabel, multiServiceEnabled, selectedServiceIds }) => (
  Boolean(tokenEntry || quotedServiceLabel || !multiServiceEnabled || (Array.isArray(selectedServiceIds) && selectedServiceIds.some((id) => PACKAGE_SERVICE_IDS.has(id))))
);
export const visibleChipServices = (selected, core) => [
  ...selected.filter((s) => !core.some((c) => c.id === s.id)),
  ...core,
];

export const MAX_BOOKING_SERVICES = 3;

// "Mosquito Control", "mosquito_control", " MOSQUITO-CONTROL " -> "mosquito-control"
function slugify(part) {
  return String(part ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// One `?service=` part -> a catalog id from `validIds`, or null.
export function normalizeServiceId(part, validIds) {
  const valid = new Set(validIds);
  const slug = slugify(part);
  if (!slug) return null;
  const candidates = [
    String(part).trim(), // exact id, untouched
    slug.replace(/-/g, '_'), // generic hyphen -> underscore
    SERVICE_PARAM_ALIASES[slug],
  ];
  return candidates.find((id) => id && valid.has(id)) || null;
}

// The whole param (`a`, or composite `a+b+c`) -> deduped catalog ids, capped
// at 3. Unknown parts drop. [] when nothing is readable.
export function parseServiceParam(param, validIds) {
  if (param == null) return [];
  const ids = String(param).split('+')
    .map((part) => normalizeServiceId(part, validIds))
    .filter(Boolean);
  return [...new Set(ids)].slice(0, MAX_BOOKING_SERVICES);
}
