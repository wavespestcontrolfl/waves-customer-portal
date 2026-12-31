'use strict';

/**
 * Monday rainfall email verdict & guard helpers (owner ruling 2026-12-07/08).
 *
 * 1. Unlocks weekly_plan for customers who saved run minutes + one turf head
 *    type (ignoring drip) with blank watering_days under a 1-day water order.
 * 2. Fixes the weekly_plan target mismatch between summary_line and target_inches.
 * 3. Guards every "skip watering" verdict against recent water-in lawn visits
 *    (3-day window) and active new sod/plugs (45-day ET calendar window) by
 *    withholding persisted hold plans so reports and prior-week math never drift.
 *    A visit whose steps are known lifts that guard and is counted instead
 *    (GATE_LAWN_WATERING_IN_EMAILS, irrigation-treatment-watering.js).
 * 4. Produces a restriction-aware 1-line top verdict for unscheduled customers
 *    (wet-week skip + wilt escape hatch, or dry-week normal cycle without homework).
 */

const { normalizeRuntimeInputs } = require('@waves/irrigation-runtime');
const { currentRestrictionPolicy } = require('../config/irrigation-restrictions');
const { wateringTimeLine } = require('./lawn-watering-time-line');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { applyTreatmentToPlanEmail, unscheduledTreatment } = require('./irrigation-treatment-watering');

