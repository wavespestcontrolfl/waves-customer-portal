'use strict';

/**
 * Canonical service on-site duration standards (owner 2026-12-02 GPS calibration;
 * recurring pest, lawn and rodent bait by property size from the owner's service time pages 2026-12-25).
 *
 * Single source of truth for BOTH:
 *   - planMinutes: owner/dispatcher route planning
 *   - workMinutes: pure hands-on job costing & internal quote margin models
 *
 * Strictly internal planning & profit reporting: never mutates customer prices
 * or 1-hour arrival windows.
 */

const { lawnVisitMinutes, lawnSpotVisitMinutes } = require('@waves/lawn-cost-floor');

// Recurring pest, lawn and rodent bait: the minutes with no size on file (a 2,500 sq ft ground floor, about 3,500 sq ft of
// lawn, 5 stations). sizedServiceMinutes below has the owner's figures by size.
const SERVICE_TIME_STANDARDS = Object.freeze({
  quarterlyPest: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  biMonthlyPest: Object.freeze({ planMinutes: 27, workMinutes: 27 }),
  monthlyPest: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  semiannualPest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  oneTimePest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  pestReService: Object.freeze({ planMinutes: 15, workMinutes: 15 }),

  recurringLawn: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  monthlyLawn: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  lawnRound: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  lawnSpot: Object.freeze({ planMinutes: 15, workMinutes: 15 }),

  treeShrub: Object.freeze({ planMinutes: 30, workMinutes: 28 }), // owner 2026-12-26: his 30-minute allowance; costed below it, see sizedTreeShrubMinutes
  palm: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  mosquito: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  mistingServicePlan: Object.freeze({ planMinutes: 30, workMinutes: 25 }),
  mistingRefill: Object.freeze({ planMinutes: 20, workMinutes: 20 }),

  fleaTick: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  fleaTickFollowUp: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  cockroach: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  cockroachFollowUp: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  germanRoach: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  germanRoachFollowUp: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  vehicleRoach: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  vehicleRoachFollowUp: Object.freeze({ planMinutes: 20, workMinutes: 20 }),

  rodentTrapping: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  rodentCheck: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  rodentBait: Object.freeze({ planMinutes: 16, workMinutes: 16 }),
  rodentTermite: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  // A station check with no count for the home (owner 2027-01-01: "keep 1 hour").
  termiteCheck: Object.freeze({ planMinutes: 60, workMinutes: 60 }),
  termiteTreatment: Object.freeze({ planMinutes: 45, workMinutes: 45 }),

  stingingInsect: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  honeyBee: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  assessment: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  // Owner 2026-12-26: 45 for every WDO, whatever the home's size, attic or construction.
  wdoInspection: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  deadAnimal: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  smallPestJob: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
});

// Preserves every legacy PLANNING_MINUTES key expected by route planning & tests.
const PLANNING_MINUTES = Object.freeze({
  oneTimePest: SERVICE_TIME_STANDARDS.oneTimePest.planMinutes,
  semiannualPest: SERVICE_TIME_STANDARDS.semiannualPest.planMinutes,
  recurringPest: SERVICE_TIME_STANDARDS.quarterlyPest.planMinutes,
  biMonthlyPest: SERVICE_TIME_STANDARDS.biMonthlyPest.planMinutes,
  monthlyPest: SERVICE_TIME_STANDARDS.monthlyPest.planMinutes,
  recurringLawn: SERVICE_TIME_STANDARDS.recurringLawn.planMinutes,
  monthlyLawn: SERVICE_TIME_STANDARDS.monthlyLawn.planMinutes,
  lawnRound: SERVICE_TIME_STANDARDS.lawnRound.planMinutes,
  lawnSpot: SERVICE_TIME_STANDARDS.lawnSpot.planMinutes,
  reService: SERVICE_TIME_STANDARDS.pestReService.planMinutes,
  assessment: SERVICE_TIME_STANDARDS.assessment.planMinutes,
  wdoInspection: SERVICE_TIME_STANDARDS.wdoInspection.planMinutes,
  rodentTermite: SERVICE_TIME_STANDARDS.rodentTermite.planMinutes,
  rodentTrapping: SERVICE_TIME_STANDARDS.rodentTrapping.planMinutes,
  rodentCheck: SERVICE_TIME_STANDARDS.rodentCheck.planMinutes,
  rodentBait: SERVICE_TIME_STANDARDS.rodentBait.planMinutes,
  termiteTreatment: SERVICE_TIME_STANDARDS.termiteTreatment.planMinutes,
  cockroach: SERVICE_TIME_STANDARDS.cockroach.planMinutes,
  cockroachFollowUp: SERVICE_TIME_STANDARDS.cockroachFollowUp.planMinutes,
  germanRoach: SERVICE_TIME_STANDARDS.germanRoach.planMinutes,
  germanRoachFollowUp: SERVICE_TIME_STANDARDS.germanRoachFollowUp.planMinutes,
  vehicleRoach: SERVICE_TIME_STANDARDS.vehicleRoach.planMinutes,
  vehicleRoachFollowUp: SERVICE_TIME_STANDARDS.vehicleRoachFollowUp.planMinutes,
  smallPestJob: SERVICE_TIME_STANDARDS.smallPestJob.planMinutes,
  stingingInsect: SERVICE_TIME_STANDARDS.stingingInsect.planMinutes,
  honeyBee: SERVICE_TIME_STANDARDS.honeyBee.planMinutes,
  fleaTick: SERVICE_TIME_STANDARDS.fleaTick.planMinutes,
  fleaTickFollowUp: SERVICE_TIME_STANDARDS.fleaTickFollowUp.planMinutes,
  mosquito: SERVICE_TIME_STANDARDS.mosquito.planMinutes,
  mistingServicePlan: SERVICE_TIME_STANDARDS.mistingServicePlan.planMinutes,
  mistingRefill: SERVICE_TIME_STANDARDS.mistingRefill.planMinutes,
  treeShrub: SERVICE_TIME_STANDARDS.treeShrub.planMinutes,
});

