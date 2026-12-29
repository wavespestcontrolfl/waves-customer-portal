'use strict';

/**
 * Weekly irrigation recommendation email.
 *
 * Monday-morning email to active lawn-care customers who entered a weekly
 * irrigation-inches value in the customer portal (My Property → Irrigation).
 * Reuses the service report's water balance: last week's rainfall + reference
 * ET₀ at the customer's own lat/lng (fetchServiceWeekWeather) fed through
 * buildIrrigationAdvice. Every eligible customer hears from us weekly —
 * surplus → "cut back", deficit → "add water", balanced (or a light week the
 * upcoming rain forecast covers) → "you're on track" (owner directive
 * 2026-07-02). Only a week without a full trusted rainfall window sends
 * nothing — never quote rain numbers we don't have.
 *
 * Templates (seeded by 20260702000001_seed_irrigation_weekly_email_templates.js):
 *   irrigation.weekly_cut_back
 *   irrigation.weekly_add_water
 *   irrigation.weekly_on_track
 *
 * Sent on the service_operational stream so customer email unsubscribes are
 * honored (a watering tip is not a required notice). Cron wiring lives in
 * scheduler.js; the sweep is gated by GATE_IRRIGATION_WEEKLY_EMAIL and only
 * shadow-logs candidate counts until the owner flips it on.
 */

const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { dateOnlyString } = require('../utils/date-only');
const db = require('../models/db');
const logger = require('./logger');
const { openMeteoForecastUrl } = require('./open-meteo-endpoint');
const { createOpenMeteoRetry, withOpenMeteoRetry, retryableStatus } = require('./open-meteo-retry');
const EmailTemplateLibrary = require('./email-template-library');
const { contactEmailDeclines } = require('./contact-notification-prefs');
const { optedInIrrigationContactRecipients, reconcileMissingContactCopies } = require('./irrigation-email-contacts');
const { RECENT_WATER_IN_VISIT_SQL, verdictGuardKeys, withOrderDayFallback, applyWeeklyVerdictEnhancements } = require('./irrigation-weekly-verdict');
const { LAWN_WATERING_VISITS_SQL, treatmentInputs, publishedTreatment } = require('./irrigation-treatment-watering');
const { buildIrrigationAdvice } = require('./service-report/irrigation-advice');
const { decideWeekPlan, renderWeekPlanEmail, persistWeekPlan, markWeekPlanSent, hasSentWeekPlan, discardUnsentWeekPlan, weekPlanDeliveryState, planCategory, renewWeekPlanClaimWithRetry, loadPriorWeekPlan, loadCurrentWeekPlan, planBindsToService, samePolicy } = require('./irrigation-week-plan');

// Mirrors IRRIGATION_SIZING_FIELDS in routes/property.js: the settings the
// plan sizes controller instructions from. A field that is empty on the row
// has nothing stale to reuse and needs no confirmation.
// EMAIL_SEND_IN_PROGRESS collision retry (the aborting worker fails its row
// within a second of queuing it).
const IN_PROGRESS_RETRIES = 3;
const IN_PROGRESS_RETRY_MS = 2000;
// Sprinkler settings follow the home — one resolver shared with the report.
const { IRRIGATION_SIZING_FIELDS, sizingFieldsUnconfirmed, scheduleUnconfirmedAfterMove, countyConfirmedAfterMove, grassConfirmedAfterMove, rainSensorConfirmedAfterMove, lawnSqftConfirmedAfterMove, waterSourceConfirmedAfterMove } = require('./irrigation-schedule-confirmation');
const { waterSavedForDecision, waterSavedSetupSentence } = require('./irrigation-water-saved');
const { ratesForTable } = require('./irrigation-rates');
const { resolveRestrictionCounty, currentRestrictionPolicy } = require('../config/irrigation-restrictions');
const { fetchServiceWeekWeather, sumPrecipInches, et0SumToInches } = require('./service-report/application-conditions');
const { grassTypeLabel, normalizeGrassType } = require('./lawn-grass-context');
const { isEnabled, gateEnvValue } = require('../config/feature-gates');
const { parseDays } = require('../utils/mowing-schedule');
const { resolveRateTable, storedRateTable, rateOptionsForTable } = require('./irrigation-rates');
const { CUSTOMER_STAGES } = require('./customer-stages');
const { etDateString, addETDays, etParts, lastCompletedWeekEndingET } = require('../utils/datetime-et');
const { portalUrl: buildPortalUrl } = require('../utils/portal-url');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const {
  deriveIrrigationInchesPerWeek,
  describeRuntimeBasis,
  normalizeRuntimeInputs,
  HEAD_LABELS,
} = require('@waves/irrigation-runtime');

const CONTACT_EMAIL = 'contact@wavespestcontrol.com';
const SUPPRESSION_GROUP = 'service_operational';
const TEMPLATE_CUT_BACK = 'irrigation.weekly_cut_back';
const TEMPLATE_ADD_WATER = 'irrigation.weekly_add_water';
const TEMPLATE_ON_TRACK = 'irrigation.weekly_on_track';
// Setup variants — the customer is on a recurring lawn program but we don't
// have a usable watering schedule, so there is no balance to report. They
// still get the week's measured rain and the seasonal target; the ask differs
// by whether they've told us a sprinkler system exists (owner directive
// 2026-08-01: the weekly email goes to the whole recurring-lawn book, not
// just the handful who filled in the portal form).
const TEMPLATE_SETUP_SCHEDULE = 'irrigation.weekly_setup_schedule';
const TEMPLATE_SETUP_SYSTEM = 'irrigation.weekly_setup_system';
// Setup ask cadence (owner 2026-10-24): 18 customers got the
// same setup ask 12 Mondays running and never answered. A
// customer gets the ask on their first SETUP_ASK_FREE_SENDS setup emails, then
// at most once every SETUP_ASK_SPACING_DAYS; the weeks between get this
// variant: the same rain report with no callout and no button.
const TEMPLATE_RAIN_REPORT = 'irrigation.weekly_rain_report';
const SETUP_ASK_TEMPLATES = [TEMPLATE_SETUP_SCHEDULE, TEMPLATE_SETUP_SYSTEM];
const SETUP_ASK_FREE_SENDS = 3;
// 27, not 28: four Mondays apart is 28 days give or take the sweep's start
// time, and a later send last time must not push the ask a fifth week.
const SETUP_ASK_SPACING_DAYS = 27;
const DAY_MS = 24 * 60 * 60 * 1000;
// GATE_IRRIGATION_WEEK_PLAN: one template whose subject/heading/action come
// from THIS week's legal-first plan (irrigation-week-plan.js).
const TEMPLATE_WEEK_PLAN = 'irrigation.weekly_plan';
// Actionable plans send only before this ET hour on Monday (the sweep runs
// ~7 a.m.); later retries fall back to the pre-plan templates.
const PLAN_WINDOW_END_HOUR_ET = 12;
// Confirm variant — we DO have a usable schedule, but a technician recorded
// it rather than the customer entering it in the portal. The three advice
// templates credit "the irrigation schedule you shared in your customer
// portal" and prescribe sprinkler-specific actions ("trim a few minutes off
// each zone"); both are false for a tech-recorded reading on a
// hand-watered lawn (codex #3138 r2 P2). Same balance, source-neutral copy,
// and it asks the customer to confirm what's on file.
const TEMPLATE_CONFIRM_SCHEDULE = 'irrigation.weekly_confirm_schedule';

// Sequential per-customer weather fetches; Open-Meteo caching in
// application-conditions dedupes nearby customers (coords keyed at 2 decimals).
// Hard cap on send ATTEMPTS (counted before the provider call, so a downstream
// failure after SendGrid accepts still consumes the budget) — a runaway query
// can never blast the whole book of business.
const MAX_SEND_ATTEMPTS_PER_RUN = 500;

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim().toLowerCase());
}

