'use strict';

/**
 * The lawn visit's watering steps, as the emails say and count them (GATE_LAWN_WATERING_IN_EMAILS, owner 2026-12-29).
 *
 * The watering text after a lawn visit asks for water ("put down 1/4 inch by Tue"). Before this, the report email never
 * repeated it and the Monday watering email never counted it: a recent visit replaced the week's plan with "follow the
 * note from your visit", and an older one got a full plan on top of the treatment's own water.
 *
 * Every step comes from the instruction frozen with the visit (lawn-watering-instruction.js), the one the text and the
 * report use, so the surfaces cannot disagree. The Monday email uses only a visit whose text was SENT.
 *
 *   past   steps due in the week just ended: assumed done, like last week's plan, and counted as water the lawn got
 *   open   steps still due: shown first, then taken out of this week's plan
 *
 * A step that says "rain and regular watering count" is never added on top of them: only what they left short counts.
 * A one-off run stands in for one of the plan's runs, as the lawn report already says (renderWeekPlanAfterTreatment).
 *
 * Rain that already watered the treatment in ends its water steps, by the report's own reading (lawnWaterInRainStamp).
 *
 * Pure apart from the gate reads and the two async rain reads. The result is frozen in decisionInputs.treatmentWatering, so a replay
 * of a published plan never re-reads the visits.
 */

const { buildWeekPlan, WEEK_PLAN_CONSTANTS } = require('@waves/irrigation-runtime');
const { formatInches, _private: { formatWhen } } = require('./service-report/lawn-watering-instruction');
const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { stampedDivergesSql } = require('./stamped-address');
const db = require('../models/db');
const { lawnWateringInEmailsLive } = require('../config/feature-gates');

const DAY_MS = 86400000;
const RECENT_DAYS = 3; // RECENT_WATER_IN_VISIT_SQL's window
// "Until dry" has no clock end (the instruction never expires it), so it is said for as long as that guard would hold.
const DRY_MS = RECENT_DAYS * DAY_MS;
const COUNTS = 'Rain and regular watering count.';
const COVERED = 'That covers this week, so no other watering is needed.';
// The lawn could use more, but the treatment takes the only run the week allows (the lawn report's rule).
const USES_THE_RUN = 'That counts as your one watering this week.';
const WATER_STATES = ['water_in', 'hold_then_water_in'];
const HOLD_STATES = ['hold', 'hold_then_water_in'];
const KNOWN_STATES = ['none', ...HOLD_STATES, 'water_in'];

// Every completed lawn visit whose steps can still matter: a 14-day window plus the week just ended.
const LAWN_WATERING_VISITS_SQL = `(
  SELECT COALESCE(json_agg(v ORDER BY v.completed_at DESC), '[]'::json) FROM (
    SELECT ss.completed_at,
           (NOT ${stampedDivergesSql('ss', 'c')}) AS same_home,
           (SELECT jsonb_build_object(
                     'recordId', sr.id,
                     'lawnWateringSmsStatus', sr.structured_notes::jsonb -> 'lawnWateringSmsStatus',
                     'lawnWateringFreeze', sr.structured_notes::jsonb -> 'lawnWateringFreeze',
                     'reportRelevance', sr.structured_notes::jsonb -> 'reportRelevance')
              FROM service_records sr
             WHERE sr.scheduled_service_id = ss.id
             ORDER BY sr.created_at DESC LIMIT 1) AS notes
      FROM scheduled_services ss
     WHERE ss.customer_id = c.id
       AND ss.status = 'completed'
       AND ss.completed_at >= NOW() - INTERVAL '21 days'
       AND (ss.service_type ILIKE '%lawn%' OR ss.service_type ILIKE '%turf%' OR ss.service_type ILIKE '%fert%' OR ss.service_type ILIKE '%pre-emergent%')
  ) v
) as lawn_watering_visits`;

const round2 = (n) => Math.round(n * 100) / 100;
const positive = (value) => (Number(value) > 0 ? Number(value) : null);
const time = (value) => (value ? Date.parse(value) : NaN);
const whenLabel = (ms) => formatWhen(new Date(ms), new Date(ms - 10 * DAY_MS)); // ten days out: always the full date
const dayLabel = (ms) => whenLabel(ms).split(' at ')[0];

// ---------------------------------------------------------------------------
// One frozen instruction -> the steps
// ---------------------------------------------------------------------------

