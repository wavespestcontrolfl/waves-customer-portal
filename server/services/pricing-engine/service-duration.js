/**
 * Calibrated on-site duration estimates for the pricing engine, booking slots,
 * self-booking cutoff (>120 min), and Admin schedule pre-fill.
 *
 * Strictly read-only: NEVER mutates customer prices, laborCost, marginFloorOk,
 * or completed-visit job-costing standards.
 */

const { RODENT, SPECIALTY } = require('./constants');

const MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES = 120;
const MULTI_DAY_THRESHOLD_MINUTES = 480;
const ROUTINE_SLOT_THRESHOLD_MINUTES = 60;

const LAWN_TAPER_THRESHOLD_SQFT = 20000;
const LAWN_BASE_MINUTES = 12;
const LAWN_MINUTES_PER_1K_UNDER_20K = 2.5;
const LAWN_MINUTES_PER_1K_OVER_20K = 1.25;

const MOSQUITO_LIFT_THRESHOLD_SQFT = 15000;
const MOSQUITO_ROUTINE_MINUTES = 30;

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

function lawnComplexityMinutes(line = {}, property = {}) {
  const complexity = String(
    line.complexity || property.features?.complexity || property.landscapeComplexity || '',
  ).trim().toLowerCase();
  const pressure = String(
    line.pressure || property.features?.pestPressure || property.pestPressure || '',
  ).trim().toUpperCase();
  let extra = 0;
  if (complexity === 'complex') extra += 10;
  else if (complexity === 'moderate') extra += 5;
  if (['HIGH', 'SEVERE', 'VERY_HIGH'].includes(pressure)) extra += 5;
  return extra;
}

function lawnOnSiteMinutes(line = {}, property = {}) {
  const turfSqFt = positiveNumber(line.lawnSqFt)
    ?? positiveNumber(line.turfSf)
    ?? positiveNumber(property.turfSf)
    ?? positiveNumber(property.lawnSqFt)
    ?? positiveNumber(property.estimatedTurfSf);
  if (!turfSqFt) return positiveNumber(line.estimatedOnSiteMinutes);
  const underCap = Math.min(LAWN_TAPER_THRESHOLD_SQFT, turfSqFt);
  const overCap = Math.max(0, turfSqFt - LAWN_TAPER_THRESHOLD_SQFT);
  const minutes = LAWN_BASE_MINUTES
    + (underCap / 1000) * LAWN_MINUTES_PER_1K_UNDER_20K
    + (overCap / 1000) * LAWN_MINUTES_PER_1K_OVER_20K
    + lawnComplexityMinutes(line, property);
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
  if (homeSqFt && homeSqFt > 4000) {
    return Math.round(25 + ((homeSqFt - 4000) / 1000) * 7);
  }
  return null;
}

function mosquitoOnSiteMinutes(line = {}, property = {}) {
  const treatableSqFt = positiveNumber(line.mosquitoTreatableSqFt)
    ?? positiveNumber(line.treatableSqFt)
    ?? positiveNumber(line.pricingSqFt)
    ?? positiveNumber(property.mosquitoTreatableSqFt)
    ?? positiveNumber(property.lotSqFt);
  if (!treatableSqFt) return positiveNumber(line.estimatedOnSiteMinutes);
  if (treatableSqFt <= MOSQUITO_LIFT_THRESHOLD_SQFT) return MOSQUITO_ROUTINE_MINUTES;
  return Math.round(25 + (treatableSqFt / 1000) * 1.5);
}

function mosquitoMistingInstallMinutes(line = {}) {
  const nozzles = nonNegativeNumber(line.nozzles);
  const risers = nonNegativeNumber(line.risers);
  if (!(nozzles > 0 || risers > 0)) {
    return positiveNumber(line.installEstimatedOnSiteMinutes);
  }
  const crewHours = (4 + nozzles * (12 / 60) + risers * (20 / 60)) / 2;
  return Math.round(crewHours * 60);
}

function termiteBaitInstallMinutes(line = {}) {
  const stations = positiveNumber(line.stations)
    ?? positiveNumber(line.stationCount)
    ?? positiveNumber(line.installation?.stations);
  if (!stations) return positiveNumber(line.installEstimatedOnSiteMinutes);
  return Math.round(30 + stations * 5);
}

