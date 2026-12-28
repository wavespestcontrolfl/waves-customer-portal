'use strict';

/**
 * Dynamic Sales Commission Ladder & 2-Half Recurring Milestone Engine (Offer Letter v11, owner 2026-12-20).
 * Dark behind GATE_DYNAMIC_SALES_LADDER; flat 5% pays when gate is dark.
 */
const db = require('../models/db');
const { dynamicSalesLadderLive } = require('../config/feature-gates');
const { roundDiv } = require('./payroll-calc');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');
const { validDateOnly } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OFFER_V11_EFFECTIVE_ON = '2027-01-01';
const PILOT_END_DATE = '2099-12-31';
const ROLLING_WINDOW_DAYS = 90;
const MILESTONE_DAY_180_DAYS = 180;
const QUALITY_GATE_MIN_SCORE = 80;
const STARTER_FLOOR_BPS = 500;
const LEGACY_DARK_FLOOR_BPS = 1000;

function darkFloorBpsForDate(asOfDate) {
  return validDateOnly(String(asOfDate || '')) && String(asOfDate) < OFFER_V11_EFFECTIVE_ON
    ? LEGACY_DARK_FLOOR_BPS
    : STARTER_FLOOR_BPS;
}

const LADDER_TIERS = Object.freeze([
  Object.freeze({ key: 'starter', label: 'Starter', minPlans: 0, maxPlans: 2, rateBps: 500 }),
  Object.freeze({ key: 'builder', label: 'Builder', minPlans: 3, maxPlans: 5, rateBps: 750 }),
  Object.freeze({ key: 'pro', label: 'Pro', minPlans: 6, maxPlans: 11, rateBps: 1000 }),
  Object.freeze({ key: 'closer', label: 'Closer', minPlans: 12, maxPlans: 23, rateBps: 1250 }),
  Object.freeze({ key: 'top_producer', label: 'Top Producer', minPlans: 24, maxPlans: null, rateBps: 1500 }),
]);

const SERVICE_RATE_CAPS_BPS = Object.freeze({
  pest: 1500,
  mosquito: 1500,
  termite: 1500,
  rodent: 1500,
  lawn: 500,
  tree_shrub: 500,
  commercial: 500,
  one_time: 500,
});

const CANCEL_EXEMPT_REASONS = Object.freeze([
  'moving_or_property_change',
  'customer_moved',
  'home_sold',
  'customer_deceased',
]);

function dynamicLadderLive() {
  return typeof dynamicSalesLadderLive === 'function' && dynamicSalesLadderLive() === true;
}

// Payroll must keep the written interval even while new awards are paused.
async function readSalesPilotStart(conn) {
  const row = await conn('system_settings').where({ key: 'tech_rewards.sales_pilot' }).first('value');
  let policy = row?.value;
  if (typeof policy === 'string') {
    try { policy = JSON.parse(policy); } catch { return null; }
  }
  if (typeof policy?.effectiveOn !== 'string' || !validDateOnly(policy.effectiveOn)
    || typeof policy.noticeRef !== 'string' || !policy.noticeRef.trim()) return null;
  return policy.effectiveOn;
}

function newHireGrace(hire, priorMonth) {
  return Boolean(hire && hire > priorMonth + '-01');
}

function isCancelExempt(plan) {
  if (!plan) return false;
  if (plan.cancel_exempt === true || plan.cancelExempt === true) return true;
  const code = String(plan.cancel_reason_code || plan.cancelReasonCode || '').trim().toLowerCase();
  return CANCEL_EXEMPT_REASONS.includes(code);
}

function tierForEffectiveCount(count) {
  const safe = Math.max(0, Math.floor(Number(count) || 0));
  const idx = LADDER_TIERS.reduce((best, t, i) => (safe >= t.minPlans ? i : best), 0);
  const tier = LADDER_TIERS[idx];
  const nextTier = LADDER_TIERS[idx + 1] || null;
  return { tier, nextTier, plansToNextTier: nextTier ? Math.max(0, nextTier.minPlans - safe) : 0 };
}

function inRollingWindow(dateStr, windowStart, asOfDate) {
  return Boolean(validDateOnly(dateStr) && dateStr >= windowStart && dateStr <= asOfDate);
}

function dateAsOf(dateStr, asOfDate) {
  if (!validDateOnly(dateStr)) return null;
  if (asOfDate && dateStr > asOfDate) return null;
  return dateStr;
}