// Raw provider errors can echo the recipient address (e.g. SendGrid's
// "...does not match a verified Sender Identity: <email>") — email addresses
// in Railway logs are a P1. Keep the status/shape for diagnosis, redact any
// address-looking token from anything we log or persist.
function sanitizeFailureReason(err) {
  const status = err?.status ? ` status=${err.status}` : '';
  const message = String(err?.message || err || 'unknown error')
    .replace(/[^\s@:<>()"']+@[^\s@:<>()"']+\.[^\s@:<>()"']+/g, '[redacted-email]');
  return `${message}${status}`;
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// 1.25 → '1.25', 1.5 → '1.5', 2 → '2' — reads naturally inside a sentence.
function formatInches(value) {
  const n = numberOrNull(value);
  if (n == null) return null;
  return String(Math.round(n * 100) / 100);
}

// A week whose rain rounds to 0" has no amount to quote: "About 0" of rain"
// read as a glitch (owner 2026-10-26). A sentence that would print a zero
// amount says "no measurable rain" instead; the details rows keep the number
// ("Rain at your home last week: 0"" is a reading, not a phrase).
function noMeasurableRain(rainFmt) {
  return rainFmt != null && Number(rainFmt) === 0;
}

// {{rain_sentence}} (the setup emails' opening sentence) and {{rain_preview}}
// (the inbox preview). Both are OPTIONAL template variables
// (20261026230000): empty drops the sentence rather than leaving half of it.
function rainSentence(rainFmt) {
  if (rainFmt == null) return '';
  return noMeasurableRain(rainFmt)
    ? 'No measurable rain fell near your home last week.'
    : `About ${rainFmt}" of rain fell near your home last week.`;
}

// "Rain was light (0")" for a dry week reads wrong; the deficit lead names it.
function lightRainLead(rainFmt) {
  return noMeasurableRain(rainFmt)
    ? 'There was no measurable rain near your home last week'
    : `Rain was light near your home last week (${rainFmt}")`;
}

function rainPreview(rainFmt) {
  if (rainFmt == null) return '';
  return noMeasurableRain(rainFmt) ? 'No measurable rain near your home.' : `About ${rainFmt}" of rain near your home.`;
}

function roundHundredth(value) {
  const n = numberOrNull(value);
  return n == null ? null : Math.round(n * 100) / 100;
}

// The Sunday that closed out the last COMPLETED Mon–Sun week, as YYYY-MM-DD
// in ET. The cron fires Monday morning, so that's "yesterday"; a manual run on
// any other weekday still resolves to the same most-recent completed week
// (running ON a Sunday reaches back to the previous Sunday — the current week
// isn't complete until the day ends).
const PORTAL_IRRIGATION_ASK = 'under Irrigation in your portal';
const SETUP_CLOSER = "and these check-ins become real recommendations — ease back this week, add a few minutes, or you're right on track.";

// Is the setup ask due this week? `history` is loadSetupAskHistory's result;
// null (unreadable) keeps the ask, which is today's behavior.
function setupAskDue(history, now = new Date()) {
  if (!history) return true;
  const count = Number(history.count) || 0;
  if (count < SETUP_ASK_FREE_SENDS) return true;
  if (!history.lastAskAt) return true;
  const last = new Date(history.lastAskAt).getTime();
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= SETUP_ASK_SPACING_DAYS * DAY_MS;
}

// Setup asks this customer was SENT before this week. This week's own
// trigger is excluded so a retry inside the week decides the same way.
async function loadSetupAskHistory({ customerId, weekEnding, conn = db }) {
  try {
    const row = await conn('email_messages')
      .where({ recipient_type: 'customer', recipient_id: String(customerId) })
      .whereIn('template_key', SETUP_ASK_TEMPLATES)
      .whereNotNull('sent_at')
      .whereNot('trigger_event_id', `irrigation.weekly:${customerId}:${weekEnding}`)
      .whereRaw("COALESCE(trigger_event_id, '') NOT LIKE '%:contact:%'")
      .count({ count: '*' })
      .max({ lastAskAt: 'sent_at' })
      .first();
    return { count: Number(row?.count) || 0, lastAskAt: row?.lastAskAt || null };
  } catch (err) {
    logger.warn(`[irrigation-weekly-email] setup ask history unreadable for ${customerId}: ${err.message}`);
    return null;
  }
}

// The mowing-days ask (owner-approved copy 2026-11-02, do not reword). Every
// weekly template places {{mowing_ask}} and a small "Add my mowing days" link
// on {{mowing_ask_url}} (20261102120000); both are empty when the line is off,
// so neither block renders. It shows only when the customer has nothing saved
// under Mowing, and the ask is due
// on the setup ask's cadence (first SETUP_ASK_FREE_SENDS sends, then once
// every SETUP_ASK_SPACING_DAYS).
const MOWING_ASK = "When does your lawn get mowed? Mowing right before or right after a lawn treatment can undo it. Add your mowing days under Mowing in your portal, and we'll plan your lawn treatments around them.";
const WEEKLY_TEMPLATES = [TEMPLATE_CUT_BACK, TEMPLATE_ADD_WATER, TEMPLATE_ON_TRACK, TEMPLATE_SETUP_SCHEDULE, TEMPLATE_SETUP_SYSTEM, TEMPLATE_RAIN_REPORT, TEMPLATE_CONFIRM_SCHEDULE, TEMPLATE_WEEK_PLAN];

// The frozen answer's key: present only when the ask shows, so a decision
// without the line (and any snapshot hash built from it) stays byte-identical.
// Shared by the sweep's inputs and the plan's frozen decisionInputs.
function mowingAskKey(mowingAsk) {
  return mowingAsk === true ? { mowingAsk: true } : {};
}

function mowingAskVariables(on) {
  return on === true
    ? { mowing_ask: MOWING_ASK, mowing_ask_url: buildPortalUrl('/?tab=property') }
    : { mowing_ask: '', mowing_ask_url: '' };
}

// "Nothing saved under Mowing": no days, no time of day, no notes.
function mowingNothingSaved(customer = {}) {
  return parseDays(customer.mowing_days).length === 0
    && !String(customer.mowing_time_of_day || '').trim()
    && !String(customer.mowing_notes || '').trim();
}

// Weekly emails this customer was SENT that carried the mowing ask. This
// week's own trigger is excluded so a retry inside the week decides the same
// way. payload_snapshot is the send's payload (email-template-library).
async function loadMowingAskHistory({ customerId, weekEnding, conn = db }) {
  try {
    const row = await conn('email_messages')
      .where({ recipient_type: 'customer', recipient_id: String(customerId) })
      .whereIn('template_key', WEEKLY_TEMPLATES)
      .whereNotNull('sent_at')
      .whereNot('trigger_event_id', `irrigation.weekly:${customerId}:${weekEnding}`)
      .whereRaw("COALESCE(trigger_event_id, '') NOT LIKE '%:contact:%'")
      .whereRaw("COALESCE(payload_snapshot->>'mowing_ask', '') <> ''")
      .count({ count: '*' })
      .max({ lastAskAt: 'sent_at' })
      .first();
    return { count: Number(row?.count) || 0, lastAskAt: row?.lastAskAt || null };
  } catch (err) {
    logger.warn(`[irrigation-weekly-email] mowing ask history unreadable for ${customerId}: ${err.message}`);
    return null;
  }
}

// The setup ask's cadence, with one difference: an UNREADABLE history holds
// the line back. The mowing ask is optional, and a read error that repeats
// every week must not turn into the same ask every week.
function mowingAskDue(history, now = new Date()) {
  return history != null && setupAskDue(history, now);
}

// A NEW decision's answer (a published plan keeps its frozen one). The copy
// promises lawn treatments, so a customer in the audience only through the
// irrigation_email tag (no recurring lawn program) never gets it; an
// unreadable lawn check also means no line.
async function mowingAskLive(customer, { weekEnding, now }) {
  if (!mowingNothingSaved(customer)) return false;
  if (!mowingAskDue(await loadMowingAskHistory({ customerId: customer.id, weekEnding }), now)) return false;
  return hasRecurringLawnEvidence(customer.id, { now }).catch((err) => {
    logger.warn(`[irrigation-weekly-email] lawn program check unreadable for ${customer.id}; no mowing ask: ${err.message}`);
    return false;
  });
}

function joinList(parts) {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * The setup_schedule callout, per customer. A customer with days, zones and
 * per-zone minutes on file read the old static "we have a system on file
 * but not how much you run it" as "you lost my schedule" (2026-08-17). So:
 * name what IS on file, then the ONE thing that still blocks the conversion.
 * `derived` is deriveIrrigationInchesPerWeek's result for their prefs.
 */
function buildScheduleAsk({ derived, inputs, toggleOff = false, explicitInches = null, systemObserved = false }) {
  const have = [];
  if (inputs.wateringDays.length) have.push(`${inputs.wateringDays.length} watering ${inputs.wateringDays.length === 1 ? 'day' : 'days'}`);
  if (inputs.runMinutes != null) have.push(`${inputs.runMinutes} minutes per zone`);
  if (inputs.headTypes.length) have.push(joinList(inputs.headTypes.map((t) => HEAD_LABELS[t] || t)));
  const haveClause = have.length ? ` — ${joinList(have)} — ` : ' for you, ';
  const reason = derived?.reason || 'missing_minutes';

  // System-off conflict: only reachable with irrigation_system = false when
  // a technician's first-hand observation says a system exists (hasSystem).
  // The blocker is the stored flag, not a missing field — complete inputs
  // (or an explicit inches entry) suppressed by it must never be described
  // as absent (GH codex P1 on #3478 r13). The portal toggle is retired
  // (2026-08-27, every row flipped on), so the flag is staff-side only and
  // the ask routes the customer to us rather than to a control that no
  // longer exists.
  if (toggleOff) {
    const scheduleOnFile = explicitInches != null || derived?.inchesPerWeek != null || have.length > 0;
    return `Our technician noted an in-ground sprinkler system at your property, but your account has the irrigation system marked off${scheduleOnFile ? ", so the schedule on file isn't being counted" : ''}. If the system is running, reply to this email and we'll mark it on ${SETUP_CLOSER} If it truly is off, you're all set — we'll plan around the rain alone.`;
  }

  // Inputs complete but unconvertible — the two declines that are not about
  // a missing field keep their own copy.
  if (reason === 'mixed_head_types') {
    return `Your sprinkler system is on file as ${joinList(inputs.headTypes.map((t) => HEAD_LABELS[t] || t))}, which put down water at very different rates, so we can't turn run time into inches on our own. If you know roughly how many inches your lawn gets each week, enter that ${PORTAL_IRRIGATION_ASK} ${SETUP_CLOSER}`;
  }
  if (reason === 'drip_only') {
    return `Your system is on file as drip, which waters beds rather than turf. If the lawn does get sprinkler water, add the head type and minutes per zone (or your weekly inches) ${PORTAL_IRRIGATION_ASK} ${SETUP_CLOSER}`;
  }
  // Legacy rows can hold a head type outside the spray/drip/rotor vocabulary
  // (new writes are restricted at the route). Complete inputs + an unknown
  // type must not fall through to "we don't know how long it runs" — every
  // other input may be on file.
  if (reason === 'unknown_head_type') {
    return `Your sprinkler system is on file${haveClause}but "${joinList(inputs.headTypes)}" isn't a head type we have a watering rate for. Pick In-ground Spray or Rotor ${PORTAL_IRRIGATION_ASK} (or enter your weekly inches, if you know them) ${SETUP_CLOSER}`;
  }
  // Complete inputs whose math exceeds any plausible weekly total (e.g. a
  // typo like 200 minutes) — asking for a "missing" field would be false.
  if (reason === 'implausible_total') {
    return `Your sprinkler schedule is on file${haveClause}but those numbers work out to more water each week than any lawn could use, so we suspect a typo. Double-check the minutes per zone ${PORTAL_IRRIGATION_ASK} (or enter your weekly inches, if you know them) ${SETUP_CLOSER}`;
  }

  // Enumerate EVERY missing input, not the derivation's first failure reason
  // — its checks are sequential, and naming only the first blocker sends the
  // customer through a second setup email after they comply (GH codex P1 on
  // #3478 r2). Single-blocker copy stays tailored; multiple blockers are
  // asked for together.
  const missing = [];
  const missingActions = [];
  if (!inputs.wateringDays.length) { missing.push('which days it runs'); missingActions.push('your watering days'); }
  if (inputs.runMinutes == null) { missing.push('how many minutes each zone runs'); missingActions.push('minutes per zone'); }
  if (!inputs.headTypes.length) { missing.push('what kind of heads it uses'); missingActions.push('your system type'); }

  if (missing.length === 1) {
    if (inputs.runMinutes == null) {
      return `We have your sprinkler system on file${haveClause}but not how many minutes each zone runs. Add that ${PORTAL_IRRIGATION_ASK} (or your weekly inches, if you know them) ${SETUP_CLOSER}`;
    }
    if (!inputs.wateringDays.length) {
      return `We have your sprinkler system on file${haveClause}but not which days it runs. Pick your watering days ${PORTAL_IRRIGATION_ASK} (or enter your weekly inches, if you know them) ${SETUP_CLOSER}`;
    }
    return `We have your sprinkler system on file${haveClause}but not what kind of heads it uses. Spray and rotor heads put down water at very different rates, so pick your system type ${PORTAL_IRRIGATION_ASK} (or enter your weekly inches, if you know them) ${SETUP_CLOSER}`;
  }
  if (missing.length > 1 && have.length) {
    return `We have your sprinkler system on file${haveClause}but not ${joinList(missing)}. Add ${joinList(missingActions)} ${PORTAL_IRRIGATION_ASK} (or your weekly inches, if you know them) ${SETUP_CLOSER}`;
  }
  // Nothing on file. The irrigation_system flag defaults ON for every new
  // property (20260828000002), so on its own it proves nothing: only a
  // technician's recorded in-ground/mixed type says a system exists. Without
  // one, the ask never claims a system the customer never told us about
  // (owner 2026-10-26: new clients read "We have a sprinkler system on file").
  if (systemObserved) {
    return `We have a sprinkler system on file for you, but not how long or how often it runs. Add your watering days, minutes per zone and head type (or your weekly inches, if you know them) ${PORTAL_IRRIGATION_ASK} ${SETUP_CLOSER}`;
  }
  return `We don't have a sprinkler schedule for your home yet. If you water with a sprinkler system, add your watering days, minutes per zone and head type (or your weekly inches, if you know them) ${PORTAL_IRRIGATION_ASK} ${SETUP_CLOSER}`;
}

// Seeded confirm_schedule callout — still exactly right for a technician-
// recorded reading (20260801200000 seed; the 20260825000001 migration turned
// the block into {{schedule_note}} so a derived figure can say otherwise).
const TECH_SCHEDULE_NOTE = "That schedule came from our records rather than from you, so it may be out of date. If it looks right, you're all set — we'll keep checking the numbers every week. If it's changed, update it under Irrigation in your portal, or just reply to this email and tell us how you water.";

/**
 * Where the confirm_schedule figure came from. A DERIVED figure is the
 * customer's own entries run through a published head rate — say so, and
 * say which rate, so the customer can overrule it with a real number.
 */
function buildScheduleNote({ scheduleSource, derived, scheduleFmt, rainSensor = false, rateTable = undefined }) {
  if (scheduleSource !== 'portal_derived' || !derived) return TECH_SCHEDULE_NOTE;
  // A rain sensor can skip programmed runs in a wet week. Which runs it
  // skipped is unknowable (threshold and hold time are not on file), so the
  // balance deliberately assumes the full program ran — the note SAYS so,
  // and the disclosure keeps a sensor-skipped week's "ease back" honest as
  // an upper bound rather than silently overstating delivered water.
  const sensorClause = rainSensor
    ? ' Since you have a rain sensor, some of those runs may have been skipped after rain — this figure assumes the full schedule ran, so read it as the most your system would have applied.'
    : '';
  // The owner table is not UF's: the sentence drops the attribution for the owner table.
  const rateSource = rateTable === 'owner' ? '' : ' from University of Florida turf guidance';
  return `We worked that ${scheduleFmt}" out from what you entered under Irrigation in your portal — ${describeRuntimeBasis(derived)} — using the typical ${HEAD_LABELS[derived.headType] || derived.headType} rate${rateSource} (about ${formatInches(derived.rateInPerHr)}" per hour).${sensorClause} If you know your actual weekly inches, enter them there and we'll use your number instead.`;
}

const lastCompletedWeekEnding = lastCompletedWeekEndingET;

function monthFromYmd(ymd) {
  const m = Number(String(ymd || '').slice(5, 7));
  return Number.isInteger(m) && m >= 1 && m <= 12 ? m : null;
}

/**
 * Upcoming-week rain forecast (inches) at the customer's coordinates: the
 * 7 days starting today, Open-Meteo daily precipitation_sum. Fail-soft null —
 * the email sends without a forecast line rather than blocking on it.
 */
const _forecastCache = new Map();
const FORECAST_TTL_MS = 6 * 60 * 60 * 1000; // 6h — one cron sweep reuses freely
const FORECAST_TIMEOUT_MS = 3500;

/**
 * Forecast for the PLAN WEEK: from today (ET) through `horizonEnd` (the
 * plan week's Sunday, YYYY-MM-DD) — never a rolling seven days, so a sweep
 * retried mid-week sizes the current week from the current week's remaining
 * days and not from the following week's rain/ET₀ (GH codex r4 on #3565).
 * Without a horizon the window is seven days from today.
 */
async function fetchUpcomingWeekForecast({ latitude, longitude, horizonEnd = null, now = new Date(), openMeteoRetry } = {}) {
  const lat = numberOrNull(latitude);
  const lon = numberOrNull(longitude);
  if (lat == null || lon == null) return null;
  const startDate = etDateString(now);
  const endDate = horizonEnd && /^\d{4}-\d{2}-\d{2}$/.test(String(horizonEnd)) && String(horizonEnd) >= startDate
    ? String(horizonEnd)
    : etDateString(addETDays(now, 6));
  const expectedDays = Math.round((Date.UTC(...endDate.split('-').map(Number).map((v, i) => (i === 1 ? v - 1 : v))) - Date.UTC(...startDate.split('-').map(Number).map((v, i) => (i === 1 ? v - 1 : v)))) / 86400000) + 1;
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}:${startDate}:${endDate}`;
  const cached = _forecastCache.get(key);
  if (cached && Date.now() - cached.at < FORECAST_TTL_MS) return cached.value;

  const url = openMeteoForecastUrl();
  url.searchParams.set('latitude', String(lat));
  url.searchParams.set('longitude', String(lon));
  // Rain for the conditional-run copy; FAO ET₀ so the WEEK-AHEAD plan is
  // sized from the week ahead's demand, not the completed week's (GH codex
  // r3 on #3565).
  url.searchParams.set('daily', 'precipitation_sum,et0_fao_evapotranspiration');
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);
  url.searchParams.set('precipitation_unit', 'inch');
  url.searchParams.set('timezone', 'America/New_York');

  // The Monday sweep passes its Open-Meteo budget: a timed-out or refused
  // request gets one more try (open-meteo-retry.js). Other callers try once.
  const value = await withOpenMeteoRetry(
    (timeoutMs) => upcomingForecastAttempt({ url, expectedDays, startDate, endDate, timeoutMs }),
    { firstTimeoutMs: FORECAST_TIMEOUT_MS, retry: openMeteoRetry, label: 'forecast' },
  );
  if (value) _forecastCache.set(key, { at: Date.now(), value });
  return value;
}

// One forecast request. `retryable` marks a miss a second try can fix (a
// thrown request: timeout, network error, cut-off body; or 429 / 5xx); an
// unusable window is final.
async function upcomingForecastAttempt({ url, expectedDays, startDate, endDate, timeoutMs }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const miss = (retryable) => ({ value: null, ok: false, retryable });
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return miss(retryableStatus(response.status));
    const payload = await response.json();
    const days = payload?.daily?.precipitation_sum;
    // The full window or nothing — a short array (Open-Meteo can 200 with a
    // partial series) would understate the week and read as "little rain".
    if (!Array.isArray(days) || days.length !== expectedDays) return miss(false);
    // Every day must be numeric — a partial window would understate the week.
    let total = 0;
    for (const value of days) {
      const n = numberOrNull(value);
      if (n == null) return miss(false);
      total += n;
    }
    const rainInches = Math.round(total * 100) / 100;
    // ET₀ is optional: a missing/partial series leaves it null (the plan then
    // falls back to the seasonal target) without discarding the rain window.
    // Unit follows daily_units ('inch' under precipitation_unit=inch, 'mm'
    // by default) — same unit-aware conversion the service-week fetch uses.
    let et0Inches = null;
    const et0Days = payload?.daily?.et0_fao_evapotranspiration;
    if (Array.isArray(et0Days) && et0Days.length === expectedDays) {
      et0Inches = et0SumToInches(sumPrecipInches(et0Days), payload?.daily_units?.et0_fao_evapotranspiration);
    }
    return { value: { rainInches, et0Inches, startDate, endDate, days: expectedDays }, ok: true, retryable: false };
  } catch (err) {
    logger.warn(`[irrigation-weekly-email] forecast fetch failed: ${err.message}`);
    return miss(true);
  } finally {
    clearTimeout(timeout);
  }
}

// Attribution for a radar/gauge-measured week, matching the lawn report's rule
// (LawnReportV2 measuredSourceNote): shown ONLY when the figure really is
// MRMS-derived, never over a pure model week. Empty string → the template's
// paragraph renders nothing, same as forecast_line.
function rainSourceNote(rainSource) {
  return String(rainSource || '').startsWith('mrms')
    ? 'Based on NOAA radar and rain-gauge data — local totals may vary.'
    : '';
}

// Deterministic forecast sentence. Null forecast → empty string, and the
// template's forecast_line paragraph renders nothing.
function forecastLine({ forecastRainInches, status, targetInches }) {
  const forecast = numberOrNull(forecastRainInches);
  if (forecast == null) return '';
  if (forecast < 0.1) {
    return 'Looking ahead: little to no rain is in the forecast for your area over the next 7 days.';
  }
  const amount = formatInches(forecast);
  const base = `Looking ahead: about ${amount}" of rain is in the forecast for your area over the next 7 days`;
  const target = numberOrNull(targetInches);
  // (No deficit-with-full-forecast branch: that combination suppresses the
  // email entirely in buildWeeklyEmailDecision rather than sending "add
  // water" against incoming rain.)
  if (status === 'surplus' && target != null && forecast >= target) {
    return `${base} — more than your lawn needs on its own, so easing back now will really pay off.`;
  }
  return `${base}.`;
}

/**
 * Decide whether last week's water balance warrants an email, and build the
 * template key + payload when it does. Pure given its inputs — this is the
 * unit-testable core of the sweep.
 */
// The schedule inputs a moved home must never quote: portal entries, the
// derived figure's runtime inputs, and tech readings alike (all describe the
// former property). Withheld on EVERY legacy path — gate off, a late
// (Tue–Sun) retry, or a plan that cannot render — so the legacy templates
// can never carry the former home's totals (codex gh-r24). The PLAN path
// keeps the raw inputs for routing and drops them itself (gh-r22).
const WITHHELD_SCHEDULE_INPUTS = Object.freeze({
  irrigationInchesPerWeek: null,
  turfIrrigationInchesPerWeek: null,
  assessmentIrrigationInchesPerWeek: null,
  irrigationRunMinutes: null,
  wateringDays: null,
  irrigationSystemType: null,
  scheduleUnconfirmed: false,
});
function buildWeeklyEmailDecision(args = {}) {
  const prepared = withOrderDayFallback(args);
  const raw = decidePrepared(prepared);
  // Steps still due and no plan to carry them: the rain report shows them, never a template that prescribes water beside them.
  if (args.treatmentWatering?.open && !args.recentWaterInVisit && !raw.weekPlan?.treatment) {
    return buildWeeklyEmailDecision({ ...args, recentWaterInVisit: true });
  }
  return applyWeeklyVerdictEnhancements(raw, prepared);
}

function decidePrepared(prepared) {
  return prepared.scheduleUnconfirmed && !prepared.weekPlanEnabled
    ? decideWeeklyEmail({ ...prepared, ...WITHHELD_SCHEDULE_INPUTS }, prepared)
    : decideWeeklyEmail(prepared, prepared);
}

function decideWeeklyEmail({
  firstName,
  grassType = null,
  weekEnding,
  irrigationInchesPerWeek,
  turfIrrigationInchesPerWeek = null,
  assessmentIrrigationInchesPerWeek = null,
  turfIrrigationType = null,
  irrigationSystem = null,
  // Runtime the customer entered instead of inches: minutes per zone ×
  // watering days × head type → inches via @waves/irrigation-runtime.
  irrigationRunMinutes = null,
  wateringDays = null,
  irrigationSystemType = null,
  // The home moved after the sprinkler settings were saved (the sweep has
  // already withheld them) — the plan email says why it has no minutes.
  scheduleUnconfirmed = false,
  // Last week's SENT plan's event count — cool-season cadence input.
  priorWeekEvents = null,
  // Last week's delivered plan's prescribed inches (null = no delivered plan).
  priorWeekPrescribedInches = null,
  rainSensor = null,
  rainSource = null,
  rainfallInches7d = null,
  et0Inches = null,
  forecastRainInches = null,
  // GATE_IRRIGATION_WEEK_PLAN, read by the sweep and passed in so this
  // decision stays pure; `now` pins the restriction policy in tests.
  // Week-ahead ET₀ (inches, from the forecast) — sizes the plan's target.
  forecastEt0Inches = null,
  // The plan week's Sunday (YYYY-MM-DD, ET) — the restriction must cover it.
  planWeekEnd = null,
  // The home the plan is decided for (bound to the snapshot; the report
  // attaches the plan only to a service at this address).
  home = null,
  // Jurisdiction for the restriction policy (resolveRestrictionCounty).
  county = null,
  weekPlanEnabled = false,
  // Head rate table ('owner' | 'package') for this decision. Omitted = a NEW decision, so the owner's
  // table; a replay of a stored plan passes the stored table (storedRateTable).
  rateTable = undefined,
  // Lawn area on file for the plan's "water you saved" gallons (null = no sentence).
  lawnSqft = null,
  // The frozen "water you saved" block for a replay (null for a row without one); omitted = a NEW decision reads the gate.
  waterSaved = undefined,
  // Phase 2: the portal's water-source answer ('county' | 'reclaimed' | 'well' | null), withheld after a move until re-saved.
  waterSource = null,
  // Setup ask cadence: the sweep found the setup ask is not
  // due this week, so a setup email goes out as the plain rain report.
  setupAskQuiet = false,
  // true = the sweep found the mowing ask due (mowingAskLive), or a replay's frozen answer.
  mowingAsk,
  // The recent lawn visits' watering steps (irrigation-treatment-watering.js); absent = none.
  treatmentWatering,
  now = new Date(),
} = {}, rawArgs = {}) {
  const table = resolveRateTable(rateTable);
  const mowingVars = mowingAskVariables(mowingAsk);
  // Same fallback chain, same precedence, as the lawn report's
  // buildLawnWaterContext (report-data.js): PORTAL ENTRY WINS, then a
  // tech-recorded turf-profile reading, then the latest assessment. The two
  // surfaces must agree — a customer whose report shows 1" must never get an
  // email claiming we have no schedule for them (codex #3138 r1 P2).
  const turfType = String(turfIrrigationType || '').trim().toLowerCase();
  // Only a POSITIVE explicit entry is an authoritative schedule — the advice
  // engine (buildIrrigationAdvice) and the portal UI both treat <= 0 as "no
  // schedule", so a zero here must fall through to the runtime derivation
  // rather than block it and then read as missing anyway.
  const prefsInchesRaw = numberOrNull(irrigationInchesPerWeek);
  const prefsInches = prefsInchesRaw != null && prefsInchesRaw > 0 ? prefsInchesRaw : null;
  // A figure DERIVED from the customer's own runtime entries. It is still a
  // portal entry (their minutes, their days, their heads) so it outranks a
  // tech reading — but their explicit inches number always outranks it: the
  // head rate is a published typical, not a measurement of their system.
  const runtimeInputs = normalizeRuntimeInputs({ runMinutes: irrigationRunMinutes, wateringDays, systemType: irrigationSystemType });
  const derived = deriveIrrigationInchesPerWeek({ runMinutes: irrigationRunMinutes, wateringDays, systemType: irrigationSystemType }, rateOptionsForTable(table));
  // A toggle turned OFF means the runtime entries describe a system the
  // customer says is not running — no figure may be derived from them, and
  // any tech reading falls through as before. (A typed inches value keeps
  // the existing prefs-only suppression semantics below; without this gate,
  // a coexisting tech reading made onlyPrefsReading false and the disabled
  // derived schedule silently won the balance.)
  const derivedInches = prefsInches == null && irrigationSystem !== false ? derived.inchesPerWeek : null;
  // A technician recording irrigation_type 'none' is saying this property
  // does not irrigate. Any tech-sourced inches alongside that are
  // contradictory, and adding them to the balance would tell the customer
  // their lawn received water it never got (codex #3138 r2 P1). The
  // customer's OWN portal entry still stands — if they typed a number, they
  // water, whatever the type column says.
  const techReadingsUsable = turfType !== 'none';
  const turfInches = techReadingsUsable ? numberOrNull(turfIrrigationInchesPerWeek) : null;
  const assessmentInches = techReadingsUsable ? numberOrNull(assessmentIrrigationInchesPerWeek) : null;
  const effectiveInches = prefsInches != null ? prefsInches
    : (derivedInches != null ? derivedInches
      : (turfInches != null ? turfInches : assessmentInches));
  // …and the same suppression semantics: the portal toggle only zeroes a
  // value the customer did NOT enter — i.e. when the prefs reading is the
  // only one there is. A tech-recorded reading is never suppressed by the
  // customer's toggle.
  const onlyPrefsReading = turfInches == null && assessmentInches == null && (prefsInches != null || derivedInches != null);
  // WHERE the schedule came from decides which copy is truthful, so it is
  // tracked alongside the value itself.
  const scheduleSource = prefsInches != null ? 'portal'
    : (derivedInches != null ? 'portal_derived'
      : (turfInches != null ? 'turf' : (assessmentInches != null ? 'assessment' : null)));

  const advice = buildIrrigationAdvice({
    grassType,
    month: monthFromYmd(weekEnding),
    irrigationInchesPerWeek: effectiveInches,
    rainfallInches7d,
    referenceEt0InchesWeek: et0Inches,
    irrigationEnabled: irrigationSystem === false && onlyPrefsReading ? false : true,
  });

  // No usable schedule on file — nothing to balance, so this is the setup
  // variant rather than advice. The rain number is still measured at their
  // home and the target is still real, so the email carries its weight; the
  // ask is what changes. Rain must be KNOWN for the same reason the advice
  // path requires it: the email quotes the week's rainfall, and we never
  // print a number we don't trust.
  // "Water you saved" for the two ask variants that never reach decideWeekPlan: the
  // setup ask (no usable schedule) and the confirm ask (a tech-recorded weekly total, which gives no per-run depth).
  // Without this the owner default (20 minutes, half an inch) reached nobody it was meant for (codex #6498 r1 P1,
  // r6 P2). Neither variant stores a plan, so it is computed at send time; a replay passes its frozen block. The
  // customer's own schedule inputs ride when they are on file and current (a legacy derived schedule); lawnSqft is
  // already withheld after a move until re-established.
  const askWaterSaved = () => {
    if (waterSaved !== undefined) return waterSaved || null;
    return waterSavedForDecision({
      lawnSqft,
      runMinutes: scheduleUnconfirmed ? null : irrigationRunMinutes,
      wateringDays: scheduleUnconfirmed ? null : wateringDays,
      systemType: scheduleUnconfirmed ? null : irrigationSystemType,
      explicitInchesPerWeek: scheduleUnconfirmed ? null : prefsInches,
      rates: ratesForTable(table),
      // The same reading of drip as `derived` above (line ~452, no ignoreDrip): a turf head beside drip zones is a
      // mixed system HERE, so the setup ask and the sentence agree (default basis), codex r8 P2.
      ignoreDrip: false,
      waterSource,
      county,
    });
  };

  if (advice.profileMissing) {
    if (!advice.rainKnown) {
      return { shouldSend: false, reason: 'rain_unknown', advice };
    }
    // A PARTIAL schedule saved for a former home (say minutes and days but
    // no head type) lands here in plan mode with its inputs still riding
    // (the wrapper withholds them only for the legacy path). The ask must
    // not quote those figures as "on file" — they describe the previous
    // property — so it sees no inputs at all and says why (codex gh-r32).
    const askInputs = scheduleUnconfirmed ? normalizeRuntimeInputs({}) : runtimeInputs;
    const askDerived = scheduleUnconfirmed ? null : derived;
    const askExplicit = scheduleUnconfirmed ? null : prefsInches;
    const movedPreface = scheduleUnconfirmed
      ? 'Your address changed after your sprinkler settings were saved, so the settings on file describe your previous home and are not used for this one. '
      : '';
    // "Do we know a sprinkler system exists?" — a technician's recorded
    // irrigation_type is a FIRST-HAND OBSERVATION and outranks the portal
    // toggle, which the customer may have set long ago (codex #3138 r2 P2).
    // An explicit 'none'/'manual' is knowledge that there is no system to ask
    // a run time about, even if the toggle still says true. The toggle is
    // consulted only when no type was recorded.
    const hasSystem = turfType
      ? (turfType === 'in_ground' || turfType === 'mixed')
      : irrigationSystem === true;
    const grassLabelSetup = customerGrassLabel(grassType);
    // The ask names the customer's own entries when any are on file (and not
    // for a system marked off, whose ask routes them to reply to us), so the
    // gallons closer must not then say their schedule is missing.
    const askNamesEntries = irrigationSystem !== false
      && (askInputs.wateringDays.length > 0 || askInputs.runMinutes != null || askInputs.headTypes.length > 0);
    const setupWaterSaved = hasSystem ? waterSavedSetupSentence(askWaterSaved(), { scheduleDetailsOnFile: askNamesEntries }) : null;
    const rainSetup = formatInches(rainfallInches7d);
    const targetSetup = formatInches(advice.recommendedInchesPerWeek);
    const quiet = setupAskQuiet === true;
    return {
      shouldSend: true,
      templateKey: quiet ? TEMPLATE_RAIN_REPORT : (hasSystem ? TEMPLATE_SETUP_SCHEDULE : TEMPLATE_SETUP_SYSTEM),
      reason: quiet ? 'rain_report' : (hasSystem ? 'setup_schedule' : 'setup_system'),
      advice,
      payload: {
        first_name: String(firstName || '').trim() || 'there',
        grass_label: grassLabelSetup,
        week_ending: weekEnding,
        rain_last_week: rainSetup,
        rain_sentence: rainSentence(rainSetup),
        rain_preview: rainPreview(rainSetup),
        target_inches: targetSetup,
        // setup_schedule's callout ({{schedule_ask}}): what is on file and
        // the one input still missing. setup_system has no such block, and
        // an empty optional variable renders nothing.
        schedule_ask: hasSystem && !quiet ? [movedPreface + buildScheduleAsk({ derived: askDerived, inputs: askInputs, toggleOff: irrigationSystem === false, explicitInches: askExplicit, systemObserved: turfType === 'in_ground' || turfType === 'mixed' }), setupWaterSaved].filter(Boolean).join(' ') : '',
        forecast_line: forecastLine({
          forecastRainInches,
          status: advice.status,
          targetInches: advice.recommendedInchesPerWeek,
        }),
        customer_portal_url: buildPortalUrl('/?tab=property'),
        rain_source_note: rainSourceNote(rainSource),
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
        company_email: CONTACT_EMAIL,
        ...mowingVars,
      },
    };
  }

  // Every eligible customer hears from us weekly — cut back, add water, or
  // "you're good to go" (owner directive 2026-07-02). The ONLY silent case is
  // an untrusted rainfall window ('rain_unknown', including a surplus computed
  // without rain): this email quotes the week's rain number, so never tell a
  // customer it rained 0" when we just don't know.
  const actionable = advice.status === 'surplus' || advice.status === 'deficit' || advice.status === 'balanced';
  if (!actionable || !advice.rainKnown) {
    return { shouldSend: false, reason: advice.rainKnown ? advice.status : 'rain_unknown', advice };
  }

  // The instruction is for the week AHEAD. The programmed schedule keeps
  // running but last week's rain doesn't, so the projected week is irrigation
  // + forecast rain (same quarter-inch band the advice uses):
  //   - a deficit whose projection is covered → on-track ("rain has it
  //     covered"), not "add water" against incoming rain;
  //   - a balanced week whose projection runs short (rain did part of last
  //     week's work, this week looks dry) → "add water", not "no changes
  //     needed".
  // Forecast unavailable → fail soft to last week's facts. A surplus is NOT
  // forecast-rerouted: after an over-watered week the soil is already
  // saturated, so easing back stays correct whatever this week brings.
  const forecast = numberOrNull(forecastRainInches);
  const projectedDifferential = forecast == null
    ? null
    : (effectiveInches + forecast) - advice.recommendedInchesPerWeek;
  let reason = advice.status;
  if (advice.status === 'deficit' && projectedDifferential != null && projectedDifferential > -0.25) {
    reason = 'deficit_rain_forecast';
  }
  if (advice.status === 'balanced' && projectedDifferential != null && projectedDifferential <= -0.25) {
    reason = 'balanced_dry_forecast';
  }
  const templateKey = reason === 'surplus' ? TEMPLATE_CUT_BACK
    : (reason === 'deficit' || reason === 'balanced_dry_forecast') ? TEMPLATE_ADD_WATER
      : TEMPLATE_ON_TRACK; // 'balanced' and 'deficit_rain_forecast'

  const grassLabel = customerGrassLabel(grassType);
  const rain = formatInches(rainfallInches7d);

  // Printed water math must add up EXACTLY as displayed — a customer checked
  // (2026-08-10): the email said 2.69" + 1.5" = 4.25" because the total came
  // from the advice engine's quarter-rounded appliedInchesPerWeek. The engine
  // keeps its quarter-inch rounding for banding/status; the PRINTED total is
  // the sum of the printed components, and the printed difference is the
  // printed total minus the printed target.
  const rainDisplayNum = roundHundredth(rainfallInches7d) ?? 0;
  const totalDisplayNum = roundHundredth(rainDisplayNum + roundHundredth(effectiveInches));
  const differenceDisplayNum = roundHundredth(Math.abs(totalDisplayNum - advice.recommendedInchesPerWeek));

  // A schedule we were told by a technician, not one the customer entered.
  // The advice templates would misattribute it and hand a hand-watering
  // customer sprinkler instructions, so the balance is reported in
  // source-neutral copy that asks them to confirm it instead (codex r2 P2).
  // In plan mode a DERIVED schedule (the customer's own minutes × days ×
  // heads) is their entry: it gets the plan, with the derivation named in
  // the note. Only tech-sourced readings keep the confirm-schedule ask.
  const derivedGetsPlan = weekPlanEnabled && scheduleSource === 'portal_derived';
  // An UNCONFIRMED (moved-home) schedule in plan mode must reach the plan
  // branch below — never this neutral copy, which would quote the former
  // home's tech-recorded figure and a mixed total (codex gh-r26); the legacy
  // (gate-off) case is withheld by the wrapper before this point.
  const unconfirmedGetsPlan = weekPlanEnabled && scheduleUnconfirmed;
  if (scheduleSource !== 'portal' && !derivedGetsPlan && !unconfirmedGetsPlan) {
    const scheduleFmt = formatInches(effectiveInches);
    const totalFmt = formatInches(totalDisplayNum);
    const targetFmt = formatInches(advice.recommendedInchesPerWeek);
    const diffFmt = formatInches(differenceDisplayNum);
    // Keyed on the measured status only — no forecast rerouting here, since
    // the neutral copy never prescribes an action for the week ahead.
    // A derived figure is the customer's OWN schedule (their minutes, days
    // and heads) expressed in inches — never "on file for you" from records.
    const scheduleClause = scheduleSource === 'portal_derived'
      ? `your sprinkler schedule as entered in your portal (about ${scheduleFmt}" per week)`
      : `the ${scheduleFmt}"-per-week watering schedule we have on file for you`;
    const neutralLead = advice.status === 'surplus'
      ? `Between the rain near your home last week (${rain}") and ${scheduleClause}, your lawn got about ${totalFmt}" of water — roughly ${diffFmt}" more than the ${targetFmt}" your ${grassLabel} needs this time of year.`
      : advice.status === 'deficit'
        ? `Between the rain near your home last week (${rain}") and ${scheduleClause}, your lawn got about ${totalFmt}" of water — roughly ${diffFmt}" short of the ${targetFmt}" your ${grassLabel} needs this time of year.`
        : `Between the rain near your home last week (${rain}") and ${scheduleClause}, your lawn got about ${totalFmt}" of water — right in line with the ${targetFmt}" your ${grassLabel} needs this time of year.`;
    return {
      shouldSend: true,
      templateKey: TEMPLATE_CONFIRM_SCHEDULE,
      reason: `confirm_${advice.status}`,
      advice,
      payload: {
        first_name: String(firstName || '').trim() || 'there',
        grass_label: grassLabel,
        week_ending: weekEnding,
        rain_last_week: rain,
        rain_preview: rainPreview(rain),
        schedule_inches: scheduleFmt,
        total_inches: totalFmt,
        target_inches: targetFmt,
        summary_line: neutralLead,
        // The gallons sentence rides the schedule note (the ask to confirm or update the schedule): a weekly total on
        // file gives no per-run depth, so the owner default applies unless a portal schedule is on file (codex r6 P2).
        // A tech-recorded 'manual' / 'none' system is hand watering: no sprinkler-run sentence (codex r7 P2).
        schedule_note: [buildScheduleNote({ scheduleSource, derived, scheduleFmt, rainSensor: rainSensor === true || rainSensor === 't', rateTable: table }), turfType === 'manual' || turfType === 'none' ? null : waterSavedSetupSentence(askWaterSaved())].filter(Boolean).join(' '),
        forecast_line: forecastLine({
          forecastRainInches,
          status: advice.status,
          targetInches: advice.recommendedInchesPerWeek,
        }),
        customer_portal_url: buildPortalUrl('/?tab=property'),
        rain_source_note: rainSourceNote(rainSource),
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
        company_email: CONTACT_EMAIL,
        ...mowingVars,
      },
    };
  }
  // The RESOLVED schedule, not the raw prefs column — the copy must quote
  // the same number the advice was computed from (codex #3138 r1 P2).
  const irrigationFmt = formatInches(effectiveInches);
  const total = formatInches(totalDisplayNum);
  const target = formatInches(advice.recommendedInchesPerWeek);

  // Lead sentence for the on-track and add-water templates — the situations
  // they cover read differently (balanced vs rain-covered; light-last-week vs
  // rain-fed-last-week-but-dry-ahead), so the copy is computed here rather
  // than baked into the template. Cut-back keeps its static template lead.
  let summaryLine = null;
  if (reason === 'balanced') {
    summaryLine = `Between last week's rain (${rain}") and your irrigation schedule (${irrigationFmt}" per week), your lawn got about ${total}" of water — right in line with the ${target}" your ${grassLabel} needs this time of year.`;
  } else if (reason === 'deficit_rain_forecast') {
    summaryLine = `Last week ran a touch light (${total}" against the ${target}" your ${grassLabel} needs), but with about ${formatInches(forecast)}" of rain in this week's forecast, your current schedule has it covered.`;
  } else if (reason === 'deficit') {
    summaryLine = `${lightRainLead(rain)}, so with your irrigation schedule (${irrigationFmt}" per week) your lawn got about ${total}" of water — roughly ${formatInches(differenceDisplayNum)}" short of the ${target}" your ${grassLabel} needs this time of year.`;
  } else if (reason === 'balanced_dry_forecast') {
    const projectedShortfall = formatInches(Math.round(Math.abs(projectedDifferential) * 4) / 4);
    summaryLine = `Last week landed right on target (${total}"), but rain did part of the work. With little rain in this week's forecast, your current schedule (${irrigationFmt}" per week) would come up about ${projectedShortfall}" short of the ${target}" your ${grassLabel} needs — a small bump this week will cover it.`;
  }

  const payload = {
    first_name: String(firstName || '').trim() || 'there',
    grass_label: grassLabel,
    week_ending: weekEnding,
    rain_last_week: rain,
    irrigation_inches: irrigationFmt,
    total_inches: total,
    target_inches: target,
    difference_inches: formatInches(differenceDisplayNum),
    ...(summaryLine ? { summary_line: summaryLine } : {}),
    // The add-water email prints its summary_line, which already explains a dry
    // forecast; a second forecast sentence would repeat it.
    forecast_line: reason === 'balanced_dry_forecast' ? '' : forecastLine({
      forecastRainInches,
      status: advice.status,
      targetInches: advice.recommendedInchesPerWeek,
    }),
    customer_portal_url: buildPortalUrl('/?tab=property'),
    rain_source_note: rainSourceNote(rainSource),
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
    company_email: CONTACT_EMAIL,
    ...mowingVars,
  };

  if (weekPlanEnabled) {
    // Unconfirmed after a move: the former home's sizing inputs (minutes,
    // days, head type, typed inches) AND its programmed total (carryover)
    // are withheld from the plan — events-only, rain-only carryover.
    const { plan, restriction, decisionInputs } = decideWeekPlan({
      advice: scheduleUnconfirmed ? { ...advice, appliedInchesPerWeek: null } : advice,
      grassType,
      forecastEt0Inches,
      lastWeekRainInches: rainfallInches7d,
      forecastRainInches,
      runMinutes: scheduleUnconfirmed ? null : irrigationRunMinutes,
      wateringDays: scheduleUnconfirmed ? null : wateringDays,
      systemType: scheduleUnconfirmed ? null : irrigationSystemType,
      explicitInchesPerWeek: scheduleUnconfirmed ? null : prefsInches,
      rainSensor: rainSensor === true || rainSensor === 't',
      county,
      home,
      planWeekEnd,
      priorWeekEvents,
      priorWeekPrescribedInches,
      rainOnlyCarryover: scheduleUnconfirmed,
      rateTable: table,
      lawnSqft,
      waterSaved,
      waterSource,
      now,
      treatmentWatering,
    });
    // A moved home's schedule is not quoted as last week's watering — the
    // narrative is rain-only until the settings are re-saved.
    // From the second plan week on, last week's irrigation is what the
    // delivered plan prescribed — never the programmed schedule it
    // superseded (codex gh-r31); no surplus/deficit claim is made from it.
    // The CREDITED figure (the plan's rain rule said skip after ≥ ½" ⇒ 0),
    // the same one the decision balanced from (codex gh-r34).
    const priorPlanIrrig = !scheduleUnconfirmed && decisionInputs.priorWeekCreditedInches != null ? roundHundredth(decisionInputs.priorWeekCreditedInches) : null;
    // A derived schedule's provenance sentence (below) already names the
    // assumed head rate, the Weekly Inches ask AND — for a sensor system —
    // that last week's programmed total is only an upper bound; skip the
    // renderer's generic copies so the note doesn't say them twice (the
    // sensor copy prints only for a plan with a sensor). The sentence
    // explains the derived figure, so it rides only an email that quotes it:
    // beside last week's PLAN figure, "We worked that 0.67" out" would point
    // at a number the email never prints (owner 2026-11-02).
    const sensorOn = rainSensor === true || rainSensor === 't';
    const derivedNote = scheduleSource === 'portal_derived' && priorPlanIrrig == null;
    const planCopy = renderWeekPlanEmail(plan, {
      firstName, grassLabel, runMinutes: scheduleUnconfirmed ? null : runtimeInputs.runMinutes, restriction,
      omitRateNote: derivedNote,
      omitSensorNote: derivedNote,
      scheduleUnconfirmed,
      rateTable: table,
      // The gallons sentence reads the block this decision froze (or the replayed snapshot's), never the live gate.
      waterSaved: decisionInputs.waterSaved || null,
      // Why a run plan has no minutes is read from the frozen head types, never today's prefs.
      headTypes: decisionInputs.headTypes || null,
    });
    // No plan to render (no policy in force) for an unconfirmed schedule:
    // never fall through with the former home's payload — re-enter the
    // legacy path with the schedule withheld (the setup ask).
    if (!planCopy && scheduleUnconfirmed) {
      return buildWeeklyEmailDecision({ ...rawArgs, weekPlanEnabled: false });
    }
    if (planCopy) {
      // LAST week's narrative only — the plan owns the week ahead, so the
      // forecast-rerouted summaries ("your current schedule has it covered")
      // must not appear beside a plan that may say otherwise. A derived
      // figure is the customer's OWN schedule expressed in inches — say so.
      const scheduleClause = scheduleSource === 'portal_derived'
        ? `your sprinkler schedule as entered in your portal (about ${irrigationFmt}" per week)`
        : `your irrigation schedule (${irrigationFmt}" per week)`;
      const priorPlanSkipped = priorPlanIrrig != null && decisionInputs.priorWeekRainOverride === true;
      // A multi-run plan skips ONE run after rain; the other run's depth is
      // still counted (codex gh-r35).
      const priorPlanPartlySkipped = priorPlanSkipped && priorPlanIrrig > 0;
      const priorPlanTotal = priorPlanIrrig != null ? roundHundredth(rainDisplayNum + priorPlanIrrig) : null;
      const lastWeekLine = scheduleUnconfirmed
        ? `${noMeasurableRain(rain) ? 'No measurable rain fell near your home last week' : `Rain near your home last week came to ${rain}"`}; your ${grassLabel} needs about ${target}" this time of year.`
        // Whether the run actually went ahead is unknowable from a weekly
        // total (the rain may have come after it) — the copy states the rule
        // and the accounting, never that the run was skipped (hook P1 on
        // 16f0946f2).
        : priorPlanPartlySkipped
        ? `Last week brought ${rain}" of rain near your home — enough to trigger last week's plan's skip-one-run rule, so the rain plus one run (${formatInches(priorPlanIrrig)}" of irrigation) is counted, about ${formatInches(priorPlanTotal)}" of water in all (if both runs went ahead, your lawn is a little ahead, not behind); your ${grassLabel} needs about ${target}" this time of year.`
        : priorPlanSkipped
        ? `Last week brought ${rain}" of rain near your home — enough to trigger last week's plan's skip-the-run rule, so only the rain is counted (if the run went ahead anyway, your lawn is a little ahead, not behind); your ${grassLabel} needs about ${target}" this time of year.`
        // Nothing fell and last week's plan was a hold: no amount to quote.
        : priorPlanIrrig != null && noMeasurableRain(formatInches(priorPlanTotal))
        ? `Last week brought no measurable rain near your home, and last week's plan said to skip watering, so your lawn got no measurable water; your ${grassLabel} needs about ${target}" this time of year.`
        : priorPlanIrrig != null
        ? `Between last week's rain (${rain}") and last week's watering plan (${formatInches(priorPlanIrrig)}" of irrigation), your lawn got about ${formatInches(priorPlanTotal)}" of water; your ${grassLabel} needs about ${target}" this time of year.`
        : advice.status === 'surplus'
        ? `Between last week's rain (${rain}") and ${scheduleClause}, your lawn got about ${total}" of water — roughly ${formatInches(differenceDisplayNum)}" more than the ${target}" your ${grassLabel} needs this time of year.`
        : advice.status === 'deficit'
          ? `${lightRainLead(rain)}, so with ${scheduleClause} your lawn got about ${total}" of water — roughly ${formatInches(differenceDisplayNum)}" short of the ${target}" your ${grassLabel} needs this time of year.`
          : `Between last week's rain (${rain}") and ${scheduleClause}, your lawn got about ${total}" of water — right in line with the ${target}" your ${grassLabel} needs this time of year.`;
      // Provenance of a derived figure (same sentence confirm_schedule uses)
      // rides the note, INCLUDING the sensor upper-bound disclosure — the
      // summary quotes the full programmed amount as "received", and a
      // sensor may have skipped some of it (codex #3478 r13 / #3565 r5).
      const provenance = derivedNote && !scheduleUnconfirmed
        ? buildScheduleNote({ scheduleSource, derived, scheduleFmt: irrigationFmt, rainSensor: sensorOn, rateTable: table })
        : '';
      const planNote = [planCopy.plan_note, provenance].filter(Boolean).join(' ');
      const planReason = plan.action === 'hold' ? 'plan_hold' : (plan.conditionalOnForecast ? 'plan_conditional' : 'plan_run');
      return {
        shouldSend: true,
        templateKey: TEMPLATE_WEEK_PLAN,
        reason: planReason,
        advice,
        weekPlan: plan,
        restriction,
        // mowingAsk rides only when true, so a plan without the line hashes as before.
        decisionInputs: { ...decisionInputs, rainfallInches7d, et0Inches, rainSource, scheduleSource, scheduleUnconfirmed, ...mowingAskKey(mowingAsk) },
        payload: {
          ...payload,
          // The plan template renders these WITH their unit here (its rows
          // carry no hard-coded inch mark) so an unconfirmed schedule can say
          // so instead of quoting the former home's setting and a total that
          // mixes it with the new home's rain (codex gh-r23).
          irrigation_inches: scheduleUnconfirmed ? 'Not on file — re-enter after your move'
            : priorPlanPartlySkipped ? `${formatInches(priorPlanIrrig)}" (last week's plan — one run under the rain-skip rule)`
            : priorPlanSkipped ? '0" (last week\'s plan — rain-skip rule)'
            : (priorPlanIrrig != null ? `${formatInches(priorPlanIrrig)}" (last week's plan)` : `${irrigationFmt}"`),
          total_inches: scheduleUnconfirmed ? `${rain}" (rain only)`
            : (priorPlanIrrig != null ? `${formatInches(priorPlanTotal)}"` : `${total}"`),
          // "What your grass needs right now" = THIS week's target (the plan's),
          // not the completed week's — they differ at month boundaries and
          // with a different forecast ET₀.
          target_inches: formatInches(plan.targetInches),
          summary_line: lastWeekLine,
          // The conditional plan names the forecast in its own action line.
          forecast_line: plan.conditionalOnForecast ? '' : forecastLine({
            forecastRainInches,
            status: advice.status,
            targetInches: advice.recommendedInchesPerWeek,
          }),
          ...planCopy,
          plan_note: planNote,
        },
      };
    }
    // No legal policy in force (or no target): fall through to the pre-plan
    // template so the customer still hears from us; the sweep counts it.
    return { shouldSend: true, templateKey, reason, advice, payload, weekPlanUnavailable: plan.reasons[0] || 'unavailable' };
  }

  return { shouldSend: true, templateKey, reason, advice, payload };
}

