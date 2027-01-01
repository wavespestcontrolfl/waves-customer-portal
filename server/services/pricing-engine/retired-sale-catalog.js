// Single chokepoint for "is this a NEW sale of something the owner retired?"
// (codex round 2 pre-push, 2026-09-24, PR #4786: "one more surface still
// sells Light" — the first round fixed this one surface at a time across
// estimate-public.js, property-lookup-v2.js, customer-pricing-ai.js,
// public-services-menu.js, public-quote.js, and public-mcp.js; round 2 found
// two MORE surfaces — the Intelligence Bar agent estimate tools and the
// (since retired) social campaign-context builder — plus a P0 gap in the
// round-1 cadence-text matcher. This module exists so a THIRD surface never
// needs its own bespoke copy of the same check).
//
// Two distinct, deliberately separate concerns:
//
//   RETIRED_SALE_SERVICE_KEYS — catalog `service_key`s that must never be
//   offered, advertised, or created as a NEW sale, full stop. Distinct from
//   `services/public-services-menu.js`'s FORMERLY_PUBLIC_KEYS, which is
//   about "left the public QUOTE MENU" (a much broader compatibility set —
//   foam_drill, termite_pretreatment, the rodent one-time keys, etc. — rows
//   that are still perfectly bookable/customer-visible, just not on the
//   public quote-to-calculate menu). Conflating the two hid real, live
//   services from the public MCP catalog (codex P1 round 2). Every new-sale
//   boundary that needs "don't sell/advertise this exact retired product"
//   (public MCP catalog, social campaign context, lead/booking tools) reads
//   THIS set, never FORMERLY_PUBLIC_KEYS.
//
//   isRetiredTreeShrubTier(tier) — is a Tree & Shrub TIER KEY (as opposed to
//   a catalog service_key) retired for new sales? Mirrors
//   TREE_SHRUB.tiers[key].hidden (light, 2026-09-24; enhanced/9x,
//   2026-12-24) plus the legacy
//   'premium' alias (12x, fully removed from TREE_SHRUB.tiers — never
//   resurrected, so it can't carry a `hidden` flag and must be named
//   explicitly). Every new-sale boundary that accepts a CALLER-CONTROLLED
//   `treeShrub.tier` value should reject a non-sellable tier for a NEW
//   quote/draft — property-lookup-v2.js, public-quote.js, and the
//   Intelligence Bar agent estimate tools all do, reading the POSITIVE
//   isSellableTreeShrubTier below (codex P1 round 3: the negative form here
//   wrongly passes a malformed/hallucinated tier value that was never
//   actually retired, e.g. 'gold'). customer-pricing-ai.js's tree_shrub
//   variant ladder is closed-enum by construction instead (only
//   'standard' exists in its own candidate array, so there is no runtime
//   value to check). The voice-agent relay files (Sandy's get_pricing tool)
//   never forward a caller-supplied tier for tree_shrub AT ALL — the handler
//   hardcodes `{ access: 'easy' }` with no tier field, so the engine's own
//   TREE_SHRUB.defaultTier always resolves it; verified codex P1 round 4 —
//   there is nothing there for this module to gate unless a future change
//   adds a tier parameter to that tool, at which point it must read this
//   module too. It is deliberately NOT applied inside `priceTreeShrub`
//   itself, or the scheduling/converter/seeder readers of an ALREADY
//   selected or stored cadence (estimate-converter.js,
//   self-booking-plan-sync.js, slot-reservation.js) — those must keep
//   pricing/reading tier:'light' correctly for the one grandfathered
//   quarterly customer's existing plan on replay.
//
// Both sets are intentionally tiny and named explicitly rather than derived
// from a broader flag (e.g. `!public_quote_selectable`) — see the PR body /
// round-2 review thread for why a flag-derived set risks hiding an
// unrelated, still-fully-sold service that merely isn't on the public quote
// menu for its own reasons.

const { TREE_SHRUB, LAWN_TIERS } = require('./constants');
const { storedEstimateContainer } = require('../estimate-result-container');
const { isBedWeedPlan } = require('../../utils/bed-weed-plan-identity');

function isRetiredLawnStandard() {
  return LAWN_TIERS?.standard?.hidden !== false;
}

