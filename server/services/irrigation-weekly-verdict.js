'use strict';

/**
 * Monday rainfall email verdict & guard helpers (owner ruling 2026-12-07).
 *
 * 1. Unlocks weekly_plan for customers who saved run minutes + one turf head
 *    type (ignoring drip) with blank watering_days under a 1-day water order.
 * 2. Fixes the weekly_plan target mismatch between summary_line and target_inches.
 * 3. Guards every "skip watering" verdict against recent water-in lawn visits
 *    (3-day window) and active new sod/plugs (45-day establishment window).
 * 4. Produces a guarded 1-line top verdict for unscheduled lawn customers:
 *    wet-week skip (+ wilt escape hatch) or dry-week tuna-can ½" rule.
 */

const { normalizeRuntimeInputs } = require('@waves/irrigation-runtime');
const { currentRestrictionPolicy } = require('../config/irrigation-restrictions');

const NEW_SOD_WINDOW_DAYS = 45;
const UNSCHEDULED_TEMPLATES = new Set([
  'irrigation.weekly_rain_report',
  'irrigation.weekly_setup_schedule',
  'irrigation.weekly_setup_system',
]);
const WILT_ESCAPE = 'If blades fold, turn blue-gray, or footprints stay pressed in, water once on your allowed day.';
const RECENT_WATER_IN_VISIT_SQL = `EXISTS (
  SELECT 1 FROM scheduled_services ss
   WHERE ss.customer_id = c.id
     AND ss.status = 'completed'
     AND ss.completed_at >= NOW() - INTERVAL '3 days'
     AND (ss.service_type ILIKE '%lawn%' OR ss.service_type ILIKE '%turf%' OR ss.service_type ILIKE '%fert%' OR ss.service_type ILIKE '%pre-emergent%')
) as recent_water_in_visit`;

function verdictGuardKeys(customer, now = new Date()) {
  return {
    ...(customerHasActiveNewSod(customer, now) ? { hasNewSod: true } : {}),
    ...(customer?.recent_water_in_visit === true ? { recentWaterInVisit: true } : {}),
  };
}

function fmtIn(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Number(v.toFixed(2)).toString();
}

function customerHasActiveNewSod(customer, now = new Date()) {
  if (!customer?.sod_laid_on || customer?.sod_rooted_on) return false;
  const laidMs = new Date(customer.sod_laid_on).getTime();
  if (!Number.isFinite(laidMs)) return false;
  const ageDays = (now.getTime() - laidMs) / (24 * 60 * 60 * 1000);
  return ageDays >= -1 && ageDays <= NEW_SOD_WINDOW_DAYS;
}

function singleTurfHead(systemType) {
  const heads = (normalizeRuntimeInputs({ systemType }).headTypes || []).filter((h) => h !== 'drip');
  return heads.length === 1;
}

function withOrderDayFallback(args = {}) {
  if (!args.weekPlanEnabled || args.scheduleUnconfirmed) return args;
  const explicit = Number(args.irrigationInchesPerWeek);
  const mins = Number(args.irrigationRunMinutes);
  if ((Number.isFinite(explicit) && explicit > 0) || !(Number.isFinite(mins) && mins > 0)) return args;
  const days = normalizeRuntimeInputs({ wateringDays: args.wateringDays }).wateringDays;
  if (days.length > 0 || !singleTurfHead(args.irrigationSystemType)) return args;
  const policy = currentRestrictionPolicy(args.now || new Date(), { county: args.county || null, horizonEnd: args.planWeekEnd || null });
  if (policy?.maxDaysPerWeek !== 1) return args;
  return { ...args, wateringDays: ['Mon'] };
}

