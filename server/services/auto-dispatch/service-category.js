/**
 * Service-type classification + time-of-day defaults for auto-dispatch.
 *
 * `scheduled_services.service_type` is free-form text. We map it to:
 *   - a technician_capabilities category (general | mosquito | lawn | rodent | exclusion | termite)
 *   - a default time-of-day window, per the owner's routing rule:
 *       pest-family (general / rodent / exclusion / termite / mosquito) → EARLY morning
 *       lawn-family  (lawn / tree & shrub)                   → MID/LATE morning
 *     (the day runs 08:00–17:00).
 *
 * Pure module — no DB, no I/O — so it unit-tests in isolation.
 */

// Internal time-of-day buckets as minute-of-day windows. early/morning/midday/
// afternoon mirror the property_preferences.preferred_time enum; late_morning is
// an internal bucket used as the lawn-family service default.
const TIME_WINDOWS = {
  early_morning: { key: 'early_morning', startMin: 8 * 60, endMin: 10 * 60, label: '8:00–10:00 AM' },
  morning:       { key: 'morning',       startMin: 8 * 60, endMin: 12 * 60, label: '8:00 AM–12:00 PM' },
  late_morning:  { key: 'late_morning',  startMin: 10 * 60, endMin: 12 * 60, label: '10:00 AM–12:00 PM' },
  midday:        { key: 'midday',        startMin: 11 * 60, endMin: 17 * 60, label: '11:00 AM–5:00 PM' },
  afternoon:     { key: 'afternoon',     startMin: 12 * 60, endMin: 17 * 60, label: '12:00–5:00 PM' },
  no_preference: { key: 'no_preference', startMin: 8 * 60, endMin: 17 * 60, label: 'Anytime 8–5' },
};

// The two RODENT lines (owner 2026-11-21: the second technician traps, the owner seals).
//
// `rodent` (trapping & bait) is only work a key or a name SAYS is trapping or bait: a trap job, a
// trap check, bait stations, monitoring, a trap-only retainer. Every other rodent job is the
// `exclusion` line: sealing, wire mesh, roof-entry covers, sanitation, entry-point plugging, the
// rodent inspection, the guarantee bundle the estimate engine sells (exclusion + bait stations),
// dead-rodent removal, and the GENERAL rodent visit ("Rodent Control": the first look at a rodent
// problem, which is what /book's rodent choice, the booking-link text for an inspection and an
// estimate hold saved under the lead's interest all save). So a rodent name this file has never
// seen goes to the exclusion line's technician, who does the first visit and the inspection, and
// never to the trapping technician by default. Sanitation, sealing and plugging count only beside
// a rodent, attic or entry-point word: "Cockroach sanitation" stays general pest and "Lawn
// Plugging" stays lawn.
const RODENT_WORD = '(?:rodent|\\brats?\\b|\\bmice\\b|\\bmouse\\b)';
// A trapping or bait word, or the combined pest plan's own label ("Pest & Rodent Control", key
// pest_rodent_quarterly: the pest plan with rodent bait stations, pest-led everywhere in this repo).
const TRAP_OR_BAIT_WORD = '(?:trap|bait|monitor|retainer|pest\\s*(?:&|and)\\s*rodent)';
const TRAP_OR_BAIT_NAME = new RegExp(TRAP_OR_BAIT_WORD, 'i');
// Inside the rodent catalog category a name needs no rodent word: "Attic Sealing", "Sanitation".
const RODENT_ROW_EXCLUSION_WORK = /exclusion|wire[\s_]*mesh|bird[\s_]*box|roof[-\s_]?entry|sanitation|plug|seal/i;
const EXCLUSION_NAME = new RegExp([
  // Exclusion work, whatever else the name says ("Rodent Exclusion & Trapping" is the first visit).
  'exclusion', 'wire[\\s_]*mesh', 'bird[\\s_]*box', 'roof[-\\s_]?entry',
  '(?:rodent|attic).*sanitation', 'sanitation.*(?:rodent|attic)',
  '(?:rodent|entry[-\\s_]?points?).*(?:plug|seal)', '(?:plug|seal)\\w*.*(?:rodent|entry[-\\s_]?points?)',
  // Any other rodent name with no trapping or bait word in it. Each part of a two-service name
  // ("Rodent Control + Termite Bait Station Service") is read by itself.
  `(?:^|\\+)(?![^+]*${TRAP_OR_BAIT_WORD})[^+]*${RODENT_WORD}`,
].join('|'), 'i');