// Taken off the list by the owner (2026-12-27): nobody new is sold one, and whoever has one on the books keeps it. Each goes by its
// whole name, with or without "Service", so work that only mentions one is not taken for it.
const REMOVED_SERVICES = {
  lawn_care_one_time: 'One-Time Lawn Care',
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
  termite_pretreatment: 'Termite Pretreatment',
  termite_liquid: 'Termite Liquid Treatment',
};
// The catalog's short names for them: a booking that types one still has its catalog row checked.
const REMOVED_SHORT_NAMES = new Set(['lawn one-time', 'bed pre-emergent', 'lawn insect spot', 'lawn insect preventive', 'hardscape weed', 'fire ant yard', 'fire ants',
  'honey bees', 'termite monitor', 'vehicle add-on', 'new cust insp', 'pest cleanout', 'rodent one-time', 'trap std', 'trap plus', 'trap monthly',
  'rodent monitor', 'wire mesh', 'bird box', 'trap + excl', 'trap + sanitize', 'full rodent bundle', 'wildlife trap', 'termite liquid', 'pre-treat', 'sanitize light', 'sanitize heavy']);
const removedServiceKey = (text) => {
  const name = text.trim().toLowerCase().replace(/\s+service$/, '').replace(/ (?:\+|and) /g, ' & ');
  return Object.keys(REMOVED_SERVICES).find((key) => REMOVED_SERVICES[key].toLowerCase() === name) || null;
};

// The retired catalog key a text spells out ("rodent wire mesh"). Rodent Exclusion is sold, and its name reads like the key of the
// combined service it replaced, so that one counts only as the key itself.
function retiredKeySpelledOut(text) {
  const typed = text.trim().toLowerCase();
  const key = typed.replace(/\s+/g, '_');
  return retiredSaleServiceKeys().has(key) && (key !== 'rodent_exclusion' || typed === key) ? key : null;
}

const BED_WEEDS = ['area_addon_bed_pre_emergent', 'bed_weed_control']; // one-time, and the 6-visit plan
// Work nobody new is sold, still booked for whoever was quoted it: the removed services, and bed weeds while GATE_BED_WEEDS is off.
const quotedBeforeStillBooks = (key) => Boolean(REMOVED_SERVICES[key]) || (BED_WEEDS.includes(key) && retiredSaleServiceKeys().has(key));

function retiredSaleServiceKeys() {
  const keys = new Set(['tree_shrub_quarterly', 'tree_shrub_6week', 'lawn_care_quarterly', 'german_roach_initial', 'german_roach', 'top_dressing', 'dethatching', ...Object.keys(REMOVED_SERVICES)]);
  if (isRetiredLawnStandard()) keys.add('lawn_care_recurring');
  if (require('../../config/feature-gates').bedWeedsLive?.() !== true) BED_WEEDS.forEach((key) => keys.add(key));
  return keys;
}

const RETIRED_SALE_SERVICE_KEYS = retiredSaleServiceKeys();

// 'premium' (12x T&S) was fully removed from TREE_SHRUB.tiers well before
// the 2026-09-24 Light retirement — it never carried (and can never carry)
// a `hidden` flag, so it must be named here explicitly, the same way
// estimate-public.js's REMOVED_LAWN_TIER_KEYS names lawn's fully-removed
// 'basic'.
const REMOVED_TREE_SHRUB_TIER_ALIASES = new Set(['premium']);

// STRING-only: a non-string tier (array, object, number, boolean, ...) is
// never a valid tier key, full stop — it must fall through to "not
// sellable" without `String()`-coercing into an accidental match (a
// single-element array like ['standard'] stringifies to the bare string
// "standard", which would otherwise slip past a naive lowercase compare).
function normalizedTierKey(tier) {
  return typeof tier === 'string' ? tier.trim().toLowerCase() : '';
}

// OWN entries only: 'constructor' / '__proto__' resolve to inherited
// properties of the plain tiers object and must never read as a tier
// (codex P0 r8 — they reached priceTreeShrub and priced NaN).
function ownTier(key) {
  const tiers = TREE_SHRUB?.tiers;
  return tiers && Object.prototype.hasOwnProperty.call(tiers, key) ? tiers[key] : null;
}

