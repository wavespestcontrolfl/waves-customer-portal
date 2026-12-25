/**
 * Calibrated on-site duration estimates for the pricing engine, booking slots,
 * self-booking cutoff (>120 min), and Admin schedule pre-fill.
 *
 * Strictly read-only: NEVER mutates customer prices, laborCost, marginFloorOk,
 * or completed-visit job-costing standards.
 */

const { BED_BUG, RODENT, SPECIALTY } = require('./constants');
const {
  TERMITE_BAIT_INSTALL_OFFICE_REASON,
  roundToNearestHour,
  multiHourMetadataFields,
  multiHourHoldMessage,
  buildMultiHourHoldRefusalBody,
  buildMultiHourAcceptNotification,
} = require('./multi-hour-hold-copy');

const MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES = 120;
const MULTI_DAY_THRESHOLD_MINUTES = 480;
const ROUTINE_SLOT_THRESHOLD_MINUTES = 60;
const PRESLAB_SMALL_SLAB_MAX_SQFT = 3000;

const LAWN_TAPER_THRESHOLD_SQFT = 20000;
const LAWN_BASE_MINUTES = 12;
const LAWN_MINUTES_PER_1K_UNDER_20K = 2.5;
const LAWN_MINUTES_PER_1K_OVER_20K = 1.25;

const SANITATION_TIER_FALLBACK_MINUTES = Object.freeze({
  light: 120,
  standard: 240,
  heavy: 420,
});

const EXCLUSION_NON_WORK_COMPONENTS = new Set([
  'job_minimum',
  'whole_home_minimum',
  'urgency_surcharge',
  'inspect_fee',
]);

const NON_WORK_SERVICE_KEYS = new Set([
  'waveguard_setup',
  'setup_fee',
  'one_time_adjustment',
  'rodent_package_discount',
  'rodent_guarantee',
  'rodent_bait_setup',
  'dead_rodent_same_day_fee',
  'termite_bond',
  'termite_station_rental',
  'manual_discount',
  'discount',
]);

const SERVICE_TEXT_RULES = [
  [/bora[- ]?care|boracare/, 'bora_care'],
  [/pre[- ]?slab|preslab/, 'pre_slab_termiticide'],
  [/trench|liquid termite/, 'trenching'],
  [/termite.*(install|setup|station)|(install|setup|station).*termite/, 'termite_bait_install'],
  [/termite.*foam|foam.*termite/, 'foam_drill'],
  [/termite/, 'termite_bait'],
  [/dead (?:rodent|animal).*sanitation/, 'rodent_dead_animal_sanitation'],
  [/sanitation/, 'rodent_sanitation'],
  [/exclusion|wire mesh|bird box|barrel tile/, 'rodent_exclusion'],
  [/dead rodent|dead animal/, 'rodent_dead_animal_removal'],
  [/bed bug/, 'bed_bug'],
  [/dethatch/, 'dethatching'],
  [/top dress/, 'top_dressing'],
  [/plugging/, 'plugging'],
  [/misting/, 'mosquito_misting'],
  [/mosquito/, 'mosquito'],
  [/tree|shrub/, 'tree_shrub'],
  [/lawn/, 'lawn_care'],
  [/pest/, 'pest_control'],
];

const RECURRING_SERVICE_KEYS = new Set([
  'termite_bait', 'foam_recurring', 'mosquito_misting',
  'pest_control', 'lawn_care', 'tree_shrub', 'mosquito', 'rodent_bait', 'palm_injection',
]);

const TERMITE_INSTALL_KEYS = new Set([
  'termite_bait_install', 'termite_bait_installation', 'termite_installation_setup',
]);

const ENGINE_KEY_ALIASES = Object.freeze({
  termite_bait_install: 'termite_bait',
  termite_bait_installation: 'termite_bait',
  termite_installation_setup: 'termite_bait',
  rodent_exclusion: 'exclusion',
  exclusion: 'rodent_exclusion',
  lawn_care: 'one_time_lawn',
  one_time_lawn: 'lawn_care',
  pest_control: 'one_time_pest',
  mosquito: 'one_time_mosquito',
});

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegativeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function roundUpToQuarterHour(minutes) {
  const n = positiveNumber(minutes);
  return n ? Math.ceil(n / 15) * 15 : null;
}

function parseEstimateDataSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeServiceToken(line = {}) {
  const raw = line.service || line.engineKey || line.serviceKey || line.service_key || line.key || '';
  return String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function lineSearchText(line = {}) {
  return [line.service, line.engineKey, line.serviceKey, line.service_key, line.key, line.name, line.label, line.displayName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function inferCanonicalServiceKey(line = {}) {
  const token = normalizeServiceToken(line);
  if (token) return token;
  const text = lineSearchText(line);
  if (!text) return '';
  const match = SERVICE_TEXT_RULES.find(([regex]) => regex.test(text));
  return match ? match[1] : '';
}

// Owner 2026-12-24: landscaping (beds, walkways) never adds time to a lawn
// visit, so property complexity is deliberately not read here.
function lawnPressureMinutes(line = {}, property = {}) {
  const pressure = String(
    line.pressure || property.features?.pestPressure || property.pestPressure || '',
  ).trim().toUpperCase();
  return ['HIGH', 'SEVERE', 'VERY_HIGH'].includes(pressure) ? 5 : 0;
}

function lawnOnSiteMinutes(line = {}, property = {}) {
  const rowSqFt = positiveNumber(line.lawnSqFt) ?? positiveNumber(line.turfSf);
  const stamped = positiveNumber(line.estimatedOnSiteMinutes);
  if (!rowSqFt && stamped) return Math.round(stamped);
  const turfSqFt = rowSqFt
    ?? positiveNumber(property.turfSf)
    ?? positiveNumber(property.lawnSqFt)
    ?? positiveNumber(property.estimatedTurfSf);
  if (!turfSqFt) return stamped ? Math.round(stamped) : null;
  const underCap = Math.min(LAWN_TAPER_THRESHOLD_SQFT, turfSqFt);
  const overCap = Math.max(0, turfSqFt - LAWN_TAPER_THRESHOLD_SQFT);
  const minutes = LAWN_BASE_MINUTES
    + (underCap / 1000) * LAWN_MINUTES_PER_1K_UNDER_20K
    + (overCap / 1000) * LAWN_MINUTES_PER_1K_OVER_20K
    + lawnPressureMinutes(line, property);
  return Math.round(minutes);
}

function pestOnSiteMinutes(line = {}, property = {}) {
  const diag = positiveNumber(line.diagnosticEstimatedMinutes)
    ?? positiveNumber(line.productionDiagnostics?.estimatedMinutes)
    ?? positiveNumber(line.estimatedOnSiteMinutes);
  if (diag) return Math.round(diag);
  const homeSqFt = positiveNumber(line.homeSqFt)
    ?? positiveNumber(line.footprintUsed)
    ?? positiveNumber(property.homeSqFt)
    ?? positiveNumber(property.livingAreaSqFt)
    ?? positiveNumber(property.footprint);
  if (homeSqFt) {
    return Math.round(25 + Math.max(0, homeSqFt - 2500) / 1000 * 5);
  }
  return line._syntheticOneTimePrimary === true ? 25 : null;
}

function mosquitoOnSiteMinutes(line = {}, property = {}) {
  const rowSqFt = positiveNumber(line.mosquitoTreatableSqFt)
    ?? positiveNumber(line.treatableSqFt)
    ?? positiveNumber(line.pricingSqFt);
  const stamped = positiveNumber(line.estimatedOnSiteMinutes);
  if (!rowSqFt && stamped) return Math.round(stamped);
  const treatableSqFt = rowSqFt
    ?? positiveNumber(property.mosquitoTreatableSqFt)
    ?? positiveNumber(property.lotSqFt);
  if (!treatableSqFt) return stamped ? Math.round(stamped) : null;
  return Math.max(15, Math.round(15 + (treatableSqFt / 1000) * 1.5));
}

function mosquitoMistingInstallMinutes(line = {}) {
  if (line.quoteRequired === true) return null;
  const nozzles = nonNegativeNumber(line.nozzles);
  const risers = nonNegativeNumber(line.risers);
  if (!(nozzles > 0 || risers > 0)) {
    return positiveNumber(line.installEstimatedOnSiteMinutes);
  }
  const crewMinutes = (4 + nozzles * (12 / 60) + risers * (20 / 60)) * 30;
  return Number.isFinite(crewMinutes) && crewMinutes > 0 ? Math.round(crewMinutes) : null;
}

function termiteBaitInstallMinutes(line = {}) {
  const stations = positiveNumber(line.stations)
    ?? positiveNumber(line.stationCount)
    ?? positiveNumber(line.installation?.stations);
  if (!stations) return positiveNumber(line.installEstimatedOnSiteMinutes);
  // Owner 2026-12-18: 30m setup + 3m/station (top of industry auger range; 20 st = 90m -> 2h whole-hour block).
  return Math.round(30 + stations * 3);
}

function trenchingOnSiteMinutes(line = {}) {
  const dirt = nonNegativeNumber(line.dirtLF);
  const concrete = nonNegativeNumber(line.concreteLF);
  // Owner 2026-12-18: solo-tech benchmark (45m setup + 1.5m/LF dirt + 3.5m/LF concrete; 150d+50c = 445m -> 7h).
  if (dirt > 0 || concrete > 0) {
    return Math.round(45 + dirt * 1.5 + concrete * 3.5);
  }
  const perimeter = positiveNumber(line.perimeter) ?? positiveNumber(line.perimeterLF);
  if (!perimeter) return positiveNumber(line.estimatedOnSiteMinutes);
  const pct = Math.min(100, Math.max(0, nonNegativeNumber(line.concretePct)));
  const derivedConcrete = perimeter * (pct / 100);
  const derivedDirt = perimeter - derivedConcrete;
  return Math.round(45 + derivedDirt * 1.5 + derivedConcrete * 3.5);
}

function parseBarrelEaveFt(line = {}) {
  const direct = positiveNumber(line.barrelEaveFt) ?? positiveNumber(line.eaveFt);
  if (direct) return direct;
  const text = `${line.name || ''} ${line.label || ''} ${line.detail || ''}`;
  const match = text.match(/(\d+(?:\.\d+)?)\s*ft(?:\s+of\s+eave|\s+barrel)/i);
  return match ? positiveNumber(match[1]) || 0 : 0;
}

function exclusionHighAccessMultiplier(line = {}, context = {}) {
  const stories = positiveNumber(context.stories)
    ?? positiveNumber(line.stories)
    ?? positiveNumber(context.property?.stories)
    ?? 1;
  const roof = String(
    line.roofStyle || line.roofType || context.roofType || context.property?.roofType || '',
  ).trim().toLowerCase();
  const isTile = roof === 'flat_tile' || roof === 'barrel_tile' || roof.includes('tile');
  if (stories >= 2 || isTile || Number(line.storyMult) > 1 || Number(line.roofMult) > 1) {
    return 1.25;
  }
  return 1.0;
}

function extractExclusionV2Counts(line = {}) {
  const q = line.quantities || {};
  const stdPts = nonNegativeNumber(q.standardWireMeshPoints ?? line.standardWireMeshPoints);
  const advPts = nonNegativeNumber(q.advancedWireMeshPoints ?? line.advancedWireMeshPoints);
  const birdBoxes = nonNegativeNumber(q.standardBirdBoxes ?? line.standardBirdBoxes)
    + nonNegativeNumber(q.tileHighBirdBoxes ?? line.tileHighBirdBoxes)
    + nonNegativeNumber(q.customBirdBoxes ?? line.customBirdBoxes);
  const softLF = nonNegativeNumber(q.meshSoftLF ?? line.meshSoftLF);
  const hardLF = nonNegativeNumber(q.meshConcreteLF ?? line.meshConcreteLF);
  const barrelEaveFt = parseBarrelEaveFt(line);
  return { stdPts, advPts, birdBoxes, softLF, hardLF, barrelEaveFt };
}

function wholeHomeFallbackMinutes(line = {}, context = {}) {
  const homeSqFt = positiveNumber(line.homeSqFt)
    ?? positiveNumber(context.property?.homeSqFt)
    ?? positiveNumber(context.property?.footprint)
    ?? 2000;
  return Math.max(90, Math.round(homeSqFt / 20));
}

// Owner sliding scale (2026-12-08): 30m 1st point, +20m pts 2-4, +15m pts 5-8, +12m pts 9+.
function exclusionSlidingPointMinutes(count) {
  const n = nonNegativeNumber(count);
  if (n <= 0) return 0;
  return Math.min(1, n) * 30
    + Math.min(3, Math.max(0, n - 1)) * 20
    + Math.min(4, Math.max(0, n - 4)) * 15
    + Math.max(0, n - 8) * 12;
}

function scaledExclusionPointsMinutes(stdPts, advPts, highAccessMult) {
  const totalPts = stdPts + advPts;
  const basePtsMin = exclusionSlidingPointMinutes(totalPts);
  if (!(totalPts > 0 && advPts > 0 && highAccessMult > 1)) return basePtsMin;
  return basePtsMin * (1 + (advPts / totalPts) * (highAccessMult - 1));
}

function rodentExclusionV2Minutes(line = {}, context = {}) {
  const c = extractExclusionV2Counts(line);
  const totalWork = c.stdPts + c.advPts + c.birdBoxes + c.softLF + c.hardLF + c.barrelEaveFt;
  if (totalWork > 0) {
    const highAccessMult = exclusionHighAccessMultiplier(line, context);
    const ptsMin = scaledExclusionPointsMinutes(c.stdPts, c.advPts, highAccessMult);
    return Math.round(ptsMin + c.birdBoxes * 25 + c.softLF * 2 + c.hardLF * 3 + c.barrelEaveFt * 1.5);
  }
  if (line.sealScope === 'whole_home' || line.component === 'whole_home_minimum') {
    return wholeHomeFallbackMinutes(line, context);
  }
  return null;
}

function rodentExclusionLegacyMinutes(line = {}, context = {}) {
  const p = line.points && typeof line.points === 'object' ? line.points : null;
  if (!p) return null;
  const std = nonNegativeNumber(p.simple) + nonNegativeNumber(p.moderate);
  const adv = nonNegativeNumber(p.advanced) + nonNegativeNumber(p.specialty);
  if (std + adv > 0) {
    return Math.round(scaledExclusionPointsMinutes(std, adv, exclusionHighAccessMultiplier(line, context)));
  }
  return wholeHomeFallbackMinutes(line, context);
}

function rodentExclusionOnSiteMinutes(line = {}, context = {}) {
  const stamped = positiveNumber(line.jobEstimatedOnSiteMinutes) ?? positiveNumber(line.estimatedOnSiteMinutes);
  if (stamped) return Math.round(stamped);
  return rodentExclusionV2Minutes(line, context) || rodentExclusionLegacyMinutes(line, context);
}

function sanitationOnSiteMinutes(line = {}) {
  const stamped = positiveNumber(line.estimatedOnSiteMinutes);
  if (!line.tier && stamped) return Math.round(stamped);
  const rawTier = String(line.tier || 'standard').trim().toLowerCase();
  const tier = RODENT.sanitation?.legacyAliases?.[rawTier] || rawTier;
  const cfg = RODENT.sanitation?.[tier];
  const baseMin = positiveNumber(cfg?.durationMin)
    ?? SANITATION_TIER_FALLBACK_MINUTES[tier]
    ?? SANITATION_TIER_FALLBACK_MINUTES.standard;
  const sqFtOverage = nonNegativeNumber(line.sqFtOverage);
  const debrisOverage = nonNegativeNumber(line.debrisOverage);
  let accessMult = positiveNumber(line.accessMult) ?? 1.0;
  if (accessMult === 1.0) {
    const access = String(line.accessType || '').trim().toLowerCase();
    if (access === 'crawlspace') accessMult = 1.15;
    else if (access === 'tight') accessMult = 1.25;
  }
  return Math.round((baseMin + (sqFtOverage / 100) * 6 + debrisOverage * 5) * accessMult);
}

function bedBugOnSiteMinutes(line = {}) {
  const explicitRooms = positiveNumber(line.rooms) ?? positiveNumber(line.roomCount);
  const stamped = positiveNumber(line.estimatedOnSiteMinutes);
  if (explicitRooms == null && stamped) return Math.round(stamped);
  const rooms = explicitRooms ?? 1;
  const method = String(line.method || 'CHEMICAL').trim().toUpperCase();
  // Owner locked 2026-12-08: 60m base (1 room) + 15m per extra room (scheduling only).
  const chemMinutes = Math.round(60 + Math.max(0, rooms - 1) * 15);
  if (method === 'CHEMICAL' || !method) return chemMinutes;
  return Math.max(240, chemMinutes);
}

function topDressingOnSiteMinutes(line = {}) {
  const lawnSqFt = positiveNumber(line.lawnSqFt);
  if (!lawnSqFt) return positiveNumber(line.estimatedOnSiteMinutes);
  const depth = String(line.depth || 'eighth').trim().toLowerCase();
  const minutes = depth === 'eighth'
    ? (lawnSqFt / 130) + 30
    : (lawnSqFt / 130) * 1.5 + 45;
  return Math.round(minutes);
}

function pluggingOnSiteMinutes(line = {}) {
  const totalPlugs = positiveNumber(line.totalPlugs);
  if (!totalPlugs) return positiveNumber(line.estimatedOnSiteMinutes);
  const rate = positiveNumber(SPECIALTY.plugging?.laborPerPlugs) ?? 150;
  return Math.round((totalPlugs / rate) * 60);
}

function foamOnSiteMinutes(line = {}) {
  const points = positiveNumber(line.points);
  if (points) return Math.round(15 + points * 8);
  const explicit = positiveNumber(line.estimatedDurationMinutes)
    ?? positiveNumber(line.estimatedOnSiteMinutes);
  if (explicit) return Math.round(explicit);
  const hours = positiveNumber(line.laborHours) ?? positiveNumber(line.laborHrs);
  return hours ? Math.round(hours * 60) : null;
}

function preSlabPricingLaborMinutes(slabSqFt) {
  const cfg = SPECIALTY.preSlabTermiticide || {};
  const labor = cfg.labor || {};
  const large = cfg.largeSlabRules || {};
  const minHrs = labor.minHours || 1;
  const baseHrs = labor.baseHours || 0.5;
  const perSqFt = labor.hoursPerSqFt || (1 / 1500);
  const threshold = large.thresholdSqFt || 5000;
  let hrs;
  if (slabSqFt > threshold && large.rigSqFtPerHourAboveThreshold > 0) {
    const atThreshold = baseHrs + threshold * perSqFt;
    hrs = Math.min(large.maxHours || 16, Math.max(minHrs, atThreshold + (slabSqFt - threshold) / large.rigSqFtPerHourAboveThreshold));
  } else {
    hrs = Math.min(labor.maxHours || 5, Math.max(minHrs, baseHrs + slabSqFt * perSqFt));
  }
  return Math.round(hrs * 60);
}

function preSlabOnSiteMinutes(line = {}) {
  const slabSqFt = positiveNumber(line.slabSqFt) ?? positiveNumber(line.measurements?.slabSqFt?.value);
  if (slabSqFt) {
    // Owner 2026-12-08 small slabs <=3,000 sf: 30m <=250 sf + 5m per 250 sf.
    if (slabSqFt <= PRESLAB_SMALL_SLAB_MAX_SQFT) {
      return 30 + Math.ceil(Math.max(0, slabSqFt - 250) / 250) * 5;
    }
    // Owner 2026-12-18 large slabs >3,000 sf: align calendar block to pricing rig-refill hours (6,500 sf = 271m -> 5h).
    // Preserve frozen pricing-time duration (laborHrs or mapped estimatedOnSiteMinutes, e.g. preSlabLargeRules=false) before formula fallback.
    const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
    if (hours) return Math.round(hours * 60);
    const stamped = positiveNumber(line.estimatedOnSiteMinutes);
    if (stamped) return Math.round(stamped);
    return preSlabPricingLaborMinutes(slabSqFt);
  }
  const direct = positiveNumber(line.estimatedOnSiteMinutes);
  if (direct) return Math.round(direct);
  const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
  return hours ? Math.round(hours * 60) : null;
}

function boraCareOnSiteMinutes(line = {}) {
  // Owner locked 2026-12-08: 15m spray + 10m mix = 25m/gal + 20m setup midpoint (15-30m range; 7 gal = 195m <= 3.5h).
  const gallons = positiveNumber(line.gallons);
  if (gallons) return Math.round(20 + gallons * 25);
  const direct = positiveNumber(line.estimatedOnSiteMinutes);
  if (direct) return Math.round(direct);
  const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
  return hours ? Math.round(hours * 60) : null;
}

function fixedOrExplicitMinutes(fallbackMin) {
  return (line = {}) => explicitLineMinutes(line) ?? fallbackMin;
}

// The sold access tier's minutes ride the row (legacy shape onSiteMinutes, raw engine line durationMin).
function deadRodentSanitationMinutes(line = {}) {
  return explicitLineMinutes(line) ?? positiveNumber(line.onSiteMinutes) ?? positiveNumber(line.durationMin) ?? 165;
}

function palmInjectionOnSiteMinutes(line = {}) {
  const palms = positiveNumber(line.palmCount) ?? positiveNumber(line.palms) ?? positiveNumber(line.quantity);
  if (palms) return Math.round(15 + Math.max(0, palms - 1) * 9);
  return explicitLineMinutes(line) ?? 30;
}

function dethatchingOnSiteMinutes(line = {}) {
  const direct = positiveNumber(line.estimatedMinutes)
    ?? positiveNumber(line.timeMin)
    ?? positiveNumber(line.estimatedOnSiteMinutes);
  return direct ? Math.round(direct) : null;
}

function commercialLineOnSiteMinutes(line = {}) {
  const direct = positiveNumber(line.onSiteMin)
    ?? positiveNumber(line.onSiteMinCombined)
    ?? positiveNumber(line.laborMinutesPerVisit)
    ?? positiveNumber(line.estimatedOnSiteMinutes);
  return direct ? Math.round(direct) : null;
}

function explicitLineMinutes(line = {}) {
  const direct = positiveNumber(line.estimatedOnSiteMinutes)
    ?? positiveNumber(line.onSiteMinutes)
    ?? positiveNumber(line.estimatedDurationMinutes)
    ?? positiveNumber(line.estimated_duration_minutes)
    ?? positiveNumber(line.onSiteMin);
  if (direct) return Math.round(direct);
  const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
  return hours ? Math.round(hours * 60) : null;
}

function treeShrubOnSiteMinutes(line = {}) {
  return positiveNumber(line.onSiteMin) ? Math.round(Number(line.onSiteMin)) : explicitLineMinutes(line);
}

function mosquitoMistingOnSiteMinutes(line = {}, context = {}) {
  return context.isInstall ? mosquitoMistingInstallMinutes(line) : positiveNumber(line.laborMinutesPerVisit);
}

function termiteBaitOnSiteMinutes(line = {}, context = {}) {
  return context.isInstall ? termiteBaitInstallMinutes(line) : null;
}

const SERVICE_DURATION_HANDLERS = Object.freeze({
  lawn_care: (line, ctx) => lawnOnSiteMinutes(line, ctx.property),
  one_time_lawn: (line, ctx) => lawnOnSiteMinutes(line, ctx.property),
  lawn_pest_control: (line, ctx) => lawnOnSiteMinutes(line, ctx.property),
  pest_control: (line, ctx) => pestOnSiteMinutes(line, ctx.property),
  one_time_pest: (line, ctx) => pestOnSiteMinutes(line, ctx.property),
  tree_shrub: (line) => treeShrubOnSiteMinutes(line),
  mosquito: (line, ctx) => mosquitoOnSiteMinutes(line, ctx.property),
  one_time_mosquito: (line, ctx) => mosquitoOnSiteMinutes(line, ctx.property),
  mosquito_misting: (line, ctx) => mosquitoMistingOnSiteMinutes(line, ctx),
  termite_bait_install: (line) => termiteBaitInstallMinutes(line),
  termite_bait_installation: (line) => termiteBaitInstallMinutes(line),
  termite_installation_setup: (line) => termiteBaitInstallMinutes(line),
  termite_bait: (line, ctx) => termiteBaitOnSiteMinutes(line, ctx),
  bora_care: (line) => boraCareOnSiteMinutes(line),
  pre_slab_termiticide: (line) => preSlabOnSiteMinutes(line),
  pre_slab: (line) => preSlabOnSiteMinutes(line),
  termite_pretreatment: (line) => preSlabOnSiteMinutes(line),
  trenching: (line) => trenchingOnSiteMinutes(line),
  termite_trenching: (line) => trenchingOnSiteMinutes(line),
  termite_liquid: (line) => trenchingOnSiteMinutes(line),
  rodent_exclusion: (line, ctx) => rodentExclusionOnSiteMinutes(line, ctx),
  exclusion: (line, ctx) => rodentExclusionOnSiteMinutes(line, ctx),
  rodent_sanitation: (line) => sanitationOnSiteMinutes(line),
  bed_bug: (line) => bedBugOnSiteMinutes(line),
  bed_bug_treatment: (line) => bedBugOnSiteMinutes(line),
  dethatching: (line) => dethatchingOnSiteMinutes(line),
  top_dressing: (line) => topDressingOnSiteMinutes(line),
  plugging: (line) => pluggingOnSiteMinutes(line),
  foam_drill: (line) => foamOnSiteMinutes(line),
  foam_recurring: (line) => foamOnSiteMinutes(line),
  cockroach_control: fixedOrExplicitMinutes(45),
  pest_initial_roach: fixedOrExplicitMinutes(45),
  german_roach: fixedOrExplicitMinutes(45),
  vehicle_german_roach: fixedOrExplicitMinutes(30),
  flea_tick: fixedOrExplicitMinutes(45),
  flea_package: fixedOrExplicitMinutes(45),
  tick_control: fixedOrExplicitMinutes(45),
  wdo_inspection: fixedOrExplicitMinutes(60),
  honey_bee_removal: fixedOrExplicitMinutes(45),
  bee_wasp_removal: fixedOrExplicitMinutes(30),
  mud_dauber_removal: fixedOrExplicitMinutes(30),
  rodent_dead_animal_removal: fixedOrExplicitMinutes(45),
  rodent_dead_animal_sanitation: (line) => deadRodentSanitationMinutes(line),
  area_addon_web_sweep: fixedOrExplicitMinutes(20),
  area_addon_fire_ant_yard: fixedOrExplicitMinutes(30),
  fire_ant: fixedOrExplicitMinutes(30),
  lawn_pest_knockdown: fixedOrExplicitMinutes(30),
  palm_injection: (line) => palmInjectionOnSiteMinutes(line),
  mosquito_misting_service: fixedOrExplicitMinutes(40),
  mosquito_misting_refill: fixedOrExplicitMinutes(20),
});

function estimateLineOnSiteMinutes(line = {}, context = {}) {
  if (!line || typeof line !== 'object') return null;
  const service = inferCanonicalServiceKey(line);
  if (NON_WORK_SERVICE_KEYS.has(service)) return null;
  if (service.startsWith('commercial_')) return commercialLineOnSiteMinutes(line);
  const handler = SERVICE_DURATION_HANDLERS[service];
  return handler ? handler(line, context) : explicitLineMinutes(line);
}

function estimateInstallOnSiteMinutes(line = {}) {
  const service = inferCanonicalServiceKey(line);
  if (service === 'termite_bait' || TERMITE_INSTALL_KEYS.has(service)) {
    return termiteBaitInstallMinutes(line);
  }
  if (service === 'mosquito_misting') {
    return mosquitoMistingInstallMinutes(line);
  }
  return null;
}

function isRecurringEngineLine(line = {}) {
  const service = inferCanonicalServiceKey(line);
  if (!service) return false;
  if (RECURRING_SERVICE_KEYS.has(service)) return true;
  if (service.startsWith('commercial_')) {
    return Number(line.annual || line.monthly || 0) > 0 || !Number(line.price || 0);
  }
  return false;
}

function isOneTimeEngineLine(line = {}) {
  const service = inferCanonicalServiceKey(line);
  return !!(service && !NON_WORK_SERVICE_KEYS.has(service) && !isRecurringEngineLine(line));
}

function isTermiteInstallPresent(line = {}, estData = {}) {
  if (!line || typeof line !== 'object' || line.monitoringOnly === true) return false;
  if (line.hasTermiteInstall === true) return true;
  if (!(positiveNumber(line.stations) ?? positiveNumber(line.stationCount))) return false;
  return Boolean(
    line.installation
    || line.ownership === 'rent'
    || positiveNumber(estData?.oneTime?.tmInstall ?? estData?.result?.oneTime?.tmInstall),
  );
}

const PROPERTY_INPUT_KEYS = ['stories', 'roofType', 'homeSqFt', 'footprint', 'turfSf', 'lawnSqFt', 'lotSqFt', 'mosquitoTreatableSqFt'];

function resolveBaseProperty(estData, authoritative, pricingAuthority) {
  const auth = authoritative ?? authoritativeContainerFor(estData, pricingAuthority);
  const authProperty = auth?.property || auth?.results?.property || null;
  if (authProperty) return { base: authProperty, auth };
  if (estData?.property) return { base: estData.property, auth };
  const allowEngineFallback = !isServerAuthority(estData, pricingAuthority)
    && !(auth && auth !== estData?.engineResult);
  return { base: (allowEngineFallback && estData?.engineResult?.property) || {}, auth };
}

function lawnMetaSqFtOf(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const nested = auth.results && auth.results.lawnMeta;
  const direct = auth.lawnMeta;
  return positiveNumber(nested && nested.lsf) ?? positiveNumber(direct && direct.lsf);
}

function propertyFromEstimateData(estData = {}, { authoritative = null, pricingAuthority = null } = {}) {
  const { base, auth } = resolveBaseProperty(estData, authoritative, pricingAuthority);
  const inputs = (estData && (estData.inputs || estData.engineInputs)) || {};
  const lawnMetaSqFt = lawnMetaSqFtOf(auth);
  const merged = { ...base };
  for (const key of PROPERTY_INPUT_KEYS) {
    if (merged[key] == null && inputs[key] != null) merged[key] = inputs[key];
  }
  if (merged.turfSf == null) merged.turfSf = lawnMetaSqFt ?? inputs.measuredTurfSf ?? inputs.lawnSqFt;
  if (merged.lawnSqFt == null && lawnMetaSqFt != null) merged.lawnSqFt = lawnMetaSqFt;
  return merged;
}

function collectRemovedServiceKeys(estData = {}) {
  const raw = estData?.customerOptOuts?.removedKeys
    || estData?.removedServiceKeys
    || estData?.serviceOptOut?.removedKeys
    || [];
  return new Set((Array.isArray(raw) ? raw : []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
}

function isSkippableExclusionRow(row) {
  return EXCLUSION_NON_WORK_COMPONENTS.has(row.component)
    && !positiveNumber(row.jobEstimatedOnSiteMinutes)
    && !positiveNumber(row.estimatedOnSiteMinutes)
    && row.component !== 'whole_home_minimum';
}

function isTermiteInstallRowForSummary(service, row) {
  return TERMITE_INSTALL_KEYS.has(service)
    || (service === 'termite_bait' && row._treatTermiteAsInstall === true);
}

function durationRowMinutes(row, service, property, isOneTime) {
  const isInstall = isOneTime || (service === 'termite_bait' && row._treatTermiteAsInstall === true);
  return estimateLineOnSiteMinutes(row, { property, isInstall });
}

function durationServiceForRow(row) {
  if (!row || typeof row !== 'object' || row.included === true || row.onProgram === true) return null;
  const service = inferCanonicalServiceKey(row);
  return (!service || NON_WORK_SERVICE_KEYS.has(service)) ? null : service;
}

function summarizeDurationRows(rows, property, { isOneTime }) {
  let exclusionMax = 0;
  let totalMinutes = 0;
  let maxLineMinutes = 0;
  let hasTermiteBaitInstall = false;
  const lines = [];

  for (const row of rows) {
    const service = durationServiceForRow(row);
    if (!service) continue;
    if (service === 'rodent_exclusion' || service === 'exclusion') {
      if (!isSkippableExclusionRow(row)) {
        exclusionMax = Math.max(exclusionMax, estimateLineOnSiteMinutes(row, { property, isInstall: isOneTime }) || 0);
      }
      continue;
    }
    if (isTermiteInstallRowForSummary(service, row)) hasTermiteBaitInstall = true;
    const mins = durationRowMinutes(row, service, property, isOneTime);
    if (!(mins > 0)) continue;
    totalMinutes += mins;
    maxLineMinutes = Math.max(maxLineMinutes, mins);
    lines.push({ service, name: row.name || row.label || service, minutes: mins });
  }

  if (exclusionMax > 0) {
    totalMinutes += exclusionMax;
    maxLineMinutes = Math.max(maxLineMinutes, exclusionMax);
    lines.push({ service: 'rodent_exclusion', name: 'Rodent Exclusion', minutes: exclusionMax });
  }

  return { totalMinutes, maxLineMinutes, lines, hasTermiteBaitInstall };
}

function isActiveRecurringRow(row, removed) {
  const key = inferCanonicalServiceKey(row);
  if (!key || removed.has(key)) return false;
  if (key === 'pest_control' && removed.has('pest')) return false;
  if (key === 'lawn_care' && removed.has('lawn')) return false;
  return true;
}

function isServerAuthority(estData = {}, pricingAuthority = null) {
  return [pricingAuthority, estData?.pricingAuthorityAtLock]
    .some((value) => String(value || '').toUpperCase() === 'SERVER');
}

function authoritativeContainerFor(estData = {}, pricingAuthority = null) {
  const { storedEstimateContainer } = require('../estimate-result-container');
  return storedEstimateContainer(estData, { pricingAuthority });
}

function objectItems(list) {
  return Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : [];
}

function oneTimeSectionRows(section) {
  if (!section || typeof section !== 'object') return [];
  return [...objectItems(section.items), ...objectItems(section.specItems)];
}

function containerOneTimeRows(container = {}) {
  if (!container || typeof container !== 'object') return [];
  if (Array.isArray(container.lineItems) && container.lineItems.length > 0) {
    const oneTime = container.lineItems.filter((line) => isOneTimeEngineLine(line));
    const termiteInstall = container.lineItems
      .filter((line) => inferCanonicalServiceKey(line) === 'termite_bait' && isTermiteInstallPresent(line, container))
      .map((line) => ({ ...line, service: 'termite_bait_install' }));
    return [...oneTime, ...termiteInstall];
  }
  // Pick ONE non-overlapping one-time carrier (mapV1ToLegacyShape duplicates
  // oneTime.specItems onto top-level specItems and results.oneTime).
  const direct = oneTimeSectionRows(container.oneTime);
  if (direct.length > 0) return direct;
  const nested = oneTimeSectionRows(container.results?.oneTime);
  if (nested.length > 0) return nested;
  const fallbacks = [container.specItems, container.oneTimeBreakdown?.items, container.oneTimeItems];
  return objectItems(fallbacks.find((list) => Array.isArray(list) && list.length > 0));
}

function findMappedTermiteInstallRow(container = {}) {
  return containerOneTimeRows(container)
    .find((item) => TERMITE_INSTALL_KEYS.has(inferCanonicalServiceKey(item))) || null;
}

function containerTermiteRentalStations(container = {}) {
  if (!container || typeof container !== 'object') return null;
  const rows = container.recurring?.services || container.results?.recurring?.services || [];
  if (!Array.isArray(rows) || !rows.some((r) => inferCanonicalServiceKey(r) === 'termite_station_rental')) return null;
  return { stations: positiveNumber(container.results?.tmBait?.sta ?? container.tmBait?.sta) };
}

function tagTermiteInstallRow(row, estData, container = null) {
  if (inferCanonicalServiceKey(row) !== 'termite_bait' || row.monitoringOnly === true) return row;
  if (isTermiteInstallPresent(row, estData)) return { ...row, _treatTermiteAsInstall: true };
  const mappedInstall = container ? findMappedTermiteInstallRow(container) : null;
  if (mappedInstall) {
    const installStations = positiveNumber(mappedInstall.stations) ?? positiveNumber(mappedInstall.stationCount);
    const installMin = positiveNumber(mappedInstall.installEstimatedOnSiteMinutes)
      ?? positiveNumber(mappedInstall.estimatedOnSiteMinutes);
    return {
      ...row,
      _treatTermiteAsInstall: true,
      ...(installStations ? { stations: installStations } : {}),
      ...(installMin ? { installEstimatedOnSiteMinutes: Math.round(installMin) } : {}),
    };
  }
  const rental = container ? containerTermiteRentalStations(container) : null;
  if (!rental) return row;
  return { ...row, _treatTermiteAsInstall: true, ...(rental.stations ? { stations: rental.stations } : {}) };
}

function attachMappedPestDiagnostics(row, container) {
  if (inferCanonicalServiceKey(row) !== 'pest_control') return row;
  if (positiveNumber(row.diagnosticEstimatedMinutes) || positiveNumber(row.estimatedOnSiteMinutes)) return row;
  const diag = positiveNumber(container?.productionDiagnostics?.estimatedMinutes);
  return diag ? { ...row, diagnosticEstimatedMinutes: Math.round(diag) } : row;
}

function containerRecurringRows(container = {}, estData = {}, removed = new Set()) {
  if (!container || typeof container !== 'object') return [];
  if (Array.isArray(container.lineItems) && container.lineItems.length > 0) {
    return container.lineItems
      .filter((line) => isRecurringEngineLine(line) && isActiveRecurringRow(line, removed))
      .map((line) => tagTermiteInstallRow(line, estData, container));
  }
  const lists = [
    container.recurring?.services,
    container.results?.recurring?.services,
    container.services,
    container.recurringServices,
  ];
  const found = lists.find((list) => Array.isArray(list) && list.length > 0) || [];
  return found
    .filter((row) => isActiveRecurringRow(row, removed))
    .map((row) => attachMappedPestDiagnostics(tagTermiteInstallRow(row, estData, container), container));
}

const OWN_DURATION_SCOPE_KEYS = [
  'estimatedOnSiteMinutes', 'jobEstimatedOnSiteMinutes', 'installEstimatedOnSiteMinutes',
  'laborHrs', 'timeMin', 'onSiteMin', 'onSiteMinutes',
  'rooms', 'roomCount', 'stations', 'stationCount',
  'perimeterLF', 'dirtLF', 'concreteLF', 'holes', 'holeCount',
  'atticSqFt', 'slabSqFt', 'affectedSqFt', 'sqFtOverage', 'debrisOverage',
  'totalPlugs', 'sqFt', 'areaSqFt', 'homeSqFt', 'lawnSqFt', 'turfSf',
];

function hasOwnDurationScope(row = {}) {
  if (row.tier && inferCanonicalServiceKey(row) === 'rodent_sanitation') return true;
  return OWN_DURATION_SCOPE_KEYS.some((key) => positiveNumber(row[key]) != null);
}

function priceDimensionsCents(row = {}) {
  const oneTime = positiveNumber(row.price) ?? positiveNumber(row.amount)
    ?? positiveNumber(row.total) ?? positiveNumber(row.installation?.price);
  const monthly = positiveNumber(row.monthly) ?? positiveNumber(row.mo) ?? positiveNumber(row.monitoring?.monthly);
  const annual = positiveNumber(row.annual) ?? positiveNumber(row.monitoring?.annual);
  return {
    oneTime: oneTime != null ? Math.round(oneTime * 100) : null,
    monthly: monthly != null ? Math.round(monthly * 100) : null,
    annual: annual != null ? Math.round(annual * 100) : null,
  };
}

function sameUnrevisedPrice(activeRow, engineRow) {
  const a = priceDimensionsCents(activeRow);
  const b = priceDimensionsCents(engineRow);
  const dims = ['oneTime', 'monthly', 'annual'];
  let matched = false;
  for (const dim of dims) {
    if (a[dim] == null || b[dim] == null) continue;
    if (Math.abs(a[dim] - b[dim]) > 100) return false;
    matched = true;
  }
  return matched;
}

function enrichActiveRowFromUnrevisedEngine(row, estData, { pricingAuthority }) {
  if (isServerAuthority(estData, pricingAuthority) || hasOwnDurationScope(row)) return row;
  const targetService = inferCanonicalServiceKey(row);
  const engineLines = Array.isArray(estData?.engineResult?.lineItems) ? estData.engineResult.lineItems : [];
  if (!targetService || !engineLines.length) return row;
  const match = findMatchingEngineLine(engineLines, targetService);
  if (!match || !sameUnrevisedPrice(row, match)) return row;
  return { ...match, ...row };
}

function resolveShowOneTimeOption(estimateOrData = {}, estData = {}, options = {}) {
  return Boolean(
    options.showOneTimeOption
    ?? estimateOrData?.show_one_time_option
    ?? estimateOrData?.showOneTimeOption
    ?? estData?.show_one_time_option
    ?? estData?.showOneTimeOption,
  );
}

function unpackEstimateInput(estimateOrData = {}, options = {}) {
  const hasRowEnvelope = !!(estimateOrData && Object.prototype.hasOwnProperty.call(estimateOrData, 'estimate_data'));
  const estData = parseEstimateDataSafe(hasRowEnvelope ? estimateOrData.estimate_data : estimateOrData);
  const pricingAuthority = options.pricingAuthority
    ?? (hasRowEnvelope ? (estimateOrData.pricing_authority ?? estimateOrData.pricingAuthority) : null)
    ?? estData?.pricingAuthorityAtLock
    ?? null;
  const showOneTimeOption = resolveShowOneTimeOption(estimateOrData, estData, options);
  const estimateRow = options.estimate || (hasRowEnvelope ? estimateOrData : null);
  return { estData, pricingAuthority, showOneTimeOption, estimateRow };
}

const ONE_TIME_EQUIVALENTS_BY_PRIMARY = Object.freeze({
  pest_control: new Set(['pest_control', 'one_time_pest']),
  lawn_care: new Set(['lawn_care', 'one_time_lawn', 'lawn_pest_control']),
  mosquito: new Set(['mosquito', 'one_time_mosquito']),
  tree_shrub: new Set(['tree_shrub']),
});

function resolveSyntheticPrimaryCategory(estData, recurringRows) {
  try {
    const { serviceCategoryForOneTimeChoice } = require('../../routes/estimate-public');
    if (typeof serviceCategoryForOneTimeChoice === 'function') {
      const derived = serviceCategoryForOneTimeChoice(estData);
      if (derived && derived !== 'bundle') return derived;
    }
  } catch { /* fall back to container recurring rows */ }
  const keys = recurringRows.map((row) => inferCanonicalServiceKey(row)).filter(Boolean);
  if (keys.includes('pest_control')) return 'pest_control';
  return keys[0] || null;
}

function syntheticPrimaryOneTimeRow(sourceContainer, estData, oneTimeRows, removed, { authoritative, pricingAuthority }) {
  const recurringRows = containerRecurringRows(sourceContainer, estData, removed);
  if (recurringRows.length === 0) return null;
  const primaryCategory = resolveSyntheticPrimaryCategory(estData, recurringRows);
  if (!primaryCategory) return null;
  const equivKeys = ONE_TIME_EQUIVALENTS_BY_PRIMARY[primaryCategory] || new Set([primaryCategory]);
  const alreadyPresent = oneTimeRows.some((row) => equivKeys.has(inferCanonicalServiceKey(row)));
  if (alreadyPresent) return null;
  const matched = recurringRows.find((row) => inferCanonicalServiceKey(row) === primaryCategory) || null;
  if (!matched) return null;
  const enriched = authoritative && authoritative !== estData.engineResult
    ? enrichActiveRowFromUnrevisedEngine(matched, estData, { pricingAuthority })
    : matched;
  return { ...enriched, _syntheticOneTimePrimary: true };
}

function activeDurationRows(estData, { serviceMode, pricingAuthority, showOneTimeOption = false }) {
  const authoritative = authoritativeContainerFor(estData, pricingAuthority);
  const sourceContainer = authoritative || estData;
  const removed = collectRemovedServiceKeys(estData);
  const rawRows = serviceMode === 'one_time'
    ? containerOneTimeRows(sourceContainer)
    : containerRecurringRows(sourceContainer, estData, removed);
  const rows = !authoritative || authoritative === estData.engineResult
    ? [...rawRows]
    : rawRows.map((row) => enrichActiveRowFromUnrevisedEngine(row, estData, { pricingAuthority }));
  if (serviceMode === 'one_time' && showOneTimeOption) {
    const syntheticPrimary = syntheticPrimaryOneTimeRow(sourceContainer, estData, rows, removed, {
      authoritative,
      pricingAuthority,
    });
    if (syntheticPrimary) rows.unshift(syntheticPrimary);
  }
  return rows;
}

function filterPestOnlyRecurringChoice(rows, { estimateRow, estData, showOneTimeOption }) {
  if (!showOneTimeOption || rows.length <= 1) return rows;
  try {
    const { shouldPersistPestOnlyRecurringChoice, isPestServiceName } = require('../../routes/estimate-public');
    if (typeof shouldPersistPestOnlyRecurringChoice === 'function') {
      const est = estimateRow || { show_one_time_option: true, estimate_data: estData };
      if (shouldPersistPestOnlyRecurringChoice(est, estData)) {
        const pestRows = rows.filter((row) => inferCanonicalServiceKey(row) === 'pest_control'
          || (typeof isPestServiceName === 'function' && isPestServiceName(row.name || row.label || row.service)));
        if (pestRows.length > 0) return pestRows;
      }
    }
  } catch { /* fall through when estimate-public is unavailable */ }
  return rows;
}

function selectRecurringVisitRows(rows, { combinedVisits, estimateRow, estData, showOneTimeOption, firstVisitService } = {}) {
  const scoped = filterPestOnlyRecurringChoice(rows, { estimateRow, estData, showOneTimeOption });
  const combined = combinedVisits ?? (process.env.GATE_VISIT_COMBINED_CAPACITY === 'true');
  if (combined || scoped.length <= 1) return scoped;
  const preferred = typeof firstVisitService === 'string' ? firstVisitService.trim().toLowerCase() : '';
  const primary = (preferred && scoped.find((row) => inferCanonicalServiceKey(row) === preferred))
    || scoped.find((row) => inferCanonicalServiceKey(row) === 'pest_control')
    || scoped[0];
  return primary ? [primary] : [];
}

function estimateVisitDurationSummary(estimateOrData = {}, options = {}) {
  const { estData, pricingAuthority, showOneTimeOption, estimateRow } = unpackEstimateInput(estimateOrData, options);
  const serviceMode = options.serviceMode === 'one_time' ? 'one_time' : 'recurring';
  const property = propertyFromEstimateData(estData, { pricingAuthority });
  const allRows = activeDurationRows(estData, { serviceMode, pricingAuthority, showOneTimeOption });
  const rows = serviceMode === 'one_time'
    ? allRows
    : selectRecurringVisitRows(allRows, {
      combinedVisits: options.combinedVisits,
      estimateRow,
      estData,
      showOneTimeOption,
      firstVisitService: options.firstVisitService,
    });
  const { totalMinutes, maxLineMinutes, lines, hasTermiteBaitInstall } = summarizeDurationRows(rows, property, {
    isOneTime: serviceMode === 'one_time',
  });

  const onSiteMinutes = totalMinutes > 0 ? Math.round(totalMinutes) : null;
  const hasBigLine = maxLineMinutes > ROUTINE_SLOT_THRESHOLD_MINUTES;
  const isOneTime = serviceMode === 'one_time';
  const effectiveVisitMinutes = isOneTime ? onSiteMinutes : (hasBigLine ? onSiteMinutes : null);
  const slotMinutes = effectiveVisitMinutes && effectiveVisitMinutes > ROUTINE_SLOT_THRESHOLD_MINUTES
    ? roundToNearestHour(effectiveVisitMinutes)
    : null;
  const bookedMinutes = slotMinutes || onSiteMinutes || 0;
  const exceedsSelfBookCutoff = isOneTime
    ? bookedMinutes > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES
    : (hasBigLine && bookedMinutes > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES);

  return {
    onSiteMinutes,
    slotMinutes,
    maxLineMinutes: maxLineMinutes > 0 ? Math.round(maxLineMinutes) : null,
    exceedsSelfBookCutoff,
    hasTermiteBaitInstall,
    multiDay: (onSiteMinutes || 0) > MULTI_DAY_THRESHOLD_MINUTES,
    lines,
  };
}

function findMatchingEngineLine(engineLines, targetService) {
  const alias = ENGINE_KEY_ALIASES[targetService] || null;
  return engineLines.find((item) => {
    const key = inferCanonicalServiceKey(item);
    return key === targetService || (alias && key === alias);
  }) || null;
}

function engineFallbackMinutesForMappedLine(mappedRow, data, { targetService, property, treatInstall, authoritative, pricingAuthority }) {
  if (isServerAuthority(data, pricingAuthority) || hasOwnDurationScope(mappedRow)) return null;
  const engineLines = Array.isArray(data?.engineResult?.lineItems) ? data.engineResult.lineItems : [];
  const engineMatch = findMatchingEngineLine(engineLines, targetService);
  if (!engineMatch) return null;
  if (authoritative && authoritative !== data.engineResult && !sameUnrevisedPrice(mappedRow, engineMatch)) {
    return null;
  }
  return estimateLineOnSiteMinutes(engineMatch, { property, isInstall: treatInstall });
}

function resolveDurationForMappedLine(mappedRow = {}, estData = {}, { isInstall = false, pricingAuthority = null } = {}) {
  const data = parseEstimateDataSafe(estData);
  const property = propertyFromEstimateData(data, { pricingAuthority });
  const targetService = inferCanonicalServiceKey(mappedRow);
  const treatInstall = isInstall || TERMITE_INSTALL_KEYS.has(targetService);
  const direct = estimateLineOnSiteMinutes(mappedRow, { property, isInstall: treatInstall });
  if (!targetService) return direct;

  const authoritative = authoritativeContainerFor(data, pricingAuthority);
  const authRows = authoritative
    ? (treatInstall
      ? [...containerOneTimeRows(authoritative), ...containerRecurringRows(authoritative, data)]
      : containerRecurringRows(authoritative, data))
    : [];
  const authMatch = findMatchingEngineLine(authRows, targetService);
  const fromAuth = authMatch ? estimateLineOnSiteMinutes(authMatch, { property, isInstall: treatInstall }) : null;
  const enriched = engineFallbackMinutesForMappedLine(mappedRow, data, {
    targetService,
    property,
    treatInstall,
    authoritative,
    pricingAuthority,
  });
  const candidates = [direct, fromAuth, enriched].filter((v) => v && v > 0);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

// Staff-sold only, so the office books it whatever its minutes come to (its catalog row is not bookable online).
const OFFICE_BOOKED_SERVICE_KEYS = new Set(['rodent_dead_animal_sanitation']);

function buildMultiHourOfficeVerdict(summary) {
  const baitInstallOfficeHold = summary.hasTermiteBaitInstall === true;
  const exceeds = summary.exceedsSelfBookCutoff === true || summary.lines.some((line) => OFFICE_BOOKED_SERVICE_KEYS.has(line.service));
  const officeScheduleReason = baitInstallOfficeHold ? TERMITE_BAIT_INSTALL_OFFICE_REASON : null;
  return {
    multiHourOfficeSchedule: exceeds || baitInstallOfficeHold,
    ...(officeScheduleReason ? { officeScheduleReason } : {}),
    onSiteMinutes: summary.onSiteMinutes,
    slotMinutes: summary.slotMinutes,
    multiDay: summary.multiDay === true,
  };
}

function evaluateMultiHourOfficeSchedule(estimate = {}, estDataOverride = null, options = {}) {
  const estData = estDataOverride ? parseEstimateDataSafe(estDataOverride) : parseEstimateDataSafe(estimate?.estimate_data);
  const pricingAuthority = options.pricingAuthority ?? estimate?.pricing_authority ?? estimate?.pricingAuthority ?? null;
  const showOneTimeOption = resolveShowOneTimeOption(estimate, estData, options);
  const { estimateDataCarriesAreaAddOns } = require('./v1-legacy-mapper');
  if (estimateDataCarriesAreaAddOns(estData, { pricingAuthority })) {
    return { multiHourOfficeSchedule: false, onSiteMinutes: null, slotMinutes: null, multiDay: false };
  }
  const summary = estimateVisitDurationSummary(estData, {
    serviceMode: options.serviceMode === 'one_time' ? 'one_time' : 'recurring',
    selectedFrequency: options.selectedFrequency,
    serviceCadences: options.serviceCadences,
    firstVisitService: options.firstVisitService,
    pricingAuthority,
    showOneTimeOption,
    estimate,
  });
  return buildMultiHourOfficeVerdict(summary);
}

function findExclusionJobMinutes(lineItems) {
  for (const item of lineItems) {
    if (item && inferCanonicalServiceKey(item) === 'rodent_exclusion' && positiveNumber(item.jobEstimatedOnSiteMinutes)) {
      return Math.round(Number(item.jobEstimatedOnSiteMinutes));
    }
  }
  return null;
}

function stampInstallDuration(item, installMin) {
  if (!installMin) return;
  item.installEstimatedOnSiteMinutes = installMin;
  if (installMin > MULTI_DAY_THRESHOLD_MINUTES) item.installMultiDay = true;
}

function stampSingleLineDuration(item, service, property, state) {
  if (service === 'termite_bait') {
    stampInstallDuration(item, termiteBaitInstallMinutes(item));
    return;
  }
  if (service === 'mosquito_misting') {
    stampInstallDuration(item, mosquitoMistingInstallMinutes(item));
    const refillMin = positiveNumber(item.laborMinutesPerVisit);
    if (refillMin) item.estimatedOnSiteMinutes = Math.round(refillMin);
    return;
  }
  if (service === 'rodent_exclusion' && state.exclusionMinutes) {
    item.jobEstimatedOnSiteMinutes = state.exclusionMinutes;
    if (!state.stampedExclusionPrimary && !EXCLUSION_NON_WORK_COMPONENTS.has(item.component)) {
      item.estimatedOnSiteMinutes = state.exclusionMinutes;
      if (state.exclusionMinutes > MULTI_DAY_THRESHOLD_MINUTES) item.multiDay = true;
      state.stampedExclusionPrimary = true;
    }
    return;
  }
  const mins = estimateLineOnSiteMinutes(item, { property });
  if (mins && mins > 0) {
    item.estimatedOnSiteMinutes = mins;
    if (mins > MULTI_DAY_THRESHOLD_MINUTES) item.multiDay = true;
  }
}

function stampLineItemDurations(lineItems = [], property = {}) {
  if (!Array.isArray(lineItems)) return lineItems;
  const state = { exclusionMinutes: findExclusionJobMinutes(lineItems), stampedExclusionPrimary: false };
  for (const item of lineItems) {
    if (!item || typeof item !== 'object') continue;
    const service = inferCanonicalServiceKey(item);
    if (NON_WORK_SERVICE_KEYS.has(service)) continue;
    stampSingleLineDuration(item, service, property, state);
  }
  return lineItems;
}

function durationMetadataFields(minutes, { multiDayFlag = true } = {}) {
  const n = positiveNumber(minutes);
  if (!n) return {};
  const rounded = Math.round(n);
  return {
    estimatedOnSiteMinutes: rounded,
    ...(multiDayFlag && rounded > MULTI_DAY_THRESHOLD_MINUTES ? { multiDay: true } : {}),
  };
}

function mappedBigJobDurationFields(line = {}) {
  const fields = {};
  const est = positiveNumber(line.estimatedOnSiteMinutes);
  if (est && est > ROUTINE_SLOT_THRESHOLD_MINUTES) fields.estimatedOnSiteMinutes = Math.round(est);
  const job = positiveNumber(line.jobEstimatedOnSiteMinutes);
  if (job && job > ROUTINE_SLOT_THRESHOLD_MINUTES) fields.jobEstimatedOnSiteMinutes = Math.round(job);
  if (line.multiDay === true) fields.multiDay = true;
  return fields;
}

function isExclusionScheduleLine(line, matched) {
  const key = inferCanonicalServiceKey(line) || inferCanonicalServiceKey(matched);
  return key === 'rodent_exclusion' || key === 'exclusion';
}

function resolveAdminScheduleLineDuration(line, matched, estimate, kind, durationState = null) {
  const isExclusion = isExclusionScheduleLine(line, matched);
  if (isExclusion && durationState && durationState.exclusionAllocated) {
    return { duration: 0 };
  }
  const { serviceDurationMinutes } = require('../service-library');
  const catalogDuration = matched ? serviceDurationMinutes(matched, matched.default_duration_minutes || null) : null;
  const pricingAuthority = (estimate && (estimate.pricing_authority ?? estimate.pricingAuthority)) ?? null;
  const engineMinutes = resolveDurationForMappedLine(line, estimate && estimate.estimate_data, {
    isInstall: kind !== 'recurring',
    pricingAuthority,
  });
  const isBig = Number(engineMinutes) > ROUTINE_SLOT_THRESHOLD_MINUTES;
  const duration = isBig
    ? roundToNearestHour(Math.max(Number(catalogDuration) || 0, engineMinutes))
    : (Number(catalogDuration) || null);
  if (isExclusion && durationState) durationState.exclusionAllocated = true;
  return {
    duration,
    ...(isBig ? { estimatedOnSiteMinutes: engineMinutes } : {}),
    ...(Number(engineMinutes) > MULTI_DAY_THRESHOLD_MINUTES ? { multiDay: true } : {}),
  };
}

function containerHasTermiteInstall(container, estData) {
  if (!container || typeof container !== 'object') return false;
  const tmInstall = container.oneTime?.tmInstall ?? container.results?.oneTime?.tmInstall;
  if (positiveNumber(tmInstall) || findMappedTermiteInstallRow(container) || containerTermiteRentalStations(container)) return true;
  return Array.isArray(container.lineItems)
    && container.lineItems.some((li) => inferCanonicalServiceKey(li) === 'termite_bait' && isTermiteInstallPresent(li, estData));
}

function hasTermiteInstallLine(row = {}, estData = {}, pricingAuthority = null) {
  if (row && row.monitoringOnly === true) return false;
  if (row && (row.hasTermiteInstall === true || positiveNumber(row.stations))) return true;
  return containerHasTermiteInstall(authoritativeContainerFor(estData, pricingAuthority) || estData, estData);
}

function resolveRecurringSlotBigJobDuration(row = {}, estData = {}, serviceKey = '', { capacityLive = false, pricingAuthority = null } = {}) {
  const explicit = positiveNumber(row.estimatedDurationMinutes)
    ?? positiveNumber(row.estimated_duration_minutes)
    ?? positiveNumber(row.durationMinutes);
  if (capacityLive && explicit) return explicit;
  if (explicit && explicit > ROUTINE_SLOT_THRESHOLD_MINUTES) {
    return roundToNearestHour(explicit);
  }
  const isInstall = serviceKey === 'termite_bait' && hasTermiteInstallLine(row, estData, pricingAuthority);
  const calibrated = resolveDurationForMappedLine(row, estData, { isInstall, pricingAuthority });
  if (!calibrated || calibrated <= ROUTINE_SLOT_THRESHOLD_MINUTES) return null;
  return roundToNearestHour(calibrated);
}

const ONE_TIME_SNAPSHOT_RE = /^one_time_|^area_addon_|install|exclusion|sanitation|trapping|trench|liquid|bora|pre_slab|bed_bug|flea|wasp|roach|dethatch|plugging|top_dress|foam_drill|dead_animal|stinging/;
const RECURRING_CATALOG_PREFIXES = [
  'pest_general_', 'pest_quarterly', 'pest_bimonthly', 'pest_monthly',
  'lawn_care_', 'lawn_program', 'lawn_6week', 'lawn_monthly',
  'tree_shrub_', 'mosquito_seasonal', 'mosquito_monthly', 'mosquito_misting_service',
  'termite_bait', 'termite_active_', 'rodent_bait', 'palm_injection', 'foam_recurring',
  'commercial_pest', 'commercial_lawn', 'commercial_tree', 'commercial_mosquito', 'commercial_termite', 'commercial_rodent',
];

function inferHeldReservationServiceMode(holdRow = null) {
  if (!holdRow || typeof holdRow !== 'object') return null;
  if (holdRow.reservation_service_mix) return 'recurring';
  const text = `${holdRow.service_type || ''} ${holdRow.notes || ''}`;
  if (/\bone[- ]?time\b/i.test(text)) return 'one_time';
  const snap = String(holdRow.service_key_snapshot || '').trim().toLowerCase();
  if (!snap) return null;
  if (TERMITE_INSTALL_KEYS.has(snap) || ONE_TIME_SNAPSHOT_RE.test(snap)) return 'one_time';
  if (RECURRING_SERVICE_KEYS.has(snap) || RECURRING_CATALOG_PREFIXES.some((p) => snap.startsWith(p))) {
    return 'recurring';
  }
  const canonical = inferCanonicalServiceKey({ service_key: snap });
  return canonical && RECURRING_SERVICE_KEYS.has(canonical) ? 'recurring' : 'one_time';
}

function buildEstimatedLaborReport({
  price,
  onSiteMinutes,
  laborRate = 35,
  driveMinutes = 12,
  materialCost = 0,
} = {}) {
  const rev = positiveNumber(price);
  const onSite = positiveNumber(onSiteMinutes);
  const rate = positiveNumber(laborRate);
  if (!rev || !onSite || !rate) return null;
  const drv = nonNegativeNumber(driveMinutes);
  const mat = nonNegativeNumber(materialCost);
  const laborCost = Math.round(((onSite / 60) * rate) * 100) / 100;
  const driveCost = Math.round(((drv / 60) * rate) * 100) / 100;
  const directCost = Math.round((laborCost + driveCost + mat) * 100) / 100;
  const grossMargin = Math.round(((rev - directCost) / rev) * 1000) / 1000;
  return {
    estimatedOnSiteMinutes: Math.round(onSite),
    estimatedDriveMinutes: Math.round(drv),
    estimatedLaborCost: laborCost,
    estimatedDriveCost: driveCost,
    estimatedDirectCost: directCost,
    estimatedGrossMargin: grossMargin,
  };
}

function lineEffectiveMaterialCost(item = {}) {
  const direct = nonNegativeNumber(
    item.allocatedProductCost ?? item.allocatedChemicalCost ?? item.productCost ?? item.materialCost ?? item.materialPerVisit,
  );
  const equipment = nonNegativeNumber(item.equipmentCost);
  if (direct > 0 || equipment > 0) return Math.round((direct + equipment) * 100) / 100;
  const knobMaterial = positiveNumber(item.gallons) * positiveNumber(item.pricingKnobs?.galCost);
  return knobMaterial > 0 ? Math.round(knobMaterial * 100) / 100 : 0;
}

function lineEffectivePrice(item = {}) {
  return nonNegativeNumber(item.manualFinalOneTime ?? item.priceAfterDiscount ?? item.price ?? item.total);
}

function resolveReportingDriveMinutes(driveMinutes) {
  if (driveMinutes === null || driveMinutes === undefined || driveMinutes === '') return 12;
  const parsed = Number(driveMinutes);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 12;
}

function sumExclusionLinePrice(lineItems) {
  let total = 0;
  for (const item of lineItems) {
    if (item && !item.annual && inferCanonicalServiceKey(item) === 'rodent_exclusion') {
      total += lineEffectivePrice(item);
    }
  }
  return total;
}

function bedBugChemicalPackageMaterial(item, includedVisits, rooms) {
  if (String(item.method || '').toUpperCase() !== 'CHEMICAL') return 0;
  const chem = BED_BUG.chemical;
  const v2Factor = includedVisits >= 2 ? chem.materialPerRoomVisit2Factor : 0;
  const extraFactor = Math.max(0, includedVisits - 2) * chem.extraFollowUpMaterialFactor;
  const raw = chem.materialPerRoomVisit1 * rooms * (1 + v2Factor + extraFactor);
  return Math.round(raw * 100) / 100;
}

function bedBugSubcontractCost(item) {
  if (String(item.equipment || '').toUpperCase() !== 'SUBCONTRACT') return 0;
  return nonNegativeNumber(
    item.subcontractCost ?? item.extra?.subcontractCost ?? item.treatmentLines?.[0]?.subcontractCost,
  );
}

function bedBugPackageDurationInputs(item, firstVisitMinutes, driveMinutes, materialCost) {
  const includedVisits = Math.max(1, Math.round(Number(item.includedVisits ?? item.extra?.includedVisits) || 1));
  const rooms = Math.max(1, Number(item.rooms) || 1);
  const hasPostInspection = (item.includePostInspection ?? item.extra?.includePostInspection) === true;
  // Owner locked 2026-12-08: 30m chemical bed bug follow-up (scheduling/reporting only; pricing constants untouched).
  const followUpVisitMinutes = 30;
  const totalOnSite = firstVisitMinutes
    + Math.max(0, includedVisits - 1) * followUpVisitMinutes
    + (hasPostInspection ? 30 : 0);
  const visitCount = includedVisits + (hasPostInspection ? 1 : 0);
  const pkgMaterial = materialCost > 0 ? materialCost : bedBugChemicalPackageMaterial(item, includedVisits, rooms);
  const subcontractCost = bedBugSubcontractCost(item);
  const totalNonLabor = Math.round((pkgMaterial + subcontractCost) * 100) / 100;
  return { onSiteMinutes: totalOnSite, driveMinutes: driveMinutes * visitCount, materialCost: totalNonLabor, visitCount };
}

function packageDurationReportInputs(item, firstVisitMinutes, driveMinutes) {
  const materialCost = lineEffectiveMaterialCost(item);
  const service = inferCanonicalServiceKey(item);
  if (service === 'bed_bug') {
    return bedBugPackageDurationInputs(item, firstVisitMinutes, driveMinutes, materialCost);
  }
  const visits = Math.max(1, Math.round(Number(item.includedVisits ?? item.extra?.includedVisits) || 1));
  if (visits <= 1) {
    return { onSiteMinutes: firstVisitMinutes, driveMinutes, materialCost, visitCount: 1 };
  }
  const followUpMinutes = Math.round(firstVisitMinutes * 0.5);
  return {
    onSiteMinutes: firstVisitMinutes + (visits - 1) * followUpMinutes,
    driveMinutes: driveMinutes * visits,
    materialCost,
    visitCount: visits,
  };
}

function stampItemDurationLaborReport(item, exclusionTotalPrice, { laborRate, driveMinutes }) {
  if (!item || typeof item !== 'object' || item.annual) return;
  const mins = positiveNumber(item.estimatedOnSiteMinutes);
  if (!mins) return;
  const isExclusion = inferCanonicalServiceKey(item) === 'rodent_exclusion';
  const price = isExclusion && exclusionTotalPrice > 0 ? exclusionTotalPrice : lineEffectivePrice(item);
  const pkg = packageDurationReportInputs(item, mins, driveMinutes);
  const report = buildEstimatedLaborReport({
    price,
    onSiteMinutes: pkg.onSiteMinutes,
    laborRate,
    driveMinutes: pkg.driveMinutes,
    materialCost: pkg.materialCost,
  });
  if (report) {
    if (pkg.visitCount > 1) report.visitCount = pkg.visitCount;
    item.durationLaborReport = report;
  }
}

function attachDurationLaborReports(lineItems = [], { laborRate = 35, driveMinutes = 12 } = {}) {
  if (!Array.isArray(lineItems)) return lineItems;
  const opts = { laborRate, driveMinutes: resolveReportingDriveMinutes(driveMinutes) };
  const exclusionTotalPrice = sumExclusionLinePrice(lineItems);
  for (const item of lineItems) {
    stampItemDurationLaborReport(item, exclusionTotalPrice, opts);
  }
  return lineItems;
}

module.exports = {
  MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES,
  MULTI_DAY_THRESHOLD_MINUTES,
  ROUTINE_SLOT_THRESHOLD_MINUTES,
  TERMITE_BAIT_INSTALL_OFFICE_REASON,
  roundUpToQuarterHour,
  roundToNearestHour,
  estimateLineOnSiteMinutes,
  estimateInstallOnSiteMinutes,
  estimateVisitDurationSummary,
  resolveDurationForMappedLine,
  evaluateMultiHourOfficeSchedule,
  stampLineItemDurations,
  buildEstimatedLaborReport,
  attachDurationLaborReports,
  multiHourMetadataFields,
  multiHourHoldMessage,
  buildMultiHourHoldRefusalBody,
  durationMetadataFields,
  mappedBigJobDurationFields,
  resolveAdminScheduleLineDuration,
  resolveRecurringSlotBigJobDuration,
  buildMultiHourAcceptNotification,
  inferHeldReservationServiceMode,
  _internals: {
    lawnOnSiteMinutes,
    pestOnSiteMinutes,
    mosquitoOnSiteMinutes,
    mosquitoMistingInstallMinutes,
    termiteBaitInstallMinutes,
    trenchingOnSiteMinutes,
    rodentExclusionOnSiteMinutes,
    sanitationOnSiteMinutes,
    bedBugOnSiteMinutes,
    topDressingOnSiteMinutes,
    pluggingOnSiteMinutes,
    foamOnSiteMinutes,
    preSlabOnSiteMinutes,
    boraCareOnSiteMinutes,
    dethatchingOnSiteMinutes,
    inferCanonicalServiceKey,
  },
};