const NON_LADDER_COUNT_CATEGORIES = Object.freeze(['one_time', 'commercial']);

function isLadderRecurringPlan(plan) {
  const category = String(plan.service_category || plan.serviceCategory || 'pest').toLowerCase();
  const explicitRecurring = plan.is_recurring === true || plan.isRecurring === true;
  return explicitRecurring && !NON_LADDER_COUNT_CATEGORIES.includes(category);
}

function normalizePlanEvent(plan, asOfDate = null) {
  if (!plan) return null;
  const acceptedOn = dateAsOf(plan.accepted_on || plan.acceptedOn, asOfDate);
  if (asOfDate && !acceptedOn) return null;
  const visit1CompletedOn = dateAsOf(plan.visit_1_completed_on || plan.visit1CompletedOn, asOfDate);
  const visit2PaidOn = dateAsOf(plan.visit_2_paid_on || plan.visit2PaidOn, asOfDate);
  const cancelledOn = dateAsOf(plan.cancelled_on || plan.cancelledOn, asOfDate);
  const cancelledBeforeVisit2 = Boolean(cancelledOn && (!visit2PaidOn || cancelledOn < visit2PaidOn));
  const visit2Completed = Boolean(visit2PaidOn && !cancelledBeforeVisit2);
  return {
    isRecurring: isLadderRecurringPlan(plan),
    acceptedOn,
    visit1CompletedOn,
    visit2PaidOn,
    cancelledOn,
    cancelledBeforeVisit2,
    visit2Completed,
    exempt: isCancelExempt(plan),
  };
}

function classifyPlanForWindow(norm, windowStart, asOfDate) {
  if (!norm || !norm.isRecurring) return 'ignore';
  if (norm.cancelledBeforeVisit2) {
    if (!inRollingWindow(norm.cancelledOn, windowStart, asOfDate)) return 'ignore';
    return norm.exempt ? 'exempt_cancel' : 'early_cancel';
  }
  // Cancelled after visit 2: the first half stays earned, but the plan stops counting from its cancel day.
  if (norm.cancelledOn) return 'ignore';
  return inRollingWindow(norm.acceptedOn, windowStart, asOfDate) ? 'active' : 'ignore';
}

/**
 * Pure rolling 90-day recurring plan counter with the Visit #2 early-cancel guard.
 */
function computeEffectivePlanCount(planRows, asOfDate) {
  if (!validDateOnly(String(asOfDate || ''))) throw new Error('asOfDate must be YYYY-MM-DD');
  const windowStart = addStaffWorkDays(asOfDate, -(ROLLING_WINDOW_DAYS - 1));
  const counts = { active: 0, early_cancel: 0, exempt_cancel: 0, ignore: 0 };
  for (const row of Array.isArray(planRows) ? planRows : []) {
    counts[classifyPlanForWindow(normalizePlanEvent(row, asOfDate), windowStart, asOfDate)] += 1;
  }
  // Offer Letter v11: an early cancel before Visit #2 drops out of activePlans90d once (no double subtraction).
  const effectivePlans90d = counts.active;
  const { tier, nextTier, plansToNextTier } = tierForEffectiveCount(effectivePlans90d);
  return {
    asOfDate,
    windowStart,
    activePlans90d: counts.active,
    earlyCancels90d: counts.early_cancel,
    exemptCancels90d: counts.exempt_cancel,
    effectivePlans90d,
    tier: tier.key,
    tierLabel: tier.label,
    tierRateBps: tier.rateBps,
    nextTier: nextTier ? nextTier.key : null,
    nextTierLabel: nextTier ? nextTier.label : null,
    nextTierRateBps: nextTier ? nextTier.rateBps : null,
    plansToNextTier,
  };
}

function resolveEffectiveAsOfDate(asOfDate) {
  if (asOfDate === null || asOfDate === undefined) return etDateString(new Date());
  const str = String(asOfDate);
  return validDateOnly(str) ? str : null;
}

function belowQualityFloor(priorMonthQualityScore, isNewHireGrace = false) {
  if (priorMonthQualityScore === null || priorMonthQualityScore === undefined || priorMonthQualityScore === '') {
    return isNewHireGrace !== true;
  }
  const num = Number(priorMonthQualityScore);
  return !Number.isFinite(num) || num < QUALITY_GATE_MIN_SCORE;
}

