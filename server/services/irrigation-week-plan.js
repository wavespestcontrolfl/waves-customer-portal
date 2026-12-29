'use strict';

/**
 * This week's watering plan — server glue around @waves/irrigation-runtime
 * buildWeekPlan (the decision) for the two surfaces that show it: the Monday
 * irrigation email and the lawn service report.
 *
 *   decideWeekPlan()        inputs the engine already has → decision
 *   renderWeekPlanEmail()   decision → email copy (subject, heading, action, notes)
 *   renderWeekPlanReport()  decision → one report callout
 *   persistWeekPlan()       snapshot the Monday decision (inputs + policy + plan)
 *   loadCurrentWeekPlan()   the snapshot the report renders so both surfaces
 *                           show the SAME plan for the week (same function on
 *                           Thursday's weather would disagree with Monday's)
 *
 * Prose lives here, never in the runtime package: agronomy/regulatory logic
 * stays out of copy without a second decision engine (owner ruling 2026-08-28).
 * Wording rules: "each turf zone" (a controller may also run beds/drip);
 * "skip your turf watering" / "leave the turf irrigation off" — never "turn
 * your controller off"; "your permitted watering day" — never a weekday we
 * have not legally validated.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const WATERING_COPY = require('../../shared/watering-copy.json');
const { defaultEventMinutes, HEAD_LABELS, normalizeRuntimeInputs, WEEK_PLAN_CONSTANTS } = require('@waves/irrigation-runtime');
const { resolveRateTable, ratesForTable, rateTableInputs } = require('./irrigation-rates');
const { waterSavedForDecision, waterSavedSentence } = require('./irrigation-water-saved');
const { countTreatment, priorEventsWithTreatment, buildPlanWithTreatment, treatmentKeys, treatmentCard } = require('./irrigation-treatment-watering');
const { queuedRowInFlight, QUEUED_IN_FLIGHT_MS, ABORTED_BEFORE_DISPATCH } = require('./email-template-library');
const { currentRestrictionPolicy } = require('../config/irrigation-restrictions');
const { wateringTimeLine } = require('./lawn-watering-time-line');
const { lastCompletedWeekEndingET } = require('../utils/datetime-et');
const { recommendedFromEt0, recommendedInchesPerWeek, _private: advicePrivate } = require('./service-report/irrigation-advice');
const { etParts } = require('../utils/datetime-et');

const { classifySeason } = advicePrivate;

// UF/IFAS (LH025) names three signs; the shared sentence lists all three.
const WILT_CUES = WATERING_COPY.wiltSigns;

function fmtInches(n) {
  if (n == null || !Number.isFinite(Number(n))) return null;
  const v = Number(n);
  if (Math.abs(v - 0.5) < 0.01) return '½"';
  if (Math.abs(v - 0.75) < 0.01) return '¾"';
  if (Math.abs(v - 0.25) < 0.01) return '¼"';
  // Two decimals at most, trailing zeros after the point dropped (1.40 -> 1.4, 2.00 -> 2).
  // Number() keeps whole numbers whole: the old /\.?0+$/ strip turned 10 into 1 and 0 into ''.
  return `${Number((Math.round(v * 100) / 100).toFixed(2))}"`;
}

// Under a multi-day policy a single prescribed run may land on ANY of the
// customer's assigned days — never imply there is only one.
function permittedDayPhrase(plan, restriction = null) {
  if (restriction?.unrestricted) return 'your watering day';
  const day = Number(plan?.legalMaxEvents) > 1 && Number(plan?.events || 0) <= 1
    ? 'one of your permitted watering days'
    : 'your permitted watering day';
  return withHours(day, restriction);
}

// Multi-run plans: when the plan prescribes FEWER runs than the law allows
// (legalMaxEvents 7 under a 2-event seasonal cap), the runs are a choice
// among the customer's permitted days — "two of your permitted watering
// days" — never a redefinition of the legal schedule as "each of your 2"
// (codex gh-r18). Equal counts keep "each of your N".
const COUNT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'];
function multiDayPhrase(plan, restriction = null) {
  const n = Number(plan?.events || 0);
  if (restriction?.unrestricted) return `${n} watering days this week`;
  const phrase = Number(plan?.legalMaxEvents) > n
    ? `${COUNT_WORDS[n] || n} of your permitted watering days`
    : `each of your ${n} permitted watering days`;
  return withHours(phrase, restriction);
}

function priorWateringDayLabel(restriction) {
  return restriction?.unrestricted ? 'previous watering day' : 'previous permitted watering day';
}

// The policy's hour restriction rides EVERY instruction (email and report
// alike), not just the footnote — a run on the right day at the wrong hour
// is still illegal.
function withHours(dayPhrase, restriction) {
  const hours = restriction && restriction.hoursNote ? String(restriction.hoursNote).trim() : '';
  return hours ? `${dayPhrase} (${hours})` : dayPhrase;
}

function minutesPhrase(plan) {
  if (plan.minutesPerEvent == null) return null;
  return plan.rateSource === 'measured' ? `${plan.minutesPerEvent} minutes` : `about ${plan.minutesPerEvent} minutes`;
}

/**
 * Build the decision from what the weekly email already computed. `advice`
 * is buildIrrigationAdvice()'s output for LAST week (applied inches, target,
 * rainKnown) — it feeds carryover only. The plan is for the week AHEAD, so
 * its target and season come from the ET month of `now`, not from the
 * completed week's date (an early-April plan must not read as cool season),
 * and its target from FORECAST ET₀ (else the seasonal lookup).
 */