// Ordered; the first regex match wins. General pest is the fallback. Exclusion is first, so a
// two-service name with an exclusion part ("Rodent Control + Termite Inspection", what /book saves
// for two choices) reads exclusion. 'rodent' is reached only by a name with a trapping or bait word
// ("trap-only" is the retainer programs, whose names carry no rodent word).
const CATEGORY_PATTERNS = [
  ['exclusion', EXCLUSION_NAME],
  ['termite', /termit|foam[_\s]*recurring|recurring[_\s]*foam|wdo|bora\s*care|wood[- ]?destroy|soil\s*(poison|treat)|pre[- ]?slab|preconstruction/i],
  ['rodent', /rodent|\brat\b|\brats\b|mice|\bmouse\b|trapping|trap[- ]?only/i],
  ['mosquito', /mosquito|no[- ]?see[- ]?um|midge/i],
  ['lawn', /lawn|turf|fertiliz|weed\s*control|fungus|grass|aeration|de[- ]?thatch|tree\s*&?\s*(and\s*)?shrub|\bt\s*&\s*s\b|ornamental|palm\s*(injection|treat)/i],
];

const LAWN_FAMILY = new Set(['lawn']);

// The technician_capabilities category vocabulary — every value
// classifyServiceCategory can return. The Team tab editor, the new-hire seed,
// and the CHECK constraint on technician_capabilities.service_category all
// derive from this list; a new category is a migration, not just a regex.
const CAPABILITY_CATEGORIES = ['general', 'mosquito', 'lawn', 'rodent', 'exclusion', 'termite'];

// Work that needs a clearance of its own on top of its category (owner 2026-12-25): a WDO inspection
// needs the WDO license category, an Arborjet (palm / tree injection) visit its training. Each is a
// technician_capabilities row like a category, but not a service line: the visit keeps its line
// (termite, lawn), and a technician set to Off for the clearance is not offered it.
const CLEARANCES = Object.freeze({
  wdo: { key: /^wdo/i, name: /\bwdo\b|wood[- ]?destroy/i },
  arborjet: { key: /^palm_injection/i, name: /arborjet|\b(?:palm|tree|trunk)\b.*\binject/i },
});
const CLEARANCE_CATEGORIES = Object.freeze(Object.keys(CLEARANCES));

/**
 * 'wdo' | 'arborjet' | null: the clearance a service needs, by its catalog row, its key or its name.
 * A caller with no visit name passes the key as the name, so the key test reads the name too.
 */
function clearanceFor({ catalog, serviceKey, serviceType } = {}) {
  if (catalog && catalog.category === 'wdo') return 'wdo';
  const name = String(serviceType || '').trim();
  const keys = [catalog && catalog.service_key, serviceKey, name].filter(Boolean);
  const hit = Object.entries(CLEARANCES).find(([, rule]) => keys.some((k) => rule.key.test(k)) || rule.name.test(name));
  return hit ? hit[0] : null;
}

// services.category (the service library) -> capability category / service line.
// inspection / specialty / other / anything unknown names no category of its own:
// the caller falls through to the visit NAME (classifyServiceCategory). One table,
// shared by the service-line map (scheduling/line-technician.js) and the
// capability readers (technician-capabilities.js, GATE_TECH_JOB_TYPE_CHECKS).
const CATALOG_CATEGORY_LINES = Object.freeze({
  pest_control: 'general',
  mosquito: 'mosquito',
  lawn_care: 'lawn',
  tree_shrub: 'lawn',
  rodent: 'rodent',
  termite: 'termite',
  wdo: 'termite',
});