function pilotGuardResult(asOfDate) {
  const effectiveDate = resolveEffectiveAsOfDate(asOfDate);
  if (!effectiveDate) return { rateBps: STARTER_FLOOR_BPS, tier: 'starter', cappedBy: 'invalid_date', qualityFloorApplied: false };
  return null;
}

function serviceCapFor(serviceCategory) {
  const category = String(serviceCategory || 'one_time').toLowerCase();
  return { category, capBps: SERVICE_RATE_CAPS_BPS[category] ?? STARTER_FLOOR_BPS };
}

/**
 * Resolves the locked origination commission rate in basis points for a single new sale.
 */
function resolveCommissionRateBps(opts = {}) {
  const {
    effectivePlans90d = 0,
    serviceCategory = 'one_time',
    isRecurring = false,
    priorMonthQualityScore = null,
    isNewHireGrace = false,
    asOfDate = null,
  } = opts;
  const { category, capBps } = serviceCapFor(serviceCategory);
  if (isRecurring !== true || capBps === STARTER_FLOOR_BPS) {
    return { rateBps: STARTER_FLOOR_BPS, tier: 'starter', cappedBy: 'service_flat_5', qualityFloorApplied: false };
  }
  const dateBlocked = pilotGuardResult(asOfDate);
  if (dateBlocked) return dateBlocked;
  const { tier } = tierForEffectiveCount(effectivePlans90d);
  if (belowQualityFloor(priorMonthQualityScore, isNewHireGrace)) {
    return { rateBps: STARTER_FLOOR_BPS, tier: tier.key, cappedBy: 'quality_floor_5', qualityFloorApplied: true };
  }
  const rateBps = Math.min(tier.rateBps, capBps);
  return { rateBps, tier: tier.key, cappedBy: rateBps < tier.rateBps ? `${category}_cap` : null, qualityFloorApplied: false };
}

/**
 * Gate-enforcing wrapper for payroll/sale boundaries: returns flat 5% Starter rate while GATE_DYNAMIC_SALES_LADDER is dark.
 */
function resolveEffectiveCommissionRateForSale(input = {}) {
  if (!dynamicLadderLive()) {
    return { rateBps: darkFloorBpsForDate(input.asOfDate), tier: 'starter', cappedBy: 'gate_dark', qualityFloorApplied: false };
  }
  return resolveCommissionRateBps(input);
}