function waterParts(instruction) {
  if (!WATER_STATES.includes(instruction?.state)) return [];
  const { later } = instruction;
  return [
    { inches: positive(instruction.waterInInches), by: time(instruction.waterInBy), soak: instruction.longWindow === true },
    ...(later ? [{ inches: positive(later.waterInInches), by: time(later.waterInBy), soak: true }] : []),
  ].filter((part) => part.inches && Number.isFinite(part.by));
}

// { sentence, until } while the hold is on; null once it is over. A timed hold that also waits for drying keeps that half.
function openHold(instruction, nowMs) {
  if (!HOLD_STATES.includes(instruction?.state)) return null;
  const until = time(instruction.holdUntil);
  const waitsForDry = !Number.isFinite(until) || (instruction.holdUntilPlanLabel || instruction.holdUntilLabel) !== instruction.holdUntilLabel;
  if (until > nowMs) return { sentence: `hold off until ${whenLabel(until)}${waitsForDry ? ' and the treatment is dry' : ''}.`, until };
  const dryUntil = time(instruction.completedAt) + DRY_MS;
  return waitsForDry && dryUntil > nowMs ? { sentence: 'let the treatment dry before you water.', until: dryUntil } : null;
}

function minutesNote(minutes) {
  const { measured, spray, rotor, unknown } = minutes || {};
  if (positive(measured)) return ` (about ${measured} min per zone)`;
  if (positive(spray) && positive(rotor)) return ` (about ${spray} min on spray zones, ${rotor} on rotor zones)`;
  if (positive(spray) || positive(rotor)) return ` (about ${spray || rotor} min per zone)`;
  return unknown === true ? ' (one full cycle on each zone)' : '';
}