/**
 * RECURRING lawn-care customers: real customer (pipeline stage, not the
 * leads-default `active` flag) + an email and coordinates to work with +
 * REQUIRED recurring-lawn-service evidence.
 *
 * The irrigation columns used to be eligibility filters. As of the owner
 * directive 2026-08-01 they are not: the weekly rainfall number is derived
 * from the customer's own coordinates and is useful on its own, so the whole
 * recurring-lawn book hears from us and the irrigation profile only chooses
 * which of three copy variants they get (advice / tell-us-your-schedule /
 * do-you-have-a-system). Measured 2026-08-01: filtering on the columns
 * reached 3 of 23 otherwise-eligible customers.
 *
 * Owner directive 2026-07-09 (refined): the audience is customers on a
 * recurring lawn program — the monthly / every-6-weeks / bi-monthly lawn
 * cadences — never pest-only members or one-time lawn jobs. The earlier
 * hasCustomerLawnCare mirror accepted a bare real waveguard_tier or a
 * customers.lawn_type as membership, but WaveGuard tiers are SHARED across
 * pest and lawn programs and lawn_type is free-text present on pest-only
 * accounts: 86% of the tier-qualified audience was verified pest-only. So
 * tier and lawn_type are NOT eligibility here, and the turf profile is
 * grass-type corroboration only (resolveGrassType), never a qualifier.
 *
 * The enforceable evidence (validated against prod, without hardcoding
 * cadence names): an UPCOMING live lawn-flavored visit ON A RECURRING
 * SERIES (is_recurring / recurring_parent_id / recurring_pattern — a
 * future one-time lawn job must not qualify, Codex #2954), OR ≥2
 * lawn-flavored visits inside the trailing window — one visit is a
 * one-time job; two or more inside 180 days is a real cadence.
 *
 * Customers who turned email off portal-wide (notification_prefs.email_enabled
 * = false) or opted out of Seasonal Lawn Tips are excluded — this is an
 * optional nudge, not a required notice.
 */
