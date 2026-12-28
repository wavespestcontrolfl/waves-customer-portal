// Client mirror of server/services/pricing-engine/retired-sale-catalog.js's
// free-text label matcher (the regexes are pinned byte-for-byte by
// server/tests/retired-sale-catalog.test.js). It answers one question for a
// selector built from a customer's OWN history: does this label name a plan
// retired for new sales (quarterly / Light or 9-visit Tree & Shrub)? The server's write
// gates stay authoritative; this only keeps a selector from offering a choice
// the save refuses for a customer who is not on that plan (codex r30 on
// #4786).
const TREE_SHRUB_LABEL_RE = /\btrees?\s*(?:&|and|\+|\/)?\s*shrubs?\b|\bt\s*&\s*s\b|\bornamentals?\b/i;
const QUARTERLY_CADENCE_RE = /\bquarterly\b|\b(?:4|four)[\s-]*(?:x|visits?|applications?)\b|\bevery\s+(?:3|three)\s+months?\b|\bevery\s+(?:8[4-9]|9[0-7])\s+days?\b/i;
const LIGHT_TIER_RE = /\blight\b/i;
const NINE_VISIT_CADENCE_RE = /\b(?:9|nine)[\s-]*(?:x|visits?|apps?|applications?)\b|\b(?:6|six)[\s-]*weeks?\b|\bevery\s+(?:3[89]|4[0-8])\s+days?\b|\benhanced\b/i;
const LAWN_CARE_LABEL_RE = /\blawn(?:\s*(?:care|treatment|program|service|spray))?\b|\bturf\b/i;
const BIMONTHLY_CADENCE_RE = /\bbi[-\s]?monthly\b|\b(?:6|six)[\s-]*(?:x|visits?|applications?)\b|\bevery\s+(?:2|two)\s+months?\b|\bevery\s+(?:5[5-9]|6[0-5])\s+days?\b/i;
const TOP_DRESSING_RE = /\btop[\s_-]*dress/i;
const DETHATCHING_RE = /\bde-?thatch|\bdehatch|\bthatch[\s-]+remov|\bpower[\s-]?rak/i;
const GERMAN_ROACH_INITIAL_LABEL_RE = /\bgerman\s+(?:cock)?roach\s+initial(?:\s+service)?\b/i;
// Sold as Cockroach Treatment since 2026-12-27.
const GERMAN_ROACH_CLEANOUT_LABEL_RE = /\bgerman\s+(?:cock)?roach\s+clean[\s-]?out\b/i;

// Retired whatever the cadence.
const RETIRED_WHOLE_SERVICES = [[GERMAN_ROACH_INITIAL_LABEL_RE, 'german_roach_initial'], [GERMAN_ROACH_CLEANOUT_LABEL_RE, 'german_roach'], [TOP_DRESSING_RE, 'top_dressing'], [DETHATCHING_RE, 'dethatching']];