function trenchingOnSiteMinutes(line = {}) {
  const dirt = nonNegativeNumber(line.dirtLF);
  const concrete = nonNegativeNumber(line.concreteLF);
  if (dirt > 0 || concrete > 0) {
    return Math.round(45 + dirt * 0.7 + concrete * 1.8);
  }
  const perimeter = positiveNumber(line.perimeter) ?? positiveNumber(line.perimeterLF);
  if (!perimeter) return positiveNumber(line.estimatedOnSiteMinutes);
  const pct = Math.min(100, Math.max(0, nonNegativeNumber(line.concretePct)));
  const derivedConcrete = perimeter * (pct / 100);
  const derivedDirt = perimeter - derivedConcrete;
  return Math.round(45 + derivedDirt * 0.7 + derivedConcrete * 1.8);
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

function rodentExclusionV2Minutes(line = {}, context = {}) {
  const c = extractExclusionV2Counts(line);
  const totalWork = c.stdPts + c.advPts + c.birdBoxes + c.softLF + c.hardLF + c.barrelEaveFt;
  if (totalWork > 0) {
    const highAccessMult = exclusionHighAccessMultiplier(line, context);
    return Math.round(
      30 + c.stdPts * 10 + c.advPts * 18 * highAccessMult
      + c.birdBoxes * 25 + c.softLF * 2 + c.hardLF * 3 + c.barrelEaveFt * 1.5,
    );
  }
  if (line.sealScope === 'whole_home' || line.component === 'whole_home_minimum') {
    return wholeHomeFallbackMinutes(line, context);
  }
  return null;
}

function rodentExclusionLegacyMinutes(line = {}, context = {}) {
  const p = line.points && typeof line.points === 'object' ? line.points : null;
  if (!p) return null;
  const std = nonNegativeNumber(p.simple);
  const mod = nonNegativeNumber(p.moderate);
  const adv = nonNegativeNumber(p.advanced) + nonNegativeNumber(p.specialty);
  if (std + mod + adv > 0) {
    const highAccessMult = exclusionHighAccessMultiplier(line, context);
    return Math.round(30 + std * 10 + mod * 14 + adv * 18 * highAccessMult);
  }
  return wholeHomeFallbackMinutes(line, context);
}

function rodentExclusionOnSiteMinutes(line = {}, context = {}) {
  const stamped = positiveNumber(line.jobEstimatedOnSiteMinutes) ?? positiveNumber(line.estimatedOnSiteMinutes);
  if (stamped) return Math.round(stamped);
  return rodentExclusionV2Minutes(line, context) || rodentExclusionLegacyMinutes(line, context);
}

function sanitationOnSiteMinutes(line = {}) {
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
  const rooms = positiveNumber(line.rooms) ?? positiveNumber(line.roomCount) ?? 1;
  const method = String(line.method || 'CHEMICAL').trim().toUpperCase();
  const chemMinutes = Math.round(60 + Math.max(0, rooms - 1) * 45);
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
  const explicit = positiveNumber(line.estimatedDurationMinutes)
    ?? positiveNumber(line.estimatedOnSiteMinutes);
  if (explicit) return Math.round(explicit);
  const hours = positiveNumber(line.laborHours) ?? positiveNumber(line.laborHrs);
  if (hours) return Math.round(hours * 60);
  const points = positiveNumber(line.points);
  if (!points) return null;
  const tiers = Array.isArray(SPECIALTY.foamDrill?.tiers) ? SPECIALTY.foamDrill.tiers : [];
  const tier = tiers.find((t) => points <= t.maxPoints) || tiers[tiers.length - 1];
  return tier && positiveNumber(tier.laborHrs) ? Math.round(tier.laborHrs * 60) : null;
}

function preSlabOnSiteMinutes(line = {}) {
  const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
  if (hours) return Math.round(hours * 60);
  const slabSqFt = positiveNumber(line.slabSqFt) ?? positiveNumber(line.measurements?.slabSqFt?.value);
  if (!slabSqFt) return positiveNumber(line.estimatedOnSiteMinutes);
  const hrs = Math.min(5, Math.max(1, 0.5 + slabSqFt / 1500));
  return Math.round(hrs * 60);
}

function boraCareOnSiteMinutes(line = {}) {
  const hours = positiveNumber(line.laborHrs) ?? positiveNumber(line.laborHours);
  return hours ? Math.round(hours * 60) : positiveNumber(line.estimatedOnSiteMinutes);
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
  const stations = positiveNumber(line.stations) ?? positiveNumber(line.stationCount);
  if (!stations) return false;
  const installPrice = positiveNumber(line.installation?.price)
    ?? positiveNumber(line.installation?.retailValue)
    ?? positiveNumber(estData?.oneTime?.tmInstall)
    ?? positiveNumber(estData?.result?.oneTime?.tmInstall);
  return !!(installPrice || line.ownership === 'rent' || line.installation);
}

function propertyFromEstimateData(estData = {}) {
  const engineProperty = estData?.engineResult?.property || estData?.property || {};
  const inputs = estData?.engineInputs || {};
  return {
    ...engineProperty,
    stories: engineProperty.stories ?? inputs.stories,
    roofType: engineProperty.roofType ?? inputs.roofType,
    homeSqFt: engineProperty.homeSqFt ?? inputs.homeSqFt,
    footprint: engineProperty.footprint ?? inputs.footprint,
    turfSf: engineProperty.turfSf ?? inputs.turfSf ?? inputs.measuredTurfSf ?? inputs.lawnSqFt,
    lawnSqFt: engineProperty.lawnSqFt ?? inputs.lawnSqFt,
    lotSqFt: engineProperty.lotSqFt ?? inputs.lotSqFt,
    mosquitoTreatableSqFt: engineProperty.mosquitoTreatableSqFt ?? inputs.mosquitoTreatableSqFt,
  };
}

function engineLineItemsFromEstimateData(estData = {}) {
  const candidates = [estData?.engineResult?.lineItems, estData?.result?.lineItems, estData?.lineItems];
  return candidates.find((list) => Array.isArray(list) && list.length > 0) || [];
}

function collectRemovedServiceKeys(estData = {}) {
  const raw = estData?.customerOptOuts?.removedKeys
    || estData?.removedServiceKeys
    || estData?.serviceOptOut?.removedKeys
    || [];
  return new Set((Array.isArray(raw) ? raw : []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
}

function collectOneTimeFallbackRows(estData = {}) {
  const lists = [
    estData?.oneTimeBreakdown?.items,
    estData?.oneTime?.items,
    estData?.oneTime?.specItems,
    estData?.oneTimeItems,
    estData?.specItems,
    estData?.result?.oneTime?.items,
    estData?.result?.oneTime?.specItems,
  ];
  return lists.flatMap((list) => (Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : []));
}

function collectRecurringFallbackRows(estData = {}) {
  if (Array.isArray(estData?.services) && estData.services.length > 0) return estData.services;
  if (Array.isArray(estData?.recurringServices) && estData.recurringServices.length > 0) return estData.recurringServices;
  return [];
}

function isSkippableExclusionRow(row) {
  return EXCLUSION_NON_WORK_COMPONENTS.has(row.component)
    && !positiveNumber(row.jobEstimatedOnSiteMinutes)
    && !positiveNumber(row.estimatedOnSiteMinutes)
    && row.component !== 'whole_home_minimum';
}

function summarizeDurationRows(rows, property, { isOneTime }) {
  let exclusionMax = 0;
  let totalMinutes = 0;
  let maxLineMinutes = 0;
  const lines = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.included === true || row.onProgram === true) continue;
    const service = inferCanonicalServiceKey(row);
    if (!service || NON_WORK_SERVICE_KEYS.has(service)) continue;
    if (service === 'rodent_exclusion' || service === 'exclusion') {
      if (isSkippableExclusionRow(row)) continue;
      exclusionMax = Math.max(exclusionMax, estimateLineOnSiteMinutes(row, { property, isInstall: isOneTime }) || 0);
      continue;
    }
    const isInstall = isOneTime || (service === 'termite_bait' && row._treatTermiteAsInstall === true);
    const mins = estimateLineOnSiteMinutes(row, { property, isInstall });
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

  return { totalMinutes, maxLineMinutes, lines };
}

function buildOneTimeDurationRows(estData, engineLines) {
  const fromEngine = engineLines.filter((line) => isOneTimeEngineLine(line));
  if (fromEngine.length > 0) {
    const termiteInstallLines = engineLines
      .filter((line) => inferCanonicalServiceKey(line) === 'termite_bait' && isTermiteInstallPresent(line, estData))
      .map((line) => ({ ...line, service: 'termite_bait_install' }));
    return [...fromEngine, ...termiteInstallLines];
  }
  return collectOneTimeFallbackRows(estData);
}

function isActiveRecurringRow(row, removed) {
  const key = inferCanonicalServiceKey(row);
  if (!key || removed.has(key)) return false;
  if (key === 'pest_control' && removed.has('pest')) return false;
  if (key === 'lawn_care' && removed.has('lawn')) return false;
  return true;
}

function buildRecurringDurationRows(estData, engineLines) {
  const removed = collectRemovedServiceKeys(estData);
  const fromEngine = engineLines.filter((line) => isRecurringEngineLine(line) && isActiveRecurringRow(line, removed));
  if (fromEngine.length > 0) {
    return fromEngine.map((line) => (
      inferCanonicalServiceKey(line) === 'termite_bait' && isTermiteInstallPresent(line, estData)
        ? { ...line, _treatTermiteAsInstall: true }
        : line
    ));
  }
  return collectRecurringFallbackRows(estData).filter((row) => isActiveRecurringRow(row, removed));
}

function estimateVisitDurationSummary(estimateOrData = {}, options = {}) {
  const estData = estimateOrData && Object.prototype.hasOwnProperty.call(estimateOrData, 'estimate_data')
    ? parseEstimateDataSafe(estimateOrData.estimate_data)
    : parseEstimateDataSafe(estimateOrData);
  const serviceMode = options.serviceMode === 'one_time' ? 'one_time' : 'recurring';
  const property = propertyFromEstimateData(estData);
  const engineLines = engineLineItemsFromEstimateData(estData);

  const rows = serviceMode === 'one_time'
    ? buildOneTimeDurationRows(estData, engineLines)
    : buildRecurringDurationRows(estData, engineLines);

  const { totalMinutes, maxLineMinutes, lines } = summarizeDurationRows(rows, property, {
    isOneTime: serviceMode === 'one_time',
  });

  const onSiteMinutes = totalMinutes > 0 ? Math.round(totalMinutes) : null;
  const hasBigLine = maxLineMinutes > ROUTINE_SLOT_THRESHOLD_MINUTES;
  const exceedsSelfBookCutoff = serviceMode === 'one_time'
    ? (onSiteMinutes || 0) > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES
    : (maxLineMinutes > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES
      || (hasBigLine && (onSiteMinutes || 0) > MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES));

  const effectiveVisitMinutes = serviceMode === 'one_time'
    ? onSiteMinutes
    : (hasBigLine ? Math.max(maxLineMinutes, onSiteMinutes || 0) : null);
  const slotMinutes = effectiveVisitMinutes && effectiveVisitMinutes > ROUTINE_SLOT_THRESHOLD_MINUTES
    ? roundUpToQuarterHour(effectiveVisitMinutes)
    : null;

  return {
    onSiteMinutes,
    slotMinutes,
    maxLineMinutes: maxLineMinutes > 0 ? Math.round(maxLineMinutes) : null,
    exceedsSelfBookCutoff,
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

function resolveDurationForMappedLine(mappedRow = {}, estData = {}, { isInstall = false } = {}) {
  const data = parseEstimateDataSafe(estData);
  const property = propertyFromEstimateData(data);
  const targetService = inferCanonicalServiceKey(mappedRow);
  const treatInstall = isInstall || TERMITE_INSTALL_KEYS.has(targetService);

  const match = targetService ? findMatchingEngineLine(engineLineItemsFromEstimateData(data), targetService) : null;
  const fromEngine = match ? estimateLineOnSiteMinutes(match, { property, isInstall: treatInstall }) : null;
  const direct = estimateLineOnSiteMinutes(mappedRow, { property, isInstall: treatInstall });
  if (fromEngine && direct) return Math.max(fromEngine, direct);
  return fromEngine || direct;
}

function evaluateMultiHourOfficeSchedule(estimate = {}, estDataOverride = null, options = {}) {
  const estData = estDataOverride ? parseEstimateDataSafe(estDataOverride) : parseEstimateDataSafe(estimate?.estimate_data);
  const { estimateDataCarriesAreaAddOns } = require('./v1-legacy-mapper');
  if (estimateDataCarriesAreaAddOns(estData, { pricingAuthority: estimate?.pricing_authority })) {
    return { multiHourOfficeSchedule: false, onSiteMinutes: null, slotMinutes: null, multiDay: false };
  }
  const summary = estimateVisitDurationSummary(estData, {
    serviceMode: options.serviceMode === 'one_time' ? 'one_time' : 'recurring',
    selectedFrequency: options.selectedFrequency,
    serviceCadences: options.serviceCadences,
  });
  return {
    multiHourOfficeSchedule: summary.exceedsSelfBookCutoff === true,
    onSiteMinutes: summary.onSiteMinutes,
    slotMinutes: summary.slotMinutes,
    multiDay: summary.multiDay === true,
  };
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

function multiHourMetadataFields(check = {}) {
  const minutes = positiveNumber(check.slotMinutes) ?? positiveNumber(check.onSiteMinutes) ?? positiveNumber(check.estimatedMinutes);
  const fields = {};
  if (minutes) fields.estimatedMinutes = Math.round(minutes);
  if (check.multiDay === true) fields.multiDay = true;
  return fields;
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

function resolveAdminScheduleLineDuration(line, matched, estimate, kind) {
  const { serviceDurationMinutes } = require('../service-library');
  const catalogDuration = matched ? serviceDurationMinutes(matched, matched.default_duration_minutes || null) : null;
  const engineMinutes = resolveDurationForMappedLine(line, estimate?.estimate_data, { isInstall: kind !== 'recurring' });
  const isBig = !!(engineMinutes && engineMinutes > ROUTINE_SLOT_THRESHOLD_MINUTES);
  const engineSlot = isBig ? roundUpToQuarterHour(engineMinutes) : null;
  const duration = Math.max(Number(catalogDuration) || 0, Number(engineSlot) || 0) || null;
  return {
    duration,
    ...(isBig ? { estimatedOnSiteMinutes: engineMinutes } : {}),
    ...(engineMinutes && engineMinutes > MULTI_DAY_THRESHOLD_MINUTES ? { multiDay: true } : {}),
  };
}

function hasTermiteInstallLine(row = {}, estData = {}) {
  if (positiveNumber(row.stations)) return true;
  if (positiveNumber(estData?.oneTime?.tmInstall) || positiveNumber(estData?.result?.oneTime?.tmInstall)) return true;
  const engineLines = engineLineItemsFromEstimateData(estData);
  return engineLines.some((li) => inferCanonicalServiceKey(li) === 'termite_bait' && isTermiteInstallPresent(li, estData));
}

function resolveRecurringSlotBigJobDuration(row = {}, estData = {}, serviceKey = '', { capacityLive = false } = {}) {
  const explicit = positiveNumber(row.estimatedDurationMinutes)
    ?? positiveNumber(row.estimated_duration_minutes)
    ?? positiveNumber(row.durationMinutes);
  if (capacityLive && explicit) return explicit;
  if (explicit && explicit > ROUTINE_SLOT_THRESHOLD_MINUTES) {
    return capacityLive ? Math.ceil(explicit) : roundUpToQuarterHour(explicit);
  }
  const isInstall = serviceKey === 'termite_bait' && hasTermiteInstallLine(row, estData);
  const calibrated = resolveDurationForMappedLine(row, estData, { isInstall });
  if (!calibrated || calibrated <= ROUTINE_SLOT_THRESHOLD_MINUTES) return null;
  return capacityLive ? Math.ceil(calibrated) : roundUpToQuarterHour(calibrated);
}

function buildMultiHourAcceptNotification({ customerName = '', serviceLabel = 'One-time service', waveguardTier = 'Bronze', monthlyText = '', proposedNote = '', treatAsOneTime = false, multiHourMinutes = null, multiHourMultiDay = false } = {}) {
  const planLabel = treatAsOneTime ? serviceLabel : `${waveguardTier} WaveGuard ${monthlyText}${proposedNote}`;
  const customerPlanLabel = treatAsOneTime ? serviceLabel : `${waveguardTier} WaveGuard plan`;
  const hours = multiHourMinutes ? Math.round((Number(multiHourMinutes) / 60) * 10) / 10 : null;
  const hoursLabel = hours ? `${hours} hr${hours === 1 ? '' : 's'}` : 'multi-hour';
  const multiDayTag = multiHourMultiDay ? ', multi-day' : '';
  return {
    adminTitle: `${treatAsOneTime ? 'One-time estimate' : 'Estimate'} accepted (schedule block): ${customerName}`,
    adminBody: `${planLabel} approved (est. ${hoursLabel}${multiDayTag}). Held from self-booking (>2h) — call to schedule a dedicated block.`,
    adminNext: `Next: call to schedule this ${hoursLabel} job`,
    adminDoneWhen: 'visit_booked',
    customerTitle: treatAsOneTime ? 'One-time service approved' : 'Estimate approved',
    customerBody: `Your ${customerPlanLabel} estimate is approved. A Waves team member will call to schedule a dedicated time block for your service.`,
    customerLink: '/?tab=schedule',
  };
}

module.exports = {
  MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES,
  MULTI_DAY_THRESHOLD_MINUTES,
  ROUTINE_SLOT_THRESHOLD_MINUTES,
  roundUpToQuarterHour,
  estimateLineOnSiteMinutes,
  estimateInstallOnSiteMinutes,
  estimateVisitDurationSummary,
  resolveDurationForMappedLine,
  evaluateMultiHourOfficeSchedule,
  stampLineItemDurations,
  multiHourMetadataFields,
  durationMetadataFields,
  mappedBigJobDurationFields,
  resolveAdminScheduleLineDuration,
  resolveRecurringSlotBigJobDuration,
  buildMultiHourAcceptNotification,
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