function decideWeekPlan({
  advice,
  grassType = null,
  forecastEt0Inches = null,
  lastWeekRainInches = null,
  forecastRainInches = null,
  runMinutes = null,
  wateringDays = null,
  systemType = null,
  explicitInchesPerWeek = null,
  rainSensor = false,
  // The portal's water-source answer, withheld after a move until re-saved.
  waterSource = null,
  county = null,
  // The home the plan is decided for (address + coordinates the sweep used);
  // the report attaches the plan only to a service at THIS address.
  home = null,
  // The plan week's Sunday: a policy that expires before it does not cover
  // the instruction and yields no plan.
  planWeekEnd = null,
  // Last week's published/sent plan's event count — cool-season cadence input.
  priorWeekEvents = null,
  // Last week's delivered plan's prescribed inches — replaces the programmed
  // schedule as last week's applied irrigation (null = no delivered plan).
  priorWeekPrescribedInches = null,
  // Unconfirmed schedule after a move: carryover from observed RAIN only
  // (the former home's programmed irrigation is withheld).
  rainOnlyCarryover = false,
  // Head rate table ('owner' | 'package') this decision uses. Omitted = a NEW decision: the owner's table. The snapshot
  // freezes the choice (decisionInputs.rateTable, owner only), and a replay passes the stored table back in, so a stored
  // row is never re-decided.
  rateTable = undefined,
  // Lawn area on file (customer_turf_profiles.lawn_sqft) for the "water you saved" gallons; null = no sentence.
  lawnSqft = null,
  // The frozen "water you saved" block ('irrigation-water-saved.js'). Omitted = a NEW decision:
  // the block is computed from this decision's inputs. A replay passes the snapshot's stored
  // block (or null for a row without one), so a lawn-size edit never re-decides it.
  waterSaved = undefined,
  // The recent lawn visits' watering steps ('irrigation-treatment-watering.js'); absent = none.
  treatmentWatering,
  now = new Date(),
} = {}) {
  const table = resolveRateTable(rateTable);
  const restriction = currentRestrictionPolicy(now, { county, horizonEnd: planWeekEnd });
  const planMonth = etParts(now).month;
  // The week AHEAD's demand: forecast ET₀ when the forecast carried it, else
  // the seasonal target for this month — never the completed week's ET₀ (a
  // cool, cloudy week must not size a hot week's plan).
  const targetInchesPerWeek = recommendedFromEt0(forecastEt0Inches, grassType, planMonth)
    ?? recommendedInchesPerWeek(grassType, planMonth);
  // Last week's APPLIED water is rain + irrigation (buildIrrigationAdvice's
  // appliedInchesPerWeek). A delivered prior plan replaces only the
  // irrigation half: its prescribed depth PLUS the observed rain — a prior
  // hold after 1.25" of rain is 1.25" applied, not 0, so the rain surplus
  // still carries (codex gh-r32). Rain counts only when it is trusted, the
  // same rule the advice engine applies.
  const rainKnown = advice?.rainKnown !== false;
  const lastWeekRain = Number.isFinite(Number(lastWeekRainInches)) ? Number(lastWeekRainInches) : null;
  // Every unconditional run plan carries the one-soaking-skips-one-run rule
  // (≥ ½" before the run ⇒ skip it). With that much observed rain the
  // customer was TOLD to skip ONE run, and whether it happened cannot be
  // established from weekly totals — so that run's depth is not credited
  // (unknown = conservative, never a manufactured carryover), exactly as
  // the cool-season cadence already reads the same rain (codex gh-r34).
  // The rule skips one RUN, not the week: a two-run plan keeps its other
  // run's depth (prescribed ÷ events); an unknown event count credits
  // nothing (codex gh-r35). Whether the run went ahead (rain after it) is
  // unknowable from a weekly total and the permitted day is not known per
  // address — so this is the runtime's own rule for unknowable irrigation:
  // only observed rain proves a surplus (carryover is bounded at root-zone
  // storage either way); the renderers state the rule, never the skip.
  const priorWeekRainOverride = priorWeekPrescribedInches != null && Number(priorWeekPrescribedInches) > 0 && rainKnown
    && lastWeekRain != null && lastWeekRain >= WEEK_PLAN_CONSTANTS.RAIN_SKIP_INCHES; // a hold prescribed no run to skip
  const priorEvents = Number.isInteger(Number(priorWeekEvents)) && Number(priorWeekEvents) > 0 ? Number(priorWeekEvents) : null;
  const priorWeekSkippedRunInches = priorWeekRainOverride
    ? (priorEvents ? Math.round((Number(priorWeekPrescribedInches) / priorEvents) * 100) / 100 : Number(priorWeekPrescribedInches))
    : 0;
  const priorWeekCreditedInches = priorWeekPrescribedInches != null
    ? (priorWeekRainOverride
      ? Math.max(0, Math.round((Number(priorWeekPrescribedInches) - priorWeekSkippedRunInches) * 100) / 100)
      : Number(priorWeekPrescribedInches))
    : null;
  const countedInches = priorWeekCreditedInches != null
    ? Math.round((priorWeekCreditedInches + (rainKnown && lastWeekRain != null ? lastWeekRain : 0)) * 100) / 100
    : (advice?.appliedInchesPerWeek ?? null);
  // Water a treatment asked for last week, beyond what is already counted (assumed done, like the prior plan).
  const { credit: treatmentCreditInches, applied: lastWeekAppliedInches } = countTreatment(treatmentWatering, { counted: countedInches, priorInches: priorWeekPrescribedInches, priorEvents });
  const plan = buildPlanWithTreatment({
    targetInchesPerWeek,
    lastWeekAppliedInches,
    lastWeekRainInches,
    lastWeekTargetInches: advice?.recommendedInchesPerWeek ?? null,
    forecastRainInches,
    season: classifySeason(planMonth),
    restriction,
    runMinutes,
    wateringDays,
    systemType,
    explicitInchesPerWeek,
    rainSensor,
    rainKnown,
    priorWeekEvents: priorEventsWithTreatment(priorWeekEvents, treatmentWatering),
    rainOnlyCarryover,
    // One head rate table for every reader; a stored legacy row passes 'package'.
    rates: ratesForTable(table),
  }, treatmentWatering);
  const runtime = normalizeRuntimeInputs({ runMinutes, wateringDays, systemType });
  const waterSavedBlock = waterSaved !== undefined
    ? (waterSaved || null)
    : waterSavedForDecision({
      lawnSqft, runMinutes, wateringDays, systemType, explicitInchesPerWeek, rates: ratesForTable(table),
      // A run / conditional plan: the prescribed run is what gets skipped; a hold skips the customer's normal run.
      planDepthInches: plan.action !== 'hold' ? (plan.depthInches ?? null) : null,
      planEvents: plan.action !== 'hold' ? (plan.events ?? null) : null,
      waterSource,
      county,
      restriction,
    });
  // Everything the decision was made from, for the snapshot (the report
  // renders comparisons from these, never from today's prefs).
  const decisionInputs = {
    targetInches: targetInchesPerWeek,
    lastWeekTargetInches: advice?.recommendedInchesPerWeek ?? null,
    appliedInches: lastWeekAppliedInches,
    priorWeekEvents,
    priorWeekPrescribedInches,
    priorWeekCreditedInches,
    priorWeekRainOverride,
    priorWeekSkippedRunInches,
    rainOnlyCarryover: rainOnlyCarryover === true,
    lastWeekRainInches,
    rainKnown,
    forecastRainInches,
    planMonth,
    grassType,
    forecastEt0Inches,
    targetBasis: recommendedFromEt0(forecastEt0Inches, grassType, planMonth) != null ? 'forecast_et0' : 'seasonal',
    runMinutes: runtime.runMinutes,
    wateringDays: runtime.wateringDays,
    headTypes: runtime.headTypes,
    explicitInchesPerWeek: explicitInchesPerWeek ?? null,
    rainSensor: rainSensor === true,
    county,
    planWeekEnd,
    home: home ? {
      addressLine1: home.addressLine1 || null,
      addressLine2: home.addressLine2 || null,
      city: home.city || null,
      zip: home.zip || null,
      latitude: home.latitude ?? null,
      longitude: home.longitude ?? null,
    } : null,
    // The head rate table behind this decision, frozen with it (key only for the owner table, so a package-table
    // snapshot is byte-identical to before).
    ...rateTableInputs(table),
    // The "water you saved" gallons, frozen with the decision (key only while the gate is live AND a lawn area is on
    // file, so every other snapshot is byte-identical to before).
    ...(waterSavedBlock ? { waterSaved: waterSavedBlock } : {}),
    ...treatmentKeys(treatmentWatering, treatmentCreditInches),
  };
  return { plan, restriction, decisionInputs };
}

function restrictionNote(restriction) {
  if (!restriction) return '';
  if (restriction.unrestricted) return wateringTimeLine(restriction);
  const days = Number(restriction.maxDaysPerWeek);
  if (days === 0) {
    return `${restriction.label}: lawn irrigation is not permitted, through ${restriction.expiresOn}.`;
  }
  const dayWord = days === 1 ? 'one day' : `${days} days`;
  const hours = restriction.hoursNote ? `, ${restriction.hoursNote}` : '';
  const base = `${restriction.label}: lawn watering is limited to ${dayWord} a week${hours}, through ${restriction.expiresOn}. Water on your assigned ${days === 1 ? 'day' : 'days'} only.`;
  // The watering-time line (owner 2026-11-14, decision 1A, ungated), the same sentence as the visit card and the lawn
  // prep guide. It needs allowedHours or noHourRestriction in the rule in force; without either the note is today's,
  // byte for byte.
  const timeLine = wateringTimeLine(restriction);
  return timeLine ? `${base} ${timeLine}` : base;
}