// A recurring lawn program visits at least quarterly; 180 days of slack keeps
// a delayed program customer in while excluding long-churned service.
const LAWN_SERVICE_RECENCY_DAYS = 180;

// Statuses that don't evidence current service: cancelled/skipped/no_show
// plus 'rescheduled' phantom rows (see waveguard-existing-services
// TERMINAL_STATUSES). 'completed' DOES count in the trailing window — a
// recent completed lawn visit is exactly the cadence evidence wanted.
const NON_LIVE_VISIT_STATUSES = ['cancelled', 'skipped', 'no_show', 'rescheduled'];

// Lawn-flavored service_type match. '%waveguard%' is deliberately NOT in
// this set (Codex #2954 r2): WaveGuard Membership / Initial Setup are
// generic specialty rows shared across programs, not lawn visits — a
// lawn service that happens to carry the WaveGuard name still matches
// '%lawn%'.
const LAWN_SERVICE_TYPE_LIKES = ['%lawn%', '%fertiliz%', '%fungicide%', '%turf%'];

// customer_tags value that adds a customer to the Monday email without lawn
// service (see findEligibleCustomers).
const IRRIGATION_EMAIL_OPT_IN_TAG = 'irrigation_email';

// The recurring-lawn-evidence WHERE, shared VERBATIM between the Monday
// sweep's audience (findEligibleCustomers) and the daily audience-gap check
// (findLawnEmailAudienceGaps). Two copies of one predicate diverge — the gap
// check must see exactly the evidence the sender sees, or it reports gaps
// the send doesn't have (or misses ones it does).
// The upcoming-visit branch of the evidence, as a correlated subquery
// builder — used inside recurringLawnEvidenceFilter's whereExists AND as a
// selected EXISTS column by findLawnEmailAudienceGaps (a customer whose only
// evidence is the trailing window has churned; stage/inactive on them is a
// legitimate drop, not a gap — Codex #3209 r1).
function upcomingLawnEvidenceBuilder(todayET) {
  return db('scheduled_services as ss')
    .select(db.raw('1'))
    .whereRaw('ss.customer_id = c.id')
    .whereNotIn('ss.status', NON_LIVE_VISIT_STATUSES)
    // A same-ET-date row already COMPLETED is not upcoming evidence
    // (Codex #2954 r2 P3): without this, a lapsed recurring-marked
    // customer passes on the day of their last visit.
    .whereNot('ss.status', 'completed')
    .where('ss.scheduled_date', '>=', todayET)
    // Recurring-series marker REQUIRED on the upcoming branch
    // (Codex #2954 P2): a future one-time lawn job would otherwise
    // qualify the moment it's booked. The seeder stamps all three
    // markers on series visits; any one of them is proof.
    .where(function recurringMarker() {
      this.where('ss.is_recurring', true)
        .orWhereNotNull('ss.recurring_parent_id')
        .orWhereNotNull('ss.recurring_pattern');
    })
    .where(function serviceTypes() {
      for (const pattern of LAWN_SERVICE_TYPE_LIKES) {
        this.orWhereRaw('LOWER(ss.service_type) LIKE ?', [pattern]);
      }
    });
}

function recurringLawnEvidenceFilter(todayET, lawnServiceCutoff) {
  const lawnLikeSql = LAWN_SERVICE_TYPE_LIKES
    .map(() => 'LOWER(ss2.service_type) LIKE ?')
    .join(' OR ');
  const nonLivePlaceholders = NON_LIVE_VISIT_STATUSES.map(() => '?').join(', ');
  return function recurringLawnService() {
    // REQUIRED recurring-lawn evidence — tier / lawn_type / turf profile
    // never qualify a customer on their own (see the doc block above).
    this.whereExists(upcomingLawnEvidenceBuilder(todayET))
      // …or a demonstrated cadence: ≥2 live lawn-flavored visits inside
      // the TRAILING window — bounded on both sides (pre-push P1: with
      // only the lower bound, two future one-time bookings would count;
      // future visits belong to the recurring-marker branch above).
      // Follow-up CHILD rows are excluded (Codex #2954 r2): a one-time
      // lawn treatment plus its linked follow-up (parent_service_id
      // stamped, same service_type) is still one job, not a cadence;
      // recurring-series children carry recurring_parent_id, never
      // parent_service_id, so real cadences are unaffected.
      .orWhereRaw(
        `(SELECT COUNT(*) FROM scheduled_services ss2
           WHERE ss2.customer_id = c.id
             AND ss2.status NOT IN (${nonLivePlaceholders})
             AND ss2.parent_service_id IS NULL
             AND ss2.scheduled_date >= ?
             AND ss2.scheduled_date <= ?
             AND (${lawnLikeSql})) >= 2`,
        [...NON_LIVE_VISIT_STATUSES, lawnServiceCutoff, todayET, ...LAWN_SERVICE_TYPE_LIKES],
      );
  };
}

// Is ONE customer on a recurring lawn program? The SAME predicate the
// Monday sweep's audience uses (recurringLawnEvidenceFilter): an upcoming
// lawn visit on a recurring series, or ≥2 live lawn visits in the trailing
// window. Gates customer-facing lawn surfaces (Lawn Health card, weather
// lawn advisories) — a single one-time lawn job must NOT qualify there
// (pre-push P1 on the 08-28 portal pass).
async function hasRecurringLawnEvidence(customerId, { now = new Date() } = {}) {
  if (!customerId) return false;
  const todayET = etDateString(now);
  const lawnServiceCutoff = etDateString(addETDays(now, -LAWN_SERVICE_RECENCY_DAYS));
  const row = await db('customers as c')
    .where('c.id', customerId)
    .where(recurringLawnEvidenceFilter(todayET, lawnServiceCutoff))
    .first('c.id');
  return !!row;
}