/** The capability category a services.category names, or null when it names none. */
function categoryForCatalogCategory(catalogCategory) {
  const key = String(catalogCategory || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(CATALOG_CATEGORY_LINES, key) ? CATALOG_CATEGORY_LINES[key] : null;
}

// The service library holds trapping and exclusion under ONE category ('rodent'), and the rodent
// inspection under 'inspection', so the category cannot tell the two rodent lines apart. The
// service KEY does (owner 2026-11-21, rodent jobs = A: "you seal, he traps"; the owner keeps attic
// sanitation, the rodent inspection that prices a sealing job and the first visit). A job sold with
// trapping and exclusion together is the owner's first visit; its trap checks are their own
// services on the rodent line. A key listed here keeps its line when staff rename the row.
const CATALOG_KEY_LINES = Object.freeze({
  rodent_exclusion: 'exclusion',
  rodent_exclusion_only: 'exclusion',
  rodent_trapping_exclusion: 'exclusion',
  rodent_trapping_exclusion_sanitation: 'exclusion',
  rodent_trapping_sanitation: 'exclusion',
  rodent_wire_mesh: 'exclusion',
  rodent_bird_box: 'exclusion',
  rodent_sanitation_light: 'exclusion',
  rodent_sanitation_standard: 'exclusion',
  rodent_sanitation_heavy: 'exclusion',
  rodent_inspection: 'exclusion',
  // The general rodent visit ("Rodent Pest Control Service"): the first look, as the inspection.
  rodent_general_one_time: 'exclusion',
  // Dead-rodent removal and odor treatment: cleanup, reported with the sanitation services.
  rodent_dead_animal_removal: 'exclusion',
  rodent_dead_animal_sanitation: 'exclusion',
  // Trapping and bait stations: the rodent line.
  rodent_trapping: 'rodent',
  rodent_trapping_followup: 'rodent',
  rodent_trap_check_additional: 'rodent',
  rodent_bait_quarterly: 'rodent',
  rodent_bait_setup: 'rodent',
  rodent_monitoring: 'rodent',
  trap_only_retainer_monthly: 'rodent',
  trap_only_retainer_plus: 'rodent',
  trap_only_retainer_standard: 'rodent',
});

/**
 * The capability category / service line a service-library row names, or null when it names
 * none (the caller then reads the visit NAME). `row` = { service_key, category, name }, any
 * of them optional. The key first (CATALOG_KEY_LINES), then the category. A 'rodent' row whose
 * key is not listed (a service added to the library later) is the rodent line only when its own
 * catalog NAME says trapping or bait and names no exclusion work; otherwise it is exclusion, as an
 * unknown rodent name is. The category already says "rodent", so the name needs no rodent word
 * ("Bait Station Refill" is the rodent line).
 */
function lineForCatalogRow(row) {
  if (!row) return null;
  const key = String(row.service_key || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CATALOG_KEY_LINES, key)) return CATALOG_KEY_LINES[key];
  const line = categoryForCatalogCategory(row.category);
  if (line !== 'rodent') return line;
  const name = String(row.name || '');
  return TRAP_OR_BAIT_NAME.test(name) && !RODENT_ROW_EXCLUSION_WORK.test(name) ? 'rodent' : 'exclusion';
}

function classifyServiceCategory(serviceType) {
  const s = String(serviceType || '').toLowerCase();
  // A caller with no visit name passes the service KEY as the name (a key-only slot search): a
  // listed key decides first, the same way the catalog row would.
  const key = s.trim();
  if (Object.prototype.hasOwnProperty.call(CATALOG_KEY_LINES, key)) return CATALOG_KEY_LINES[key];
  for (const [cat, re] of CATEGORY_PATTERNS) {
    if (re.test(s)) return cat;
  }
  return 'general';
}

function serviceFamilies(serviceType) {
  const text = String(serviceType || '').replace(/_/g, ' ');
  const out = new Set();
  if (CATEGORY_PATTERNS.find(([key]) => key === 'lawn')[1].test(text)) out.add('lawn');
  if (/pest|insect|\bant\b|roach|spider|flea|tick/i.test(text)
    || CATEGORY_PATTERNS.some(([key, pattern]) => key !== 'lawn' && pattern.test(text))) {
    out.add('pest');
  }
  if (out.size) return out;
  const category = classifyServiceCategory(text);
  if (category === 'lawn') out.add('lawn');
  else if (category !== 'general') out.add('pest');
  return out;
}

function serviceFamily(serviceType) {
  const families = serviceFamilies(serviceType);
  return families.size === 1 ? [...families][0] : null;
}

// Bounded soft same-service-family tie-break (owner 2026-12-14): at most
// +-1.5 min (<= 3.0 min max swing between a 100%-matching day and a 100%-opposite
// day), rounded to 0.5-min steps. Excludes `excludeId` so a stop never counts
// itself; empty, unknown, and combined lawn+pest work stay 0.
const FAMILY_TIE_BREAK_MAX_MIN = 1.5;

function normalizeExcludeIds(excludeId, excludeIds) {
  const out = new Set();
  if (excludeId != null) out.add(String(excludeId));
  for (const id of excludeIds || []) {
    if (id != null) out.add(String(id));
  }
  return out;
}

function serviceDescriptorText(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  return String(item.service_type || item.serviceType || item.service_name || item.name || item.service_key || item.serviceKey || '').trim();
}