function waterSentence(part, instruction, isTotal) {
  const by = whenLabel(part.by);
  if (part.soak) return `get about ${formatInches(part.inches)} of water${isTotal ? ' in all' : ''} by ${by}. ${COUNTS}`;
  const minutes = instruction.amountOnly === true ? '' : minutesNote(instruction.minutes);
  return `put down about ${formatInches(part.inches)} of water by ${by}${minutes}, even on an off day.`;
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The steps still to do at `now`, or null when nothing is left (or the visit asked for no change).
 * `until` is when the first of them passes: `steps` is stale from then on.
 * @returns {{ steps: string, inches: number|null, soak: boolean, until: string }|null}
 */
function openSteps(instruction, now) {
  const nowMs = now.getTime();
  const hold = openHold(instruction, nowMs);
  const parts = waterParts(instruction).filter((part) => part.by > nowMs);
  if (!hold && !parts.length) return null;
  const water = parts.map((part, i) => waterSentence(part, instruction, i > 0));
  const steps = [
    ...(hold ? [hold.sentence] : []),
    ...water.map((sentence, i) => (hold && i === 0 ? `Then ${sentence}` : sentence)),
  ].map((sentence, i) => (i === 0 ? sentence : capital(sentence))).join(' ');
  const first = parts[0] || null;
  return {
    steps,
    inches: first ? first.inches : null,
    soak: first ? first.soak : false,
    until: new Date(Math.min(...(hold ? [hold.until] : []), ...parts.map((part) => part.by))).toISOString(),
  };
}

// Whether measured rain has watered this visit's treatment in, as its report and PDF say it (false when that gate is off
// or the rain cannot be read).
async function rainWateredIn(recordId) {
  const { lawnWaterInRainStamp } = require('./service-report/report-data');
  return (await lawnWaterInRainStamp({ id: recordId }, db)) === ':wir=c';
}

// Rain does not end a hold on the sprinklers, only the water step.
const withoutWaterStep = (instruction) => ({ ...instruction, state: HOLD_STATES.includes(instruction.state) ? 'hold' : 'none' });

// The service report email's callout; '' (no box) when the gate is off or no step is left.
async function reportEmailWatering(recordId, instruction, now = new Date()) {
  if (!lawnWateringInEmailsLive() || !instruction) return '';
  const rained = WATER_STATES.includes(instruction.state) && await rainWateredIn(recordId);
  const open = openSteps(rained ? withoutWaterStep(instruction) : instruction, now);
  return open ? `Watering: ${open.steps}` : '';
}

// ---------------------------------------------------------------------------
// The customer's recent visits -> what Monday's decision uses
// ---------------------------------------------------------------------------

// The steps the customer was texted, or null when this visit cannot be read as told (no text, no steps, another home, or
// a home they have since left).
function toldInstruction(visit, movedAt) {
  const notes = visit.notes || {};
  if (visit.same_home !== true || notes.lawnWateringSmsStatus !== 'sent') return null;
  if (movedAt && time(visit.completed_at) < new Date(movedAt).getTime()) return null;
  const { frozenVisitInstruction } = require('./service-report/lawn-watering-sms');
  const instruction = frozenVisitInstruction(notes);
  if (!KNOWN_STATES.includes(instruction?.state)) return null;
  return visit.rain_watered_in ? withoutWaterStep(instruction) : instruction;
}

// The customer with each visit's rain answer, for a new weekly decision. A published one (`frozen`) replays its own block.
async function withRainAnswers(customer, frozen) {
  const visits = customer.lawn_watering_visits;
  if (frozen || !lawnWateringInEmailsLive() || !Array.isArray(visits)) return customer;
  const answered = await Promise.all(visits.map(async (visit) => {
    const asksForWater = WATER_STATES.includes(toldInstruction(visit, customer.irrigation_home_changed_at)?.state);
    return asksForWater ? { ...visit, rain_watered_in: await rainWateredIn(visit.notes.recordId) } : visit;
  }));
  return { ...customer, lawn_watering_visits: answered };
}

function pastWater(told, { weekStartMs, weekEndMs, priorWeek }) {
  const due = told.flatMap(({ instruction, at }) => waterParts(instruction).map((part) => ({ ...part, at })))
    .filter((part) => part.by >= weekStartMs && part.by < weekEndMs);
  if (!due.length) return null;
  const runs = due.filter((part) => !part.soak);
  return {
    runInches: round2(runs.reduce((sum, part) => sum + part.inches, 0)),
    soakInches: Math.max(0, ...due.filter((part) => part.soak).map((part) => part.inches)),
    // A run asked for during last week's plan stood in for one of its runs, unless that plan had already taken it out.
    replacesRun: runs.some((part) => part.at >= weekStartMs && etDateString(new Date(part.at)) !== priorWeek?.countedVisitDate),
    visitLabel: dayLabel(due[0].at),
  };
}

// treatmentInputs' `frozen` for a published plan's inputs; undefined = nothing published, a new decision.
const publishedTreatment = (inputs) => (inputs ? inputs.treatmentWatering ?? null : undefined);

const UNKNOWN = Object.freeze({ recentWaterInVisit: true });

/**
 * Inputs for one weekly decision. `frozen` undefined = a new decision (reads the gate and the visits); otherwise the
 * published plan's own block (null = decided without one).
 * `recentWaterInVisit: false` lifts the "follow your visit's note" guard: the steps are known.
 */
function treatmentInputs(customer, { weekEnding, now, frozen, priorWeek }) {
  const visits = Array.isArray(customer?.lawn_watering_visits) ? customer.lawn_watering_visits : [];
  if (frozen !== undefined) {
    if (!frozen) return {};
    // A visit after the plan was published brings the guard back.
    const newer = visits.some((visit) => time(visit.completed_at) > time(frozen.visitsThrough));
    return { treatmentWatering: frozen, ...(newer ? {} : { recentWaterInVisit: false }) };
  }
  if (!lawnWateringInEmailsLive() || !visits.length) return {};
  const nowMs = now.getTime();
  const read = visits.map((visit) => ({ at: time(visit.completed_at), instruction: toldInstruction(visit, customer.irrigation_home_changed_at) }));
  const told = read.filter((visit) => visit.instruction);
  if (!told.length) return {};
  if (read.some((visit) => !visit.instruction && visit.at >= nowMs - RECENT_DAYS * DAY_MS)) return UNKNOWN;
  const midnight = (days) => parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${weekEnding}T12:00`), days))}T00:00`).getTime();
  const [weekStartMs, weekEndMs] = [midnight(-6), midnight(1)];
  // A one-off run due since the week ended is this week's water, already done: neither last week's nor still to do.
  const doneThisWeek = (part) => !part.soak && part.by >= weekEndMs && part.by <= nowMs;
  if (told.some((visit) => waterParts(visit.instruction).some(doneThisWeek))) return UNKNOWN;
  const open = told.map((visit) => ({ ...openSteps(visit.instruction, now), visitLabel: dayLabel(visit.at), visitDate: etDateString(new Date(visit.at)) })).filter((step) => step.steps);
  // Two visits asking for different things at once: no sum of ours is safe.
  if (open.length > 1) return UNKNOWN;
  return {
    recentWaterInVisit: false,
    treatmentWatering: {
      visitsThrough: new Date(Math.max(...told.map((visit) => visit.at))).toISOString(),
      past: pastWater(told, { weekStartMs, weekEndMs, priorWeek }),
      open: open[0] || null,
    },
  };
}