function isRetiredTreeShrubTier(tier) {
  const key = normalizedTierKey(tier);
  if (!key) return false;
  if (REMOVED_TREE_SHRUB_TIER_ALIASES.has(key)) return true;
  const entry = ownTier(key);
  return entry?.hidden === true && entry.officeOnly !== true;
}

// A program the office may quote but no public, phone or AI surface offers
// (four_x, owner 2026-12-22; offered beside 6x since 2026-12-28; a customer may
// pick it in their portal since 2026-12-30). Neither retired nor sellable: those surfaces read
// isSellableTreeShrubTier, which stays false for it.
function isOfficeOnlyTreeShrubTier(tier) {
  return ownTier(normalizedTierKey(tier))?.officeOnly === true;
}

// What a staff quote may price.
function isStaffTreeShrubTier(tier) {
  return isSellableTreeShrubTier(tier) || isOfficeOnlyTreeShrubTier(tier);
}

// Positive form for a boundary that must accept ONLY a currently-sold tier
// (property-lookup-v2.js's builder input, public-quote.js's unkeyed
// /calculate) — `!isRetiredTreeShrubTier(tier)` is NOT the right check
// there: it also returns true for a garbage value like 'gold' (never
// retired because it was never a tier at all), which would wrongly pass
// validation. isSellableTreeShrubTier requires the key to be BOTH a real
// TREE_SHRUB.tiers entry AND not hidden — true only for 'standard' today.
function isSellableTreeShrubTier(tier) {
  const key = normalizedTierKey(tier);
  const entry = key ? ownTier(key) : null;
  return !!(entry && !entry.hidden);
}

// Free-text labels that name a retired row without its exact catalog name
// ("Quarterly Tree & Shrub", "T&S 4x", "tree and shrub - quarterly", the
// catalog short name "Tree & Shrub (Light)", "four applications", a
// structured cadence rendered as "quarterly" / "every 90 days" — codex r16/
// r20 on #4786), keyed by the retired service_key they mean. Used by the
// shared booking gate (service-library retiredServicesNotHeldBy) for
// id-less writes.
// "Ornamental" is the Tree & Shrub family everywhere else the portal maps
// free text to a catalog row (admin-customers serviceCatalogMatch) — codex
// r21 on #4786. "Trees & Shrubs" is the same family in the plural, the
// portal's own wording in places (property-score.js) — codex r28.
const TREE_SHRUB_LABEL_RE = /\btrees?\s*(?:&|and|\+|\/)?\s*shrubs?\b|\bt\s*&\s*s\b|\bornamentals?\b/i;
const QUARTERLY_CADENCE_RE = /\bquarterly\b|\b(?:4|four)[\s-]*(?:x|visits?|applications?)\b|\bevery\s+(?:3|three)\s+months?\b|\bevery\s+(?:8[4-9]|9[0-7])\s+days?\b/i;
// The retired tier's own name: the catalog row is short-named
// "Tree & Shrub (Light)" (20260718300000_tree_shrub_quarterly_catalog.js).
const LIGHT_TIER_RE = /\blight\b/i;
// The 9-visit shrub plan (owner 2026-12-24): its catalog names ("Every 6 Weeks ...", "T&S 6-Week"), its
// count, its 42-day spacing and its old tier name. Only ever read beside TREE_SHRUB_LABEL_RE: lawn sells 9x.
const NINE_VISIT_CADENCE_RE = /\b(?:9|nine)[\s-]*(?:x|visits?|apps?|applications?)\b|\b(?:6|six)[\s-]*weeks?\b|\bevery\s+(?:3[89]|4[0-8])\s+days?\b|\benhanced\b/i;
const LAWN_CARE_LABEL_RE = /\blawn(?:\s*(?:care|treatment|program|service|spray))?\b|\bturf\b/i;
const BIMONTHLY_CADENCE_RE = /\bbi[-\s]?monthly\b|\b(?:6|six)[\s-]*(?:x|visits?|applications?)\b|\bevery\s+(?:2|two)\s+months?\b|\bevery\s+(?:5[5-9]|6[0-5])\s+days?\b/i;
const GERMAN_ROACH_INITIAL_LABEL_RE = /\bgerman\s+(?:cock)?roach\s+initial(?:\s+service)?\b/i;
// Sold as Cockroach Treatment since 2026-12-27.
const GERMAN_ROACH_CLEANOUT_LABEL_RE = /\bgerman\s+(?:cock)?roach\s+clean[\s-]?out\b/i;
// Lawn work Waves does not do (owner 2026-12-26). Asked for, it is a lawn question for the office.
const TOP_DRESSING_RE = /\btop[\s_-]*dress/i;
const DETHATCHING_RE = /\bde-?thatch|\bdehatch|\bthatch[\s-]+remov|\bpower[\s-]?rak/i;
const namesRetiredLawnWork = (text) => TOP_DRESSING_RE.test(text || '') || DETHATCHING_RE.test(text || '');
const RETIRED_SALE_LABEL_MATCHERS = {
  // While GATE_BED_WEEDS is off: today's name, and the one it was sold under before.
  area_addon_bed_pre_emergent: (text) => /^(?:one-time bed weed control|bed pre-emergent weed control)(?: service)?$/i.test(text.trim()),
  bed_weed_control: isBedWeedPlan,
  ...Object.fromEntries(Object.keys(REMOVED_SERVICES).map((key) => [key, (text) => removedServiceKey(text) === key])),
  tree_shrub_quarterly: (text) => TREE_SHRUB_LABEL_RE.test(text) && (QUARTERLY_CADENCE_RE.test(text) || LIGHT_TIER_RE.test(text)),
  tree_shrub_6week: (text) => TREE_SHRUB_LABEL_RE.test(text) && NINE_VISIT_CADENCE_RE.test(text),
  lawn_care_quarterly: (text) => LAWN_CARE_LABEL_RE.test(text) && QUARTERLY_CADENCE_RE.test(text),
  german_roach_initial: (text) => GERMAN_ROACH_INITIAL_LABEL_RE.test(text),
  german_roach: (text) => GERMAN_ROACH_CLEANOUT_LABEL_RE.test(text),
  top_dressing: (text) => TOP_DRESSING_RE.test(text),
  dethatching: (text) => DETHATCHING_RE.test(text),
  lawn_care_recurring: (text) => LAWN_CARE_LABEL_RE.test(text) && BIMONTHLY_CADENCE_RE.test(text),
};