function combineServiceTypes(items) {
  const seen = new Set();
  const parts = [];
  for (const item of items || []) {
    const text = serviceDescriptorText(item);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(text);
  }
  return parts.length ? parts.join(' + ') : null;
}

const rowFamilies = (row) => (row?.service_family === 'lawn' || row?.service_family === 'pest' ? new Set([row.service_family]) : serviceFamilies(row?.service_type));

function rowFamily(row) {
  const fams = new Set();
  for (const item of Array.isArray(row) ? row : [row]) for (const fam of rowFamilies(item)) fams.add(fam);
  return fams.size === 1 ? [...fams][0] : null;
}

function familyWorkDominance(rows, family, excludeId, excludeIds) {
  const work = { lawn: 0, pest: 0 };
  const skip = normalizeExcludeIds(excludeId, excludeIds);
  for (const row of rows || []) {
    if (skip.size && row?.id != null && skip.has(String(row.id))) continue;
    const key = rowFamily(row);
    if (key) work[key] += Math.max(0, Number(row.estimated_duration_minutes) || 60);
  }
  const total = work.lawn + work.pest;
  if (!total) return 0;
  const other = family === 'lawn' ? 'pest' : 'lawn';
  return (work[family] - work[other]) / total;
}

function familyNeighborSwitches(family, before, after) {
  const previous = rowFamily(before);
  const next = rowFamily(after);
  const prevDiff = previous && previous !== family ? 1 : 0;
  const nextDiff = next && next !== family ? 1 : 0;
  const split = previous && next && previous !== next ? 1 : 0;
  return prevDiff + nextDiff - split;
}

function serviceFamilyTieBreak(rows, serviceType, { before, after, excludeId, excludeIds } = {}) {
  const family = serviceFamily(serviceType);
  if (!family) return 0;
  const dominance = familyWorkDominance(rows, family, excludeId, excludeIds);
  const switches = familyNeighborSwitches(family, before, after);
  const raw = FAMILY_TIE_BREAK_MAX_MIN * dominance - 0.3 * switches;
  const clamped = Math.max(-FAMILY_TIE_BREAK_MAX_MIN, Math.min(FAMILY_TIE_BREAK_MAX_MIN, raw));
  return Math.round(clamped * 2) / 2;
}

// A finite preference, measured in route-score minutes. Work rows contribute
// their actual allowance; several services at one visit do not count as
// several geographic stops. Empty, unknown and balanced days stay neutral.
function serviceFamilyPreference(rows, serviceType, { before, after } = {}) {
  const family = serviceFamily(serviceType);
  if (!family) return 0;
  const dominance = familyWorkDominance(rows, family, null, null);
  const switches = familyNeighborSwitches(family, before, after);
  return 8 * dominance - 3 * switches;
}

/**
 * Default time-of-day window for a service when the customer has no explicit
 * preferred_time. Lawn-family → mid/late morning; everything pest-family → early.
 */
function defaultTimeWindow(serviceType) {
  const category = classifyServiceCategory(serviceType);
  return LAWN_FAMILY.has(category) ? TIME_WINDOWS.late_morning : TIME_WINDOWS.early_morning;
}

// Map the property_preferences.preferred_time enum → a TIME_WINDOWS bucket. The portal asks for morning or afternoon
// (owner 2026-12-26). The two values it no longer writes keep every start they allowed before and gain the rest of
// their half day, so no booked visit falls outside its customer's saved time because of the change.
function timeWindowForPreferenceKey(key) {
  if (!key || key === 'no_preference') return null;
  if (key === 'afternoon' && require('../scheduling/policy').capacityEnabled()) {
    // Half-open anchor range: the final 16:00 start promises arrival by 18:00.
    return { ...TIME_WINDOWS.afternoon, endMin: 17 * 60, label: '12:00–6:00 PM' };
  }
  return TIME_WINDOWS[key === 'early_morning' ? 'morning' : key] || null;
}

module.exports = {
  TIME_WINDOWS,
  CAPABILITY_CATEGORIES,
  CLEARANCE_CATEGORIES,
  clearanceFor,
  CATALOG_CATEGORY_LINES,
  CATALOG_KEY_LINES,
  categoryForCatalogCategory,
  lineForCatalogRow,
  classifyServiceCategory,
  serviceFamilies,
  serviceFamily,
  serviceFamilyPreference,
  serviceFamilyTieBreak,
  combineServiceTypes,
  FAMILY_TIE_BREAK_MAX_MIN,
  defaultTimeWindow,
  timeWindowForPreferenceKey,
};