// Does ONE customer have lawn-service evidence? Gates the portal's Weekly
// Inches field (and the PUT that stores it) — a render/store gate, not a
// send, so it is deliberately BROADER than the Monday sweep's audience: any
// live lawn-flavored visit on or after the trailing cutoff, future visits
// included and no recurring marker required. That is a strict superset of
// recurringLawnEvidenceFilter (both branches imply one such visit) and also
// admits the unstamped-first-visit member class findUnstampedRecurringLawnMembers
// pages for (GH codex P2 on #3557) — that customer must be able to enter
// inches even while the series is still unstamped. Tier / lawn_type remain
// the fast path in routes/property.js. (2026-08-27: a lawn customer's portal
// showed no Inches field on the day of her service.)
async function hasLawnServiceEvidence(customerId, { now = new Date(), conn = db } = {}) {
  if (!customerId) return false;
  const lawnServiceCutoff = etDateString(addETDays(now, -LAWN_SERVICE_RECENCY_DAYS));
  const row = await conn('scheduled_services as ss')
    .where('ss.customer_id', customerId)
    .whereNotIn('ss.status', NON_LIVE_VISIT_STATUSES)
    .where('ss.scheduled_date', '>=', lawnServiceCutoff)
    .where(function serviceTypes() {
      for (const pattern of LAWN_SERVICE_TYPE_LIKES) {
        this.orWhereRaw('LOWER(ss.service_type) LIKE ?', [pattern]);
      }
    })
    .first('ss.id');
  return !!row;
}

// Is ONE customer tagged into the Monday email? The portal's irrigation
// surfaces (Weekly Inches, the watering-plan card the plan push links to)
// accept this too via customerQualifiesForLawnInches — otherwise the email's
// schedule ask and the plan push dead-end for an opted-in customer.
async function hasIrrigationEmailOptIn(customerId, { conn = db } = {}) {
  if (!customerId) return false;
  const row = await conn('customer_tags')
    .where('customer_id', customerId)
    .whereRaw('LOWER(tag) = ?', [IRRIGATION_EMAIL_OPT_IN_TAG])
    .first('id');
  return !!row;
}

async function findEligibleCustomers({ now = new Date(), customerId = null, includeApp = false, conn = db } = {}) {
  const lawnServiceCutoff = etDateString(addETDays(now, -LAWN_SERVICE_RECENCY_DAYS));
  const todayET = etDateString(now);
  return conn('customers as c')
    // LEFT so a recurring-lawn customer who never opened Property Preferences
    // is still reachable — under the old INNER JOIN a missing prefs row made
    // them invisible to the sweep entirely (1 live customer, verified
    // 2026-08-01). Their variant is decided from the columns, which come back
    // null.
    .leftJoin('property_preferences as pp', 'pp.customer_id', 'c.id')
    .leftJoin('customer_turf_profiles as tp', function joinActiveProfile() {
      this.on('tp.customer_id', '=', 'c.id').andOnVal('tp.active', '=', true);
    })
    .leftJoin('notification_prefs as np', 'np.customer_id', 'c.id')
    .where((q) => {
      if (!includeApp) q.whereRaw('np.email_enabled IS DISTINCT FROM false').whereNotNull('c.email');
    })
    // This email IS a seasonal lawn tip — the portal labels seasonal_tips
    // "Watering, mowing height, and care tips for SW Florida" — so the
    // dedicated opt-out is honored too (the SMS tip path gates on the same
    // pref in twilio.js).
    .whereRaw('np.seasonal_tips IS DISTINCT FROM false')
    .where('c.active', true)
    .whereNull('c.deleted_at')
    // Real customers only (whereLiveCustomer semantics, alias-qualified —
    // the shared helper's unqualified columns would be ambiguous against
    // the tp join): customers.active defaults TRUE for lead rows, so
    // pipeline_stage is what separates a customer from a lead.
    .whereIn('c.pipeline_stage', CUSTOMER_STAGES)
    .whereNotNull('c.latitude')
    .whereNotNull('c.longitude')
    // NOTE: irrigation_system / irrigation_inches_per_week are deliberately
    // NOT filters (owner directive 2026-08-01). They select the COPY VARIANT
    // in buildWeeklyEmailDecision — schedule on file gets advice, everyone
    // else gets the same measured rainfall plus the matching ask. Gating on
    // them reached 3 of 23 recurring-lawn customers; the other 20 simply
    // never opened the portal's Property Preferences form.
    // Owner opt-in (2026-09-28): a customer tagged IRRIGATION_EMAIL_OPT_IN_TAG
    // joins without recurring-lawn evidence (a pest-only customer who wants
    // the check-in). Every other clause above still applies. Kept OUT of
    // recurringLawnEvidenceFilter, which also gates lawn-only surfaces and
    // the audience-gap check.
    .where(function lawnOrOptedIn() {
      this.where(recurringLawnEvidenceFilter(todayET, lawnServiceCutoff))
        .orWhereExists(function optInTag() {
          this.select(conn.raw('1'))
            .from('customer_tags as ct')
            .whereRaw('ct.customer_id = c.id')
            .whereRaw('LOWER(ct.tag) = ?', [IRRIGATION_EMAIL_OPT_IN_TAG]);
        });
    })
    // One-customer re-read (the sweep revalidates each candidate at its
    // turn — codex gh-r38): same query, same columns, so the fresh row can
    // never disagree in shape with the audience load.
    .where((q) => { if (customerId) q.where('c.id', customerId); })
    .select(
      'c.id',
      'c.first_name',
      'c.email',
      'c.irrigation_email_contacts',
      'c.service_contact_name',
      'c.service_contact_email',
      'c.service_contact2_name',
      'c.service_contact2_email',
      'c.service_contact3_name',
      'c.service_contact3_email',
      'np.email_enabled',
      'c.latitude',
      'c.longitude',
      'pp.irrigation_inches_per_week',
      'pp.irrigation_system',
      // Rain sensor drives only the derived schedule_note disclosure — the
      // balance itself deliberately assumes the full program ran (which runs
      // a sensor skipped is unknowable; never impute).
      'pp.rain_sensor',
      'pp.irrigation_water_source',
      // Runtime entries — minutes per zone × watering days × head type — the
      // natural-unit schedule @waves/irrigation-runtime converts to inches
      // when the inches column itself is blank.
      'pp.irrigation_run_minutes',
      'pp.watering_days',
      'pp.irrigation_system_type',
      // Sprinkler settings belong to the home they were saved for: a
      // primary-address change stamps irrigation_home_changed_at (address
      // fan-out) and settings saved before it are withheld from the plan
      // until re-saved (codex #3565 gh-r19).
      'pp.irrigation_confirmed_fields',
      'pp.irrigation_home_changed_at',
      // What the customer saved under Mowing: the mowing-days ask shows only when all three are empty.
      'pp.mowing_days', 'pp.mowing_time_of_day', 'pp.mowing_notes', 'pp.sod_laid_on', 'pp.sod_rooted_on',
      conn.raw(RECENT_WATER_IN_VISIT_SQL),
      conn.raw(LAWN_WATERING_VISITS_SQL),
      // A schedule can also have been recorded by a tech rather than typed by
      // the customer (codex #3138 r1 P2). The lawn report already treats
      // portal → turf profile → assessment as one fallback chain
      // (report-data.js buildLawnWaterContext); this sweep must agree with it
      // or we email "we don't have your watering schedule" to someone whose
      // own report displays that very number.
      'c.city',
      'c.address_line1',
      'c.address_line2',
      'c.zip',
      'tp.county as turf_county',
      'tp.municipality as turf_city',
      'tp.irrigation_inches_per_week as turf_irrigation_inches_per_week',
      'tp.irrigation_type as turf_irrigation_type',
      // LATEST non-null reading, and its value is passed through EVEN IF ZERO
      // (codex #3138 r2 P2). Filtering `> 0` inside the subquery would drop a
      // newer "they stopped watering" row and resurrect an older positive
      // schedule; buildIrrigationAdvice already reads zero as a missing
      // profile, which correctly routes them to a setup email.
      // …and only CONFIRMED assessments (codex #3138 r2 P1). `confirmed_by_tech`
      // defaults false, so an in-progress draft would otherwise drive customer
      // email. Every other customer-facing read gates on it the same way
      // (routes/lawn-health.js:191,358). This is a VALIDITY filter, not a value
      // filter — unconfirmed rows are not readings yet, so removing them before
      // ORDER BY is correct and does not reintroduce the skipped-newer-zero bug.
      conn.raw(`(
        SELECT la.irrigation_inches_per_week
          FROM lawn_assessments la
         WHERE la.customer_id = c.id
           AND la.confirmed_by_tech = true
           AND la.irrigation_inches_per_week IS NOT NULL
         ORDER BY la.service_date DESC NULLS LAST, la.created_at DESC
         LIMIT 1
      ) as assessment_irrigation_inches_per_week`),
      'tp.grass_type',
      // Lawn area for the plan's "water you saved" gallons; never defaulted.
      'tp.lawn_sqft as turf_lawn_sqft',
      'c.lawn_type',
    )
    .orderBy('c.id');
}

// Shared customer/home normalization for the sender and saved-plan validation.
// `rateTable` pins the head rate table ('owner' | 'package') the decision is built on: a replay passes the STORED table,
// the sweep pins the live one once per customer. Omitted = a NEW decision: the live gate is read ONCE here, and that one
// table feeds both the move guard below and (through the returned `rateTable`) the decision, so the two can never
// disagree about a runtime near the plausibility ceiling.
function weeklyInputsForCustomer(customer, { weekEnding, weekWeather, priorWeek = null, weekPlanEnabled, planWeekEnd, now, rateTable = undefined, waterSaved = undefined, setupAskQuiet = false, mowingAsk = false, treatment = undefined }) {
  const table = resolveRateTable(rateTable);
  // After a move, every NON-NULL sizing field must have been re-saved
  // (irrigation_confirmed_fields, reset by the move, accrues one field
  // per portal autosave) before any of them sizes an instruction — a
  // single re-saved field, a non-sizing irrigation edit, or the row-wide
  // updated_at never re-confirms the rest (codex gh-r20/r21).
  // The move guard derives with the decision's own table (a replay: the stored one), never a second read of the gate.
  const scheduleUnconfirmed = scheduleUnconfirmedAfterMove(customer, table);
  const priorWeekEvents = priorWeek ? priorWeek.events : null;
  const priorWeekPrescribedInches = priorWeek ? priorWeek.prescribedInches : null;
  return {
    firstName: customer.first_name,
    // Grass type is a property of the LAWN: after a move the profile
    // describes the former yard (Bahia Kc 0.45 vs St. Augustine 0.8
    // changes the target and the hold/run call). Its OWN ledger entry
    // gates it — re-saving the four sizing fields says nothing about
    // the grass, so `scheduleUnconfirmed` clearing must not re-enable
    // the old coefficient (codex gh-r40/r41). Until a turf writer
    // re-establishes it (grass edit, or auto-capture filling a blank
    // profile) the plan sizes from the unknown-grass fallback and the
    // copy says "your lawn".
    grassType: grassConfirmedAfterMove(customer) ? resolveGrassType(customer) : null,
    // Lawn area is a property of the LAWN too: after a move the turf profile describes the former yard until a
    // LAWN-SIZE writer re-establishes it. Its own ledger entry: a grass edit says nothing about the size and a size
    // edit says nothing about the grass (codex #6498 r1 P2). No area ⇒ no gallons sentence.
    lawnSqft: lawnSqftConfirmedAfterMove(customer) ? (customer.turf_lawn_sqft ?? null) : null,
    weekEnding,
    irrigationInchesPerWeek: customer.irrigation_inches_per_week,
    turfIrrigationInchesPerWeek: customer.turf_irrigation_inches_per_week,
    assessmentIrrigationInchesPerWeek: customer.assessment_irrigation_inches_per_week,
    turfIrrigationType: customer.turf_irrigation_type,
    irrigationSystem: customer.irrigation_system,
    irrigationRunMinutes: customer.irrigation_run_minutes,
    wateringDays: customer.watering_days,
    irrigationSystemType: customer.irrigation_system_type,
    // Settings saved BEFORE the home moved describe the former property's
    // sprinkler system. The inputs still ride (so the decision routes to
    // the plan renderer, not the "missing schedule" setup copy — codex
    // gh-r22); the PLAN drops the sizing fields and says why.
    scheduleUnconfirmed,
    priorWeekEvents,
    priorWeekPrescribedInches,
    // The rain-sensor flag describes the former home's controller after a
    // move — trusted again only when the customer re-saves THAT field
    // (its own ledger entry; the sizing fields clearing
    // scheduleUnconfirmed say nothing about the sensor — codex
    // gh-r40/r41).
    rainSensor: rainSensorConfirmedAfterMove(customer) && (customer.rain_sensor === true || customer.rain_sensor === 't'),
    // Phase 2: the water source is home-bound too (its own ledger entry): withheld after a move until re-saved.
    waterSource: waterSourceConfirmedAfterMove(customer) ? (customer.irrigation_water_source || null) : null,
    rainfallInches7d: weekWeather.rainInches,
    et0Inches: weekWeather.et0Inches,
    rainSource: weekWeather.rainSource,
    weekPlanEnabled,
    county: resolveRestrictionCounty({ county: customer.turf_county, profileCity: customer.turf_city, city: customer.city, zip: customer.zip, homeMoved: !!customer.irrigation_home_changed_at, movedAt: customer.irrigation_home_changed_at || null, countyConfirmed: countyConfirmedAfterMove(customer) }),
    home: { addressLine1: customer.address_line1, addressLine2: customer.address_line2, city: customer.city, zip: customer.zip, latitude: customer.latitude, longitude: customer.longitude },
    // The restriction must cover the WHOLE plan week (through this Sunday).
    planWeekEnd,
    rateTable: table,
    // A replay or a published row's re-decide carries the snapshot's frozen "water you saved" block (null for a row
    // without one); a NEW decision leaves the key out so decideWeekPlan reads the live gate once.
    ...(waterSaved !== undefined ? { waterSaved } : {}),
    // Key present only when the ask is held back, so a gate-off decision
    // (and any snapshot hash built from it) stays byte-identical.
    ...(setupAskQuiet === true ? { setupAskQuiet: true } : {}),
    // Likewise only when the mowing ask shows: decided once per customer-week, then frozen.
    ...mowingAskKey(mowingAsk),
    ...verdictGuardKeys(customer, now),
    // A visit whose steps are known lifts that guard and is counted instead.
    ...treatmentInputs(customer, { weekEnding, now, frozen: treatment }),
    now,
  };
}

// Rebuild from frozen weather, then require current settings to yield the
// identical decision. Neither a retry nor a reader may invent a second plan.
function replayWeekPlanForCustomer(snapshot, current) {
  if (!snapshot?.decisionInputs?.home?.addressLine1 || !planBindsToService(snapshot, current)) return null;
  const inputs = JSON.parse(JSON.stringify(snapshot.decisionInputs));
  const replay = buildWeeklyEmailDecision({
    ...weeklyInputsForCustomer(current, {
      weekEnding: dateOnlyString(snapshot.weekEnding),
      weekWeather: { rainInches: inputs.rainfallInches7d, et0Inches: inputs.et0Inches, rainSource: inputs.rainSource },
      priorWeek: { events: inputs.priorWeekEvents, prescribedInches: inputs.priorWeekPrescribedInches },
      weekPlanEnabled: true,
      planWeekEnd: inputs.planWeekEnd,
      now: new Date(snapshot.planAsOf),
      // The stored table, never the live gate: a gate flip after publication must not change a published decision.
      rateTable: storedRateTable(inputs),
      // The stored "water you saved" block (null for a row without one): a gate flip or a lawn-size edit after
      // publication must neither change the sentence nor withhold the plan.
      waterSaved: inputs.waterSaved ?? null,
      // The frozen mowing-ask answer: a mowing edit after publication must not change the email.
      mowingAsk: inputs.mowingAsk === true,
      treatment: publishedTreatment(inputs),
    }),
    forecastRainInches: inputs.forecastRainInches,
    forecastEt0Inches: inputs.forecastEt0Inches,
  });
  if (!replay.shouldSend || !replay.weekPlan) return null;
  // Premise identity was checked above with homesDiffer's street/unit/ZIP
  // rules. Postal-city spelling and formatting must not invalidate that match.
  // In unrestricted mode, county changes do not alter the policy or copy.
  const unrestrictedReplay = snapshot.restriction?.unrestricted === true && replay.restriction?.unrestricted === true;
  const replayInputs = {
    ...JSON.parse(JSON.stringify(replay.decisionInputs)),
    home: inputs.home,
    ...(unrestrictedReplay ? { county: inputs.county } : {}),
  };
  if (!isDeepStrictEqual(replay.weekPlan, snapshot.plan)
    || !isDeepStrictEqual(replayInputs, inputs)) return null;
  return replay;
}

// Grass for the water target: the turf profile's canonical key wins; legacy
// customers without an active profile fall back to free-text customers.lawn_type
// normalized to a canonical key ("Zoysia Empire" → zoysia) so a Bahia/Zoysia
// lawn is not scored against the St. Augustine default.
function resolveGrassType(candidate = {}) {
  return candidate.grass_type || normalizeGrassType(candidate.lawn_type) || null;
}

