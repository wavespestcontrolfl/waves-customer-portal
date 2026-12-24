// Service-truthful 1-tap photo caption presets for non-lawn tech closeouts
// (owner 2026-12-04 "build core"; the "Optional: snap a quick photo" line that
// came with them was removed 2026-12-24, techs know to take photos).
//
// Invariants:
// - Routine clean general pest stops stay 100% untouched (owner Nov 27
//   "optional photo" ruling): no presets and zero extra taps unless
//   activity is found or the stop is Initial, Rodent, Bee/Wasp, Re-Service,
//   or Specialty.
// - Presets are strictly service-truthful (e.g., never offer "Entry point
//   sealed" on a trapping-only or bait-station-only rodent stop).
// - Every preset is free of banned customer copy, efficacy claims, access
//   codes, or pricing.

const EXCLUDED_RE = /\b(?:wdo|wood[\s_-]?destroying|pre[\s_-]?slab|pre[\s_-]?treat|lawn|turf|tree|shrub|ornamental|palm|assessment)\b/i;
const BEE_WASP_RE = /\b(?:bee|bees|wasp|wasps|hornet|hornets|yellow[\s_-]?jacket|stinging)\b/i;
const RODENT_RE = /\b(?:rodent|rat|rats|mouse|mice)\b/i;
const EXCLUSION_RE = /\b(?:exclusion|proofing|seal(?:ing)?)\b/i;
const TRAPPING_RE = /\b(?:trap|trapping|traps)\b/i;
const BAIT_STATION_RE = /\b(?:bait[\s_-]?stations?|stations?|rodent[\s_-]?monitoring)\b/i;
const SANITATION_RE = /\b(?:sanitation|decontaminat\w*|cleanup)\b/i;
const TERMITE_RE = /\b(?:termite|sentricon|bait[\s_-]?station.*termite)\b/i;
const RESERVICE_RE = /\b(?:re[\s_-]?service|callback|follow[\s_-]?up)\b/i;
const INITIAL_RE = /\b(?:initial|first[\s_-]?visit|start[\s_-]?up|one[\s_-]?time)\b/i;
const SPECIALTY_RE = /\b(?:roach|cockroach|german|bed[\s_-]?bug|flea|tick|wildlife|fire[\s_-]?ant|ant[\s_-]?treatment|mosquito|misting)\b/i;

export const PRESET_SAFETY_BANNED_RE = /\b(?:safe|pet[\s-]?safe|non[\s-]?toxic|eco[\s-]?friendly|natural|organic|epa[\s-]?approved|guarante\w*|eliminat\w*|eradicat\w*|cleared|resolved|gone|permanent\w*|gate\s*code|access\s*code|pin\s*code)\b|\$\s*\d/i;

export function isSafePhotoPreset(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return Boolean(s) && s.length <= 80 && !PRESET_SAFETY_BANNED_RE.test(s);
}

function cleanUniquePresets(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    const key = s.toLowerCase();
    if (!seen.has(key) && isSafePhotoPreset(s)) {
      seen.add(key);
      out.push(s);
    }
    if (out.length >= 4) break;
  }
  return out;
}

function buildPestActivityPresets(foundPests, foundZones) {
  const pests = (Array.isArray(foundPests) ? foundPests : []).map((s) => String(s || '').trim()).filter(Boolean);
  const zones = (Array.isArray(foundZones) ? foundZones : []).map((s) => String(s || '').trim()).filter(Boolean);
  const presets = [];
  if (pests.length && zones.length) presets.push(`${pests[0]} activity — ${zones[0]}`);
  if (pests.length) presets.push(`${pests[0]} activity noted`);
  if (zones.length) presets.push(`Activity treated — ${zones[0]}`);
  presets.push('Activity area treated', 'Entry point checked');
  return cleanUniquePresets(presets);
}

function isActivityFoundValue(value) {
  if (value === true) return true;
  return typeof value === 'string' && value.trim().toLowerCase() === 'yes';
}

function rodentPresetsFor(haystack) {
  if (EXCLUSION_RE.test(haystack)) {
    return cleanUniquePresets(['Entry point sealed', 'Gap sealed along roofline', 'Exterior proofing completed', 'Area inspected']);
  }
  if (TRAPPING_RE.test(haystack)) {
    return cleanUniquePresets(['Trap checked and reset', 'Activity evidence noted', 'Entry gap noted for follow-up', 'Area inspected']);
  }
  if (BAIT_STATION_RE.test(haystack)) {
    return cleanUniquePresets(['Bait station checked', 'Station secured along perimeter', 'Activity evidence noted', 'Area inspected']);
  }
  if (SANITATION_RE.test(haystack)) {
    return cleanUniquePresets(['Sanitation area treated', 'Affected area cleaned and inspected', 'Activity evidence noted', 'Area inspected']);
  }
  return cleanUniquePresets(['Activity evidence noted', 'Entry gap noted during inspection', 'Exterior perimeter inspected', 'Area inspected']);
}

const NO_PRESETS = Object.freeze([]);

const PRESET_RULES = [
  {
    match: ({ haystack }) => RODENT_RE.test(haystack) || EXCLUSION_RE.test(haystack),
    build: ({ haystack }) => rodentPresetsFor(haystack),
  },
  {
    match: ({ haystack }) => BEE_WASP_RE.test(haystack),
    build: () => cleanUniquePresets(['Nest removed', 'Nest area treated', 'Eaves and soffits checked', 'Area treated']),
  },
  {
    match: ({ activityFound }) => isActivityFoundValue(activityFound),
    build: ({ foundPests, foundZones }) => buildPestActivityPresets(foundPests, foundZones),
  },
  {
    match: ({ isCallback, haystack }) => isCallback === true || RESERVICE_RE.test(haystack),
    build: () => cleanUniquePresets(['Follow-up area treated', 'Entry point checked', 'Exterior perimeter treated', 'Area inspected']),
  },
  {
    match: ({ haystack }) => INITIAL_RE.test(haystack),
    build: () => cleanUniquePresets(['Exterior perimeter treated', 'Foundation and entry checked', 'Activity area treated', 'Area inspected']),
  },
  {
    match: ({ haystack }) => TERMITE_RE.test(haystack),
    build: () => cleanUniquePresets(['Monitoring station checked', 'Foundation area inspected', 'Treatment area documented']),
  },
  {
    match: ({ haystack, typedType }) => SPECIALTY_RE.test(haystack) || Boolean(String(typedType || '').trim()),
    build: () => cleanUniquePresets(['Activity area treated', 'Harborage area checked', 'Area inspected']),
  },
];

export function resolveServicePhotoPresets(input = {}) {
  const haystack = [input.serviceType, input.serviceKey, input.typedType, input.visitReason].filter(Boolean).join(' ');
  if (EXCLUDED_RE.test(haystack)) return NO_PRESETS;
  const ctx = { ...input, haystack };
  const rule = PRESET_RULES.find((entry) => entry.match(ctx));
  return rule ? rule.build(ctx) : NO_PRESETS;
}

export function resolveVisitPhotoPresets(service, ctx, form) {
  const s = service || {};
  const c = ctx || {};
  const v = c.visit || {};
  const f = form || {};
  return resolveServicePhotoPresets({
    serviceType: v.serviceType || s.serviceType || s.routedServiceType || '',
    serviceKey: v.serviceKey || s.routedServiceKey || '',
    typedType: v.typedType || s.typedType || '',
    visitReason: c.visitReason || '',
    isCallback: Boolean(v.isCallback || s.isCallback),
    activityFound: isActivityFoundValue(f.activityFound),
    foundPests: f.foundPests,
    foundZones: f.foundZones,
  });
}
