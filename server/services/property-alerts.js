'use strict';

/**
 * Property Alerts engine (portal roadmap bet 6, owner rulings 2026-08-13)
 *
 * Ring-style proactive advisories: a daily sweep evaluates a small registry
 * of rules per customer and delivers each fired alert as a portal bell card
 * + native push (owner ruling: "push and bell") via
 * NotificationService.notifyCustomer, plus a customer_alerts ledger row the
 * portal home card lists.
 *
 * Launch rules (owner-accepted 2026-08-13):
 *   rain_skip_irrigation      — the customer's service area received heavy
 *                               observed rain in the last 3 days; skip the
 *                               next irrigation cycle.
 *   lawn_inspection_reassurance — chinch season + a recent CLEAN lawn visit:
 *                               reassure instead of upsell.
 *
 * Doctrine (inherited from the irrigation weekly email + property score):
 *   - HONESTY: rain windows end YESTERDAY (today's row is forecast-fed);
 *     getAreaRainfall returns null on a partial window and a null never
 *     alerts; the reassurance rule only claims "no activity found" when the
 *     visit's findings actually say so.
 *   - CAPS: per-rule cooldowns + a cross-rule cap of one alert per customer
 *     per CROSS_RULE_CAP_DAYS, enforced on the customer_alerts ledger; the
 *     sweep stops at MAX_ALERTS_PER_RUN.
 *   - QUIET HOURS: the cron runs mid-morning ET, inside the 8AM–8PM window
 *     by construction — notifyCustomer's push path has no send-window fence
 *     of its own (validators/send-window.js exempts non-SMS), so the
 *     schedule IS the fence. Do not move the cron outside the window.
 *   - GATE: GATE_PROPERTY_ALERTS (call-time read). Off = the sweep only
 *     shadow-logs would-fire counts (booking-abandon pattern) — no ledger
 *     rows, no bells, no pushes.
 *   - No SMS and no email anywhere in this lane.
 */