function comparisonClause(plan, runMinutes) {
  const current = Number(runMinutes);
  if (plan.minutesPerEvent == null || !Number.isFinite(current) || current <= 0 || plan.rateSource !== 'system_type_default' && plan.rateSource !== 'measured') return '';
  const diff = plan.minutesPerEvent - current;
  if (Math.abs(diff) < 5) return ' — about what you run now';
  return diff < 0 ? ` — ${Math.abs(diff)} minutes less than you run now` : ` — ${diff} minutes more than you run now`;
}

// The generic default-dose sentences name the minutes a ½" run takes on each head type: computed from the rate table
// in force (20 and 60 on the package table, 30 and 80 on the owner table), never typed.
function eventsOnlyClause(rateTable) {
  const m = defaultEventMinutes(ratesForTable(rateTable));
  return `run one full cycle on each turf zone — ½ to ¾ inch of water, which is about ${m.spray} minutes on spray zones and ${m.rotor} on rotor zones`;
}

function fullCycleClause(rateTable) {
  const m = defaultEventMinutes(ratesForTable(rateTable));
  return `one full cycle on each turf zone (½ to ¾ inch — about ${m.spray} minutes on spray zones, ${m.rotor} on rotor zones)`;
}

// Why a run plan carries no per-zone minutes, from the head types the decision
// froze (decisionInputs.headTypes; the engine's resolveApplicationRate reads
// drip the same way). Asking for a head type the customer already entered
// reads as "you lost my settings" (owner 2026-10-26: a mixed spray + rotor
// system was told "Add your sprinkler head type").
function minutesMissingNote(headTypes) {
  const heads = Array.isArray(headTypes) ? headTypes.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean) : [];
  const turf = heads.filter((h) => h !== 'drip');
  if (turf.length > 1) {
    const labels = turf.map((h) => HEAD_LABELS[h] || h);
    const list = `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
    return `Your system is on file with ${list}, which put down water at very different rates, so this plan gives a time for each kind of zone.`;
  }
  if (turf.length === 1) {
    // One turf type with no published rate (a legacy value outside spray/rotor).
    return 'Pick In-ground Spray or Rotor under Irrigation in your portal and next week\'s plan comes in minutes for your system.';
  }
  if (heads.length) {
    return 'Your system is on file as drip, which waters beds rather than turf. If your lawn gets sprinkler water, add its head type (spray or rotor) under Irrigation in your portal and next week\'s plan comes in minutes for your system.';
  }
  return 'Add your sprinkler head type (spray or rotor) under Irrigation in your portal and next week\'s plan comes in minutes for your system.';
}

/**
 * Email copy for a decision. Returns null for an 'unavailable' plan so the
 * sender keeps its pre-plan template.
 */
function renderWeekPlanEmail(plan, { firstName = 'there', grassLabel = 'lawn', runMinutes = null, restriction = null, omitRateNote = false, omitSensorNote = false, scheduleUnconfirmed = false, rateTable = undefined, waterSaved = null, headTypes = null } = {}) {
  if (!plan || plan.action === 'unavailable') return null;
  const name = String(firstName || '').trim() || 'there';
  const notes = [];
  const overwatered = plan.reasons.includes('prior_week_overwatered');
  const cool = plan.reasons.includes('cool_season');
  const minutes = minutesPhrase(plan);
  const fallbackMinutes = plan.fallbackMinutesPerEvent != null
    ? (plan.rateSource === 'measured' ? `${plan.fallbackMinutesPerEvent} minutes` : `about ${plan.fallbackMinutesPerEvent} minutes`)
    : null;
  const fallbackCycle = fallbackMinutes
    ? `one cycle of ${fallbackMinutes} per turf zone`
    : fullCycleClause(rateTable);

  let subject;
  let heading;
  let actionLine;

  if (plan.action === 'hold' && plan.reasons.includes('restriction_prohibits')) {
    // No permitted day exists — no override cycle can be offered.
    subject = `Skip your turf watering this week, ${name}`;
    heading = `No lawn watering this week, ${name}`;
    actionLine = `This week: skip your turf watering. Lawn irrigation isn't permitted in your area right now${restriction?.label ? ` under the ${restriction.label}` : ''}, so your ${grassLabel} rides on rainfall until the rules change. We'll tell you the week that changes.`;
  } else if (plan.action === 'hold') {
    subject = `Skip your turf watering this week, ${name}`;
    heading = `Your lawn is set for the week, ${name}`;
    const why = plan.reasons.includes('prior_week_rain_surplus')
      ? `Last week's rain alone left more in the soil than your ${grassLabel} can use this week`
      : overwatered
      ? `Last week's rain and irrigation left more in the soil than your ${grassLabel} can use this week`
      : cool
        ? `December through March your ${grassLabel} is barely growing — every 10–14 days if needed is plenty`
        : `Your ${grassLabel} doesn't need a full watering this week`;
    // Cadence hold: a published/sent plan proves advice was available, not that the
    // irrigation ran — the copy is conditional on what the customer did,
    // never "you watered last week" (hook P1 on 246b5bfc8).
    actionLine = plan.reasons.includes('cool_season_cadence')
      ? `This week: if you ran last week's watering, skip your turf watering — December through March your ${grassLabel} is barely growing, and every 10–14 days if needed is plenty. If you didn't, run ${fallbackCycle} on ${permittedDayPhrase(plan, restriction)}.`
      : `This week: skip your turf watering. ${why}. If the grass shows ${WILT_CUES}, run ${fallbackCycle} on ${permittedDayPhrase(plan, restriction)}.`;
  } else if (plan.conditionalOnForecast) {
    // Timing-neutral: a 7-day total can't promise the rain comes BEFORE the
    // permitted day, so the subject asks for the check, not the wait.
    subject = `Check the rain before you water this week, ${name}`;
    heading = `Check the rain before you water, ${name}`;
    // The forecast is a 7-day total and we do not know the customer's assigned
    // day, so the copy never asserts the rain comes first — it keys the
    // decision on what has actually fallen by the permitted day.
    // Multi-day: each run is judged on the rain since the PREVIOUS run, so one
    // early soaking cancels one run, not the whole week's water.
    actionLine = plan.events > 1
      ? `About ${fmtInches(plan.forecastRainInches)} of rain is in this week's forecast near your home, so leave the turf irrigation off for now. On ${multiDayPhrase(plan, restriction)}: if ½" or more has fallen since your ${priorWateringDayLabel(restriction)} (skipped or not — since the start of the week, for the first), skip that run; if less than ½" has, run ${fallbackCycle}.`
      : `About ${fmtInches(plan.forecastRainInches)} of rain is in this week's forecast near your home, so leave the turf irrigation off for now. When ${permittedDayPhrase(plan, restriction)} comes around: if ½" or more has fallen so far this week, skip that run; if less than ½" has, run ${fallbackCycle}.`;
  } else {
    subject = minutes ? `This week: ${minutes} per turf zone, ${name}` : `This week's watering plan, ${name}`;
    heading = `Your watering plan for this week, ${name}`;
    const dayClause = plan.events > 1
      ? ` on ${multiDayPhrase(plan, restriction)}`
      : ` on ${permittedDayPhrase(plan, restriction)}`;
    const depth = fmtInches(plan.depthInches);
    actionLine = minutes
      ? `This week: run each turf zone ${minutes}${dayClause}${comparisonClause(plan, runMinutes)}. That's about ${depth} of water per run — the deep-and-infrequent pattern UF/IFAS recommends.`
      : `This week: ${eventsOnlyClause(rateTable)}${dayClause}.`;
    if (cool) {
      actionLine += ` It's the cool season, so after that leave the system off until the grass shows ${WILT_CUES} — every 10–14 days if needed is plenty.`;
    }
  }

  if (plan.reasons.includes('restriction_limited') && restriction) {
    const dayWord = restriction.maxDaysPerWeek === 1 ? 'one watering day' : `${restriction.maxDaysPerWeek} watering days`;
    notes.push(`Your area is limited to ${dayWord} a week right now, so this plan stays inside that even though your ${grassLabel} could use a little more — one deeper soak does more good than two light ones.`);
  }
  if (scheduleUnconfirmed && plan.action !== 'hold') {
    // The home moved after the sprinkler settings were saved — the plan
    // deliberately left them out (events-only), and says so.
    notes.push('Your address changed after your sprinkler settings were saved, so this plan leaves them out. Re-enter each of your zone minutes, watering days and head type (and weekly inches, if you use them) under Irrigation in your portal and next week\'s plan comes in minutes for your system.');
  } else if (plan.action !== 'hold' && plan.minutesPerEvent == null) {
    notes.push(minutesMissingNote(headTypes));
  } else if (plan.action !== 'hold' && plan.rateSource === 'system_type_default' && !omitRateNote) {
    // The owner table is not UF's: with the gate on the note says "typical rates" and stops there.
    notes.push(`Minutes assume typical ${HEAD_LABELS[plan.headType] || 'sprinkler'} rates${rateTable === 'owner' ? '' : ' from University of Florida turf guidance'}. If you know your system's actual weekly output, enter Weekly Inches in your portal and we'll tighten this to your numbers.`);
  }
  if (plan.rainSensor && !omitSensorNote) {
    notes.push('Your rain sensor will skip a run on its own if we get a soaking.');
  }
  // One soaking skips one run — on EVERY unconditional run plan, whatever
  // the forecast said (an under-predicted storm is still ½" in the ground).
  if (plan.action === 'run' && !plan.conditionalOnForecast) {
    const lead = plan.reasons.includes('forecast_unavailable')
      ? 'We couldn\'t get a rain forecast for your area this week, so this plan assumes a dry week — '
      : 'And if the forecast is wrong: ';
    notes.push(lead + (plan.events > 1
      ? `before each run, if ½" or more has fallen since your ${priorWateringDayLabel(restriction)} (skipped or not — since the start of the week, for the first), skip that run.`
      : 'if we get ½" or more of rain before your run, skip it.'));
  }
  // "Water you saved": the block frozen in this decision's snapshot, never recomputed
  // here. Last, after the rain rule, so the number sits beside the skip it describes.
  const saved = waterSavedSentence(waterSaved, plan);
  if (saved) notes.push(saved);

  return {
    plan_subject: subject,
    plan_heading: heading,
    week_plan: actionLine,
    plan_note: notes.join(' '),
    restriction_note: restrictionNote(restriction),
  };
}