// Customer-facing grass label. A real grass renders by name ("your St.
// Augustine"); unknown / mixed / missing render as "your lawn" — never "your
// Unknown" (turf profiles can legitimately store grass_type='unknown'), and
// never a named-grass claim we can't back.
const CUSTOMER_GRASS_LABELS = new Set(['st_augustine', 'bermuda', 'zoysia', 'bahia']);
function customerGrassLabel(grassType) {
  const key = String(grassType || '').trim().toLowerCase();
  return CUSTOMER_GRASS_LABELS.has(key) ? grassTypeLabel(key) : 'lawn';
}

async function logEmailAttempt({ customerId, templateKey, status, providerMessageId = null, sentAt = null, failureReason = null, weekEnding }) {
  try {
    await db('customer_interactions').insert({
      customer_id: customerId,
      interaction_type: 'email_outbound',
      subject: `irrigation.weekly email ${status}`,
      body: failureReason
        ? `irrigation.weekly email ${status}: ${failureReason}`
        : `irrigation.weekly email ${status} (week ending ${weekEnding}).`,
      metadata: JSON.stringify({
        customer_id: customerId,
        template_key: templateKey,
        channel: 'email',
        event_type: 'irrigation.weekly',
        week_ending: weekEnding,
        provider_message_id: providerMessageId,
        status,
        sent_at: sentAt,
        failure_reason: failureReason,
      }),
    });
  } catch (err) {
    logger.warn(`[irrigation-weekly-email] audit log failed for ${customerId}: ${err.message}`);
  }
}

// True when this customer's email for the week already reached the provider (any
// recipient, any template: trigger_event_id is the customer-week). Every later step
// of the sweep would end in "deduped" for that customer, after paying for the weather
// and forecast calls. Stamps the plan row the delivery record names, exactly as the
// plan path's own dedupe does. An unreadable record reads as 'pending' (false here),
// so the customer takes the normal path and its own checks.
async function weekEmailAlreadyDelivered(customerId, weekEnding) {
  const prior = await weekPlanDeliveryState({ triggerEventId: `irrigation.weekly:${customerId}:${weekEnding}` });
  if (prior.state !== 'sent') return false;
  if (prior.decisionHash) await markWeekPlanSent({ customerId, weekEnding, decisionHash: prior.decisionHash });
  return true;
}

/**
 * The Monday sweep. Gated: with GATE_IRRIGATION_WEEKLY_EMAIL off it only
 * shadow-logs the candidate count (no weather fetches, no sends) so the
 * pipeline can be watched in prod before going live.
 *
 * Idempotent per customer-week via email_messages.idempotency_key
 * (`irrigation.weekly:<customerId>:<weekEnding>:<recipientHash>`) — a re-run
 * or overlapping deploy tick dedupes inside the template library, and
 * runExclusive in the cron wiring prevents concurrent sweeps.
 */