const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue, wateringCatchupLive } = require('../config/feature-gates');
const { getAreaRainfall } = require('./lawn-water-area');
const { CUSTOMER_STAGES } = require('./customer-stages');
const { etParts, etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { appPlanEnabled, loadCustomerWateringPlan } = require('./irrigation-app-plan');

const MAX_ALERTS_PER_RUN = 500;
const CROSS_RULE_CAP_DAYS = 7; // at most one alert per customer per week, across rules
const RAIN_WINDOW_DAYS = 3;
const RAIN_ALERT_INCHES = 1.5; // adjusted (calibrated) observed rain that earns the alert
const RAIN_COOLDOWN_DAYS = 7;
const SNAPSHOT_EVIDENCE_DAYS = 45; // same lawn-activity evidence window as the recommendations card
const REASSURE_COOLDOWN_DAYS = 21;
const REASSURE_VISIT_RECENCY_DAYS = 30;
// ET calendar months (0-indexed) when chinch pressure copy is honest —
// Jun–Sep, the SW Florida chinch season.
const CHINCH_SEASON_MONTHS = new Set([5, 6, 7, 8]);

const NOTIFICATION_CATEGORY = 'lawn_health';

// ---------------------------------------------------------------------------
// Rule A — heavy observed rain → skip irrigation
// ---------------------------------------------------------------------------

// Adjusted observed rain per area over the last RAIN_WINDOW_DAYS ET days,
// window ending YESTERDAY. Returns Map<areaId, inches> holding only areas
// that cross the threshold; a partial window (null) never qualifies.
async function triggeredRainAreas({ now = new Date(), knex = db } = {}) {
  const start = etDateString(addETDays(now, -RAIN_WINDOW_DAYS));
  const end = etDateString(addETDays(now, -1));
  // Active areas only (codex #3390): a deactivated area's calibration is
  // deliberately retired — the weather sync stops refreshing it, but up to
  // three retained daily rows could still satisfy the window right after
  // deactivation. Same filter the sync and area resolver apply.
  const areas = await knex('lawn_water_areas')
    .where('active', true)
    .select('id', 'rain_adjustment_factor');
  const triggered = new Map();
  for (const area of areas) {
    const raw = await getAreaRainfall(area.id, start, end, knex);
    if (raw == null) continue; // partial window — never alert on an undercount
    const factor = Number(area.rain_adjustment_factor || 1) || 1;
    const inches = Math.round(raw * factor * 100) / 100;
    if (inches >= RAIN_ALERT_INCHES) triggered.set(area.id, inches);
  }
  return triggered;
}

async function rainRuleCandidates({ now = new Date(), knex = db } = {}) {
  const triggered = await triggeredRainAreas({ now, knex });
  if (!triggered.size) return [];
  const snapshotCutoff = etDateString(addETDays(now, -SNAPSHOT_EVIDENCE_DAYS));
  // Audience: live customers in a triggered area with recent lawn-program
  // activity (a fresh water snapshot — the same evidence the recommendations
  // card uses; it exists only for serviced lawn customers).
  const rows = await knex('customers as c')
    .join('lawn_water_intake_snapshots as s', 's.customer_id', 'c.id')
    .where('c.active', true)
    .whereNull('c.deleted_at')
    .whereIn('c.pipeline_stage', CUSTOMER_STAGES)
    .whereIn('c.lawn_water_area_id', [...triggered.keys()])
    .where('s.service_date', '>=', snapshotCutoff)
    .groupBy('c.id', 'c.lawn_water_area_id')
    .select('c.id', 'c.lawn_water_area_id');
  const end = etDateString(addETDays(now, -1));
  return rows.map((row) => {
    const inches = triggered.get(row.lawn_water_area_id);
    return {
      customerId: row.id,
      ruleKey: 'rain_skip_irrigation',
      // One alert per rain window: the dedupe key carries the window end
      // day, so the same event never re-fires while cooldown also holds.
      dedupeKey: `rain_skip_irrigation:${end}`,
      title: 'Heavy rain in your area',
      body: `Your service area received about ${inches}" of rain in the last ${RAIN_WINDOW_DAYS} days. We recommend skipping your next irrigation cycle.`,
      payload: { inches, windowDays: RAIN_WINDOW_DAYS, windowEnd: end, areaId: row.lawn_water_area_id },
      cooldownDays: RAIN_COOLDOWN_DAYS,
    };
  });
}

// ---------------------------------------------------------------------------
// Rule B — chinch season + a recent clean lawn visit → reassurance
// ---------------------------------------------------------------------------

async function reassuranceRuleCandidates({ now = new Date(), knex = db } = {}) {
  const monthIndex = etParts(now).month - 1;
  if (!CHINCH_SEASON_MONTHS.has(monthIndex)) return [];
  const visitCutoff = etDateString(addETDays(now, -REASSURE_VISIT_RECENCY_DAYS));
  const rows = await knex('service_records as sr')
    .join('customers as c', 'c.id', 'sr.customer_id')
    .where('c.active', true)
    .whereNull('c.deleted_at')
    .whereIn('c.pipeline_stage', CUSTOMER_STAGES)
    .where('sr.status', 'completed')
    .where('sr.service_date', '>=', visitCutoff)
    .orderBy('sr.service_date', 'desc')
    .select('sr.id as service_record_id', 'sr.customer_id', 'sr.service_type', 'sr.service_date');
  // Newest lawn-line visit per customer.
  const latestByCustomer = new Map();
  for (const row of rows) {
    if (detectServiceLine(row.service_type) !== 'lawn') continue;
    if (!latestByCustomer.has(row.customer_id)) latestByCustomer.set(row.customer_id, row);
  }
  if (!latestByCustomer.size) return [];
  // "No activity found" may only be said when the visit's findings say so
  // EXPLICITLY (codex pre-push P1): the visit must carry the technician's
  // no_activity finding, and ANY other finding — whatever its severity —
  // vetoes the claim. A visit with no findings rows at all proves nothing
  // and never reassures. Fail closed: an unreadable findings table skips
  // the rule entirely (the query throw rides the sweep's per-rule catch).
  const recordIds = [...latestByCustomer.values()].map((r) => r.service_record_id);
  const findingRows = await knex('service_findings')
    .whereIn('service_record_id', recordIds)
    .select('service_record_id', 'category');
  const hasNoActivity = new Set();
  const vetoed = new Set();
  for (const f of findingRows) {
    if (f.category === 'no_activity') hasNoActivity.add(f.service_record_id);
    else vetoed.add(f.service_record_id);
  }
  const today = etDateString(now);
  const toUtcNoonMs = (key) => {
    const [y, m, d] = String(key).split('-').map(Number);
    return Date.UTC(y, m - 1, d, 12);
  };
  const candidates = [];
  for (const visit of latestByCustomer.values()) {
    if (!hasNoActivity.has(visit.service_record_id)) continue;
    if (vetoed.has(visit.service_record_id)) continue;
    const visitDay = dateOnlyString(visit.service_date);
    if (!visitDay) continue;
    const daysAgo = Math.round((toUtcNoonMs(today) - toUtcNoonMs(visitDay)) / (24 * 3600 * 1000));
    if (daysAgo < 0 || daysAgo > REASSURE_VISIT_RECENCY_DAYS) continue;
    candidates.push({
      customerId: visit.customer_id,
      ruleKey: 'lawn_inspection_reassurance',
      // One reassurance per visit — the key carries the record id.
      dedupeKey: `lawn_inspection_reassurance:${visit.service_record_id}`,
      title: 'Chinch bug conditions: elevated',
      // The claim matches the evidence EXACTLY (codex #3390 P1): the
      // no_activity finding is generic ("No lawn issues observed this
      // visit") and records nothing chinch-specific, so the body says "no
      // lawn issues" — never "no chinch bug activity", which the visit
      // never asserted.
      body: `Summer heat favors chinch bug activity in Southwest Florida lawns. Your lawn was inspected ${daysAgo} day${daysAgo === 1 ? '' : 's'} ago — no lawn issues were found.`,
      payload: { serviceRecordId: visit.service_record_id, visitDay, daysAgo },
      cooldownDays: REASSURE_COOLDOWN_DAYS,
    });
  }
  return candidates;
}

async function weeklyPlanCandidates({ now = new Date() } = {}) {
  if (!appPlanEnabled()) return [];
  const { findEligibleCustomers } = require('./irrigation-weekly-email');
  const customers = await findEligibleCustomers({ now, includeApp: true });
  const candidates = [];
  for (const customer of customers) {
    const plan = await loadCustomerWateringPlan(customer.id, { now, customer });
    if (!plan) continue;
    candidates.push({
      customerId: customer.id,
      ruleKey: 'irrigation_weekly_plan',
      dedupeKey: `irrigation_weekly_plan:${plan.weekEnding}`,
      title: plan.title,
      body: plan.notificationBody,
      link: `/?tab=property&wateringPlanCustomer=${encodeURIComponent(customer.id)}`,
      payload: { weekEnding: plan.weekEnding, availableAt: plan.availableAt, validThrough: plan.validThrough },
      cooldownDays: 7,
    });
  }
  return candidates;
}

// Keep a valid weekly plan authoritative all week. Candidates are read daily
// to suppress competing advisories, but only Monday can deliver the push
// (Tuesday and Wednesday too with GATE_WATERING_CATCHUP, for a safe plan).
const RULES = [weeklyPlanCandidates, rainRuleCandidates, reassuranceRuleCandidates];

const DAY_MS = 24 * 3600 * 1000;

// ET days the weekly-plan push may go out on the daily 10:05 run. Monday always.
// GATE_WATERING_CATCHUP (owner 2026-11-06 "jobs 1-6"): Tuesday and Wednesday too, so
// a lost Monday tick does not lose the week's push. The ledger key blocks a repeat.
function weeklyPlanDeliveryDay(now) {
  const { dayOfWeek } = etParts(now);
  return dayOfWeek === 1 || ((dayOfWeek === 2 || dayOfWeek === 3) && wateringCatchupLive());
}

// A push after Monday must never tell a customer to water on a day that has passed.
// The plan names "your permitted watering day(s)", never a weekday: the order on file
// carries only a count of days (legalMaxEvents = maxDaysPerWeek), and which days an
// address may water is not on file. The weekly email stops sending a "this week" plan
// after Monday noon for the same reason. Two plans name no day that can be gone:
// - 0 permitted days: "no lawn watering" (a hold, restriction_prohibits);
// - every day permitted (7): any day left is a permitted day, so the plan holds while
//   the plan week has a day left for each of its runs.
// A 1- to 6-day order stays Monday-only. A missing field fails closed.
function latePlanNamesNoPassedDay(plan, now) {
  const legalDays = plan.legalMaxEvents;
  if (legalDays === 0) return true;
  if (plan.unrestricted !== true && legalDays !== 7) return false;
  const daysLeft = Math.round((Date.parse(`${plan.validThrough}T12:00:00Z`) - Date.parse(`${etDateString(now)}T12:00:00Z`)) / DAY_MS) + 1;
  return Number.isInteger(plan.events) && plan.events <= daysLeft;
}

async function weeklyPlanStillCurrent(candidate, { now = new Date(), knex = db } = {}) {
  const { dayOfWeek, hour } = etParts(now);
  if (!appPlanEnabled() || !gateEnvValue('GATE_PROPERTY_ALERTS') || !weeklyPlanDeliveryDay(now) || hour < 8 || hour >= 20) return false;
  const { inCustomerQuietHours } = require('./notification-dispatcher');
  const prefs = await knex('notification_prefs').where({ customer_id: candidate.customerId })
    .first('weather_alerts', 'quiet_hours_start', 'quiet_hours_end');
  if (prefs && (prefs.weather_alerts === false || inCustomerQuietHours(prefs, now))) return false;
  const plan = await loadCustomerWateringPlan(candidate.customerId, { now });
  return plan?.notificationEligible === true
    && plan.weekEnding === candidate.payload.weekEnding && plan.availableAt === candidate.payload.availableAt
    && (dayOfWeek === 1 || latePlanNamesNoPassedDay(plan, now));
}

// ---------------------------------------------------------------------------
// Caps + delivery
// ---------------------------------------------------------------------------

// A candidate survives when: this exact dedupe key NEVER fired (checked
// unbounded — codex #3390: the windowed read below cannot implement "never";
// a reassurance visit stays eligible past its 21-day cooldown and would
// re-consume the run budget every morning), no alert for this customer (ANY
// rule) within CROSS_RULE_CAP_DAYS, and no alert for this rule within its
// own cooldown.
async function candidatePassesCaps(candidate, { now = new Date(), knex = db } = {}) {
  const everFired = await knex('customer_alerts')
    .where({ customer_id: candidate.customerId, dedupe_key: candidate.dedupeKey })
    .first('id');
  if (everFired) return false;
  const recent = await knex('customer_alerts')
    .where({ customer_id: candidate.customerId })
    .where('fired_at', '>=', addETDays(now, -Math.max(CROSS_RULE_CAP_DAYS, candidate.cooldownDays)))
    .select('rule_key', 'fired_at');
  const capMs = CROSS_RULE_CAP_DAYS * 24 * 3600 * 1000;
  const cooldownMs = candidate.cooldownDays * 24 * 3600 * 1000;
  for (const row of recent) {
    // Monday's execution can drift by seconds (or cross a DST change), and with
    // GATE_WATERING_CATCHUP a week's push can go out Tuesday or Wednesday. A push
    // fired before this plan week began (on or before its weekEnding Sunday) belongs
    // to an earlier week and must not cancel this one. On a Monday this is the same
    // test as the old "on or before 7 days ago" for any Monday push.
    if (candidate.ruleKey === 'irrigation_weekly_plan' && row.rule_key === candidate.ruleKey
      && etDateString(new Date(row.fired_at)) <= candidate.payload.weekEnding) continue;
    const age = now.getTime() - new Date(row.fired_at).getTime();
    if (age < capMs) return false;
    if (row.rule_key === candidate.ruleKey && age < cooldownMs) return false;
  }
  return true;
}

async function deliverAlert(candidate, { knex = db, now = new Date() } = {}) {
  const weeklyPlan = candidate.ruleKey === 'irrigation_weekly_plan';
  if (weeklyPlan && !(await weeklyPlanStillCurrent(candidate, { knex, now }))) {
    return { delivered: false, reason: 'plan_unavailable' };
  }
  // Customer quiet hours (codex #3390 P1): the mid-morning cron satisfies
  // the GLOBAL 8–8 window, but a customer's own configured window can cover
  // 10:05 too, and the preferences surface promises it is honored. Same
  // helper the notification dispatcher enforces. Advisories are perishable
  // — a quiet-hours customer is skipped (no ledger row, no consumed cap),
  // not deferred. Fail closed on an unreadable prefs row.
  try {
    const { inCustomerQuietHours } = require('./notification-dispatcher');
    const prefs = await knex('notification_prefs')
      .where({ customer_id: candidate.customerId })
      .first('quiet_hours_start', 'quiet_hours_end');
    if (prefs && inCustomerQuietHours(prefs, now)) {
      return { delivered: false, reason: 'quiet_hours' };
    }
  } catch (err) {
    logger.warn(`[property-alerts] quiet-hours check failed, skipping (${candidate.ruleKey}): ${err.message}`);
    return { delivered: false, reason: 'quiet_hours_unknown' };
  }

  // NOTIFY FIRST, ledger after (codex pre-push P1): the ledger row feeds the
  // portal card and consumes the frequency cap, so it may only exist for an
  // alert the customer actually received. notifyCustomer checks the
  // preference, dedupes on (customerId, dedupeKey) under an advisory lock
  // (the multi-pod double-fire guard), and returns null on a create/dedupe
  // failure — none of those outcomes ledger anything, so a failed send is
  // retried by the next sweep instead of being silently consumed.
  const NotificationService = require('./notification-service');
  const result = await NotificationService.notifyCustomer(
    candidate.customerId,
    NOTIFICATION_CATEGORY,
    candidate.title,
    candidate.body,
    {
      link: candidate.link || '/',
      dedupeKey: candidate.dedupeKey,
      // notification_prefs.weather_alerts (default true) — the customer's
      // opt-out for weather/property advisories.
      preferenceKey: 'weather_alerts',
      ...(weeklyPlan ? {
        awaitPush: true,
        pushOptions: {
          ephemeral: true,
          shouldContinue: () => weeklyPlanStillCurrent(candidate, { knex }),
        },
      } : {}),
    }
  );
  if (!result) return { delivered: false, reason: 'notify_failed' };
  if (result.suppressed) return { delivered: false, reason: 'preference_disabled' };

  // The bell is durable — ledger the alert. onConflict ignore covers the
  // self-heal path: a prior run whose bell landed but whose ledger insert
  // failed re-reaches here via notifyCustomer's dedupe (no second push) and
  // backfills the row.
  try {
    await knex('customer_alerts')
      .insert({
        customer_id: candidate.customerId,
        rule_key: candidate.ruleKey,
        dedupe_key: candidate.dedupeKey,
        title: candidate.title,
        body: candidate.body,
        payload: JSON.stringify({
          ...(candidate.payload || {}),
          ...(weeklyPlan ? { delivery: { notificationId: result.id, push: result.push || null } } : {}),
        }),
      })
      .onConflict(['customer_id', 'dedupe_key'])
      .ignore()
      .returning('id');
  } catch (err) {
    // The customer HAS the bell; the missing ledger row self-heals on the
    // next sweep (dedupe prevents a duplicate push).
    logger.warn(`[property-alerts] ledger insert failed after delivery (${candidate.ruleKey}): ${err.message}`);
  }
  return { delivered: true, deduped: !!result.deduped, ...(weeklyPlan ? { push: result.push || null } : {}) };
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

async function runPropertyAlertsSweep({ now = new Date(), knex = db, maxAlerts = MAX_ALERTS_PER_RUN } = {}) {
  const gateOn = gateEnvValue('GATE_PROPERTY_ALERTS');
  const summary = { gate: gateOn ? 'on' : 'off', candidates: 0, delivered: 0, capped: 0, skipped: 0 };

  let candidates = [];
  let weeklyRuleFailed = false;
  const failedRules = [];
  for (const rule of RULES) {
    try {
      candidates.push(...await rule({ now, knex }));
    } catch (err) {
      if (rule === weeklyPlanCandidates && appPlanEnabled()) weeklyRuleFailed = true;
      // One rule's failure never blocks the others.
      logger.warn(`[property-alerts] rule failed (${rule.name}): ${err.message}`);
      failedRules.push(rule.name);
    }
  }
  // Thrown after the sweep's last step so job_health records a failed rule
  // read (runExclusive records only a throwing body); delivery is unchanged.
  const throwIfRuleFailed = () => {
    if (failedRules.length > 0) throw new Error(`property-alerts sweep: ${failedRules.length} rule(s) failed (${failedRules.join(', ')})`);
  };
  const weeklyCustomers = new Set(candidates.filter((c) => c.ruleKey === 'irrigation_weekly_plan').map((c) => c.customerId));
  candidates = candidates.filter((candidate) => candidate.ruleKey === 'irrigation_weekly_plan'
    || (!weeklyCustomers.has(candidate.customerId) && !(weeklyRuleFailed && candidate.ruleKey === 'rain_skip_irrigation')));
  summary.candidates = candidates.length;

  if (!gateOn) {
    // Shadow mode: report what WOULD fire so the flip decision has data.
    logger.info(`[property-alerts] gate off — would evaluate ${candidates.length} candidate(s)`);
    throwIfRuleFailed();
    return summary;
  }

  for (const candidate of candidates) {
    if (candidate.ruleKey === 'irrigation_weekly_plan' && !weeklyPlanDeliveryDay(now)) continue;
    if (summary.delivered >= maxAlerts) {
      // No silent caps: say what was dropped.
      logger.warn(`[property-alerts] run cap ${maxAlerts} reached — ${candidates.length - summary.delivered - summary.capped - summary.skipped} candidate(s) deferred to the next run`);
      break;
    }
    try {
      if (!(await candidatePassesCaps(candidate, { now, knex }))) {
        summary.capped += 1;
        continue;
      }
      const outcome = await deliverAlert(candidate, { knex, now });
      if (outcome.delivered) summary.delivered += 1;
      else summary.skipped += 1;
    } catch (err) {
      summary.skipped += 1;
      logger.warn(`[property-alerts] candidate failed (${candidate.ruleKey}/${candidate.customerId}): ${err.message}`);
    }
  }
  throwIfRuleFailed();
  return summary;
}

// Recent alerts for the portal card (route-facing read).
async function listCustomerAlerts(customerId, { knex = db, limit = 5, withinDays = 30 } = {}) {
  const rows = await knex('customer_alerts')
    .where({ customer_id: customerId })
    // Weekly instructions are exposed only by the current-plan reader. This
    // historical 30-day feed cannot validate them after a move/settings edit.
    .whereNot('rule_key', 'irrigation_weekly_plan')
    .where('fired_at', '>=', addETDays(new Date(), -withinDays))
    .orderBy('fired_at', 'desc')
    .limit(limit)
    .select('id', 'rule_key', 'title', 'body', 'fired_at');
  return rows.map((row) => ({
    id: row.id,
    ruleKey: row.rule_key,
    title: row.title,
    body: row.body,
    firedAt: row.fired_at,
  }));
}

module.exports = {
  runPropertyAlertsSweep,
  listCustomerAlerts,
  _test: {
    triggeredRainAreas,
    rainRuleCandidates,
    reassuranceRuleCandidates,
    candidatePassesCaps,
    deliverAlert,
    latePlanNamesNoPassedDay,
    RAIN_ALERT_INCHES,
    CHINCH_SEASON_MONTHS,
    CROSS_RULE_CAP_DAYS,
  },
};