/**
 * One callout for the lawn report's Water This Week card. Null when there is
 * no plan (the card keeps its current advice copy).
 */
function reportCardMeta(plan, restriction) {
  const meta = { action: plan.action, conditionalOnForecast: plan.conditionalOnForecast === true };
  if (restriction?.unrestricted) meta.unrestricted = true;
  return meta;
}

function renderWeekPlanReport(plan, { runMinutes = null, restriction = null, rateTable = undefined } = {}) {
  if (!plan || plan.action === 'unavailable') return null;
  // Every card carries the plan's ACTION so downstream prose (the report's
  // root cause) can agree with what the card below actually says — a
  // "deficit" narrative must not promise runs beside a hold card (gh-r37).
  const card = (o) => ({ ...o, ...reportCardMeta(plan, restriction) });
  const minutes = minutesPhrase(plan);
  if (plan.action === 'hold' && plan.reasons.includes('restriction_prohibits')) {
    return card({
      title: 'This week: no lawn watering',
      detail: 'Lawn irrigation isn\'t permitted in your area right now, so your lawn rides on rainfall until the rules change.',
    });
  }
  if (plan.action === 'hold') {
    // Same override cycle the email names — one default-dose event, sized
    // from the stored fallback (never the customer's own longer cycle).
    const fallback = plan.fallbackMinutesPerEvent != null
      ? `one cycle of ${plan.rateSource === 'measured' ? '' : 'about '}${plan.fallbackMinutesPerEvent} minutes per turf zone`
      : fullCycleClause(rateTable);
    if (plan.reasons.includes('cool_season_cadence')) {
      return card({
        title: 'This week: skip if you watered last week',
        detail: `In the cool season every 10–14 days is plenty. If you ran last week's watering, skip this week; if you didn't, run ${fallback} on ${permittedDayPhrase(plan, restriction)}.`,
      });
    }
    return card({
      title: 'This week: skip your turf watering',
      detail: `Your lawn has what it needs for the week. If the grass shows ${WILT_CUES}, run ${fallback} on ${permittedDayPhrase(plan, restriction)}.`,
    });
  }
  if (plan.conditionalOnForecast) {
    // Same cycle the email names: minutes when a rate exists, otherwise the
    // turf-zone / depth fallback — never a bare "one cycle" a customer could
    // read as the whole controller program.
    const cycle = minutes
      ? `one cycle of ${minutes} per turf zone`
      : fullCycleClause(rateTable);
    return card({
      title: 'This week: check the rain before you water',
      detail: plan.events > 1
        ? `About ${fmtInches(plan.forecastRainInches)} of rain is in this week's forecast. Leave the turf irrigation off for now; on ${multiDayPhrase(plan, restriction)}, run ${cycle} only if less than ½" has fallen since your ${priorWateringDayLabel(restriction)} (skipped or not — since the start of the week, for the first).`
        : `About ${fmtInches(plan.forecastRainInches)} of rain is in this week's forecast. Leave the turf irrigation off for now; on ${permittedDayPhrase(plan, restriction)}, run ${cycle} only if less than ½" has fallen so far this week.`,
    });
  }
  // One soaking skips one run — on every unconditional run plan (the email
  // carries the same safeguard); the no-forecast case just says why.
  const rainLead = plan.reasons.includes('forecast_unavailable') ? ' No rain forecast was available for this plan — ' : ' If the forecast is wrong: ';
  const noForecastNote = rainLead + (plan.events > 1
    ? `before each run, if ½" or more has fallen since your ${priorWateringDayLabel(restriction)} (skipped or not — since the start of the week, for the first), skip that run.`
    : 'if ½" or more of rain falls before your run, skip it.');
  return card({
    title: minutes ? `This week: ${minutes} per turf zone` : 'This week: one full cycle per turf zone',
    detail: `${plan.events > 1 ? `On ${multiDayPhrase(plan, restriction)}` : `On ${permittedDayPhrase(plan, restriction)}`}, about ${fmtInches(plan.depthInches)} of water per run${comparisonClause(plan, runMinutes)}.${noForecastNote}`,
  });
}

