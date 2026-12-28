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
  'cockroach-treatment': 'cockroach_control', 'german-roach-cleanout': 'cockroach_control', 'flea-and-tick': 'flea_tick',
  'wdo': 'wdo_inspection', 'dead-rodent-removal': 'rodent_dead_animal_removal', 'fire-ant-yard': 'area_addon_fire_ant_yard',
  'web-sweep': 'area_addon_web_sweep', 'mud-dauber': 'mud_dauber_removal',
});
// Mirrors server/services/scheduling/service-booking-policy.js UNLOCKED_SHORT_FUNNEL_SPECS.
export const UNLOCKED_SPECIALTY_SERVICES = Object.freeze([
  ['cockroach_control', 'Cockroach Treatment Service', 45, 'bug', 'Targeted 2-visit cockroach treatment package'], ['german_roach', 'German Roach Cleanout Service', 45, 'bug', 'Targeted German cockroach cleanout treatment'],
  ['vehicle_german_roach', 'Vehicle German Roach Treatment', 30, 'bug', '2-visit vehicle German cockroach treatment'], ['flea_tick', 'Flea & Tick Treatment Service', 45, 'bug', '2-visit flea and tick treatment package'],
  ['tick_control', 'Tick Control Service', 45, 'bug', 'Targeted yard tick control treatment'], ['wdo_inspection', 'WDO Inspection Service', 90, 'shield', 'Wood-destroying organism inspection and report'],
  ['mud_dauber_removal', 'Mud Dauber Nest Removal', 30, 'bug', 'Targeted mud dauber nest removal'], ['rodent_dead_animal_removal', 'Dead Rodent Removal', 90, 'mouse', 'Carcass location, removal, and odor control'],
  ['area_addon_web_sweep', 'Web Sweep Service', 30, 'bug', 'Exterior eaves and spider web sweep'], ['area_addon_fire_ant_yard', 'Fire Ant Yard Treatment', 60, 'sprout', 'Targeted fire ant mound and yard treatment'],
  ['lawn_pest_knockdown', 'One-Time Lawn Pest Control Service', 30, 'sprout', 'Targeted lawn insect treatment'],
  ['lawn_weed_one_time', 'One-Time Lawn Weed Control Service', 60, 'sprout', 'One lawn weed treatment'], ['lawn_fertilization_one_time', 'One-Time Lawn Fertilization Service', 60, 'sprout', 'One lawn feeding'],
  ['lawn_fungus_one_time', 'One-Time Lawn Fungus Control Service', 60, 'sprout', 'One lawn fungus treatment'], ['rodent_inspection', 'Rodent Inspection Service', 45, 'mouse', 'Thorough interior, attic, and exterior rodent inspection'],
  ['mosquito_misting_service', 'Mosquito Misting Service Plan', 45, 'bug', 'Mosquito misting system maintenance and service'], ['mosquito_misting_refill', 'Mosquito Misting Refill', 30, 'bug', 'Mosquito misting tank refill and check'],
].map(([id, label, duration, icon, desc]) => Object.freeze({ id, label, duration, icon, desc })));
export const PACKAGE_SERVICE_IDS = new Set(['cockroach_control', 'german_roach', 'flea_tick', 'vehicle_german_roach']);
const SINGLE_SELECT_SERVICE_IDS = new Set([...PACKAGE_SERVICE_IDS, 'area_addon_fire_ant_yard']);
export const isSingleSelectBooking = ({ tokenEntry, quotedServiceLabel, multiServiceEnabled, selectedServiceIds }) => Boolean(tokenEntry || quotedServiceLabel || !multiServiceEnabled || (Array.isArray(selectedServiceIds) && selectedServiceIds.some((id) => SINGLE_SELECT_SERVICE_IDS.has(id))));
export const visibleChipServices = (selected, core) => [...selected.filter((s) => !core.some((c) => c.id === s.id)), ...core];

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