// ---------------------------------------------------------------------------
// The math
// ---------------------------------------------------------------------------

/**
 * What last week's steps add to the water already counted for that week (rain + schedule, or rain + last week's plan).
 * Never negative. `runDepth` is one run of last week's plan (0 without one).
 */
function treatmentCredit(treatment, { counted, runDepth = 0 }) {
  const past = treatment?.past;
  if (!past || counted == null) return 0;
  const run = Math.max(0, past.runInches - (past.replacesRun ? runDepth : 0));
  return round2(Math.max(run, past.soakInches - counted, 0));
}

// Last week's applied water with the treatment's share: `applied` is `counted` untouched when there is none.
// Only a run still in `counted` can be replaced: ½ inch of rain already took one out (`creditedInches` is what is left).
function countTreatment(treatment, { counted, priorInches, priorEvents, creditedInches }) {
  const runDepth = Math.min(Number(priorInches) / (priorEvents || 1), Number(creditedInches));
  const credit = treatmentCredit(treatment, { counted, runDepth });
  return { credit, applied: credit > 0 ? round2(counted + credit) : counted };
}

// The cool-season cadence ("every 10-14 days") counts a full-depth treatment run as last week's watering.
function priorEventsWithTreatment(priorWeekEvents, treatment) {
  return treatment?.past?.runInches >= WEEK_PLAN_CONSTANTS.EVENT_DEPTH_MIN_INCHES ? Math.max(1, Number(priorWeekEvents) || 0) : priorWeekEvents;
}

/**
 * buildWeekPlan, less the water a visit still asks for. A soak ("rain and regular watering count") leaves the plan alone:
 * the plan's own run is part of it. A one-off run takes its inches and one of the week's permitted runs.
 */
function buildPlanWithTreatment(planArgs, treatment) {
  const plan = buildWeekPlan(planArgs);
  const open = treatment?.open;
  if (!open || plan.action === 'unavailable' || plan.reasons.includes('restriction_prohibits')) return plan;
  const tagged = { ...plan, treatment: open };
  if (plan.action !== 'run' || !open.inches || open.soak) return tagged;
  const runsLeft = Math.min(plan.legalMaxEvents, plan.seasonalMaxEvents) - 1;
  const enough = round2(plan.needInches - open.inches) < WEEK_PLAN_CONSTANTS.HOLD_BELOW_INCHES;
  if (runsLeft < 1 || enough) {
    return { ...tagged, action: 'hold', events: 0, depthInches: null, minutesPerEvent: null, conditionalOnForecast: false, reasons: [...plan.reasons, enough ? 'treatment_watering' : 'treatment_uses_the_run'] };
  }
  const rest = buildWeekPlan({
    ...planArgs,
    targetInchesPerWeek: planArgs.targetInchesPerWeek - open.inches,
    lastWeekTargetInches: planArgs.lastWeekTargetInches ?? planArgs.targetInchesPerWeek,
    restriction: { ...planArgs.restriction, maxDaysPerWeek: runsLeft },
  });
  const { events, depthInches, minutesPerEvent, fallbackMinutesPerEvent } = rest;
  return { ...tagged, events, depthInches, minutesPerEvent, fallbackMinutesPerEvent };
}

// Snapshot keys: absent without a block, so every other plan's hash stays as it was.
function treatmentKeys(treatment, credit) {
  return treatment ? { treatmentWatering: treatment, treatmentCreditInches: credit } : {};
}

// ---------------------------------------------------------------------------
// The words
// ---------------------------------------------------------------------------

const fromVisit = (open) => `From your lawn visit on ${open.visitLabel}: ${open.steps}`;

const usesTheRun = (plan) => plan.reasons.includes('treatment_uses_the_run');