/**
 * The report card's plan once a REQUIRED treatment watering-in has been
 * credited as one of the week's runs: the customer must never see the
 * unreduced plan under the credit note (a one-run plan + the watering-in =
 * two waterings, over both the agronomic plan and a one-day legal limit —
 * codex gh-r24). Null for hold / unavailable plans (nothing to reduce).
 */
function otherDaysPhrase(remaining, restriction) {
  if (restriction?.unrestricted) {
    return remaining === 1 ? 'another watering day this week' : 'your other watering days this week';
  }
  return remaining === 1 ? 'one of your other permitted watering days' : 'your other permitted watering days';
}

function renderWeekPlanAfterTreatment(plan, { restriction = null } = {}) {
  if (!plan || plan.action !== 'run') return null;
  const events = Number(plan.events || 0);
  const remaining = Math.max(0, events - 1);
  if (remaining === 0) {
    return {
      title: 'This week: covered by today\'s treatment watering-in',
      detail: 'Water in today\'s application as the after-visit note says — that is this week\'s run. No further turf runs this week.',
    };
  }
  const minutes = minutesPhrase(plan);
  const cycles = remaining === 1
    ? (minutes ? `one more cycle of ${minutes} per turf zone` : 'one more full cycle on each turf zone')
    : (minutes ? `${remaining} more cycles of ${minutes} per turf zone` : `${remaining} more full cycles on each turf zone`);
  const days = otherDaysPhrase(remaining, restriction);
  // The remaining runs keep the plan's own rain rule: a conditional plan's
  // "only if less than ½" has fallen" clause, or the unconditional
  // one-soaking-skips-one-run safeguard (codex gh-r30).
  const rainRule = plan.conditionalOnForecast
    ? ', only if less than ½" has fallen since your previous run'
    : ' — and if ½" or more of rain falls before a run, skip it';
  return {
    title: `This week: ${remaining} more run${remaining === 1 ? '' : 's'} after today\'s watering-in`,
    detail: `Today\'s watering-in counts as one of your ${events} runs. Run ${cycles} on ${withHours(days, restriction)}${rainRule}.`,
  };
}

// The literal token renderWeekPlanNotBefore leaves for the caller to fill
// with the hold's end time (the plan step runs before the visit's products
// are known; the caller owns the clock). It must never reach a customer.
const HOLD_UNTIL_TOKEN = '{holdUntil}';
const NOT_BEFORE_SENTENCE = `Not before ${HOLD_UNTIL_TOKEN}: if your permitted watering day comes first, use your next permitted day after it; if there isn't one this week, skip that run.`;
const NOT_BEFORE_SENTENCE_UNRESTRICTED = `Not before ${HOLD_UNTIL_TOKEN}: wait until after that window to run this week's watering; if that falls after this week ends, skip that run.`;

/**
 * The report card's plan while a product watering HOLD is in force: the same
 * plan, with one sentence saying the run may not start before the hold ends.
 * Under a restricted policy it only ever moves a run later inside the
 * customer's own permitted days or drops it. A report-time overlay, like the
 * credit path: the stored Monday snapshot and its decisionHash are never
 * touched. Null for hold / unavailable plans (no run to shift).
 *
 * The detail carries a literal {holdUntil} token — the caller replaces it
 * with the hold's end time.
 */
function renderWeekPlanNotBefore(plan, { restriction = null, runMinutes = null, rateTable = undefined } = {}) {
  if (!plan || plan.action !== 'run') return null;
  const card = renderWeekPlanReport(plan, { runMinutes, restriction, rateTable });
  if (!card) return null;
  const sentence = restriction?.unrestricted ? NOT_BEFORE_SENTENCE_UNRESTRICTED : NOT_BEFORE_SENTENCE;
  return { title: card.title, detail: `${card.detail} ${sentence}` };
}

/**
 * One customer-week decision for app, email and reports. The Monday sweep
 * publishes under the existing property-preferences lock after validating
 * the current home, settings, policy and cutoff. published_at means readable
 * in the app; sent_at means the email provider accepted that exact decision.
 *
 * persistWeekPlan claims a draft using the email library's existing lease.
 * Published/sent inputs are immutable; an email retry can claim only the
 * same published hash. markWeekPlanSent and email_messages reconciliation
 * record email outcomes without changing publication. discardUnsentWeekPlan
 * removes only the claimant's unpublished draft, never a published plan.
 * Missing or ambiguous email records never authorize a replacement decision.
 */
// The hash covers EVERYTHING persisted on the row that shapes copy or
// premise binding — the plan, every decision input (runtime, home, county,
// forecast, targets…) and the restriction — so one email can never
// authenticate a row decided from different inputs or a different home.
function decisionHash(plan, decisionInputs = {}, restriction = null) {
  return crypto.createHash('sha1')
    .update(JSON.stringify({ plan, decisionInputs: decisionInputs || {}, restriction: restriction || null }))
    .digest('hex');
}

// The send claim expires on the SAME clock as the email library's queued-row
// lease (QUEUED_IN_FLIGHT_MS): once the library would reclaim an abandoned
// queued row, a retry must be able to reclaim the snapshot too — otherwise a
// Monday retry in the gap sends nothing and the week is lost.
const CLAIM_LEASE_SECONDS = Math.max(1, Math.round(QUEUED_IN_FLIGHT_MS / 1000));

/**
 * Atomic draft or email-retry claim: insert the row, or
 * replace an unpublished UNSENT row only when nobody holds a live lease on it
 * (or we hold it — the post-send retry). RETURNING tells us whether we own
 * the row: { claimed: true, hash } → this worker sends; { claimed: false }
 * → another worker (or a sent row) owns the customer-week — do not send.
 */
async function persistWeekPlan({ customerId, weekEnding, planAsOf = new Date(), decisionInputs = {}, restriction = null, plan, claimToken = null } = {}) {
  if (!customerId || !weekEnding || !plan) return { claimed: false, hash: null };
  const hash = decisionHash(plan, decisionInputs, restriction);
  const token = claimToken || crypto.randomBytes(16).toString('hex');
  try {
    const row = {
      customer_id: customerId,
      week_ending: weekEnding,
      plan_as_of: planAsOf,
      weather_inputs: JSON.stringify(decisionInputs || {}),
      restriction_policy: JSON.stringify(restriction || null),
      week_plan: JSON.stringify(plan),
      decision_hash: hash,
      sent_at: null,
      claim_token: token,
      claimed_at: db.fn.now(),
      updated_at: db.fn.now(),
    };
    let returned = await db('irrigation_week_plans')
      .insert({ ...row, created_at: db.fn.now() })
      .onConflict(['customer_id', 'week_ending'])
      .merge(row)
      .whereRaw(
        `irrigation_week_plans.sent_at IS NULL AND irrigation_week_plans.published_at IS NULL AND (
           irrigation_week_plans.claim_token = ?
           OR irrigation_week_plans.claimed_at IS NULL
           OR irrigation_week_plans.claimed_at < now() - interval '${CLAIM_LEASE_SECONDS} seconds'
         )`,
        [token],
      )
      .returning(['decision_hash']);
    // A published decision is immutable. A later email worker may reclaim
    // its lease only for that exact decision, without rewriting any inputs.
    if (!returned.length) {
      returned = await db('irrigation_week_plans')
        .where({ customer_id: customerId, week_ending: weekEnding, decision_hash: hash })
        .whereNull('sent_at').whereNotNull('published_at')
        .whereRaw(`(claim_token = ? OR claimed_at IS NULL OR claimed_at < now() - interval '${CLAIM_LEASE_SECONDS} seconds')`, [token])
        .update({ claim_token: token, claimed_at: db.fn.now(), updated_at: db.fn.now() })
        .returning(['decision_hash']);
    }
    const claimed = Array.isArray(returned) && returned.length > 0;
    return { claimed, hash: claimed ? hash : null, claimToken: token };
  } catch (err) {
    logger.warn(`[irrigation-week-plan] snapshot claim failed for ${customerId}/${weekEnding}: ${err.message}`);
    // Distinct from contention: the caller falls back to the pre-plan email
    // rather than silencing the week's communication.
    return { claimed: false, hash: null, claimToken: token, error: true };
  }
}