const NEW_SOD_WINDOW_DAYS = 45;
const UNSCHEDULED_TEMPLATES = new Set([
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);
const WILT_ESCAPE = 'If blades fold, turn blue-gray, or footprints stay pressed in, water once on your allowed day.';
const WILT_ESCAPE_UNRESTRICTED = 'If blades fold, turn blue-gray, or footprints stay pressed in, run one normal watering cycle.';
const RECENT_WATER_IN_VISIT_SQL = `EXISTS (
  SELECT 1 FROM scheduled_services ss
   WHERE ss.customer_id = c.id
     AND ss.status = 'completed'
     AND ss.completed_at >= NOW() - INTERVAL '3 days'
     AND (ss.service_type ILIKE '%lawn%' OR ss.service_type ILIKE '%turf%' OR ss.service_type ILIKE '%fert%' OR ss.service_type ILIKE '%pre-emergent%')
) as recent_water_in_visit`;

function fmtIn(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Number(v.toFixed(2)).toString();
}

function customerHasActiveNewSod(customer, now = new Date()) {
  if (!customer?.sod_laid_on || customer?.sod_rooted_on) return false;
  const laidStr = dateOnlyString(customer.sod_laid_on);
  const nowStr = etDateString(now);
  if (!laidStr || !nowStr) return false;
  const diffDays = Math.round((new Date(`${nowStr}T12:00:00Z`) - new Date(`${laidStr}T12:00:00Z`)) / (24 * 60 * 60 * 1000));
  return diffDays >= 0 && diffDays <= NEW_SOD_WINDOW_DAYS;
}

function verdictGuardKeys(customer, now = new Date()) {
  return {
    ...(customerHasActiveNewSod(customer, now) ? { hasNewSod: true } : {}),
    ...(customer?.recent_water_in_visit === true ? { recentWaterInVisit: true } : {}),
  };
}

function turfHeadsOnly(systemType) {
  return (normalizeRuntimeInputs({ systemType }).headTypes || []).filter((h) => h !== 'drip');
}

function hasMinutesOnlySchedule(args) {
  const explicit = Number(args.irrigationInchesPerWeek);
  const mins = Number(args.irrigationRunMinutes);
  return !(Number.isFinite(explicit) && explicit > 0) && Number.isFinite(mins) && mins > 0;
}

function withOrderDayFallback(args = {}) {
  if (args.recentWaterInVisit === true || args.hasNewSod === true) {
    return {
      ...args,
      weekPlanEnabled: false,
      setupAskQuiet: true,
      irrigationInchesPerWeek: null,
      turfIrrigationInchesPerWeek: null,
      assessmentIrrigationInchesPerWeek: null,
      irrigationRunMinutes: null,
      wateringDays: null,
      irrigationSystemType: null,
    };
  }
  if (!args.weekPlanEnabled || args.scheduleUnconfirmed || !hasMinutesOnlySchedule(args)) return args;
  const days = normalizeRuntimeInputs({ wateringDays: args.wateringDays }).wateringDays;
  const turfHeads = turfHeadsOnly(args.irrigationSystemType);
  if (days.length > 0 || turfHeads.length !== 1) return args;
  const policy = currentRestrictionPolicy(args.now || new Date(), { county: args.county || null, horizonEnd: args.planWeekEnd || null });
  return policy?.maxDaysPerWeek === 1 ? { ...args, wateringDays: ['Mon'], irrigationSystemType: turfHeads } : args;
}

function alignPlanSummaryTarget(decision) {
  const planTarget = decision?.weekPlan?.targetInches;
  const adviceTarget = decision?.advice?.recommendedInchesPerWeek;
  const line = decision?.payload?.summary_line;
  if (planTarget == null || adviceTarget == null || typeof line !== 'string') return;
  const oldTok = `${fmtIn(adviceTarget)}"`;
  const newTok = `${fmtIn(planTarget)}"`;
  if (oldTok === newTok || line.includes(`This week's target is ${newTok}`)) return;
  decision.payload.summary_line = `${line} This week's target is ${newTok}.`;
}

function isWetEnoughToSkip(rain, target, forecast) {
  return rain >= target && (rain >= 0.5 || target <= 0.35 || (rain + forecast) >= target * 1.25);
}

function formatDryUnscheduledVerdict({ unrestricted, forecast, timeSuffix, grass, target }) {
  if (forecast >= 0.5) {
    return unrestricted
      ? `This week: watch the rain first — about ${fmtIn(forecast)}" is in the forecast. If ½" or more falls before you water, skip your run. Otherwise run one normal watering cycle.${timeSuffix}`
      : `This week: watch the rain first — about ${fmtIn(forecast)}" is in the forecast. If ½" or more falls before your allowed day, skip your run. Otherwise run one normal watering cycle on your allowed day.${timeSuffix}`;
  }
  return unrestricted
    ? `This week: run one normal watering cycle.${timeSuffix} Rain fell short of your ${grass}'s ${fmtIn(target)}" need this week. Want exact minutes for your yard? Ask your Waves tech on your next visit.`
    : `This week: run one normal watering cycle on your allowed day.${timeSuffix} Rain fell short of your ${grass}'s ${fmtIn(target)}" need this week. Want exact minutes for your yard? Ask your Waves tech on your next visit.`;
}

function coveredBy(rain, credit) {
  const fell = `Last week's rain (${fmtIn(rain)}")`;
  return credit > 0 ? `${fell} and your treatment watering (${fmtIn(credit)}", if you did it)` : fell;
}

function buildUnscheduledVerdict({ rainInches, forecastRainInches, targetInches, grassLabel, restriction, recentWaterInVisit, hasNewSod, treatmentCreditInches = 0 }) {
  if (recentWaterInVisit) {
    return 'This week: follow the watering note from your recent Waves lawn visit first before skipping or changing your timer.';
  }
  if (hasNewSod) {
    return 'This week: keep following your new-sod watering schedule — new turf needs steady moisture until roots take hold.';
  }
  if (!restriction) return '';
  if (restriction.maxDaysPerWeek === 0) {
    return 'This week: skip your turf watering. Lawn irrigation is not permitted in your area under the current water shortage order.';
  }
  const rain = Number(rainInches);
  const target = Number(targetInches);
  const forecast = Number.isFinite(Number(forecastRainInches)) ? Number(forecastRainInches) : 0;
  if (!Number.isFinite(rain) || !Number.isFinite(target) || target <= 0) return '';
  const grass = grassLabel || 'lawn';
  const unrestricted = restriction.unrestricted === true;
  if (isWetEnoughToSkip(rain + treatmentCreditInches, target, forecast)) {
    return `This week: skip your turf watering. ${coveredBy(rain, treatmentCreditInches)} already covered what your ${grass} needs this week (${fmtIn(target)}"). ${unrestricted ? WILT_ESCAPE_UNRESTRICTED : WILT_ESCAPE}`;
  }
  const timeNote = wateringTimeLine(restriction);
  const timeSuffix = timeNote ? ` ${timeNote}` : '';
  return formatDryUnscheduledVerdict({ unrestricted, forecast, timeSuffix, grass, target });
}

const RESTRICTED_FOOTER_NOTE = 'Local watering restrictions still apply — check your county\'s assigned days.';
const ACTIONABLE_FALLBACK_TEMPLATES = new Set([
  'irrigation.weekly_add_water',
  'irrigation.weekly_on_track',
  'irrigation.weekly_cut_back',
]);

function rerouteZeroDayFallback(decision) {
  const rainVal = decision.payload.rain_last_week || '0';
  const rainLine = Number(rainVal) > 0
    ? `About ${rainVal}" of rain fell near your home last week.`
    : 'No measurable rain fell near your home last week.';
  decision.templateKey = 'irrigation.weekly_rain_report';
  decision.reason = 'restriction_prohibits';
  decision.payload.rain_preview = rainLine;
  decision.payload.rain_sentence = rainLine;
  decision.payload.verdict_callout = 'This week: skip your turf watering. Lawn irrigation is not permitted in your area under the current water shortage order.';
  return decision;
}

function isActiveZeroDayBan(decision, restriction, now, county) {
  if (!ACTIONABLE_FALLBACK_TEMPLATES.has(decision.templateKey)) return false;
  const activePolicy = restriction || currentRestrictionPolicy(now, { county });
  return Boolean(activePolicy) && Number(activePolicy.maxDaysPerWeek) === 0;
}

// The top line for a customer with no plan, with the visit's own steps (when known) in their own box above it.
function applyUnscheduledVerdict(decision, args, restriction) {
  const { payload } = decision;
  const rain = Number(args.rainfallInches7d);
  const target = Number(payload.target_inches);
  const forecast = Number(args.forecastRainInches) || 0;
  const hasNewSod = args.hasNewSod === true;
  const treatment = unscheduledTreatment(args.treatmentWatering, {
    rain, target, restriction, hasNewSod, wet: (water) => isWetEnoughToSkip(water, target, forecast),
  });
  payload.visit_watering = treatment.callout;
  payload.verdict_callout = treatment.covered && !hasNewSod ? '' : buildUnscheduledVerdict({
    rainInches: args.rainfallInches7d,
    forecastRainInches: args.forecastRainInches,
    targetInches: payload.target_inches,
    grassLabel: payload.grass_label,
    restriction,
    recentWaterInVisit: args.recentWaterInVisit === true && !treatment.callout,
    hasNewSod,
    treatmentCreditInches: treatment.credit,
  });
}

function applyWeeklyVerdictEnhancements(decision, args = {}) {
  if (!decision?.shouldSend || !decision.payload) return decision;
  if (decision.templateKey === 'irrigation.weekly_plan') {
    alignPlanSummaryTarget(decision);
    return applyTreatmentToPlanEmail(decision);
  }
  const now = args.now || new Date();
  const county = args.county || null;
  const restriction = currentRestrictionPolicy(now, { county, horizonEnd: args.planWeekEnd || null });
  decision.payload.restriction_footer_note = restriction?.unrestricted === true ? '' : RESTRICTED_FOOTER_NOTE;
  if (isActiveZeroDayBan(decision, restriction, now, county)) {
    return rerouteZeroDayFallback(decision);
  }
  if (UNSCHEDULED_TEMPLATES.has(decision.templateKey)) applyUnscheduledVerdict(decision, args, restriction);
  return decision;
}

module.exports = {
  NEW_SOD_WINDOW_DAYS,
  RECENT_WATER_IN_VISIT_SQL,
  verdictGuardKeys,
  customerHasActiveNewSod,
  withOrderDayFallback,
  buildUnscheduledVerdict,
  applyWeeklyVerdictEnhancements,
};