// The week's instruction with the visit's steps first. Complete on its own: the app shows it without the email around it.
function treatmentPlanLine(plan, weekPlan) {
  const steps = fromVisit(plan.treatment);
  if (!plan.treatment.inches) return `${steps} ${weekPlan}`;
  if (plan.action === 'hold') {
    const wilt = weekPlan.indexOf('If the grass shows ');
    return `${steps} ${usesTheRun(plan) ? USES_THE_RUN : COVERED}${wilt < 0 ? '' : ` ${weekPlan.slice(wilt)}`}`;
  }
  return `${steps} ${weekPlan}${plan.treatment.soak ? ' That run counts toward the treatment watering.' : ' That is on top of the treatment watering.'}`;
}

const COUNTED_RUN = 'your treatment watering stood in for one of last week\'s runs';

function pastSentence(decisionInputs) {
  const past = decisionInputs?.treatmentWatering?.past;
  if (!past) return '';
  const credit = decisionInputs.treatmentCreditInches;
  if (credit > 0) return ` If you watered in your ${past.visitLabel} treatment, that added about ${formatInches(credit)}, and this plan counts it.`;
  return past.replacesRun ? ` We counted that ${COUNTED_RUN}.` : '';
}

// Rewrites a weekly plan email's copy for the visit. Untouched without a treatment block.
function applyTreatmentToPlanEmail(decision) {
  const { weekPlan: plan, payload, decisionInputs } = decision;
  payload.summary_line += pastSentence(decisionInputs);
  const credit = decisionInputs?.treatmentCreditInches;
  if (credit > 0) payload.total_inches = `${round2(Number.parseFloat(payload.total_inches) + credit)}" (with ${credit}" for your treatment)`;
  if (!plan.treatment) return decision;
  payload.week_plan = treatmentPlanLine(plan, payload.week_plan);
  if (plan.action === 'hold' && plan.treatment.inches) {
    payload.plan_subject = `Finish your treatment watering this week, ${payload.first_name}`;
    payload.plan_heading = `${usesTheRun(plan) ? 'Your treatment watering is this week\'s run' : 'Your treatment watering covers this week'}, ${payload.first_name}`;
  }
  return decision;
}

// The report and app card for a plan that carries a visit's steps.
function treatmentCard(plan, card) {
  if (!card || !plan?.treatment) return card;
  const title = plan.action === 'hold' && plan.treatment.inches ? `This week: your treatment watering ${usesTheRun(plan) ? 'is your run' : 'covers it'}` : card.title;
  return { ...card, title, detail: treatmentPlanLine(plan, card.detail) };
}

/**
 * The rain report (no schedule on file). `callout` is the yellow box; `covered` means no other watering line may follow it.
 */
function unscheduledTreatment(treatment, { rain, target, wet, restriction, hasNewSod }) {
  const open = treatment?.open;
  const credit = treatmentCredit(treatment, { counted: rain });
  if (!open) return { callout: '', covered: false, credit };
  if (!open.inches) return { callout: fromVisit(open), covered: false, credit };
  const oneRun = !open.soak && restriction?.maxDaysPerWeek === 1;
  const enough = wet(rain + credit) || round2(target - open.inches) < WEEK_PLAN_CONSTANTS.HOLD_BELOW_INCHES;
  const banned = restriction?.maxDaysPerWeek === 0;
  const covered = enough || oneRun;
  const closing = covered && !banned && !hasNewSod ? ` ${enough ? COVERED : USES_THE_RUN}` : '';
  return { callout: `${fromVisit(open)}${closing}`, covered: covered || banned, credit };
}

// A push must not repeat a step whose time has passed.
const treatmentStillDue = (plan, now) => !plan?.treatment || time(plan.treatment.until) > now.getTime();

// The visit whose one-off run is already out of this plan's runs, so nothing may take out another for it.
const countedVisit = (plan) => (plan?.treatment?.inches && !plan.treatment.soak ? { countedVisitDate: plan.treatment.visitDate } : {});
function planCountsVisit(plan, serviceDate) {
  const { countedVisitDate } = countedVisit(plan);
  return Boolean(countedVisitDate) && countedVisitDate === dateOnlyString(serviceDate);
}

module.exports = {
  LAWN_WATERING_VISITS_SQL,
  openSteps,
  reportEmailWatering,
  treatmentInputs,
  publishedTreatment,
  countTreatment,
  priorEventsWithTreatment,
  buildPlanWithTreatment,
  treatmentKeys,
  applyTreatmentToPlanEmail,
  treatmentCard,
  unscheduledTreatment,
  treatmentStillDue,
  planCountsVisit,
  countedVisit,
  withRainAnswers,
};