const SERVICE_SECOND_STOP_RE = /\bfollow[- ]?up\b|\btreatment\s*[2-9]\s*(?:of\s*\d+)?\b|\bvisit\s*[2-9]\b|\b(?:2nd|second)\s*(?:visit|stop|treatment)\b/i;
const NOTES_SECOND_STOP_RE = /\b(?:2nd|second)\s*(?:visit|stop|treatment)\b|\btreatment\s*[2-9]\s*(?:of\s*\d+)?\b|\bvisit\s*[2-9]\b/i;
const FUTURE_FOLLOWUP_RE = /\b(?:schedule|book|plan|recommend|need|needs|next|set\s*up|create|will\s+(?:do|need|schedule|book))\b[^.,;\n]{0,40}/gi;

/**
 * True when a multi-visit treatment (cockroach, flea) is a 2nd+ stop that takes
 * half the initial visit duration (owner ruling 2026-12-02). Notes mentioning a
 * future follow-up ("schedule follow-up", "schedule visit 2") must not shorten the initial stop.
 */
function isSecondStopFollowUp(visit) {
  if (!visit || typeof visit === 'string') {
    return typeof visit === 'string' && SERVICE_SECOND_STOP_RE.test(visit);
  }
  if (
    visit.followup_included === true
    || visit.is_followup === true
    || visit.isFollowUp === true
    || visit.is_follow_up === true
    || visit.follow_up_of_id != null
    || Number(visit.visit_number ?? visit.visitNumber) >= 2
  ) {
    return true;
  }
  if (SERVICE_SECOND_STOP_RE.test(String(visit.service_type || ''))) return true;
  const cleanedNotes = String(visit.notes || '').replace(FUTURE_FOLLOWUP_RE, ' ');
  return NOTES_SECOND_STOP_RE.test(cleanedNotes);
}

// Variable-duration big jobs that should not silently sit on a bare 60-min default.
const BIG_JOB_WARNING_PATTERN = /\b(?:exclusion|sanitation|wire\s*mesh|bird\s*box|bed\s*bug|trench(?:ing)?|liquid\s*termite|bora[- ]?care|pre[- ]?slab|pre[- ]?treat|top\s*dressing|plugging|dethatch(?:ing)?)\b|(?:termite|misting).*?\b(?:install(?:ation)?|setup)\b/i;

/**
 * True when a big variable-duration job is saved with an unedited <=60m default.
 */
function isBigJobDefaultDuration(serviceType, durationMinutes) {
  const name = String(serviceType || '').trim();
  const mins = Number(durationMinutes);
  if (!name || !Number.isFinite(mins) || mins <= 0 || mins > 60) return false;
  return BIG_JOB_WARNING_PATTERN.test(name);
}