function toBigIntCents(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer of cents`);
  return BigInt(value);
}

function unlockedPrepayCommission(fullOnKept, firstHalfOriginal, { visit1Completed, visit2CompletedAndActive, cancelledBeforeVisit2 }) {
  if (visit2CompletedAndActive && !cancelledBeforeVisit2) return fullOnKept;
  if (!visit1Completed) return 0n;
  return firstHalfOriginal < fullOnKept ? firstHalfOriginal : fullOnKept;
}

function optDateOnly(value) {
  const str = String(value || '');
  return validDateOnly(str) ? str : null;
}

function minBigInt(a, b) {
  return a < b ? a : b;
}

// A plan whose lawn or tree & shrub part pays 5% while the rest pays more: one rate alone would misstate it.
const paysTwoRates = (rateBps, flatValueCents) => Number(flatValueCents) > 0 && Number(rateBps) > STARTER_FLOOR_BPS;

const day180From = (visit1CompletedOn) => addStaffWorkDays(visit1CompletedOn, MILESTONE_DAY_180_DAYS);

function parseMilestoneDates(input) {
  const visit2PaidOn = optDateOnly(input.visit2PaidOn);
  // Counted from visit 1 when that visit is recorded (day180From). Without a visit 1 there is no day 180.
  const rawDay180 = optDateOnly(input.day180On);
  const half2TriggerDate = visit2PaidOn && rawDay180 && rawDay180 < visit2PaidOn
    ? visit2PaidOn
    : rawDay180;
  const day180ActiveVerifiedOn = optDateOnly(input.day180ActiveVerifiedOn);
  const half2ReleaseDate = day180ActiveVerifiedOn && half2TriggerDate && day180ActiveVerifiedOn >= half2TriggerDate
    ? day180ActiveVerifiedOn
    : null;
  return {
    asOfDate: optDateOnly(input.asOfDate),
    visit2PaidOn,
    cancelledOn: optDateOnly(input.cancelledOn),
    half2TriggerDate,
    half2ReleaseDate,
  };
}

function evaluateMilestoneFlags(dates, { employedOnVisit2, employedOnDay180 }) {
  const { asOfDate, visit2PaidOn, cancelledOn, half2TriggerDate, half2ReleaseDate } = dates;
  const cancelledBeforeVisit2 = Boolean(cancelledOn && (!visit2PaidOn || cancelledOn < visit2PaidOn));
  const half1Met = Boolean(asOfDate && visit2PaidOn && visit2PaidOn <= asOfDate && !cancelledBeforeVisit2);
  const activeAtDay180 = Boolean(half2TriggerDate && (!cancelledOn || cancelledOn > half2TriggerDate));
  // Offer v11 safety guard: Day 180 Half 2 requires explicit active verification on/after Day 180 (never auto-pays on null cancel).
  const half2Met = Boolean(asOfDate && visit2PaidOn && !cancelledBeforeVisit2 && half2ReleaseDate && half2ReleaseDate <= asOfDate && activeAtDay180);
  return {
    cancelledBeforeVisit2,
    activeAtDay180,
    half1Met,
    half2Met,
    half1Triggered: half1Met && employedOnVisit2,
    half2Triggered: half2Met && employedOnDay180,
  };
}

function splitMilestoneEarned(fullOnKept, half1Original, half2Original, { half1Triggered, half2Triggered }) {
  // Allocate kept commission to Half 1 first and Half 2 second BEFORE gating on employment,
  // so refunds always reduce Half 2 first even if the tech was not employed on Visit #2.
  const half1Pool = minBigInt(half1Original, fullOnKept);
  const half2Pool = minBigInt(half2Original, fullOnKept > half1Original ? fullOnKept - half1Original : 0n);
  return {
    half1Earned: half1Triggered ? half1Pool : 0n,
    half2Earned: half2Triggered ? half2Pool : 0n,
    half2Pool,
  };
}

/**
 * Offer Letter v11 unified 2-half recurring milestone payout calculator (pure, exact BigInt cents).
 * Covers monthly memberships, per-visit recurring plans, and annual prepays uniformly:
 *   - Half 1 (50%): earned on visit2PaidOn, the day both of the first two visits are done and paid, while employed.
 *   - Half 2 (50%): earned on max(day180On, visit2PaidOn) when plan remains active through day180On while employed.
 *   - flatValueCents, the lawn and tree & shrub part of a mixed quote, pays 5%; the rest pays rateBps.
 *   - Proportional refund adjustment reduces unpaid Half 2 first, then reduces Half 1 (future commission offset only; $0 wage clawback).
 */
function computeRecurringMilestoneSchedule(input = {}) {
  const fyv = toBigIntCents(input.firstYearValueCents ?? 0, 'firstYearValueCents');
  const refunded = toBigIntCents(input.refundedCashCents ?? 0, 'refundedCashCents');
  const bps = toBigIntCents(input.rateBps ?? STARTER_FLOOR_BPS, 'rateBps');
  if (bps > 10000n) throw new Error('rateBps cannot exceed 10000');
  const flat = toBigIntCents(input.flatValueCents ?? 0, 'flatValueCents');

  const dates = parseMilestoneDates(input);
  const employedOnVisit2 = input.employedOnVisit2 !== false;
  const employedOnDay180 = input.employedOnDay180 !== false;
  const flags = evaluateMilestoneFlags(dates, { employedOnVisit2, employedOnDay180 });

  const keptCash = fyv > refunded ? fyv - refunded : 0n;
  // Each part at its own rate. A refund takes the same share off both.
  const weighted = (fyv - flat) * bps + flat * BigInt(STARTER_FLOOR_BPS);
  const fullOriginal = roundDiv(weighted, 10000n);
  const fullOnKept = fyv > 0n ? roundDiv(weighted * keptCash, 10000n * fyv) : 0n;
  const half1Original = roundDiv(fullOriginal, 2n);
  const half2Original = fullOriginal - half1Original;
  const { half1Earned, half2Earned, half2Pool } = splitMilestoneEarned(fullOnKept, half1Original, half2Original, flags);
  const openHalf2 = !flags.cancelledBeforeVisit2 && flags.activeAtDay180 && !flags.half2Met && employedOnDay180;
  const awaitingHalf2 = openHalf2 ? half2Pool : 0n;

  return {
    keptCashCents: Number(keptCash),
    fullOriginalCommissionCents: Number(fullOriginal),
    fullCommissionOnKeptCents: Number(fullOnKept),
    half1OriginalCents: Number(half1Original),
    half2OriginalCents: Number(half2Original),
    half1EarnedCents: Number(half1Earned),
    half2EarnedCents: Number(half2Earned),
    half1Date: flags.half1Met ? dates.visit2PaidOn : null,
    half2Date: flags.half2Met ? dates.half2ReleaseDate : null,
    awaitingHalf2Cents: Number(awaitingHalf2),
    wageClawbackCents: 0,
  };
}

/**
 * Pure 50/50 annual prepay release & proportional refund offset calculator.
 */
function computeAnnualPrepaySchedule(input = {}) {
  const totalCash = toBigIntCents(input.totalCashCents ?? 0, 'totalCashCents');
  const refunded = toBigIntCents(input.refundedCashCents ?? 0, 'refundedCashCents');
  const alreadyPaid = toBigIntCents(input.alreadyPaidCommissionCents ?? 0, 'alreadyPaidCommissionCents');
  const bps = toBigIntCents(input.rateBps ?? STARTER_FLOOR_BPS, 'rateBps');
  if (bps > 10000n) throw new Error('rateBps cannot exceed 10000');

  const keptCash = totalCash > refunded ? totalCash - refunded : 0n;
  const fullOnKept = roundDiv(keptCash * bps, 10000n);
  const firstHalfOriginal = roundDiv(roundDiv(totalCash * bps, 10000n), 2n);
  const firstHalfCapped = firstHalfOriginal < fullOnKept ? firstHalfOriginal : fullOnKept;
  const unlocked = unlockedPrepayCommission(fullOnKept, firstHalfOriginal, input);
  const openForV2 = !input.cancelledBeforeVisit2 && !input.visit2CompletedAndActive && fullOnKept > firstHalfCapped;

  return {
    keptCashCents: Number(keptCash),
    fullCommissionOnKeptCents: Number(fullOnKept),
    unlockedCommissionCents: Number(unlocked),
    payableNowCents: Number(unlocked > alreadyPaid ? unlocked - alreadyPaid : 0n),
    awaitingVisit2Cents: Number(openForV2 ? fullOnKept - firstHalfCapped : 0n),
    futureCommissionOffsetCents: Number(alreadyPaid > unlocked ? alreadyPaid - unlocked : 0n),
    wageClawbackCents: 0,
  };
}

function summarizePrepayRows(rows, asOfDate = null) {
  let prepayAwaitingVisit2Cents = 0;
  let pendingRefundOffsetCents = 0;
  let shadowDeltaVsFlat10Cents = 0;
  for (const row of rows) {
    if (!row.is_annual_prepay) continue;
    const norm = normalizePlanEvent(row, asOfDate);
    if (!norm) continue;
    const sched = computeAnnualPrepaySchedule({
      totalCashCents: Number(row.prepay_total_cash_cents || 0),
      rateBps: Number(row.locked_rate_bps || STARTER_FLOOR_BPS),
      visit1Completed: Boolean(norm.visit1CompletedOn),
      visit2CompletedAndActive: norm.visit2Completed,
      cancelledBeforeVisit2: norm.cancelledBeforeVisit2,
      refundedCashCents: Number(row.prepay_refunded_cash_cents || 0),
      alreadyPaidCommissionCents: Number(row.prepay_paid_commission_cents || 0),
    });
    prepayAwaitingVisit2Cents += sched.awaitingVisit2Cents;
    pendingRefundOffsetCents += sched.futureCommissionOffsetCents;
    const flat10 = Number(roundDiv(BigInt(sched.keptCashCents) * BigInt(STARTER_FLOOR_BPS), 10000n));
    shadowDeltaVsFlat10Cents += sched.unlockedCommissionCents - flat10;
  }
  return { prepayAwaitingVisit2Cents, pendingRefundOffsetCents, shadowDeltaVsFlat10Cents };
}

/**
 * Read-only technician Dynamic Sales Ladder snapshot for Scoreboard v3 and shadow payroll audits.
 * Prepay balance columns store current cumulative payments/refunds, so historical snapshots (`asOfDate < today`)
 * return null for prepay dollar totals to prevent mixing historical milestones with later payment/refund amounts.
 */
async function readTechnicianLadderSnapshot(technicianId, { asOfDate = etDateString(new Date()), todayDate = etDateString(new Date()) } = {}, conn = db) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    throw new Error('technicianId must be a valid UUID');
  }
  if (!validDateOnly(String(asOfDate || ''))) throw new Error('asOfDate must be YYYY-MM-DD');
  const windowStart = addStaffWorkDays(asOfDate, -(ROLLING_WINDOW_DAYS - 1));
  const rows = await conn('commission_plan_events')
    .where({ technician_id: technicianId.toLowerCase() })
    .where('accepted_on', '<=', asOfDate)
    .where(function inRange() {
      this.where('accepted_on', '>=', windowStart)
        .orWhere('cancelled_on', '>=', windowStart)
        .orWhere('is_annual_prepay', true);
    })
    .select(
      'id', 'service_category', 'is_recurring', 'is_annual_prepay', 'locked_rate_bps',
      'cancel_reason_code', 'cancel_exempt',
      'prepay_total_cash_cents', 'prepay_paid_commission_cents', 'prepay_refunded_cash_cents',
      conn.raw("to_char(accepted_on, 'YYYY-MM-DD') as accepted_on"),
      conn.raw("to_char(visit_1_completed_on, 'YYYY-MM-DD') as visit_1_completed_on"),
      conn.raw("to_char(visit_2_paid_on, 'YYYY-MM-DD') as visit_2_paid_on"),
      conn.raw("to_char(cancelled_on, 'YYYY-MM-DD') as cancelled_on"),
    );

  const isHistorical = Boolean(validDateOnly(String(todayDate || '')) && asOfDate < todayDate);
  const prepay = isHistorical
    ? { prepayAwaitingVisit2Cents: null, pendingRefundOffsetCents: null, shadowDeltaVsFlat10Cents: null, prepaySummaryLiveOnly: true }
    : { ...summarizePrepayRows(rows, asOfDate), prepaySummaryLiveOnly: false };

  const start = dynamicLadderLive() ? await readSalesPilotStart(conn) : null;
  return {
    gateEnabled: Boolean(start && asOfDate >= start),
    pilotEndDate: PILOT_END_DATE,
    ...computeEffectivePlanCount(rows, asOfDate),
    ...prepay,
  };
}

const optLowerUuid = (val) => (val ? String(val).toLowerCase() : null);
const optSlice = (val, max) => (val ? String(val).slice(0, max) : null);

function buildRouteCancelRow(input) {
  const cancelledOn = input.cancelledOn || etDateString(new Date());
  if (!input.customerId || !UUID_RE.test(String(input.customerId))) throw new Error('customerId must be a valid UUID');
  if (!validDateOnly(String(cancelledOn))) throw new Error('cancelledOn must be YYYY-MM-DD');
  return {
    customer_id: String(input.customerId).toLowerCase(),
    cancellation_case_id: optLowerUuid(input.cancellationCaseId),
    last_technician_id: optLowerUuid(input.lastTechnicianId),
    last_visit_id: optLowerUuid(input.lastVisitId),
    service_family: optSlice(input.serviceFamily, 64),
    reason_code: optSlice(input.reasonCode, 40),
    cancelled_on: cancelledOn,
    pay_impact_cents: 0,
  };
}

/**
 * Logs an existing route cancellation ("cancar") for April 30 pilot review with strictly $0 pay impact.
 * Enforces GATE_DYNAMIC_SALES_LADDER at the write boundary (no-op with zero DB writes while dark).
 */
async function recordRouteCancelAudit(input = {}, conn = db) {
  if (!dynamicLadderLive()) {
    return { logged: false, reason: 'gate_dark', payImpactCents: 0 };
  }
  if (String(input.resolutionOutcome || '').toLowerCase() === 'accepted') {
    return { logged: false, reason: 'retention_offer_accepted', payImpactCents: 0 };
  }
  const row = buildRouteCancelRow(input);
  const query = conn('route_cancel_audit_log').insert(row);
  const [saved] = await (row.cancellation_case_id ? query.onConflict('cancellation_case_id').ignore() : query)
    .returning(['id', 'pay_impact_cents']);
  return { logged: Boolean(saved), id: saved?.id || null, payImpactCents: 0 };
}

function parseCaseSnapshot(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function effectiveCancelDateForCase(insertedCase) {
  const snap = parseCaseSnapshot(insertedCase?.snapshot);
  if (validDateOnly(snap.effectiveOn)) return snap.effectiveOn;
  if (insertedCase?.created_at) return etDateString(new Date(insertedCase.created_at));
  return etDateString(new Date());
}

function pickScopedCompletedVisit(visits, families) {
  if (!Array.isArray(visits) || !visits.length) return null;
  const { familyOfServiceRow } = require('./cancellation-processor');
  if (!Array.isArray(families) || !families.length) {
    return { visit: visits[0], family: familyOfServiceRow(visits[0]) || visits[0].service_type || null };
  }
  const wanted = new Set(families.map((f) => String(f || '').trim().toLowerCase()).filter(Boolean));
  const match = visits.find((v) => wanted.has(String(familyOfServiceRow(v) || '').toLowerCase()));
  return match ? { visit: match, family: familyOfServiceRow(match) || null } : null;
}

/**
 * Dark-gated, savepoint-safe hook invoked when a committed cancellation case is persisted.
 * Performs zero DB reads or writes while GATE_DYNAMIC_SALES_LADDER is off, ignores open/failed
 * attempts, bounds completed visits to <= effective cancellation date, and uses persisted scope.
 */
async function recordRouteCancelAuditForCase(dbh, insertedCase, { customerId, families = [] } = {}) {
  if (!dynamicLadderLive() || !insertedCase) return null;
  if (insertedCase.status !== 'committed' || insertedCase.resolution_outcome === 'accepted') return null;
  const effectiveCustomerId = insertedCase.customer_id || customerId;
  const effectiveFamilies = Array.isArray(insertedCase.scope) && insertedCase.scope.length ? insertedCase.scope : families;
  const cancelledOn = effectiveCancelDateForCase(insertedCase);
  const { savepointScope } = require('../utils/savepoint-read');
  return savepointScope(dbh, async (k) => {
    const visits = await k('scheduled_services as ss')
      .leftJoin('services as svc', 'svc.id', 'ss.service_id')
      .where({ 'ss.customer_id': effectiveCustomerId, 'ss.status': 'completed' })
      .whereRaw("COALESCE((ss.completed_at AT TIME ZONE 'America/New_York')::date, ss.scheduled_date) <= ?::date", [cancelledOn])
      .orderByRaw("COALESCE((ss.completed_at AT TIME ZONE 'America/New_York')::date, ss.scheduled_date) DESC, ss.completed_at DESC NULLS LAST, ss.id DESC")
      .select('ss.id', 'ss.technician_id', 'ss.service_type', 'ss.service_category_snapshot', 'svc.service_key', 'svc.name as service_name');
    const picked = pickScopedCompletedVisit(visits, effectiveFamilies);
    return recordRouteCancelAudit({
      customerId: effectiveCustomerId,
      cancellationCaseId: insertedCase.id,
      resolutionOutcome: insertedCase.resolution_outcome,
      lastTechnicianId: picked?.visit?.technician_id || null,
      lastVisitId: picked?.visit?.id || null,
      serviceFamily: picked?.family || (Array.isArray(effectiveFamilies) && effectiveFamilies[0]) || null,
      reasonCode: insertedCase.reason_code || null,
      cancelledOn,
    }, k);
  }).catch(() => null);
}

module.exports = {
  OFFER_V11_EFFECTIVE_ON,
  PILOT_END_DATE,
  ROLLING_WINDOW_DAYS,
  MILESTONE_DAY_180_DAYS,
  QUALITY_GATE_MIN_SCORE,
  STARTER_FLOOR_BPS,
  LEGACY_DARK_FLOOR_BPS,
  darkFloorBpsForDate,
  LADDER_TIERS,
  SERVICE_RATE_CAPS_BPS,
  CANCEL_EXEMPT_REASONS,
  dynamicLadderLive,
  readSalesPilotStart,
  newHireGrace,
  isCancelExempt,
  computeEffectivePlanCount,
  resolveCommissionRateBps,
  resolveEffectiveCommissionRateForSale,
  paysTwoRates,
  day180From,
  computeRecurringMilestoneSchedule,
  computeAnnualPrepaySchedule,
  readTechnicianLadderSnapshot,
  recordRouteCancelAudit,
  recordRouteCancelAuditForCase,
};
