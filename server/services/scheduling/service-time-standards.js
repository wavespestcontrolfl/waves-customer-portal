'use strict';

/**
 * Canonical service on-site duration standards (owner 2026-12-02 GPS calibration).
 *
 * Single source of truth for BOTH:
 *   - planMinutes: owner/dispatcher route planning (includes customer conversation buffer)
 *   - workMinutes: pure hands-on job costing & internal quote margin models (no talk buffer)
 *
 * Strictly internal planning & profit reporting: never mutates customer prices
 * or 1-hour arrival windows.
 */

const SERVICE_TIME_STANDARDS = Object.freeze({
  quarterlyPest: Object.freeze({ planMinutes: 35, workMinutes: 25 }),
  biMonthlyPest: Object.freeze({ planMinutes: 30, workMinutes: 25 }),
  monthlyPest: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  semiannualPest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  oneTimePest: Object.freeze({ planMinutes: 40, workMinutes: 30 }),
  pestReService: Object.freeze({ planMinutes: 20, workMinutes: 20 }),

  recurringLawn: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  monthlyLawn: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  lawnRound: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  lawnSpot: Object.freeze({ planMinutes: 15, workMinutes: 15 }),

  treeShrub: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  palm: Object.freeze({ planMinutes: 25, workMinutes: 25 }),
  mosquito: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  mistingServicePlan: Object.freeze({ planMinutes: 30, workMinutes: 25 }),
  mistingRefill: Object.freeze({ planMinutes: 20, workMinutes: 20 }),

  fleaTick: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  fleaTickFollowUp: Object.freeze({ planMinutes: 15, workMinutes: 15 }),
  cockroach: Object.freeze({ planMinutes: 35, workMinutes: 30 }),
  cockroachFollowUp: Object.freeze({ planMinutes: 15, workMinutes: 15 }),
  germanRoach: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  germanRoachFollowUp: Object.freeze({ planMinutes: 20, workMinutes: 20 }),

  rodentTrapping: Object.freeze({ planMinutes: 45, workMinutes: 45 }),
  rodentCheck: Object.freeze({ planMinutes: 20, workMinutes: 20 }),
  rodentTermite: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  termiteTreatment: Object.freeze({ planMinutes: 45, workMinutes: 45 }),

  stingingInsect: Object.freeze({ planMinutes: 30, workMinutes: 30 }),
  assessment: Object.freeze({ planMinutes: 25, workMinutes: 20 }),
  wdoInspection: Object.freeze({ planMinutes: 40, workMinutes: 35 }),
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
  smallPestJob: SERVICE_TIME_STANDARDS.smallPestJob.planMinutes,
  stingingInsect: SERVICE_TIME_STANDARDS.stingingInsect.planMinutes,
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

module.exports = {
  SERVICE_TIME_STANDARDS,
  PLANNING_MINUTES,
  BIG_JOB_WARNING_PATTERN,
  isSecondStopFollowUp,
  isBigJobDefaultDuration,
};