// Taken off the list by the owner (2026-12-27): nobody new is sold one, and whoever has one on the books keeps it. Each goes by its
// whole name, with or without "Service", so work that only mentions one is not taken for it.
export const REMOVED_SERVICES = {
  lawn_care_one_time: 'One-Time Lawn Care',
  area_addon_bed_pre_emergent: 'Bed Pre-Emergent Weed Control',
  area_addon_lawn_insect_spot: 'Lawn Insect Spot Treatment',
  area_addon_lawn_insect_preventive: 'Yearly Lawn Insect Preventive',
  area_addon_hardscape_weed: 'Shell, Rock & Paver Weed Control',
  area_addon_fire_ant_yard: 'Fire Ant Yard Treatment',
  fire_ant: 'Fire Ant Treatment',
  tick_control: 'Tick Control',
  honey_bee_removal: 'Honey Bee Removal',
  termite_monitoring: 'Termite Monitoring',
  vehicle_roach_addon: 'Vehicle Roach Add-On',
  new_customer_inspection: 'New Customer Property Inspection',
  pest_inspection: 'Pest Inspection',
  pest_initial_cleanout: 'Initial Pest Cleanout',
  rodent_general_one_time: 'Rodent Pest Control',
  area_addon_web_sweep: 'Web Sweep',
  trap_only_retainer_standard: 'Standard Trap-Only Retainer',
  trap_only_retainer_plus: 'Plus Trap-Only Retainer',
  trap_only_retainer_monthly: 'Monthly Trap-Only Retainer',
  rodent_monitoring: 'Monthly Rodent Bait Station',
  rodent_exclusion: 'Rodent Exclusion & Trapping',
  rodent_wire_mesh: 'Rodent Wire Mesh Exclusion',
  rodent_bird_box: 'Roof-Entry Cover / Bird Box',
  rodent_trapping_exclusion: 'Rodent Trapping & Exclusion',
  rodent_trapping_sanitation: 'Rodent Trapping & Sanitation',
  rodent_trapping_exclusion_sanitation: 'Rodent Trapping, Exclusion & Sanitation',
  rodent_sanitation_light: 'Rodent Sanitation Service — Light',
  rodent_sanitation_heavy: 'Rodent Sanitation Service — Heavy',
  wildlife_trapping: 'Wildlife Trapping',
  termite_trenching: 'Termite Trenching',
  termite_pretreatment: 'Termite Pretreatment',
  termite_liquid: 'Termite Liquid Treatment',
};
const removedServiceKey = (text) => {
  const name = text.trim().toLowerCase().replace(/\s+service$/, '').replace(/ (?:\+|and) /g, ' & ');
  return Object.keys(REMOVED_SERVICES).find((key) => REMOVED_SERVICES[key].toLowerCase() === name) || null;
};

// The catalog keys retired for new sales (server RETIRED_SALE_SERVICE_KEYS,
// pinned by the same test).
export const RETIRED_SALE_SERVICE_KEYS = new Set(['tree_shrub_quarterly', 'tree_shrub_6week', 'lawn_care_quarterly', 'german_roach_initial', 'german_roach', 'top_dressing', 'dethatching', ...Object.keys(REMOVED_SERVICES), 'lawn_care_recurring']);

let lawnStandardRetired = true;

export function setLawnStandardRetired(retired) {
  lawnStandardRetired = retired !== false;
}

export function retiredSaleServiceKeys() {
  const keys = new Set(['tree_shrub_quarterly', 'tree_shrub_6week', 'lawn_care_quarterly', 'german_roach_initial', 'german_roach', 'top_dressing', 'dethatching', ...Object.keys(REMOVED_SERVICES)]);
  if (lawnStandardRetired) keys.add('lawn_care_recurring');
  return keys;
}

export function retiredSaleKeyForLabel(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  if (TREE_SHRUB_LABEL_RE.test(text) && (QUARTERLY_CADENCE_RE.test(text) || LIGHT_TIER_RE.test(text))) {
    return 'tree_shrub_quarterly';
  }
  if (TREE_SHRUB_LABEL_RE.test(text) && NINE_VISIT_CADENCE_RE.test(text)) return 'tree_shrub_6week';
  const removed = removedServiceKey(text);
  if (removed) return removed;
  const whole = RETIRED_WHOLE_SERVICES.find(([label]) => label.test(text));
  if (whole) return whole[1];
  if (LAWN_CARE_LABEL_RE.test(text)) {
    if (QUARTERLY_CADENCE_RE.test(text)) return 'lawn_care_quarterly';
    if (lawnStandardRetired && BIMONTHLY_CADENCE_RE.test(text)) return 'lawn_care_recurring';
  }
  return null;
}

export function labelNamesRetiredSale(text) {
  return retiredSaleKeyForLabel(text) !== null;
}

export const RETIRED_SALE_LABEL_PATTERNS = { TREE_SHRUB_LABEL_RE, QUARTERLY_CADENCE_RE, LIGHT_TIER_RE, NINE_VISIT_CADENCE_RE, LAWN_CARE_LABEL_RE, BIMONTHLY_CADENCE_RE, GERMAN_ROACH_INITIAL_LABEL_RE, GERMAN_ROACH_CLEANOUT_LABEL_RE, TOP_DRESSING_RE, DETHATCHING_RE };