function positiveMeasure(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Recurring pest (owner 2026-12-25, his General Pest Times page): 10 minutes plus field minutes for every 240 ft around the
// home, never under 20. Web, cage and indoor extras are entered by hand for one visit, never added here.
const PEST_FIELD_MINUTES = Object.freeze({ quarterlyPest: 20, biMonthlyPest: 17, monthlyPest: 15 });
const FIRST_OR_ONE_TIME_PEST = new Set(['oneTimePest', 'semiannualPest']);

/** Feet around the home: measured, else four sides of a square its GROUND floor's size, a fifth more for corners and offsets. */
function pestFeetAround({ perimeterFt, visitPerimeterFt, groundSqFt } = {}) {
  const ground = positiveMeasure(groundSqFt);
  return positiveMeasure(perimeterFt) ?? positiveMeasure(visitPerimeterFt) ?? (ground && 4 * Math.sqrt(ground) * 1.2);
}

function recurringPestMinutes(kind, measurements) {
  const feet = pestFeetAround(measurements);
  return feet ? Math.max(20, Math.round(10 + PEST_FIELD_MINUTES[kind] * feet / 240)) : null;
}

// First, one-time and semiannual visits are not on the owner's page and keep their time (25 minutes, 5 more for every 1,000 sq ft
// past 2,500, and 10 to talk). A first visit is never shorter than the home's quarterly one.
function firstPestVisitMinutes(measurements, { talk = true } = {}) {
  const homeSqFt = positiveMeasure(measurements.homeSqFt);
  return homeSqFt ? Math.round(25 + Math.max(0, homeSqFt - 2500) / 1000 * 5 + (talk ? 10 : 0)) : null;
}

function sizedPestMinutes(kind, measurements, { plan = true, newVisit = false } = {}) {
  if (!newVisit && !FIRST_OR_ONE_TIME_PEST.has(kind)) return recurringPestMinutes(PEST_FIELD_MINUTES[kind] ? kind : 'quarterlyPest', measurements);
  const minutes = firstPestVisitMinutes(measurements, { talk: plan || newVisit });
  const quarterly = newVisit ? recurringPestMinutes('quarterlyPest', measurements) : null;
  return quarterly ? Math.max(minutes ?? PLANNING_MINUTES.oneTimePest, quarterly) : minutes;
}

function sizedLawnMinutes(measurements, { newVisit = false, lawnMethod = 'spray' } = {}) {
  const turfSqFt = positiveMeasure(measurements.turfSqFt);
  return turfSqFt ? lawnVisitMinutes(turfSqFt, lawnMethod) + (newVisit ? 5 : 0) : null;
}

const BAIT_STATIONS_DEFAULT = 5;

/** Rodent bait stations (owner 2026-12-25): the first visit installs them; a check added to a same-day pest visit skips the setup. */
function rodentBaitMinutes(sizing, { install = false, day = null } = {}) {
  const { baitStations, baitWithPest, baitInstall, baitDay, baitPestInside } = sizing || {};
  const n = positiveMeasure(baitStations) ?? BAIT_STATIONS_DEFAULT;
  if (install || baitInstall) return 10 + 4 * n;
  // Tried on another day, the visit leaves its pest visit behind, unless the pest service is inside the same visit.
  return (baitPestInside || (baitWithPest && (!day || day === baitDay)) ? 2 : 6) + 2 * n;
}

// A visit that checks the termite stations around a home. Installs, and a cartridge change alone, are their own jobs.
const TERMITE_CHECK = /^(?!.*(?:cartridge|install|set-?up)).*termite.*(?:bait|station|monitor)/i;
const isTermiteCheck = (name) => TERMITE_CHECK.test(String(name || '').replace(/_/g, ' '));

/**
 * Termite station check (owner 2027-01-01): 5 minutes a station. `termiteStations` is the home's count (property-sizing-sync.js). The
 * first visit of a new plan puts the stations in, so it keeps the time it had.
 */
function termiteCheckMinutes(sizing, { install = false } = {}) {
  if (install) return SERVICE_TIME_STANDARDS.rodentTermite.planMinutes;
  const stations = positiveMeasure(sizing?.termiteStations);
  return stations ? Math.max(15, 5 * stations) : SERVICE_TIME_STANDARDS.termiteCheck.planMinutes;
}

function sizedAtticMinutes(kind, measurements) {
  const atticSqFt = positiveMeasure(measurements.atticSqFt);
  if (!atticSqFt) return null;
  const walk = 20 + (atticSqFt / 1000) * 5;
  if (kind === 'rodentTrapping') return Math.max(30, Math.round(walk));
  return Math.round(walk);
}

// Tree and shrub (owner 2026-12-26, his Tree & Shrub Times): 20 minutes, a minute for every 500 sq ft of beds, 1.5 for each tree and
// routine palm, and the quote's access time, never under 25. A second application adds 2 minutes and walks the beds again. A visit is
// planned with it, since nobody knows ahead which ones need a spray, and costed with half of it (about every other visit). `treeCount`
// leaves palms out, as in priceTreeShrub. Palm trunk injections are their own job.
function sizedTreeShrubMinutes(measurements, { plan = true } = {}) {
  const [bedSqFt, trees, palms, access] = ['bedSqFt', 'treeCount', 'palmCount', 'shrubAccessMinutes'].map((key) => positiveMeasure(measurements[key]) ?? 0);
  if (!bedSqFt && !trees && !palms) return null;
  const firstPass = Math.max(25, 20 + bedSqFt / 500 + 1.5 * (trees + palms) + access);
  const minutes = Math.round(firstPass + (2 + bedSqFt / 500) * (plan ? 1 : 0.5));
  // With no bed size on file the count alone never plans under the standard visit.
  return bedSqFt ? minutes : Math.max(minutes, SERVICE_TIME_STANDARDS.treeShrub[plan ? 'planMinutes' : 'workMinutes']);
}

function sizedPalmMinutes(measurements) {
  const palmCount = positiveMeasure(measurements.palmTreatmentCount) ?? positiveMeasure(measurements.palmCount);
  return palmCount ? Math.max(15, Math.round(10 + palmCount * 5)) : null;
}

function sizedMosquitoMinutes(measurements) {
  const mosquitoSqFt = positiveMeasure(measurements.mosquitoSqFt);
  return mosquitoSqFt ? Math.max(15, Math.round(15 + (mosquitoSqFt / 1000) * 1.5)) : null;
}

const SIZED_HANDLERS = Object.freeze({
  treeShrub: sizedTreeShrubMinutes,
  palm: sizedPalmMinutes,
  mosquito: sizedMosquitoMinutes,
});

const PEST_KINDS = new Set([...Object.keys(PEST_FIELD_MINUTES), ...FIRST_OR_ONE_TIME_PEST, 'pest']);
const LAWN_KINDS = new Set(['recurringLawn', 'monthlyLawn', 'lawnRound', 'lawn']);
const ATTIC_KINDS = new Set(['assessment', 'rodentTermite', 'rodentTrapping', 'attic']);

/**
 * Property-sized route planning minutes for routine services when property
 * measurements exist. Returns null when no applicable measurement is present
 * so callers fall back to SERVICE_TIME_STANDARDS / PLANNING_MINUTES.
 * `lawnMethod`: what this lawn visit puts down, 'granular' or 'spray' (lawn-visit-method.js lawnVisitMethod).
 */
function sizedServiceMinutes(kind, measurements, { plan = true, newVisit = false, lawnMethod } = {}) {
  if (!measurements || typeof measurements !== 'object') return null;
  if (kind === 'reService' || kind === 'pestReService') return 15;
  let minutes = null;
  if (PEST_KINDS.has(kind)) {
    minutes = sizedPestMinutes(kind, measurements, { plan, newVisit });
  } else if (kind === 'lawnSpot') {
    const turfSqFt = positiveMeasure(measurements.turfSqFt);
    minutes = turfSqFt && lawnSpotVisitMinutes(turfSqFt);
  } else if (LAWN_KINDS.has(kind)) {
    minutes = sizedLawnMinutes(measurements, { newVisit, lawnMethod });
  } else if (ATTIC_KINDS.has(kind)) {
    minutes = sizedAtticMinutes(kind, measurements);
  } else if (Object.hasOwn(SIZED_HANDLERS, kind)) {
    minutes = SIZED_HANDLERS[kind](measurements, { plan });
  }
  return minutes == null ? null : Math.max(15, Math.min(180, minutes));
}

module.exports = {
  SERVICE_TIME_STANDARDS,
  PLANNING_MINUTES,
  BIG_JOB_WARNING_PATTERN,
  isSecondStopFollowUp,
  isBigJobDefaultDuration,
  sizedServiceMinutes,
  recurringPestMinutes,
  rodentBaitMinutes,
  isTermiteCheck,
  termiteCheckMinutes,
};