function alignPlanSummaryTarget(decision) {
  const planTarget = decision?.weekPlan?.targetInches;
  const adviceTarget = decision?.advice?.recommendedInchesPerWeek;
  const line = decision?.payload?.summary_line;
  if (planTarget == null || adviceTarget == null || typeof line !== 'string') return;
  const oldTok = `${fmtIn(adviceTarget)}"`;
  const newTok = `${fmtIn(planTarget)}"`;
  if (oldTok === newTok || !line.includes(oldTok)) return;
  decision.payload.summary_line = line.replace(
    `needs about ${oldTok} this time of year`,
    `needs about ${newTok} this week`,
  ).replace(
    `of the ${oldTok} your`,
    `of the ${newTok} your`,
  ).replace(
    `with the ${oldTok} your`,
    `with the ${newTok} your`,
  );
}

function applyPlanVisitOrSodGuard(decision, { recentWaterInVisit, hasNewSod, firstName }) {
  if (decision?.weekPlan?.action !== 'hold') return;
  if (!recentWaterInVisit && !hasNewSod) return;
  const name = String(firstName || '').trim() || 'there';
  if (recentWaterInVisit) {
    decision.payload.plan_subject = `Follow your recent Waves watering note, ${name}`;
    decision.payload.plan_heading = `Follow your recent visit note, ${name}`;
    decision.payload.week_plan = 'This week: follow the watering note from your recent Waves lawn visit first before skipping or changing your timer.';
    return;
  }
  decision.payload.plan_subject = `Keep watering your new sod this week, ${name}`;
  decision.payload.plan_heading = `Keep your new sod watered, ${name}`;
  decision.payload.week_plan = 'This week: keep following your new-sod watering schedule — new turf needs steady moisture until roots take hold.';
}

function buildUnscheduledVerdict({ rainInches, forecastRainInches, targetInches, grassLabel, recentWaterInVisit, hasNewSod }) {
  if (recentWaterInVisit) {
    return 'This week: follow the watering note from your recent Waves lawn visit first before skipping or changing your timer.';
  }
  if (hasNewSod) {
    return 'This week: keep following your new-sod watering schedule — new turf needs steady moisture until roots take hold.';
  }
  const rain = Number(rainInches);
  const target = Number(targetInches);
  const forecast = Number.isFinite(Number(forecastRainInches)) ? Number(forecastRainInches) : 0;
  if (!Number.isFinite(rain) || !Number.isFinite(target) || target <= 0) return '';
  const grass = grassLabel || 'lawn';
  const wetEnough = rain >= target && (rain >= 0.5 || target <= 0.35 || (rain + forecast) >= target * 1.25);
  if (wetEnough) {
    return `This week: skip your turf watering. Last week's rain (${fmtIn(rain)}") already covered what your ${grass} needs this week (${fmtIn(target)}"). ${WILT_ESCAPE}`;
  }
  if (forecast >= 0.5) {
    return `This week: watch the rain first — about ${fmtIn(forecast)}" is in the forecast. If ½" or more falls before your allowed day, skip your run. Otherwise water once until an empty tuna can holds ½ inch (between 12:01 and 4 AM).`;
  }
  return `This week: water once on your allowed day. Rain fell short of your ${grass}'s ${fmtIn(target)}" need this week. Set an empty tuna can in one turf zone and run until it holds ½ inch (between 12:01 and 4 AM).`;
}

function applyWeeklyVerdictEnhancements(decision, args = {}) {
  if (!decision?.shouldSend || !decision.payload) return decision;
  const recentWaterInVisit = args.recentWaterInVisit === true;
  const hasNewSod = args.hasNewSod === true;
  if (decision.templateKey === 'irrigation.weekly_plan') {
    alignPlanSummaryTarget(decision);
    applyPlanVisitOrSodGuard(decision, { recentWaterInVisit, hasNewSod, firstName: args.firstName });
    return decision;
  }
  if (UNSCHEDULED_TEMPLATES.has(decision.templateKey)) {
    decision.payload.verdict_callout = buildUnscheduledVerdict({
      rainInches: args.rainfallInches7d,
      forecastRainInches: args.forecastRainInches,
      targetInches: decision.payload.target_inches,
      grassLabel: decision.payload.grass_label,
      recentWaterInVisit,
      hasNewSod,
    });
  }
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