async function runWeeklyIrrigationEmailSweep({ now = null, clock = null, maxSendAttempts = MAX_SEND_ATTEMPTS_PER_RUN, inProgressRetryMs = IN_PROGRESS_RETRY_MS,
  customerIds = null,
  // The Monday catch-up run (irrigation-weekly-catchup.js) sets this: a customer whose
  // week email already went out is skipped before the weather and forecast calls.
  skipDeliveredBeforeFetch = false,
  // One Open-Meteo second-try budget for the whole run (open-meteo-retry.js).
  openMeteoRetry = createOpenMeteoRetry(),
} = {}) {
  const startedAt = now || new Date();
  // The wall clock is re-read PER CUSTOMER (and again at each queue
  // transition): a degraded provider can drag this sequential sweep hours
  // past the plan window, and a plan decided at 7 a.m. must not dispatch at
  // 2 p.m. when the assigned watering window may already be gone (codex
  // gh-r33). A pinned `now` (tests) freezes the clock unless a `clock` is
  // given.
  const tick = clock || (now ? () => now : () => new Date());
  const weekEnding = lastCompletedWeekEnding(startedAt);
  const weekPlanGate = gateEnvValue('GATE_IRRIGATION_WEEK_PLAN');
  const appPublication = gateEnvValue('GATE_IRRIGATION_APP_PLAN') && weekPlanGate;
  const emailEnabled = isEnabled('irrigationWeeklyEmail');
  // `customerIds` narrows a hand run to those customers (a late send for one the
  // Monday run skipped); the cron passes none. Each must still be eligible.
  const only = Array.isArray(customerIds) ? new Set(customerIds.map(String)) : null;
  const candidates = (await findEligibleCustomers({ now: startedAt, includeApp: appPublication }))
    .filter((c) => !only || only.has(String(c.id)));

  if (!emailEnabled && !appPublication) {
    logger.info(`[irrigation-weekly-email] shadow mode (gate off): ${candidates.length} candidate(s) for week ending ${weekEnding} — no emails sent`);
    return { shadow: true, weekEnding, candidates: candidates.length, sent: 0 };
  }

  const summary = {
    shadow: false,
    weekEnding,
    candidates: candidates.length,
    attempted: 0,
    sent: 0,
    published: 0,
    deduped: 0,
    blocked: 0,
    skipped: { rain_unknown: 0, unknown: 0, missing_email: 0, capped: 0, no_longer_eligible: 0, home_moved_mid_sweep: 0 },
    failed: 0,
    // GATE_IRRIGATION_WEEK_PLAN outcomes (all zero while the gate is off).
    plan: { hold: 0, run: 0, conditional: 0, unavailable: 0, claimed_elsewhere: 0, late_retry: 0, claim_error: 0, window_closed: 0, home_moved: 0 },
  };
  // Plan mode only inside the plan week's MONDAY MORNING window (the cron
  // runs ~7 a.m. ET; PLAN_WINDOW_END_HOUR_ET closes it): a retry later on
  // Monday — after a customer's permitted watering window may have passed —
  // or Tue–Sun cannot know whether the assigned day is gone under a one-day
  // policy, so it must not send an actionable "this week" plan. Those
  // customers get the pre-plan templates (counted as late_retry). Judged
  // per customer from the live clock, never once at sweep start.
  const planWindowOpen = (at) => {
    const { dayOfWeek, hour } = etParts(at);
    return dayOfWeek === 1 && hour < PLAN_WINDOW_END_HOUR_ET;
  };
  // Plan-week horizon: the Sunday after the completed week (ET).
  const planWeekEnd = etDateString(addETDays(new Date(`${weekEnding}T16:00:00Z`), 7));

  const pendingEmails = [];
  // For the rain-unknown bells after the run (irrigation-rain-unknown-alert.js).
  const sentCustomerIds = new Set();
  const rainUnknownCustomerIds = [];
  // Only a customer the email could reach gets a bell: an app-only one (no email, or email
  // off) was never going to be emailed, so there is no missed email to decide on.
  const countSkip = (decision, customer, canEmail) => {
    if (summary.skipped[decision.reason] != null) summary.skipped[decision.reason] += 1;
    else summary.skipped.unknown += 1;
    if (decision.reason === 'rain_unknown' && canEmail) rainUnknownCustomerIds.push(customer.id);
  };
  // Both preparation failures and ambiguous provider outcomes use the same
  // durable delivery reconciliation before releasing a snapshot claim.
  const recordFailure = async (err, customer, snapshotArgs) => {
    // A throw is AMBIGUOUS (sendTemplate can throw after the provider
    // accepted). Reconcile from the durable record: delivered → stamp;
    // definitely not delivered → drop the unsent row so a retry's plan is
    // the one both sent and stored; in flight/unknown → leave it for the
    // next run to reconcile.
    if (snapshotArgs) {
      const prior = await weekPlanDeliveryState({ triggerEventId: snapshotArgs.triggerEventId, idempotencyKey: snapshotArgs.idempotencyKey });
      if (prior.state === 'sent') {
        if (prior.decisionHash) await markWeekPlanSent({ customerId: customer.id, weekEnding, decisionHash: prior.decisionHash });
      } else if (prior.state === null || prior.state === 'blocked') {
        // Never reached the provider / suppressed: definitely not delivered.
        // 'failed' is AMBIGUOUS (the library can mark a row failed when its
        // post-provider status update fails) — the row is retained for a
        // later reconciliation once the delivery webhook repairs the record.
        await discardUnsentWeekPlan({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken });
      }
    }
    summary.failed += 1;
    const reason = sanitizeFailureReason(err);
    logger.error(`[irrigation-weekly-email] send failed for customer ${customer.id}: ${reason}`);
    await logEmailAttempt({
      customerId: customer.id,
      templateKey: 'irrigation.weekly',
      status: 'failed',
      failureReason: reason,
      weekEnding,
    });
  };
  const deliverEmail = async ({ customer, decision, decisionInputs, weekWeather, priorWeek, snapshotArgs, forecastRainInches, forecastEt0Inches, triggerEventId, idempotencyKey }) => {
    // The queue-transition renewal's verdict: true (renewed), false (claim
    // LOST to another worker), null (unreadable after retries) — the abort
    // below is counted by cause, never all as "claimed elsewhere".
    let claimRenewal = null;
    // The plan window closed between this customer's decision and the queue
    // transition: the plan is withheld (an actionable plan must never go
    // out after the cutoff), counted window_closed.
    let windowClosedAtQueue = false;
    // The home moved between this customer's re-read and the queue
    // transition (a fresh irrigation_home_changed_at stamp): the decided
    // plan sized the FORMER home — withhold it (codex gh-r38).
    let homeMovedAtQueue = false;
    // The stamp could not be read at the queue transition: the final home
    // check before a legal/controller instruction must fail CLOSED — the
    // plan is not sent this run (codex gh-r40).
    let stampCheckFailedAtQueue = false;
    try {
      if (summary.attempted >= maxSendAttempts) { summary.skipped.capped += 1; return; }
      if (appPublication) {
        // Publication can prepare the whole audience before email starts.
        // Revalidate delayed work against the current recipient, preferences
        // and property before consuming an attempt or calling the provider.
        const current = (await findEligibleCustomers({ customerId: customer.id, now: tick() }))[0];
        if (!current || String(current.email).trim().toLowerCase() !== String(customer.email).trim().toLowerCase()) {
          summary.skipped.no_longer_eligible += 1;
          return;
        }
        const stampAt = (value) => (value ? new Date(value).getTime() : null);
        if (stampAt(current.irrigation_home_changed_at) !== stampAt(customer.irrigation_home_changed_at)) {
          summary.plan.home_moved += 1;
          return;
        }
        const currentDecision = snapshotArgs
          ? replayWeekPlanForCustomer(snapshotArgs, current)
          : buildWeeklyEmailDecision({
            ...weeklyInputsForCustomer(current, { weekEnding, weekWeather, priorWeek, weekPlanEnabled: false, planWeekEnd, now: decisionInputs.now, rateTable: decisionInputs.rateTable, setupAskQuiet: decisionInputs.setupAskQuiet === true, mowingAsk: decisionInputs.mowingAsk === true }),
            forecastRainInches, forecastEt0Inches,
          });
        if (!currentDecision || !isDeepStrictEqual(currentDecision.payload, decision.payload)) {
          summary.plan.unavailable += 1;
          return;
        }
      }
      // Consume the cap BEFORE the provider call: an error thrown after
      // SendGrid accepts (audit/DB failure) must still count as an attempt.
      summary.attempted += 1;
      // A queued row another worker is about to abort (it lost its claim at
      // the queue transition) collides as EMAIL_SEND_IN_PROGRESS for a
      // moment; this weekly send must not be lost to that window — retry a
      // few times before treating it as in flight (codex gh-r21).
      // `decision` / `snapshotArgs` are read at CALL time: the window-closed
      // re-dispatch below swaps in the pre-plan decision with no snapshot
      // (⇒ no onQueued renewal, no plan category).
      const dispatch = async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await EmailTemplateLibrary.sendTemplate({
        templateKey: decision.templateKey,
        to: String(customer.email).trim(),
        payload: decision.payload,
        recipientType: 'customer',
        recipientId: customer.id,
        triggerEventId,
        idempotencyKey,
        // "plan:<hash>" binds the durable message record to the snapshot it
        // was built from — reconciliation stamps only that row.
        categories: ['irrigation', 'irrigation_weekly', decision.reason, ...(snapshotArgs?.decisionHash ? [planCategory(snapshotArgs.decisionHash)] : [])],
        suppressionGroupKey: SUPPRESSION_GROUP,
        // sendOne must not log the raw SendGrid body (it can echo the
        // recipient address) — this sweep logs sanitizeFailureReason instead.
        suppressProviderErrorLog: true,
        // Renew the snapshot claim on the SAME transition the library's own
        // in-flight lease starts (the queued row), so the two leases can't
        // drift apart across template resolution / suppression checks.
        // Ownership must be VERIFIED at the queue transition: only an
        // explicit `true` renewal dispatches — a lost claim (false) and an
        // unreadable one (null, after retries) both abort inside the
        // library (fail closed; a reclaimed snapshot must never be
        // followed by this worker's older decision).
        onQueued: async () => {
            if (!snapshotArgs?.claimToken) {
              // Every pre-plan fallback rechecks publication at dispatch,
              // including a DB-error fallback or a gate-off, late retry.
              // Unknown availability cannot authorize a contradictory email.
              const available = await hasSentWeekPlan({ customerId: customer.id, weekEnding, includePublished: true });
              if (available === null) stampCheckFailedAtQueue = true;
              return available === false;
            }
            // Re-read the move stamp at dispatch UNDER the property-
            // preferences advisory lock: a plain MVCC read would not wait
            // for an address-change transaction that already holds the lock
            // and is about to commit the new stamp (codex gh-r38/r39) — the
            // lock makes an in-flight move commit first, then the committed
            // stamp is read. A changed stamp means the decision sized the
            // former home — abort the plan. An UNREADABLE check also aborts
            // (fail closed — this is the last home check before a legal
            // instruction; the snapshot stays claimable for a retry —
            // codex gh-r40).
            // The stamp check and the claim renewal run in ONE transaction
            // holding the prefs advisory lock, so a move cannot commit
            // between the check and the renewal (codex gh-r47) — the only
            // remaining window is the provider call itself, which no DB
            // fence can cover.
            let queueVerdict;
            try {
              queueVerdict = await db.transaction(async (trx) => {
                await trx.raw(
                  'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
                  ['property-preferences', String(customer.id)],
                );
                const row = await trx('property_preferences').where({ customer_id: customer.id }).first('irrigation_home_changed_at');
                const stampAt = (v) => (v ? new Date(v).getTime() : null);
                if (stampAt(row?.irrigation_home_changed_at) !== stampAt(customer.irrigation_home_changed_at)) return { moved: true };
                const renewed = await renewWeekPlanClaimWithRetry({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken, conn: trx });
                return { renewed };
              });
            } catch (err) {
              logger.error(`[irrigation-weekly-email] move-stamp re-read failed for ${customer.id} — plan withheld this run: ${err.message}`);
              stampCheckFailedAtQueue = true;
              return false;
            }
            if (queueVerdict.moved) { homeMovedAtQueue = true; return false; }
            // Re-read the clock AFTER the home check: the window-closed
            // fallback rebuilds the pre-plan email from this customer's
            // loaded inputs, so a move that committed before the cutoff
            // must win — otherwise the fallback quotes the former home's
            // rainfall and schedule (codex gh-r33/r42).
            if (!planWindowOpen(tick())) { windowClosedAtQueue = true; return false; }
            claimRenewal = queueVerdict.renewed;
            return claimRenewal === true;
          },
            });
          } catch (err) {
            if (err?.code !== 'EMAIL_SEND_IN_PROGRESS' || attempt >= IN_PROGRESS_RETRIES) throw err;
            await new Promise((resolve) => setTimeout(resolve, inProgressRetryMs));
          }
        }
      };
      let result = await dispatch();

      if (result.aborted && windowClosedAtQueue && snapshotArgs?.published) {
        summary.plan.window_closed += 1;
        if (!result.providerAttempted) summary.attempted -= 1;
        return;
      }
      if (result.aborted && windowClosedAtQueue) {
        // The cutoff passed while this send waited on the provider: the
        // plan is withheld and its unsent snapshot discarded (this worker's
        // claim). The week's check-in still goes out NOW on the safe
        // pre-plan template — the Monday cron is the only scheduled run, so
        // a "later run" would never come for a slow sweep's tail (codex
        // gh-r35). The aborted row is a pre-provider failure the library
        // retries under the same idempotency key.
        summary.plan.window_closed += 1;
        logger.warn(`[irrigation-weekly-email] plan window closed before dispatch for ${customer.id}/${weekEnding} — plan withheld, sending the pre-plan email`);
        await discardUnsentWeekPlan({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken });
        decision = buildWeeklyEmailDecision({ ...decisionInputs, forecastRainInches, forecastEt0Inches, weekPlanEnabled: false });
        snapshotArgs = null;
        windowClosedAtQueue = false;
        if (!decision.shouldSend) {
          summary.attempted -= 1; // the aborted attempt never reached the provider
          if (summary.skipped[decision.reason] != null) summary.skipped[decision.reason] += 1;
          else summary.skipped.unknown += 1;
          return;
        }
        result = await dispatch();
      }

      // Idempotency-dedupe and suppression short-circuit inside the library
      // BEFORE any SendGrid call — refund the budget so a long run of
      // already-sent/suppressed rows cannot starve the rest of the list. The
      // library marks results that DID reach the provider this call
      // (providerAttempted) — those keep their attempt even when reported as
      // deduped (webhook/supersede races), as does a thrown error.
      if ((result.deduped || result.blocked || result.aborted) && !result.providerAttempted) summary.attempted -= 1;

      // The claim renewal at the queue transition found this worker no
      // longer owns the snapshot (an overlapping sweep replaced it): the
      // library aborted before dispatch — nothing to stamp, and the discard
      // is the new owner's to make (codex gh-r20).
      if (result.aborted) {
        if (stampCheckFailedAtQueue) {
          // Ops exception, not a resolved race: nothing was sent, the unsent
          // snapshot stays claimable past its lease for a retry.
          summary.plan.claim_error += 1;
          return;
        }
        if (homeMovedAtQueue) {
          // The plan was decided for the former home: discard its unsent
          // snapshot and send nothing this run — every loaded input (county,
          // coordinates, schedule) is about the old premise, so no template
          // built from them is safe. The move stamp itself already routes
          // the customer to the reconfirm flow.
          summary.plan.home_moved += 1;
          logger.warn(`[irrigation-weekly-email] home moved before dispatch for ${customer.id}/${weekEnding} — plan withheld`);
          await discardUnsentWeekPlan({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken });
          return;
        }
        if (claimRenewal === null) {
          // Unreadable renewal even after retries: NOT evidence of another
          // owner. Fail closed on the send, but say so — this customer's
          // plan week is an ops exception, not a resolved race (hook P1 on
          // 45beb0731). The unsent snapshot stays claimable past its lease.
          summary.plan.claim_error += 1;
          logger.error(`[irrigation-weekly-email] claim renewal unreadable for ${customer.id}/${weekEnding} — plan email not sent this run`);
          return;
        }
        summary.plan.claimed_elsewhere += 1;
        return;
      }

      if (snapshotArgs) {
        if (result.sent && (!result.deduped || result.providerAttempted)) {
          // The email built from THIS decision reached the provider (including
          // the accepted-then-superseded race reported as
          // sent+deduped+providerAttempted). Pre-send write may have failed
          // transiently — one more try, then stamp by this decision's hash.
          const hash = snapshotArgs.decisionHash || (await persistWeekPlan(snapshotArgs)).hash;
          // The writer rejects a missing hash. Retry one transient stamp
          // failure; the durable delivery record still permits reconciliation.
          const stamped = await markWeekPlanSent({ customerId: customer.id, weekEnding, decisionHash: hash, claimToken: snapshotArgs.claimToken });
          if (!stamped) await markWeekPlanSent({ customerId: customer.id, weekEnding, decisionHash: hash, claimToken: snapshotArgs.claimToken });
        } else if (result.deduped) {
          // Deduped without a provider attempt: the durable record decides,
          // and only the row it names is stamped.
          const prior = await weekPlanDeliveryState({ triggerEventId, idempotencyKey });
          if (prior.state === 'sent' && prior.decisionHash) {
            await markWeekPlanSent({ customerId: customer.id, weekEnding, decisionHash: prior.decisionHash });
          }
        } else {
          // Blocked / not sent: this decision was never delivered.
          await discardUnsentWeekPlan({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken });
        }
      }

      if (result.deduped) {
        summary.deduped += 1;
      } else if (result.sent) {
        summary.sent += 1;
        sentCustomerIds.add(String(customer.id));
        await logEmailAttempt({
          customerId: customer.id,
          templateKey: decision.templateKey,
          status: 'sent',
          providerMessageId: result.message?.provider_message_id || null,
          sentAt: result.message?.sent_at || null,
          weekEnding,
        });
      } else if (result.blocked) {
        summary.blocked += 1;
      } else {
        summary.failed += 1;
        await logEmailAttempt({
          customerId: customer.id,
          templateKey: decision.templateKey,
          status: 'failed',
          failureReason: sanitizeFailureReason({ message: result.reason || result.message?.error_message || 'email_not_sent' }),
          weekEnding,
        });
      }
    } catch (err) {
      await recordFailure(err, customer, snapshotArgs);
    }
  };

  for (let customer of candidates) {
    if (summary.attempted >= maxSendAttempts && !appPublication) {
      summary.skipped.capped += 1;
      continue;
    }
    // The audience row was loaded once at sweep start; with per-customer
    // weather + provider calls a late candidate's row can be HOURS stale —
    // an address change in between would send the former home's exact
    // legal/controller plan (codex gh-r38). Re-read this customer through
    // the SAME query at their turn; a customer no longer eligible (moved
    // out of evidence, opted out, deleted) is skipped, and an unreadable
    // re-read keeps the loaded row (the queue-transition stamp check below
    // still guards the plan path).
    try {
      const fresh = await findEligibleCustomers({ now: tick(), customerId: customer.id, includeApp: appPublication });
      if (!fresh.length) { summary.skipped.no_longer_eligible += 1; continue; }
      // A move stamp that CHANGED since the audience load means this row is
      // mid-transition: the address paths clear and re-geocode coordinates
      // asynchronously AFTER the stamping transaction, so the re-read can
      // carry the new address with the former home's lat/lng — weather for
      // the old premise under the new address (codex gh-r45). Skip the
      // customer this run; a long-settled move (same stamp in both reads)
      // has settled coordinates too.
      const stampMsAt = (v) => (v ? new Date(v).getTime() : null);
      if (stampMsAt(fresh[0].irrigation_home_changed_at) !== stampMsAt(customer.irrigation_home_changed_at)) {
        summary.skipped.home_moved_mid_sweep += 1;
        logger.warn(`[irrigation-weekly-email] home moved mid-sweep for ${customer.id} — skipped this run`);
        continue;
      }
      customer = fresh[0];
    } catch (err) {
      logger.warn(`[irrigation-weekly-email] candidate re-read failed for ${customer.id}: ${err.message}`);
      if (appPublication) { summary.failed += 1; continue; }
    }
    // Hoisted so the catch can discard a pre-send snapshot when the send throws.
    let snapshotArgs = null;
    // THIS customer's clock reading: the window verdict and the snapshot's
    // planAsOf come from it, not from the sweep's start time.
    const planAsOf = tick();
    const isMondayET = planWindowOpen(planAsOf);
    const weekPlanEnabled = weekPlanGate && isMondayET;
    try {
      const canEmail = emailEnabled && customer.email_enabled !== false && isEmailLike(customer.email);
      if (!canEmail && !appPublication) {
        summary.skipped.missing_email += 1;
        continue;
      }

      const saved = appPublication ? await loadCurrentWeekPlan(customer.id, { now: planAsOf, strict: true }) : null;
      if (saved?.sentAt) { summary.deduped += 1; continue; }
      // Publication freezes this week's weather and decision. Even a later
      // email attempt consumes those inputs, after validating current settings.
      if (saved && (!weekPlanEnabled || !replayWeekPlanForCustomer(saved, customer))) {
        summary.plan.unavailable += 1;
        continue;
      }
      if (skipDeliveredBeforeFetch && !saved && await weekEmailAlreadyDelivered(customer.id, weekEnding)) {
        summary.deduped += 1;
        continue;
      }
      const frozen = saved?.decisionInputs;
      const weekWeather = frozen
        ? { rainInches: frozen.rainfallInches7d, et0Inches: frozen.et0Inches, rainSource: frozen.rainSource }
        : await fetchServiceWeekWeather({ latitude: customer.latitude, longitude: customer.longitude, serviceDate: weekEnding, openMeteoRetry });
      const priorWeek = frozen ? { events: frozen.priorWeekEvents, prescribedInches: frozen.priorWeekPrescribedInches }
        : weekPlanEnabled ? await loadPriorWeekPlan({ customerId: customer.id, weekEnding, home: { addressLine1: customer.address_line1, addressLine2: customer.address_line2, city: customer.city, zip: customer.zip } }) : null;
      const decisionInputs = weeklyInputsForCustomer(customer, {
        weekEnding, weekWeather, priorWeek, weekPlanEnabled, planWeekEnd, now: saved ? new Date(saved.planAsOf) : planAsOf,
        // A published row keeps the table it was decided on; a new decision pins today's gate once for every pass below.
        rateTable: frozen ? storedRateTable(frozen) : resolveRateTable(),
        // Likewise the frozen "water you saved" block (null for a published row without one).
        waterSaved: frozen ? (frozen.waterSaved ?? null) : undefined,
        // A published row keeps its own answer; a new decision asks the history once.
        setupAskQuiet: frozen ? frozen.setupAskQuiet === true
          : !setupAskDue(await loadSetupAskHistory({ customerId: customer.id, weekEnding }), tick()),
        mowingAsk: frozen ? frozen.mowingAsk === true : await mowingAskLive(customer, { weekEnding, now: tick() }),
        treatment: publishedTreatment(frozen),
      });
      // Replay already validated this premise and the current settings. Keep
      // its saved spelling so a formatting edit cannot change the claim hash.
      if (frozen) decisionInputs.home = frozen.home;
      // Decide from last week's balance FIRST — the forecast only fills an
      // optional copy line and never changes shouldSend, so skipped customers
      // (balanced / rain-unknown) must not cost an Open-Meteo forecast call.
      let decision = buildWeeklyEmailDecision(decisionInputs);
      if (!decision.shouldSend) {
        countSkip(decision, customer, canEmail);
        continue;
      }
      const upcoming = frozen ? { rainInches: frozen.forecastRainInches, et0Inches: frozen.forecastEt0Inches } : await fetchUpcomingWeekForecast({
        latitude: customer.latitude,
        longitude: customer.longitude,
        // Plan mode only: the plan week ends the Sunday after the completed
        // week. The legacy templates keep their seven-day window — their
        // forecast_line says "over the next 7 days".
        horizonEnd: weekPlanEnabled ? planWeekEnd : null,
        now: planAsOf,
        openMeteoRetry,
      });
      const forecastRainInches = upcoming ? upcoming.rainInches : null;
      const forecastEt0Inches = upcoming ? upcoming.et0Inches : null;
      decision = buildWeeklyEmailDecision({ ...decisionInputs, forecastRainInches, forecastEt0Inches });
      // Defensive recheck — today the forecast only reroutes a deficit to the
      // on-track template (still a send), but a no-send here must be counted.
      if (!decision.shouldSend) {
        countSkip(decision, customer, canEmail);
        continue;
      }

      // Same bounded per-recipient token as appointment-email so the key fits
      // email_messages.idempotency_key even for long addresses.
      const recipientToken = crypto.createHash('sha256')
        .update(String(customer.email).trim().toLowerCase())
        .digest('hex')
        .slice(0, 16);
      const idempotencyKey = `irrigation.weekly:${customer.id}:${weekEnding}:${recipientToken}`;
      const triggerEventId = `irrigation.weekly:${customer.id}:${weekEnding}`;

      // One email per customer-week, plan or legacy, WHATEVER the gate reads
      // now: a late retry (plan mode off, or the kill switch unset after
      // Monday's plan went out) must not send a second, contradicting email
      // on a new recipient key (email change, customer merge) — hook P1 on
      // 41705b745: gating this on weekPlanGate let a gate-off retry bypass
      // the customer-week dedupe.
      if (!decision.weekPlan) {
        const alreadySentLegacyPath = await hasSentWeekPlan({ customerId: customer.id, weekEnding, includePublished: true });
        const priorLegacyPath = alreadySentLegacyPath === true ? { state: 'sent' } : await weekPlanDeliveryState({ triggerEventId, idempotencyKey });
        if (alreadySentLegacyPath === true || priorLegacyPath.state === 'sent') {
          summary.deduped += 1;
          continue;
        }
        if (priorLegacyPath.state === 'pending') {
          // In flight, or a post-provider failure the webhook has not yet
          // repaired: the plan may already be in the inbox — never a second,
          // contradicting pre-plan email on top of it.
          summary.plan.claimed_elsewhere += 1;
          continue;
        }
      }

      if (decision.weekPlan) {
        const p = decision.weekPlan;
        summary.plan[p.action === 'hold' ? 'hold' : (p.conditionalOnForecast ? 'conditional' : 'run')] += 1;
        // Exactness, decided from the durable email record, never from a
        // return shape: if a prior run already delivered this week's email,
        // the unsent row (that run's pre-send write) is the plan the customer
        // has — stamp it and never replace it. In flight/unknown → touch
        // nothing. Otherwise write THIS decision (replacing only an unsent
        // row) and stamp it after the provider accepts.
        snapshotArgs = { customerId: customer.id, weekEnding, planAsOf: saved?.planAsOf || planAsOf, decisionInputs: decision.decisionInputs, restriction: decision.restriction, plan: p, idempotencyKey, triggerEventId };
        // One plan per customer-week. A SENT snapshot with a different
        // idempotency key (the customer changed email mid-week) means the
        // week's email already went out — never send a second, possibly
        // different, plan to the new address.
        const alreadySent = await hasSentWeekPlan({ customerId: customer.id, weekEnding });
        if (alreadySent === true) {
          summary.deduped += 1;
          continue;
        }
        if (alreadySent === null) {
          // Unreadable snapshot table is not proof of a sent row — but the
          // durable customer-week email record still is: a delivered or
          // in-flight plan email stops this run (an email change must not
          // earn a second, contradicting message). Otherwise the week's
          // email still goes out on the pre-plan template.
          const priorUnreadable = await weekPlanDeliveryState({ triggerEventId, idempotencyKey });
          if (priorUnreadable.state === 'sent') { summary.deduped += 1; continue; }
          if (priorUnreadable.state === 'pending') { summary.plan.claimed_elsewhere += 1; continue; }
          summary.plan.claim_error += 1;
          decision = buildWeeklyEmailDecision({ ...decisionInputs, forecastRainInches, forecastEt0Inches, weekPlanEnabled: false });
          snapshotArgs = null;
        }
        const prior = snapshotArgs ? await weekPlanDeliveryState({ triggerEventId, idempotencyKey }) : { state: 'pending' };
        if (!snapshotArgs) {
          // fell back above — nothing to claim
        } else if (prior.state === 'sent') {
          // Delivered by an earlier run: stamp exactly the row its record
          // names (none named → the report stays without a plan) and STOP —
          // one email per customer-week, whatever the recipient key now is
          // (an address change must not earn a second plan).
          if (prior.decisionHash) await markWeekPlanSent({ customerId: customer.id, weekEnding, decisionHash: prior.decisionHash });
          summary.deduped += 1;
          continue;
        } else if (prior.state !== 'pending') {
          const claim = await persistWeekPlan(snapshotArgs);
          snapshotArgs.claimToken = claim.claimToken;
          if (claim.error && saved) { summary.plan.claim_error += 1; continue; }
          if (claim.error) {
            // A snapshot DB error is not contention: the week's email still
            // goes out on the pre-plan template (a Tuesday retry could not
            // restore a Monday-only plan), counted separately.
            summary.plan.claim_error += 1;
            decision = buildWeeklyEmailDecision({ ...decisionInputs, forecastRainInches, forecastEt0Inches, weekPlanEnabled: false });
            snapshotArgs = null;
          } else if (!claim.claimed) {
            // Another worker holds the customer-week (overlapping sweeps) or
            // the row is already sent — that worker's decision is the one
            // sent AND stored; this one must not send a second plan.
            summary.plan.claimed_elsewhere += 1;
            continue;
          } else {
            snapshotArgs.decisionHash = claim.hash;
          }
        } else {
          // In flight elsewhere: touch nothing, send nothing.
          summary.plan.claimed_elsewhere += 1;
          continue;
        }
      } else if (decision.weekPlanUnavailable) {
        summary.plan.unavailable += 1;
      } else if (weekPlanGate && !isMondayET) {
        summary.plan.late_retry += 1;
      }
      if (snapshotArgs && appPublication) {
        // Publish under the existing property lock. Re-read the whole eligible
        // customer and replay the saved decision while the lock fences moves
        // and preference edits; clock and rollout gates are checked last.
        const published = await db.transaction(async (trx) => {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(customer.id)]);
          const current = (await findEligibleCustomers({ customerId: customer.id, now: tick(), includeApp: true, conn: trx }))[0];
          const snapshot = { ...snapshotArgs, plan: decision.weekPlan };
          if (!current || !replayWeekPlanForCustomer(snapshot, current)) return false;
          const stampAt = (v) => (v ? new Date(v).getTime() : null);
          if (stampAt(current.irrigation_home_changed_at) !== stampAt(customer.irrigation_home_changed_at)) return false;
          const at = tick();
          if (!planWindowOpen(at) || !gateEnvValue('GATE_IRRIGATION_APP_PLAN') || !gateEnvValue('GATE_IRRIGATION_WEEK_PLAN')) return 'email_only';
          if (!samePolicy(snapshot.restriction, currentRestrictionPolicy(at, { county: snapshot.decisionInputs.county, horizonEnd: planWeekEnd }))) return false;
          return (await trx('irrigation_week_plans')
            .where({ customer_id: customer.id, week_ending: weekEnding, claim_token: snapshotArgs.claimToken, decision_hash: snapshotArgs.decisionHash })
            .update({ published_at: trx.raw('COALESCE(published_at, ?)', [at]), updated_at: trx.fn.now() })) > 0;
        });
        if (published === 'email_only') {
          // Valid property inputs still support the independent pre-plan
          // email when app publication loses its Monday window or gate.
          // The queue-time availability check protects any earlier plan.
          summary.plan.unavailable += 1;
          await discardUnsentWeekPlan({ customerId: customer.id, weekEnding, claimToken: snapshotArgs.claimToken });
          decision = buildWeeklyEmailDecision({ ...decisionInputs, forecastRainInches, forecastEt0Inches, weekPlanEnabled: false });
          snapshotArgs = null;
        } else if (published) {
          snapshotArgs.published = true;
          if (!saved?.publishedAt) summary.published += 1;
        } else { summary.plan.unavailable += 1; continue; }
      }
      // An unavailable plan never falls into an email-only template when
      // email is disabled. Publication does not consume the email send cap.
      if (!canEmail || !decision.shouldSend) continue;
      const email = { customer, decision, decisionInputs, weekWeather, priorWeek, snapshotArgs, forecastRainInches, forecastEt0Inches, triggerEventId, idempotencyKey };
      if (appPublication) pendingEmails.push(email);
      else await deliverEmail(email);
    } catch (err) {
      await recordFailure(err, customer, snapshotArgs);
    }
  }

  // Every publishable snapshot is durable before an email provider can delay
  // the sweep. Legacy email-only runs still deliver at each customer's turn.
  for (const email of pendingEmails) await deliverEmail(email);

  logger.info(
    `[irrigation-weekly-email] week ending ${weekEnding}: ${summary.candidates} candidate(s), `
    + `${summary.sent} sent, ${summary.deduped} deduped, ${summary.blocked} suppressed, `
    + `${summary.skipped.rain_unknown} rain-unknown, ${summary.failed} failed`,
  );
  // The office hears about each rain-unknown skip; a customer emailed now closes theirs.
  await require('./irrigation-rain-unknown-alert').settleRainUnknownAlerts({ sentCustomerIds, rainUnknownCustomerIds, weekEnding });
  return summary;
}