function retiredSaleKeyForLabel(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const activeRetired = retiredSaleServiceKeys();
  for (const [key, matches] of Object.entries(RETIRED_SALE_LABEL_MATCHERS)) {
    if (activeRetired.has(key) && matches(text)) return key;
  }
  return null;
}

// Cheap pre-check before a catalog read: can this free text name a retired
// row at all? True for a matcher hit or a retired key spelled out, and always
// true while any retired key lacks a label matcher (its exact name could be
// anything).
function labelMayNameRetiredSale(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const activeRetired = retiredSaleServiceKeys();
  if ([...activeRetired].some((key) => !RETIRED_SALE_LABEL_MATCHERS[key])) return true;
  return !!retiredSaleKeyForLabel(text) || REMOVED_SHORT_NAMES.has(text.trim().toLowerCase())
    || !!retiredKeySpelledOut(text);
}

// A saved quote that prices top dressing or dethatching cannot be reopened by the customer: accepting it would
// sell the job. Reads the container the quote page shows, so a line a revision removed does not count.
function estimateSellsRetiredLawnWork(estimateData, { pricing_authority: pricingAuthority = null } = {}) {
  const container = storedEstimateContainer(estimateData, { pricingAuthority });
  return [container, container?.oneTime, container?.results?.oneTime]
    .flatMap((from) => [from?.items, from?.specItems, from?.lineItems, from?.quoteRequiredItems])
    .flatMap((rows) => (Array.isArray(rows) ? rows : []))
    .some((row) => [row?.service, row?.label, row?.displayName, row?.name].some(namesRetiredLawnWork));
}

module.exports = {
  REMOVED_SERVICES,
  quotedBeforeStillBooks,
  TOP_DRESSING_RE,
  DETHATCHING_RE,
  namesRetiredLawnWork,
  estimateSellsRetiredLawnWork,
  labelMayNameRetiredSale,
  retiredKeySpelledOut,
  retiredSaleKeyForLabel,
  RETIRED_SALE_SERVICE_KEYS,
  retiredSaleServiceKeys,
  isRetiredLawnStandard,
  isRetiredTreeShrubTier,
  isOfficeOnlyTreeShrubTier,
  isStaffTreeShrubTier,
  isSellableTreeShrubTier,
};
