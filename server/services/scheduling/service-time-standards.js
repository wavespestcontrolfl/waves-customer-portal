'use strict';

/**
 * Canonical service on-site duration standards (owner 2026-12-02 GPS calibration;
 * unified 25m recurring pest / 20m recurring lawn base plan times 2026-12-04).
 *
 * Single source of truth for BOTH:
 *   - planMinutes: owner/dispatcher route planning
 *   - workMinutes: pure hands-on job costing & internal quote margin models
 *
 * Strictly internal planning & profit reporting: never mutates customer prices
 * or 1-hour arrival windows.
 */

const SERVICE_TIME_STANDARDS = Object.freeze({
  quarterlyPest: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  biMonthlyPest: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  monthlyPest: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  semiannualPest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  oneTimePest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  pestReService: Object.freeze({ planMinutes: 15, workMinutes: 15 }),

  recurringLawn: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  monthlyLawn: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  lawnRound: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  lawnSpot: Object.freeze({ planMinutes: 15, workMinutes: 15 }),

  treeShrub: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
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
  rodentTermite: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  termiteTreatment: Object.freeze({ planMinutes: 45, workMinutes: 45 }),

  stingingInsect: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  honeyBee: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  assessment: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  wdoInspection: Object.freeze({ planMinutes: 60, workMinutes: 55 }),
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

const PEST_TALK_OFFSET = Object.freeze({
  quarterlyPest: SERVICE_TIME_STANDARDS.quarterlyPest.planMinutes - SERVICE_TIME_STANDARDS.quarterlyPest.workMinutes,
  biMonthlyPest: SERVICE_TIME_STANDARDS.biMonthlyPest.planMinutes - SERVICE_TIME_STANDARDS.biMonthlyPest.workMinutes,
  monthlyPest: SERVICE_TIME_STANDARDS.monthlyPest.planMinutes - SERVICE_TIME_STANDARDS.monthlyPest.workMinutes,
  semiannualPest: SERVICE_TIME_STANDARDS.semiannualPest.planMinutes - SERVICE_TIME_STANDARDS.semiannualPest.workMinutes,
  oneTimePest: SERVICE_TIME_STANDARDS.oneTimePest.planMinutes - SERVICE_TIME_STANDARDS.oneTimePest.workMinutes,
});

function sizedPestMinutes(kind, measurements, { plan = true, newVisit = false } = {}) {
  const homeSqFt = positiveMeasure(measurements.homeSqFt);
  if (!homeSqFt) return null;
  const baseWork = !newVisit && kind === 'monthlyPest'
    ? SERVICE_TIME_STANDARDS.monthlyPest.workMinutes
    : SERVICE_TIME_STANDARDS.quarterlyPest.workMinutes;
  const work = baseWork + Math.max(0, homeSqFt - 2500) / 1000 * 5;
  if (newVisit) return Math.round(work + 10);
  const offset = plan ? (PEST_TALK_OFFSET[kind] ?? PEST_TALK_OFFSET.quarterlyPest) : 0;
  return Math.round(work + offset);
}

function sizedLawnMinutes(measurements, { newVisit = false } = {}) {
  const turfSqFt = positiveMeasure(measurements.turfSqFt);
  if (!turfSqFt) return null;
  const under20k = Math.min(20000, turfSqFt);
  const over20k = Math.max(0, turfSqFt - 20000);
  const base = 12 + (under20k / 1000) * 2.5 + (over20k / 1000) * 1.25;
  return Math.max(20, Math.round(base + (newVisit ? 5 : 0)));
}

function sizedAtticMinutes(kind, measurements) {
  if (kind === 'wdoInspection') {
    const homeSqFt = positiveMeasure(measurements.homeSqFt);
    if (homeSqFt) return homeSqFt < 1500 ? 45 : (homeSqFt <= 2500 ? 60 : 90);
    const atticSqFt = positiveMeasure(measurements.atticSqFt);
    return atticSqFt ? Math.max(45, Math.round(35 + (atticSqFt / 1000) * 12)) : null;
  }
  const atticSqFt = positiveMeasure(measurements.atticSqFt);
  if (!atticSqFt) return null;
  const walk = 20 + (atticSqFt / 1000) * 5;
  if (kind === 'rodentTrapping') return Math.max(30, Math.round(walk));
  return Math.round(walk);
}

function sizedTreeShrubMinutes(measurements) {
  const bedSqFt = positiveMeasure(measurements.bedSqFt) || 0;
  const treeCount = positiveMeasure(measurements.treeCount) || 0;
  return bedSqFt > 0 || treeCount > 0 ? Math.max(15, Math.round(15 + bedSqFt / 500 + treeCount * 1.5)) : null;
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

const LAWN_KINDS = new Set(['recurringLawn', 'monthlyLawn', 'lawnRound', 'lawn']);
const ATTIC_KINDS = new Set(['assessment', 'rodentTermite', 'rodentTrapping', 'wdoInspection', 'attic']);

/**
 * Property-sized route planning minutes for routine services when property
 * measurements exist. Returns null when no applicable measurement is present
 * so callers fall back to SERVICE_TIME_STANDARDS / PLANNING_MINUTES.
 */
function sizedServiceMinutes(kind, measurements, { plan = true, newVisit = false } = {}) {
  if (!measurements || typeof measurements !== 'object') return null;
  if (kind === 'reService' || kind === 'pestReService' || kind === 'lawnSpot') return 15;
  let minutes = null;
  if (Object.hasOwn(PEST_TALK_OFFSET, kind) || kind === 'pest') {
    minutes = sizedPestMinutes(kind, measurements, { plan, newVisit });
  } else if (LAWN_KINDS.has(kind)) {
    minutes = sizedLawnMinutes(measurements, { newVisit });
  } else if (ATTIC_KINDS.has(kind)) {
    minutes = sizedAtticMinutes(kind, measurements);
  } else if (Object.hasOwn(SIZED_HANDLERS, kind)) {
    minutes = SIZED_HANDLERS[kind](measurements);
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
};