/**
 * Recurring-lawn customers who would MISS the Monday email — the complement
 * of findEligibleCustomers over the SAME evidence predicate
 * (recurringLawnEvidenceFilter), so this check cannot diverge from the send.
 * The audience is computed at send time, so there is no enrollment list to
 * reconcile; the only drift class is a customer WITH recurring-lawn evidence
 * failing a prerequisite. Returns ONLY pageable gaps (Codex #3209 r1):
 *  - Opted-out customers (email_enabled / seasonal_tips = false) never
 *    appear — this email is optional; their other missing fields are not
 *    defects to fix for a send they declined.
 *  - Prerequisites use the SEND PATH's validators, not null checks: an
 *    unusable email ('not-an-email') or non-finite coordinates would pass
 *    selection and then be skipped by the sender — those are gaps too.
 *  - Stage/inactive failures page only with LIVE FUTURE recurring evidence;
 *    trailing-window-only evidence on a non-customer stage is legitimate
 *    churn, not something to "fix".
 */
async function findLawnEmailAudienceGaps({ now = new Date() } = {}) {
  const lawnServiceCutoff = etDateString(addETDays(now, -LAWN_SERVICE_RECENCY_DAYS));
  const todayET = etDateString(now);
  const rows = await db('customers as c')
    .leftJoin('notification_prefs as np', 'np.customer_id', 'c.id')
    .whereNull('c.deleted_at')
    .where(recurringLawnEvidenceFilter(todayET, lawnServiceCutoff))
    .select(
      'c.id', 'c.first_name', 'c.last_name', 'c.email', 'c.latitude', 'c.longitude',
      'c.active', 'c.pipeline_stage',
      db.raw('(np.email_enabled IS DISTINCT FROM false) as email_pref_ok'),
      db.raw('(np.seasonal_tips IS DISTINCT FROM false) as tips_pref_ok'),
      db.raw('exists(?) as has_future_evidence', [upcomingLawnEvidenceBuilder(todayET)]),
    );
  const gaps = [];
  for (const r of rows) {
    // Intentional opt-out: never pageable, whatever else is missing.
    if (!r.email_pref_ok || !r.tips_pref_ok) continue;
    const isCustomer = CUSTOMER_STAGES.includes(r.pipeline_stage) && r.active === true;
    // Trailing-window evidence on a non-customer = churn, a legitimate drop.
    if (!isCustomer && !r.has_future_evidence) continue;
    const fixable = [];
    if (!isCustomer) {
      if (!CUSTOMER_STAGES.includes(r.pipeline_stage)) fixable.push(`pipeline_stage=${r.pipeline_stage}`);
      if (r.active !== true) fixable.push('inactive');
    }
    // Mirror the sender's own validators: it skips non-email-like addresses
    // (isEmailLike) and can't fetch weather without finite coordinates
    // (numberOrNull) — a non-null-but-unusable value is still a gap. 0,0 is
    // a failed geocode (the Gulf of Guinea, never a Waves property):
    // fetchServiceWeekWeather returns empty weather for it, so the sender
    // selects and then silently skips the customer as rain_unknown — that
    // guard must count as a gap here too.
    if (!isEmailLike(r.email)) fixable.push(r.email ? 'unusable_email' : 'no_email');
    const lat = numberOrNull(r.latitude);
    const lng = numberOrNull(r.longitude);
    if (lat == null || lng == null) fixable.push('no_coordinates');
    else if (lat === 0 && lng === 0) fixable.push('placeholder_coordinates');
    if (fixable.length === 0) continue;
    gaps.push({
      customerId: r.id,
      name: [r.first_name, r.last_name].filter(Boolean).join(' '),
      fixable,
    });
  }
  return gaps;
}

// Membership evidence is AUTHORITATIVE CURRENT STATE — the same
// hasMembership predicate the membership lifecycle emails key off (extracted
// to services/membership-state.js, one shared copy). Email history was
// deliberately abandoned as evidence here (codex #3341 r4 + pre-push P1
// chain): email_messages rows are delivery artifacts — senders skip when the
// address is missing/invalid — so a no-email member (exactly the class a gap
// check exists to find) never accumulates email evidence, cancellation
// leaves started rows behind, and reactivation emits a different key. The
// customers row is current-state truth for all of those at once.

/**
 * Membership-evidence gap leg (owner ruling 2026-08-10). The evidence-based
 * gap check above shares the sender's predicate BY DESIGN, which leaves one
 * blind spot: a customer whose CURRENT state says recurring member
 * (hasMembership on the customers row — real tier or paid monthly rate,
 * excluding auto-derived label-only rows) but whose lawn visits were never
 * stamped as a recurring series and who has no demonstrated cadence yet. They fail the evidence filter, so the Monday
 * sweep AND findLawnEmailAudienceGaps are both blind to them — indefinitely,
 * not just for one week (verified live 2026-08-10: a new member's first lawn
 * visit booked as a one-time, no future row). This leg pages that class; the
 * fix is operational (book/stamp their series) — it never widens the send
 * audience itself.
 *
 * Membership evidence alone is deliberately NOT lawn evidence (memberships
 * span pest and lawn programs), so the leg also requires a live lawn-flavored
 * visit on or after the trailing cutoff — future visits included, since an
 * unstamped future one-time booking is exactly the "stamp the series" case.
 * A pest-only member with a single one-time lawn add-on can page here; that
 * is an accepted false positive (one dismissible card) — the alternative is
 * a real member silently excluded forever.
 */
async function findUnstampedRecurringLawnMembers({ now = new Date() } = {}) {
  const lawnServiceCutoff = etDateString(addETDays(now, -LAWN_SERVICE_RECENCY_DAYS));
  const todayET = etDateString(now);
  const lawnLikeSql = LAWN_SERVICE_TYPE_LIKES
    .map(() => 'LOWER(ss3.service_type) LIKE ?')
    .join(' OR ');
  const nonLivePlaceholders = NON_LIVE_VISIT_STATUSES.map(() => '?').join(', ');
  const rows = await db('customers as c')
    .leftJoin('notification_prefs as np', 'np.customer_id', 'c.id')
    .whereNull('c.deleted_at')
    // Only live customers: a churned/lead-stage member with unstamped visits
    // is not a send-audience loss (stage alone already excludes them).
    .whereIn('c.pipeline_stage', CUSTOMER_STAGES)
    .where('c.active', true)
    // NOT already visible to the sweep (or to the evidence-based gap legs,
    // which cover everything this filter admits).
    .whereNot(recurringLawnEvidenceFilter(todayET, lawnServiceCutoff))
    // A live lawn-flavored visit since the trailing cutoff (no upper bound —
    // an unstamped FUTURE one-time lawn booking is still this class).
    .whereRaw(
      `EXISTS (SELECT 1 FROM scheduled_services ss3
         WHERE ss3.customer_id = c.id
           AND ss3.status NOT IN (${nonLivePlaceholders})
           AND ss3.scheduled_date >= ?
           AND (${lawnLikeSql}))`,
      [...NON_LIVE_VISIT_STATUSES, lawnServiceCutoff, ...LAWN_SERVICE_TYPE_LIKES],
    )
    // …plus a coarse SQL prefilter for membership state; the EXACT rule
    // (tier-key normalization, non-membership labels, auto-derived
    // label-only rows) runs in JS below via the shared hasMembership /
    // isAutoDerivedTierLabelRow predicates — never a SQL re-implementation
    // that could diverge from them.
    .where(function membershipStatePrefilter() {
      this.whereNotNull('c.waveguard_tier').orWhere('c.monthly_rate', '>', 0);
    })
    .select(
      'c.id', 'c.first_name', 'c.last_name', 'c.email', 'c.latitude', 'c.longitude',
      // Fields the exact membership predicates below read.
      'c.waveguard_tier', 'c.monthly_rate', 'c.waveguard_tier_source', 'c.billing_mode',
      // Read by the shared whole-account hold rule below.
      'c.service_paused_at', 'c.service_pause_reason',
      db.raw('(np.email_enabled IS DISTINCT FROM false) as email_pref_ok'),
      db.raw('(np.seasonal_tips IS DISTINCT FROM false) as tips_pref_ok'),
      // The most recent visit evidencing the class, so the watchdog can key
      // its dedupe to the OFFENDING BOOKING (codex #3341 r3 P2): a customer
      // fixed once and regressed later — stamped series cancelled, replaced
      // by another one-time — carries a new visit id and pages again,
      // while the same unresolved card stays deduped day after day.
      db.raw(
        `(SELECT ss4.id FROM scheduled_services ss4
           WHERE ss4.customer_id = c.id
             AND ss4.status NOT IN (${nonLivePlaceholders})
             AND ss4.scheduled_date >= ?
             AND (${lawnLikeSql.replace(/ss3\./g, 'ss4.')})
           ORDER BY ss4.scheduled_date DESC, ss4.id DESC LIMIT 1) as trigger_visit_id`,
        [...NON_LIVE_VISIT_STATUSES, lawnServiceCutoff, ...LAWN_SERVICE_TYPE_LIKES],
      ),
    );
  // Lazy requires: self-booking-plan-sync is a heavy module and this leg
  // runs once per daily watchdog tick.
  const { hasMembership } = require('./membership-state');
  const { isAutoDerivedTierLabelRow } = require('./self-booking-plan-sync');
  const { resolveBillingLane } = require('./billing-lane');
  const { isCustomerServiceHeld } = require('./series-customer-eligibility');
  const gaps = [];
  // A whole-account hold (a paused plan, owner 2026-10-28) is never pageable:
  // a held account is not expected to have a recurring series booked, so
  // "stamp the series" is not the fix (it paged 2026-09-12 for a customer
  // paused 2026-09-11). Same shared rule the series top-up uses — an
  // 'autopay_final_failure' pause stops only the dues cron, visits continue,
  // so it still pages; an unset/unknown reason fails closed as a hold.
  // Intentional opt-out: never pageable, same rule as the evidence legs.
  // Membership must hold under the EXACT shared predicates: hasMembership
  // (real tier or paid monthly rate) minus auto-derived label-only rows —
  // the same pairing the lifecycle emails use (admin-customers.js) — and
  // the resolved billing lane must not be one_time (codex #3341 r5 P2):
  // an explicit one_time lane means NO recurring relationship no matter
  // what tier/rate values linger on the row, the same lane gate
  // sendMembershipStarted suppresses on. resolveBillingLane is the
  // existing resolver; per_visit/per_application stay in — a real tier
  // billed at completion IS an ongoing plan.
  for (const r of rows.filter((row) => row.email_pref_ok && row.tips_pref_ok
    && !isCustomerServiceHeld(row)
    && hasMembership(row) && !isAutoDerivedTierLabelRow(row)
    && resolveBillingLane(row).mode !== 'one_time')) {
    // Same prerequisite validators as findLawnEmailAudienceGaps (codex
    // #3341 r1 P2): stamping the series makes the customer evidence-
    // positive, but the SENDER still skips an unusable email or bad
    // coordinates — one card must list everything standing between the
    // customer and Monday, or the operator fixes half and gets paged
    // again by the evidence leg on a later run.
    const fixable = ['no_recurring_marked_lawn_visit'];
    if (!isEmailLike(r.email)) {
      fixable.push(r.email ? 'unusable_email' : 'no_email');
    } else {
      // Active suppressions block sendTemplate even after stamping (codex
      // #3341 r2 P2) — evaluated with the sender's OWN gate on this
      // sweep's stream, never a copy of its rules. ALL applicable rows are
      // inspected (r3 P2: several can be active at once, and an arbitrary
      // first match let a bounce mask a coexisting opt-out): any consent
      // suppression (do_not_email, spam_complaint, unsubscribes incl.
      // group-scoped) wins — the customer's own choice is never pageable,
      // same rule as the prefs opt-outs above. Only a pure bounce rides
      // the card as a fixable deliverability failure (the bounce-rescue
      // lane exists to repair addresses). The evidence legs don't need
      // this: their customers reach the sender, whose blocked operational
      // sends already alert (alertBlockedOperationalSend); this class
      // never reaches the sender, so this card is their only signal.
      const suppressions = await EmailTemplateLibrary.activeSuppressionsFor(
        { suppression_group_key: SUPPRESSION_GROUP }, r.email, SUPPRESSION_GROUP,
      );
      if (suppressions.length) {
        const allBounces = suppressions.every(
          (row) => String(row.suppression_type || '').toLowerCase() === 'bounce',
        );
        if (!allBounces) continue;
        fixable.push('bounced_email');
      }
    }
    const lat = numberOrNull(r.latitude);
    const lng = numberOrNull(r.longitude);
    if (lat == null || lng == null) fixable.push('no_coordinates');
    else if (lat === 0 && lng === 0) fixable.push('placeholder_coordinates');
    gaps.push({
      customerId: r.id,
      name: [r.first_name, r.last_name].filter(Boolean).join(' '),
      kind: 'unstamped_member',
      fixable,
      triggerVisitId: r.trigger_visit_id || null,
    });
  }
  return gaps;
}

async function runWeeklyIrrigationEmailSweepWithContacts(opts = {}) {
  const summary = await runWeeklyIrrigationEmailSweep(opts);
  if (summary?.shadow || !isEnabled('irrigationWeeklyEmail')) return summary;
  const startedAt = opts.now || new Date();
  const tick = typeof opts.clock === 'function' ? opts.clock : () => (opts.now || new Date());
  const maxSendAttempts = opts.maxSendAttempts ?? MAX_SEND_ATTEMPTS_PER_RUN;
  const only = Array.isArray(opts.customerIds) ? new Set(opts.customerIds.map(String)) : null;
  const planWindowOpen = (at) => { const { dayOfWeek, hour } = etParts(at); return dayOfWeek === 1 && hour < PLAN_WINDOW_END_HOUR_ET; };
  const attemptBudget = { canTake: () => summary.attempted < maxSendAttempts, take: () => { summary.attempted += 1; }, refund: () => { summary.attempted -= 1; } };
  const contacts = { sent: 0, deduped: 0, blocked: 0, declined: 0, aborted: 0, capped: 0, failed: 0 };
  const eligible = (await findEligibleCustomers({ now: startedAt, includeApp: false }))
    .filter((c) => (!only || only.has(String(c.id))) && optedInIrrigationContactRecipients(c).length > 0);
  for (const customer of eligible) {
    const counts = await reconcileMissingContactCopies({
      customer, weekEnding: summary.weekEnding, planWindowOpen, tick, attemptBudget, replayWeekPlanForCustomer,
      weekPlanGateEnabled: isEnabled('irrigationWeekPlan'),
      sendTemplate: EmailTemplateLibrary.sendTemplate, contactEmailDeclines, suppressionGroup: SUPPRESSION_GROUP, db, logger,
    });
    for (const k of Object.keys(contacts)) contacts[k] += counts[k] || 0;
  }
  return { ...summary, contacts };
}

module.exports = {
  runWeeklyIrrigationEmailSweep: runWeeklyIrrigationEmailSweepWithContacts,
  buildWeeklyEmailDecision,
  weeklyInputsForCustomer,
  replayWeekPlanForCustomer,
  findUnstampedRecurringLawnMembers,
  findEligibleCustomers,
  findLawnEmailAudienceGaps,
  hasLawnServiceEvidence,
  hasRecurringLawnEvidence,
  hasIrrigationEmailOptIn,
  fetchUpcomingWeekForecast,
  TEMPLATE_CUT_BACK,
  TEMPLATE_ADD_WATER,
  TEMPLATE_ON_TRACK,
  TEMPLATE_SETUP_SCHEDULE,
  TEMPLATE_SETUP_SYSTEM,
  TEMPLATE_RAIN_REPORT,
  SETUP_ASK_FREE_SENDS,
  SETUP_ASK_SPACING_DAYS,
  setupAskDue,
  loadSetupAskHistory,
  MOWING_ASK,
  WEEKLY_TEMPLATES,
  mowingAskVariables,
  mowingNothingSaved,
  loadMowingAskHistory,
  mowingAskDue,
  mowingAskLive,
  TEMPLATE_CONFIRM_SCHEDULE,
  TEMPLATE_WEEK_PLAN,
  IRRIGATION_EMAIL_OPT_IN_TAG,
  PLAN_WINDOW_END_HOUR_ET,
  _private: { forecastLine, rainSourceNote, lastCompletedWeekEnding, formatInches, monthFromYmd, resolveGrassType, customerGrassLabel, sanitizeFailureReason, buildScheduleAsk, buildScheduleNote, TECH_SCHEDULE_NOTE, sizingFieldsUnconfirmed, IRRIGATION_SIZING_FIELDS },
};