// Renew the claimant's lease on the SAME transition the email library's
// in-flight lease starts (its onQueued hook): the claim was taken before
// weather fetches, rendering, template resolution and suppression checks, so
// a lease of equal length that started earlier could expire while the email
// is still legitimately in flight — another sweep would replace the snapshot
// and this worker's claim-scoped stamp would then miss (codex #3565 gh-r19).
// Returns true (renewed), false (claim LOST — another worker replaced the
// row; the caller must not send its older decision), or null (unreadable —
// ambiguous, the caller proceeds best-effort).
async function renewWeekPlanClaim({ customerId, weekEnding, claimToken, conn = db } = {}) {
  if (!customerId || !weekEnding || !claimToken) return false;
  try {
    const n = await conn('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: weekEnding, claim_token: claimToken })
      .whereNull('sent_at')
      .update({ claimed_at: conn.fn.now(), updated_at: conn.fn.now() });
    return n > 0;
  } catch (err) {
    logger.warn(`[irrigation-week-plan] claim renew failed for ${customerId}/${weekEnding}: ${err.message}`);
    return null;
  }
}

// The queue-transition renewal with an unreadable result retried: a
// transient DB error must not read as "another worker owns the claim" —
// the cron runs once a week, so that misread silently costs the customer
// the week's email (hook P1 on 45beb0731). Backoff is short: the library's
// in-flight lease is already running. Returns the last renewal result —
// true / false are decisive on the first answer; null only after every
// attempt failed to read.
const RENEW_RETRY_DELAYS_MS = [250, 750];
async function renewWeekPlanClaimWithRetry(args, { delaysMs = RENEW_RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let result = await renewWeekPlanClaim(args);
  for (let i = 0; result === null && i < delaysMs.length; i += 1) {
    await sleep(delaysMs[i]);
    result = await renewWeekPlanClaim(args);
  }
  return result;
}

// The PRIOR week's delivered plan — what the customer was told to do last
// week: `events` drives the cool-season cadence, and `prescribedInches`
// replaces the customer's programmed schedule as last week's applied
// irrigation from the second plan week on (events × depth; 0 for a hold —
// conservative, never a manufactured surplus/carryover from a schedule the
// plan superseded — codex gh-r31). A forecast-CONDITIONAL plan keeps its
// events and depth: its instruction is the rain-skip rule itself ("< ½" so
// far ⇒ run"), and both consumers gate on the OBSERVED rain — ≥ ½" last
// week withholds the cadence hold (buildWeekPlan) and the run credit
// (decideWeekPlan's priorWeekRainOverride); < ½" means the customer was
// told to run (codex gh-r36). Null when there is no delivered prior plan
// (or it cannot be read).
async function loadPriorWeekPlan({ customerId, weekEnding, home = null } = {}) {
  const prior = etDateStringPlusDays(weekEnding, -7);
  if (!customerId || !prior) return null;
  try {
    const row = await db('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: prior })
      .first('week_plan', 'sent_at', 'published_at', 'decision_hash', 'weather_inputs');
    if (!row) return null;
    // The prior plan was decided for the HOME on its snapshot. After a move
    // it is evidence about the former property: its prescribed depth must
    // not replace the new home's schedule and its event count must not
    // drive the cool-season cadence there (codex gh-r39). Same premise rule
    // as planBindsToService; a legacy snapshot without a home binds.
    if (home) {
      const inputs = typeof row.weather_inputs === 'string' ? (() => { try { return JSON.parse(row.weather_inputs); } catch { return null; } })() : row.weather_inputs;
      const priorHome = inputs?.home || null;
      if (priorHome) {
        const fanout = require('./customer-address-fanout');
        const shape = (h) => ({ address_line1: h.addressLine1, address_line2: h.addressLine2, city: h.city, zip: h.zip });
        // Same rule as planBindsToService (gh-r40): a prior plan that names
        // a home is never credited against a blank current address (address
        // removal is an explicit move); only a home-less prior snapshot
        // passes without comparison.
        if (fanout.addressMatchKey(priorHome.addressLine1)) {
          if (!fanout.addressMatchKey(home.addressLine1)) return null;
          if (fanout.homesDiffer(shape(priorHome), shape(home))) return null;
        }
      }
    }
    // Delivered = stamped, OR the durable customer-week delivery record says
    // the provider accepted it and names this decision — the same
    // reconciliation the sweep and the merge use (codex gh-r20/r23).
    if (!row.sent_at && !row.published_at) {
      const delivery = await weekPlanDeliveryState({ triggerEventId: `irrigation.weekly:${customerId}:${prior}` });
      if (delivery.state !== 'sent' || !delivery.decisionHash || delivery.decisionHash !== row.decision_hash) return null;
    }
    const plan = typeof row.week_plan === 'string' ? JSON.parse(row.week_plan) : row.week_plan;
    if (!plan || plan.action === 'unavailable') return null;
    const events = Number(plan.events);
    const depth = Number(plan.depthInches);
    const ran = plan.action === 'run' && Number.isFinite(events) && events > 0;
    return {
      events: Number.isFinite(events) ? events : null,
      prescribedInches: ran && Number.isFinite(depth) ? Math.round(events * depth * 100) / 100 : 0,
    };
  } catch (err) {
    logger.warn(`[irrigation-week-plan] prior-week lookup failed for ${customerId}/${weekEnding}: ${err.message}`);
    return null;
  }
}

async function markWeekPlanSent({ customerId, weekEnding, decisionHash: hash, claimToken = null, sentAt = new Date() } = {}) {
  if (!hash) return false;
  try {
    // Hash AND (when the caller holds one) claim token: the row stamped is
    // the exact decision this worker claimed and emailed.
    const n = await db('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: weekEnding, decision_hash: hash, ...(claimToken ? { claim_token: claimToken } : {}) })
      .whereNull('sent_at')
      .update({ sent_at: sentAt, updated_at: db.fn.now() });
    return n > 0;
  } catch (err) {
    logger.warn(`[irrigation-week-plan] mark-sent failed for ${customerId}/${weekEnding}: ${err.message}`);
    return false;
  }
}

// The decision hash rides the email record as a category ("plan:<sha1>") so
// the durable message row names the exact snapshot it was built from.
const PLAN_CATEGORY_PREFIX = 'plan:';
function planCategory(hash) { return hash ? `${PLAN_CATEGORY_PREFIX}${hash}` : null; }
function hashFromCategories(raw) {
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { list = []; } }
  if (!Array.isArray(list)) return null;
  const hit = list.find((c) => typeof c === 'string' && c.startsWith(PLAN_CATEGORY_PREFIX));
  return hit ? hit.slice(PLAN_CATEGORY_PREFIX.length) : null;
}

/**
 * A prior run's delivery, from the durable email_messages record — looked up
 * at customer/week scope (trigger_event_id): { state, decisionHash } — state 'sent' (provider
 * accepted — sent/delivered/opened/clicked), 'blocked' (suppressed),
 * 'failed' (rejected BEFORE the provider — retryable), 'stale' (queued past
 * the library's in-flight lease — abandoned, retryable), 'pending' (queued
 * in flight / failed AFTER the provider accepted — ambiguous / lookup
 * failed), or null (no attempt); decisionHash = the snapshot the delivered email was built from
 * (null on a record that carries none). The sweep reconciles from THIS,
 * never from a return shape or an exception, and stamps only the row whose
 * hash the record names.
 */
// A 'failed' row is ambiguous when the provider may have accepted the
// message: it carries a provider id, OR it is recent enough that the
// library's post-send bookkeeping (which writes the provider id in the same
// update that can throw) may have failed after acceptance and the delivery
// webhook has not yet repaired it. Past that window with no id it is a
// definite pre-provider rejection, retryable through the library's own path.
const FAILED_AMBIGUITY_MS = 30 * 60 * 1000;
function failedIsAmbiguous(row, now = Date.now()) {
  if (row.provider_message_id) return true;
  const at = row.updated_at ? new Date(row.updated_at).getTime() : NaN;
  return Number.isFinite(at) && now - at < FAILED_AMBIGUITY_MS;
}

/**
 * Does a sent snapshot bind to the premise a report is for? The plan was
 * decided for the HOME recorded on the snapshot; a service at any other
 * premise — rental, mid-week move, another unit in the building — must not
 * carry it. Used by the report build AND its cache signature, so an address
 * change re-keys cached PDFs.
 */
function planBindsToService(snapshot, service) {
  const home = snapshot?.decisionInputs?.home || null;
  if (!home) return true;
  // ONE home-identity rule, shared with the move guard and the merge:
  // homesDiffer — street + unit + place, with ZIP authoritative over the
  // postal city when both sides carry one (Bradenton / Lakewood Ranch alias
  // 34211: a city-name correction at the same street + ZIP is the same home
  // and keeps its plan — codex gh-r37). A service with no street of its own
  // binds, as before (nothing to contradict the stamp).
  const fanout = require('./customer-address-fanout');
  const svc = { address_line1: service?.address_line1, address_line2: service?.address_line2, city: service?.city, zip: service?.zip };
  // Only a snapshot with NO usable home street binds without comparison
  // (legacy rows). A snapshot that names a home fails CLOSED against a
  // blank current premise — clearing the primary address is an explicit
  // move (the fan-out stamps it), and the removed home's plan must not
  // keep rendering on an addressless service (codex gh-r40).
  if (!fanout.addressMatchKey(home.addressLine1)) return true;
  if (!fanout.addressMatchKey(svc.address_line1)) return false;
  return !fanout.homesDiffer(svc, { address_line1: home.addressLine1, address_line2: home.addressLine2, city: home.city, zip: home.zip });
}

async function weekPlanDeliveryState({ triggerEventId, idempotencyKey } = {}) {
  // Customer/week scope (trigger_event_id) — recipient-independent, so a
  // delivery made before an email change is still found; the recipient key
  // is only a fallback for records without a trigger id.
  const where = triggerEventId ? { trigger_event_id: triggerEventId } : (idempotencyKey ? { idempotency_key: idempotencyKey } : null);
  if (!where) return { state: null, decisionHash: null };
  try {
    const rows = await db('email_messages').where(where).select('status', 'categories', 'provider_message_id', 'queued_at', 'updated_at', 'error_message');
    if (!rows || !rows.length) return { state: null, decisionHash: null };
    // 'failed' splits on whether the provider ever accepted the message: a
    // failed row WITH a provider_message_id is a post-provider bookkeeping
    // failure (ambiguous → pending: never reclaimed, resent or deleted until
    // a webhook repairs it); a failed row WITHOUT one is a definite
    // pre-provider rejection → 'failed', which the library's own
    // shouldRetryExistingMessage path is allowed to retry.
    // A 'queued' row is in flight only inside the library's own two-minute
    // lease (queuedRowInFlight); past it the row is abandoned (a worker died
    // before recording a terminal status) and the library reclaims it on the
    // next send — so it classifies 'stale' (claimable), never a week-long
    // 'pending' that would lose the customer's Monday-only email.
    const classify = (row) => {
      const status = String(row.status || '').toLowerCase();
      if (['sent', 'delivered', 'opened', 'clicked'].includes(status)) return 'sent';
      if (status === 'blocked') return 'blocked';
      // An attempt its own caller aborted at the queue transition never
      // reached the provider — retryable now, not a 30-minute ambiguity
      // (the reclaiming owner must proceed, or a weekly cron loses the email).
      if (status === 'failed') return (row.error_message === ABORTED_BEFORE_DISPATCH || !failedIsAmbiguous(row)) ? 'failed' : 'pending';
      if (status === 'queued') return queuedRowInFlight(row) ? 'pending' : 'stale';
      return 'pending';
    };
    // A delivered record wins over any other attempt for the week.
    const sent = rows.find((r) => classify(r) === 'sent');
    if (sent) return { state: 'sent', decisionHash: hashFromCategories(sent.categories) };
    const pending = rows.find((r) => classify(r) === 'pending');
    if (pending) return { state: 'pending', decisionHash: hashFromCategories(pending.categories) };
    const last = rows[rows.length - 1];
    return { state: classify(last), decisionHash: hashFromCategories(last.categories) };
  } catch (err) {
    logger.warn(`[irrigation-week-plan] delivery state lookup failed for ${triggerEventId || idempotencyKey}: ${err.message}`);
    return { state: 'pending', decisionHash: null }; // unknown → treat as in flight: never replace, never delete
  }
}

/** A SENT snapshot already exists for this customer-week (the weekly email went out). */
/**
 * true = a SENT snapshot exists for the customer-week; false = none; null =
 * UNKNOWN (lookup failed / table unavailable) — the caller falls back to the
 * pre-plan email rather than treating an unreadable table as a sent row.
 */
async function hasSentWeekPlan({ customerId, weekEnding, includePublished = false } = {}) {
  try {
    const row = await db('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: weekEnding })
      .where((q) => {
        q.whereNotNull('sent_at');
        if (includePublished) q.orWhereNotNull('published_at');
      })
      .first('id');
    return !!row;
  } catch (err) {
    logger.warn(`[irrigation-week-plan] sent-check failed for ${customerId}/${weekEnding}: ${err.message}`);
    return null;
  }
}

async function discardUnsentWeekPlan({ customerId, weekEnding, claimToken = null } = {}) {
  // Only the claimant may discard, and only its own row: a worker whose
  // lease expired must never delete the row a newer worker reclaimed.
  if (!claimToken) return;
  try {
    await db('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: weekEnding, claim_token: claimToken })
      .whereNull('sent_at').whereNull('published_at')
      .del();
  } catch (err) {
    logger.warn(`[irrigation-week-plan] discard failed for ${customerId}/${weekEnding}: ${err.message}`);
  }
}

/**
 * Whether a visit on `serviceDate` falls inside the snapshot's PLAN week —
 * the days the Monday decision covers: after `weekEnding` (the completed
 * week's Sunday) through the decision's `planWeekEnd` (else +7). Report
 * links are long-lived: a historical visit's watering-in must never be
 * credited against the CURRENT week's run count (codex gh-r14).
 */
function visitInPlanWeek(snapshot, serviceDate) {
  const weekEnding = etDateStringPlusDays(snapshot?.weekEnding, 0);
  const visit = etDateStringPlusDays(serviceDate, 0);
  if (!weekEnding || !visit) return false;
  const planWeekEnd = etDateStringPlusDays(snapshot?.decisionInputs?.planWeekEnd, 0) || etDateStringPlusDays(weekEnding, 7);
  return visit > weekEnding && visit <= planWeekEnd;
}

function etDateStringPlusDays(ymd, days) {
  const iso = ymd instanceof Date ? ymd.toISOString().slice(0, 10) : String(ymd || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Every field that shapes the instruction must match — days, dates, hours,
// label, county: an operator changing hoursNote alone must retire Monday's
// snapshot from the report just like a day-cap change would.
// allowedHours is deliberately NOT in the identity: the watering-time line it feeds is advice inside the allowed
// hours, not part of the plan, so an hours-only change must not retire this week's plan (adding it would retire
// every current-week snapshot as "policy_changed" the moment the field was first set). The app card re-renders the
// note under the rule in force, so it shows an hours change at once; a sent email keeps the note it was sent with.
const POLICY_IDENTITY_FIELDS = ['maxDaysPerWeek', 'effectiveFrom', 'expiresOn', 'label', 'hoursNote', 'county'];
function policyIdentity(p) {
  if (p?.unrestricted === true) return '["unrestricted"]';
  return JSON.stringify(POLICY_IDENTITY_FIELDS.map((k) => (k === 'maxDaysPerWeek' ? Number(p?.[k]) : String(p?.[k] ?? ''))));
}
function samePolicy(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return policyIdentity(a) === policyIdentity(b);
}

/**
 * The published or SENT snapshot for the CURRENT week (the sweep's week_ending key), and
 * only if the restriction policy it was decided under is still the one in force
 * — a policy that expired or tightened mid-week makes Monday's plan wrong,
 * so the report shows nothing rather than a stale legal instruction.
 * Null when there is no such snapshot.
 */
// A render pinned to a plan the cache key saw, that can no longer be shown as
// that plan (row gone, policy changed, a different send stamped) — refusal,
// never a quiet plan-less render under a plan-present signature: the browser
// would otherwise produce a plan-less PDF a queued delivery mails while the
// Monday email carried the plan (codex #3565 gh-r16). Mirrors
// PinnedAssessmentUnavailable; reports-public maps the code to 409.
class PinnedWeekPlanUnavailable extends Error {
  constructor(reason) {
    super(`pinned week plan is no longer available for this render (${reason})`);
    this.code = 'pinned_week_plan_unavailable';
    this.reason = reason;
  }
}

// `onFailure` (optional): called when the lookup THREW (as opposed to finding no
// plan), for a non-strict caller that would otherwise read a failure as absence.
async function loadCurrentWeekPlan(customerId, { now = new Date(), pinnedAvailableAt, strict = false, onFailure } = {}) {
  if (!customerId) return null;
  // A render pinned to the cache-signature lookup's answer: the snapshot
  // counts only if it is the SAME one that lookup saw (its first availability timestamp), so a
  // Monday stamp landing between the two reads can't cache a plan under a
  // "plan=none" key (or vice versa).
  const pinned = pinnedAvailableAt !== undefined;
  if (pinned && pinnedAvailableAt === null) return null;
  // Strict + pinned to an available plan: any way the pinned plan fails to resolve
  // is a refusal, not an absence.
  const strictPin = strict && typeof pinnedAvailableAt === 'string';
  const absent = (reason) => {
    if (strictPin) throw new PinnedWeekPlanUnavailable(reason);
    return null;
  };
  try {
    const weekEnding = lastCompletedWeekEndingET(now);
    let row = await db('irrigation_week_plans')
      .where({ customer_id: customerId, week_ending: weekEnding })
      .first();
    if (!row) return absent('missing');
    if (!row.sent_at) {
      // The provider may have accepted the email while the post-send stamp
      // failed: reconcile the exact decision even if already published, so
      // sentAt reflects the durable delivery. Publication keeps an undelivered
      // plan readable without manufacturing an email stamp (codex gh-r26).
      const delivery = await weekPlanDeliveryState({ triggerEventId: `irrigation.weekly:${customerId}:${weekEnding}` });
      if (delivery.state === 'sent' && delivery.decisionHash && delivery.decisionHash === row.decision_hash) {
        await markWeekPlanSent({ customerId, weekEnding, decisionHash: row.decision_hash });
        row = await db('irrigation_week_plans')
          .where({ customer_id: customerId, week_ending: weekEnding })
          .first();
      }
      if (!row || (!row.sent_at && !row.published_at)) return absent('unstamped');
    }
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    const restriction = parse(row.restriction_policy) || null;
    const decisionInputs = parse(row.weather_inputs) || {};
    // The policy must still be in force for the county AND still cover the
    // snapshot's whole plan week.
    const horizonEnd = decisionInputs.planWeekEnd || etDateStringPlusDays(row.week_ending, 7);
    if (!samePolicy(restriction, currentRestrictionPolicy(now, { county: decisionInputs.county || restriction?.county || null, horizonEnd }))) return absent('policy_changed');
    if (pinned && new Date(row.published_at || row.sent_at).toISOString() !== pinnedAvailableAt) return absent('availability_mismatch');
    return {
      weekEnding: row.week_ending,
      planAsOf: row.plan_as_of,
      sentAt: row.sent_at,
      availableAt: row.published_at || row.sent_at,
      publishedAt: row.published_at,
      // The inputs the decision was made from — the report's "N minutes more
      // than you run now" compares against THESE, not today's prefs.
      decisionInputs,
      restriction,
      plan: parse(row.week_plan),
    };
  } catch (err) {
    if (err instanceof PinnedWeekPlanUnavailable) throw err;
    logger.warn(`[irrigation-week-plan] snapshot load failed for ${customerId}: ${err.message}`);
    if (typeof onFailure === 'function') onFailure(err);
    // A PINNED render must not quietly render plan-less under a plan-present
    // cache key — refuse the render (the caller retries) instead.
    if (strict) throw err;
    return null;
  }
}

module.exports = {
  samePolicy,
  decideWeekPlan,
  renderWeekPlanEmail,
  renderWeekPlanReport: (plan, options) => treatmentCard(plan, renderWeekPlanReport(plan, options)),
  renderWeekPlanAfterTreatment,
  renderWeekPlanNotBefore,
  HOLD_UNTIL_TOKEN,
  visitInPlanWeek,
  renewWeekPlanClaim,
  renewWeekPlanClaimWithRetry,
  loadPriorWeekPlan,
  PinnedWeekPlanUnavailable,
  persistWeekPlan,
  markWeekPlanSent,
  hasSentWeekPlan,
  discardUnsentWeekPlan,
  weekPlanDeliveryState,
  planBindsToService,
  planCategory,
  loadCurrentWeekPlan,
  _private: { fmtInches, restrictionNote, comparisonClause, samePolicy, decisionHash, hashFromCategories, permittedDayPhrase, multiDayPhrase, withHours, failedIsAmbiguous, CLAIM_LEASE_SECONDS },
};
