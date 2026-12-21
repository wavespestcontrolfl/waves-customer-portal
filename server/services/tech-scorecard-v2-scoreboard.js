/**
 * Monthly Technician Scorecard v2 Scoreboard service (PR 8 of 8, owner rulings 2026-11-27 / 2026-11-28).
 *
 * One read-only REPEATABLE READ snapshot per technician & calendar month ('YYYY-MM'):
 *   - 6-part monthly score (callbacks 25%, arrival 20%, productUse 20%, truck 15%, closeout 10%, reviews 10%)
 *     with owner_missing = full points, low_volume = re-weighted, safety cap 79; owner monthly rating removed.
 *   - Flat monthly bonus ($100 Silver 80-89.99, $200 Gold 90+, $300 on 3rd+ consecutive Gold month).
 *   - Monthly Google reviews earned + instant recent review notices (live $15/$20 step & monthly cap policy;
 *     zero customer PII).
 *   - Consecutive Gold streak chips and Mar-Aug busy-season top prize tracker (5 of 6 Gold -> $500 flat or
 *     2 paid days off, paid last Friday of September).
 *   - Flat anniversary stay bonus schedule ($1,500 Year 1 / $3,000 Year 3 / $5,000 Year 5).
 *   - YTD commission summary.
 *
 * Also supplies the admin-only "Waiting on you" feed: flagged truck photo checks (reused photos or tech
 * "I disagree" appeals), qualified busy-season top prize Cash vs 2 Paid Days Off choices, and missing hire dates.
 */
const db = require('../models/db');
const v2Calc = require('./tech-scorecard-v2-calc');
const v2Monthly = require('./tech-scorecard-v2-monthly');
const reviewIncentives = require('./review-incentives');
const {
  SOURCE_TYPE: REVIEW_LINE_SOURCE_TYPE,
  CATCHUP_SOURCE_TYPE: REVIEW_CATCHUP_SOURCE_TYPE,
} = require('./payroll-review-bonuses');
const truckPhotoCheck = require('./tech-truck-photo-check');
const { applyAssignable } = require('./technician-eligibility');
const {
  HIRE_DATE_SQL,
  FIRST_MONTHLY_BONUS_MONTH,
  FIRST_SEASON_YEAR,
  monthlyBonusPaidCents,
  seasonTopPrizePaidCents,
  stayBonusStatus,
  getSeasonPrizeChoice,
} = require('./tech-rewards-pay-lines');
const {
  ScoreboardError,
  readCommission,
  readCommissionRecordedThrough,
} = require('./tech-rewards-scoreboard');
const { readLeanV3ForScoreboard } = require('./tech-scoreboard-v3-daily');
const { readSignedPlanEligibility } = require('./tech-rewards-plan');
const { etDateString } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE } = require('../utils/staff-time-work-date');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YEAR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EARLIEST_PICKER_MONTH = '2026-01';
const PICKER_MONTH_COUNT = 12;
const STREAK_CHIP_COUNT = 6;

const PART_META = Object.freeze({
  callbacks: { label: 'Return visits', target: '2 or fewer per 100 visits (3-month rolling)' },
  arrival: { label: 'Arrival on time', target: 'First stop on time + 95% inside 2-hour window' },
  productUse: { label: 'Product use in line', target: 'SiteOne buys within 15% of protocol (3-month rolling)' },
  truck: { label: 'Truck clean & complete', target: '7 payday truck photos clean and complete' },
  closeout: { label: 'Visit closed in 2 hours', target: 'Report, photos and products logged within 2 hours (97%)' },
  reviews: { label: 'Reviews', target: '4+ confirmed Google reviews in the month (2–3 = half)' },
});

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTH_SHORT[m - 1]} ${y}`;
}

function shortMonthName(ym) {
  return MONTH_SHORT[Number(ym.slice(5, 7)) - 1];
}

function validateTechnicianId(rawId) {
  if (typeof rawId !== 'string' || !UUID_RE.test(rawId)) {
    throw new ScoreboardError(400, 'INVALID_TECHNICIAN', 'Technician id is not valid.');
  }
  return rawId.toLowerCase();
}

function resolveTargetMonth(rawMonth, today) {
  const currentMonth = today.slice(0, 7);
  if (rawMonth === undefined || rawMonth === null || rawMonth === '') return currentMonth;
  if (typeof rawMonth !== 'string' || !YEAR_MONTH_RE.test(rawMonth)) {
    throw new ScoreboardError(400, 'INVALID_MONTH', 'Month must be YYYY-MM.');
  }
  if (rawMonth > currentMonth) {
    throw new ScoreboardError(400, 'FUTURE_MONTH', 'Future months cannot be scored yet.');
  }
  return rawMonth;
}

function buildAvailableMonths(currentMonth, targetMonth) {
  const months = [];
  let cursor = currentMonth;
  for (let i = 0; i < PICKER_MONTH_COUNT; i += 1) {
    if (cursor < EARLIEST_PICKER_MONTH) break;
    months.push({ value: cursor, label: monthLabel(cursor) });
    cursor = v2Calc.previousYearMonth(cursor);
  }
  if (targetMonth && !months.some((m) => m.value === targetMonth)) {
    months.push({ value: targetMonth, label: monthLabel(targetMonth) });
    months.sort((a, b) => (a.value < b.value ? 1 : -1));
  }
  return months;
}

const DETAIL_FORMATTERS = {
  callbacks: (d) => `${d.callbacks || 0} return ${d.callbacks === 1 ? 'visit' : 'visits'} across ${d.completedVisits || 0} completed visits (3-month rolling).`,
  arrival: (d) => {
    const first = d.workedDays ? `First stop on time ${d.firstStopOnTimeDays || 0}/${d.workedDays} days; ` : '';
    return `${first}${d.onTimeStops || 0}/${d.measuredStops || 0} stops inside the 2-hour window.`;
  },
  productUse: (d) => (d.deviationPct != null
    ? `${Math.abs(d.deviationPct)}% off protocol expected use across ${d.totals?.serviceCount || 0} visits.`
    : `Compared ${d.totals?.buyCount || 0} SiteOne buys against ${d.totals?.serviceCount || 0} visits.`),
  truck: (d) => (d.totalChecks != null
    ? `${d.passedChecks || 0}/${(d.passedChecks || 0) + (d.failedChecks || 0)} payday photo checks passed.`
    : 'Equipment check pass rate for the month.'),
  closeout: (d) => `${d.onTime || 0}/${d.owed || 0} visits closed within 2 hours.`,
  reviews: (d) => {
    const n = d.reviewCount || 0;
    return `${n} confirmed Google ${n === 1 ? 'review' : 'reviews'} this month.`;
  },
};

function describePartDetail(key, status, detail) {
  if (status === 'owner_missing') return 'Full points awarded — waiting on office data.';
  if (status === 'low_volume') return 'Re-weighted across other parts (low volume).';
  if (!detail || !DETAIL_FORMATTERS[key]) return '';
  return DETAIL_FORMATTERS[key](detail);
}

function formatParts(monthly) {
  const weights = v2Calc.MONTHLY_DEFAULT_WEIGHTS;
  return v2Calc.MONTHLY_PART_KEYS.map((key) => {
    const eff = monthly.effectiveParts?.[key] || { status: 'low_volume', score: null };
    return {
      key,
      label: PART_META[key].label,
      target: PART_META[key].target,
      weight: weights[key],
      status: eff.status,
      score: eff.score,
      detail: describePartDetail(key, eff.status, monthly.details?.[key]),
    };
  });
}

function totalReviewPayoutCents(payout, plan, paidLineAmountByPayoutId, paidCatchupByPayoutId) {
  const paidCatchup = Math.max(0, Number(paidCatchupByPayoutId?.get(payout.id)) || 0);
  if (payout.status === 'paid') {
    const paidLine = paidLineAmountByPayoutId?.get(payout.id);
    const basePaid = paidLine != null ? Number(paidLine) : (Number(payout.amount_cents) || 0);
    const owedCatchup = plan.catchupByPayoutId.get(payout.id)?.amountCents || 0;
    return basePaid + paidCatchup + owedCatchup;
  }
  const effective = plan.effectiveAmountByPayoutId.get(payout.id) || 0;
  return paidCatchup + effective;
}

function summarizeMonthlyReviews(payoutRows, policy, { paidLineAmountByPayoutId = new Map(), paidCatchupByPayoutId = new Map() } = {}) {
  const plan = reviewIncentives.computeMonthlyReviewStepPlan({
    policy, payouts: payoutRows, paidLineAmountByPayoutId, paidCatchupByPayoutId,
  });
  let earnedCents = 0;
  let paidCount = 0;
  const cappedIds = new Set(plan.cappedPayouts.map((p) => p.id));
  const amountByPayoutId = new Map();
  // Always preserve already-paid review payouts even if monthlyCapCount was later lowered; cap applies to unpaid reviews only.
  for (const p of payoutRows) {
    const isPaid = p.status === 'paid';
    if (!isPaid && !cappedIds.has(p.id)) continue;
    const total = totalReviewPayoutCents(p, plan, paidLineAmountByPayoutId, paidCatchupByPayoutId);
    amountByPayoutId.set(p.id, total);
    earnedCents += total;
    if (isPaid) paidCount += 1;
  }
  const recent = [...payoutRows]
    .sort((a, b) => {
      if (a.earned_date !== b.earned_date) return a.earned_date < b.earned_date ? 1 : -1;
      const aTime = a.earned_at ? new Date(a.earned_at).getTime() : 0;
      const bTime = b.earned_at ? new Date(b.earned_at).getTime() : 0;
      if (aTime !== bTime) return bTime - aTime;
      return String(b.id).localeCompare(String(a.id));
    })
    .slice(0, 3)
    .map((p) => {
      const overCap = p.status !== 'paid' && plan.overCapPayoutIds.has(p.id);
      return {
        earnedDate: p.earned_date,
        amountCents: overCap ? 0 : (amountByPayoutId.get(p.id) ?? 0),
        overCap,
        status: p.status || 'earned',
      };
    });
  return {
    count: payoutRows.length,
    countedCount: Math.max(plan.countedCount, paidCount),
    paidCount,
    earnedCents,
    baseRateCents: Number(policy?.amountCents) || reviewIncentives.DEFAULT_POLICY.amountCents,
    stepThresholdCount: plan.stepThresholdCount,
    stepAmountCents: plan.stepAmountCents,
    stepReached: plan.stepReached,
    monthlyCapCount: plan.monthlyCapCount,
    latestReview: recent[0] || null,
    recent,
  };
}

function buildStayBonusV2(technician, today, stayStatus) {
  if (technician.hireDateBad) return { reason: 'hire_date_invalid' };
  if (!technician.hireDate) return { reason: 'no_hire_date' };
  if (technician.hireDate > today) return { reason: 'hired_future', hireDate: technician.hireDate };
  const settled = stayStatus?.settledKeys || [];
  const payable = stayStatus?.payableKeys || [];
  const next = v2Calc.stayBonusFlatSchedule(technician.hireDate).find(
    ({ years, dueDate }) => !settled.includes(String(years)) && (dueDate > today || payable.includes(String(years))),
  );
  if (!next) return { reason: 'all_complete', settledYears: settled.map(Number) };
  return {
    years: next.years,
    amountCents: next.cents,
    dueDate: next.dueDate,
    status: payable.includes(String(next.years)) ? 'due' : 'upcoming',
    settledYears: settled.map(Number),
  };
}

async function readTechnician(conn, technicianId) {
  const row = await conn('technicians')
    .where({ id: technicianId })
    .first(
      'id',
      'name',
      conn.raw(`${HIRE_DATE_SQL} AS hire_date`),
      conn.raw('hire_date IS NOT NULL AS hire_on_file'),
    );
  if (!row) throw new ScoreboardError(404, 'NOT_FOUND', 'Technician not found.');
  return {
    id: row.id,
    name: row.name,
    hireDate: row.hire_date || null,
    hireDateBad: Boolean(row.hire_on_file) && !row.hire_date,
  };
}

async function readMonthlyReviewPayouts(conn, technicianId, yearMonth, policy) {
  const { from, to } = v2Calc.monthWindow(yearMonth);
  const minRating = Math.max(1, Number.parseInt(policy?.minRating, 10) || 1);
  return conn('review_incentive_payouts as p')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .where({ 'p.technician_id': technicianId })
    .whereIn('p.source', reviewIncentives.PAYOUT_ELIGIBLE_SOURCES)
    .whereIn('p.status', ['earned', 'paid'])
    .where('p.amount_cents', '>', 0)
    .whereRaw(
      "(p.status = 'paid' OR p.google_review_id IS NULL OR (gr.id IS NOT NULL AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))",
      [minRating],
    )
    .whereRaw(`(COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date >= ?::date`, [from])
    .whereRaw(`(COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date <= ?::date`, [to])
    .orderBy('p.earned_at', 'asc')
    .orderBy('p.id', 'asc')
    .select(
      'p.id',
      'p.source',
      'p.status',
      'p.amount_cents',
      'p.earned_at',
      conn.raw(`to_char((COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date, 'YYYY-MM-DD') AS earned_date`),
    );
}

function monthEligibleForTech(ym, hireDate) {
  if (!hireDate) return true;
  return hireDate <= v2Calc.monthWindow(ym).to;
}

async function createMonthReader(conn, technicianId, hireDate, currentMonth) {
  const cache = new Map();
  return async function getMonth(ym) {
    if (cache.has(ym)) return cache.get(ym);
    if (ym > currentMonth) {
      const val = { month: ym, status: 'upcoming', complete: false, score: null, tier: null };
      cache.set(ym, val);
      return val;
    }
    if (!monthEligibleForTech(ym, hireDate)) {
      const val = { month: ym, status: 'pre_hire', complete: false, score: null, tier: null };
      cache.set(ym, val);
      return val;
    }
    const raw = await v2Monthly.readMonthlyScorecard(technicianId, ym, {}, conn);
    const val = { ...raw, status: ym === currentMonth ? 'in_progress' : 'closed' };
    cache.set(ym, val);
    return val;
  };
}

function countConsecutiveGoldPrior(orderedPriorMonths) {
  let count = 0;
  for (let i = orderedPriorMonths.length - 1; i >= 0; i -= 1) {
    const m = orderedPriorMonths[i];
    if (m && m.complete && m.tier === 'gold' && m.month >= FIRST_MONTHLY_BONUS_MONTH) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

async function readStreakBlock(getMonth, targetMonth, hireDate) {
  const months = [];
  let cursor = targetMonth;
  for (let i = 0; i < STREAK_CHIP_COUNT; i += 1) {
    months.unshift(cursor);
    cursor = v2Calc.previousYearMonth(cursor);
  }
  const results = [];
  for (const ym of months) {
    results.push(await getMonth(ym));
  }
  const current = results[results.length - 1];
  // Count consecutive Gold months independently of the 6-chip window back to FIRST_MONTHLY_BONUS_MONTH.
  let consecutiveGoldPrior = 0;
  let priorCursor = v2Calc.previousYearMonth(targetMonth);
  while (priorCursor >= FIRST_MONTHLY_BONUS_MONTH && monthEligibleForTech(priorCursor, hireDate)) {
    const priorMonth = await getMonth(priorCursor);
    if (!priorMonth.complete || priorMonth.tier !== 'gold') break;
    consecutiveGoldPrior += 1;
    priorCursor = v2Calc.previousYearMonth(priorCursor);
  }
  let currentStreak = 0;
  if (current.complete && current.tier === 'gold' && targetMonth >= FIRST_MONTHLY_BONUS_MONTH) {
    currentStreak = consecutiveGoldPrior + 1;
  } else if (current.status === 'in_progress') {
    currentStreak = consecutiveGoldPrior;
  }
  return {
    consecutiveGoldPrior,
    currentGoldStreak: currentStreak,
    streakBonusUnlocked: current.complete && current.tier === 'gold'
      && targetMonth >= FIRST_MONTHLY_BONUS_MONTH
      && consecutiveGoldPrior >= v2Calc.GOLD_STREAK_PRIOR_REQUIRED,
    chips: results.map((m) => ({
      month: m.month,
      label: shortMonthName(m.month),
      status: m.status,
      score: m.complete ? m.score : null,
      tier: m.complete ? m.tier : null,
    })),
  };
}

function buildMoneyThisMonth({ targetMonth, monthlyRaw, streak, paidMonthlyCents, reviews, planEligibility }) {
  const inProgram = targetMonth >= FIRST_MONTHLY_BONUS_MONTH;
  const paid = paidMonthlyCents != null;
  const planCovered = inProgram && !paid && planEligibility.coversMonth(targetMonth);
  const eligible = inProgram && (paid || planCovered);
  // Keep the full performance streak visible, but never count months before coverage toward the uplift.
  const coveredPrior = planCovered ? streak.chips.slice(0, -1).filter((m) => planEligibility.coversMonth(m.month)).length : 0;
  const estimated = planCovered && monthlyRaw.complete
    ? v2Calc.monthlyBonusCents({ score: monthlyRaw.score, consecutiveGoldPrior: Math.min(streak.consecutiveGoldPrior, coveredPrior) })
    : 0;
  const monthlyBonusCents = paid ? paidMonthlyCents : estimated;
  return {
    monthlyBonusEligible: eligible,
    monthlyBonusCents,
    monthlyBonusPaid: paid,
    monthlyBonusPayDate: eligible ? v2Calc.firstFridayAfterMonth(targetMonth) : null,
    planPending: inProgram && !paid && !planCovered,
    reviewBonusCents: reviews.earnedCents,
    totalCents: monthlyBonusCents + reviews.earnedCents,
  };
}

function evaluateBusySeasonEligibility(seasonYear, monthResults, paidCents, planEligibility) {
  const inProgram = seasonYear >= FIRST_SEASON_YEAR;
  const paid = paidCents != null;
  const planCovered = inProgram && !paid && planEligibility.coversSeason(seasonYear);
  const eligible = inProgram && (paid || planCovered);
  const scores = monthResults.map((m) => (m.complete && (paid || planEligibility.coversMonth(m.month)) ? m.score : null));
  const evaluated = v2Calc.seasonTopPrize({ monthlyScores: scores });
  return { eligible, planPending: inProgram && !paid && !planCovered, qualified: eligible && evaluated.qualified };
}

async function readBusySeasonBlock(conn, technicianId, seasonYear, today, getMonth, planEligibility) {
  const win = v2Calc.seasonWindowV2(seasonYear);
  const status = today < win.start ? 'upcoming' : (today <= win.end ? 'running' : 'final');
  const monthResults = [];
  for (const mm of v2Monthly.SEASON_MONTHS) {
    monthResults.push(await getMonth(`${seasonYear}-${mm}`));
  }
  const monthlyScores = monthResults.map((m) => (m.complete ? m.score : null));
  const evaluated = v2Calc.seasonTopPrize({ monthlyScores });
  const paidCents = seasonYear >= FIRST_SEASON_YEAR
    ? await seasonTopPrizePaidCents(conn, technicianId, seasonYear)
    : null;
  const gate = evaluateBusySeasonEligibility(seasonYear, monthResults, paidCents, planEligibility);
  const payDate = gate.eligible ? v2Calc.seasonTopPrizePayDate(seasonYear) : null;
  const choice = gate.eligible
    ? await getSeasonPrizeChoice(conn, technicianId, seasonYear)
    : null;
  return {
    year: seasonYear,
    eligible: gate.eligible,
    planPending: gate.planPending,
    start: win.start,
    end: win.end,
    payDate,
    status,
    goldMonths: evaluated.goldMonths,
    requiredGoldMonths: v2Calc.SEASON_TOP_PRIZE_MIN_GOLD_MONTHS,
    scoredMonths: evaluated.scoredMonths,
    averageScore: evaluated.averageScore,
    qualified: gate.qualified,
    prizeCents: gate.eligible ? v2Calc.SEASON_TOP_PRIZE_CENTS : 0,
    altPaidDaysOff: gate.eligible ? v2Calc.SEASON_TOP_PRIZE_PAID_DAYS_OFF : 0,
    choice,
    paidCents,
    months: monthResults.map((m) => ({
      month: m.month,
      label: shortMonthName(m.month),
      status: m.status,
      score: m.complete ? m.score : null,
      tier: m.complete ? m.tier : null,
    })),
  };
}

async function readMonthlyPaidReviewLines(conn, technicianId, payoutRows) {
  const paidLineAmountByPayoutId = new Map();
  const paidCatchupByPayoutId = new Map();
  const ids = payoutRows.map((p) => String(p.id || '').toLowerCase()).filter((id) => UUID_RE.test(id));
  if (!ids.length) return { paidLineAmountByPayoutId, paidCatchupByPayoutId };

  const baseRows = await conn('payroll_pay_lines')
    .where({ technician_id: technicianId, source_type: REVIEW_LINE_SOURCE_TYPE, status: 'paid' })
    .whereRaw('lower(source_id) = ANY(?::text[])', [ids])
    .select('source_id', 'amount_cents');
  for (const row of baseRows) {
    const id = String(row.source_id || '').toLowerCase();
    paidLineAmountByPayoutId.set(id, (paidLineAmountByPayoutId.get(id) || 0) + (Number(row.amount_cents) || 0));
  }

  const catchupRows = await conn('payroll_pay_lines')
    .where({ technician_id: technicianId, source_type: REVIEW_CATCHUP_SOURCE_TYPE, status: 'paid' })
    .whereRaw("lower(split_part(source_id, ':', 1)) = ANY(?::text[])", [ids])
    .select('source_id', 'amount_cents');
  for (const row of catchupRows) {
    const id = String(row.source_id || '').split(':')[0].toLowerCase();
    if (!UUID_RE.test(id)) continue;
    paidCatchupByPayoutId.set(id, (paidCatchupByPayoutId.get(id) || 0) + (Number(row.amount_cents) || 0));
  }
  return { paidLineAmountByPayoutId, paidCatchupByPayoutId };
}

function formatSafetyCapForAudience(safetyCap, includeAdminNotes) {
  if (!safetyCap) return null;
  const out = { reason: safetyCap.reason, recordedAt: safetyCap.recordedAt || null };
  if (includeAdminNotes) out.note = safetyCap.note || null;
  return out;
}

async function readScoreboardV2Snapshot(conn, technicianId, targetMonth, today, { includeAdminNotes = false, now } = {}) {
  const currentMonth = today.slice(0, 7);
  const technician = await readTechnician(conn, technicianId);
  const getMonth = await createMonthReader(conn, technicianId, technician.hireDate, currentMonth);
  const monthlyRaw = await getMonth(targetMonth);
  const streak = await readStreakBlock(getMonth, targetMonth, technician.hireDate);
  const planEligibility = await readSignedPlanEligibility(conn, technicianId, { now });
  const paidMonthlyCents = targetMonth >= FIRST_MONTHLY_BONUS_MONTH
    ? await monthlyBonusPaidCents(conn, technicianId, targetMonth)
    : null;
  const reviewPolicy = await reviewIncentives.getPolicy(conn);
  const payoutRows = await readMonthlyReviewPayouts(conn, technicianId, targetMonth, reviewPolicy);
  const paidLines = await readMonthlyPaidReviewLines(conn, technicianId, payoutRows);
  const reviews = summarizeMonthlyReviews(payoutRows, reviewPolicy, paidLines);
  const moneyThisMonth = buildMoneyThisMonth({ targetMonth, monthlyRaw, streak, paidMonthlyCents, reviews, planEligibility });
  const streakOut = {
    ...streak,
    streakBonusUnlocked: streak.streakBonusUnlocked && moneyThisMonth.monthlyBonusCents === v2Calc.MONTHLY_BONUS_CENTS.goldStreak,
  };
  const seasonYear = Number(targetMonth.slice(0, 4));
  const busySeason = await readBusySeasonBlock(conn, technicianId, seasonYear, today, getMonth, planEligibility);
  const stayStatus = technician.hireDate
    ? await stayBonusStatus(conn, technicianId, technician.hireDate, today)
    : null;
  const commission = await readCommission(conn, technicianId, today);
  const commissionRecordedThrough = await readCommissionRecordedThrough(conn, technicianId);
  const leanV3 = await readLeanV3ForScoreboard(conn, technicianId, { targetMonth, currentMonth, today, monthlyRaw, getMonth, hireDate: technician.hireDate });

  return {
    version: 2,
    technician: { id: technician.id, name: technician.name },
    asOf: today,
    month: targetMonth,
    monthLabel: monthLabel(targetMonth),
    isCurrentMonth: targetMonth === currentMonth,
    availableMonths: buildAvailableMonths(currentMonth, targetMonth),
    monthly: {
      status: monthlyRaw.status,
      complete: Boolean(monthlyRaw.complete),
      score: monthlyRaw.complete ? monthlyRaw.score : null,
      uncappedScore: monthlyRaw.complete ? monthlyRaw.uncappedScore : null,
      tier: monthlyRaw.complete ? monthlyRaw.tier : 'none',
      safetyCapped: Boolean(monthlyRaw.safetyCapped),
      safetyCap: formatSafetyCapForAudience(monthlyRaw.safetyCap, includeAdminNotes),
      parts: monthlyRaw.effectiveParts ? formatParts(monthlyRaw) : [],
    },
    streak: streakOut,
    reviews,
    moneyThisMonth,
    busySeason,
    stayBonus: buildStayBonusV2(technician, today, stayStatus),
    commission: {
      year: Number(today.slice(0, 4)),
      yearToDateCents: commission.paidCents + commission.unpaidCents,
      paidCents: commission.paidCents,
      unpaidCents: commission.unpaidCents,
      recordedThrough: commissionRecordedThrough || null,
    },
    leanV3,
  };
}

/**
 * Read-only Scoreboard v2 for one technician and calendar month (default: current ET month).
 * Single REPEATABLE READ read-only transaction. No customer PII.
 */
async function getScoreboardV2(technicianId, { month, now = new Date(), includeAdminNotes = false } = {}) {
  const id = validateTechnicianId(technicianId);
  const today = etDateString(now);
  const targetMonth = resolveTargetMonth(month, today);
  return db.transaction(
    (trx) => readScoreboardV2Snapshot(trx, id, targetMonth, today, { includeAdminNotes, now }),
    { isolationLevel: 'repeatable read', readOnly: true },
  );
}

async function readPendingTopPrizeChoices(conn, today, now) {
  const year = Number(today.slice(0, 4));
  if (year < FIRST_SEASON_YEAR || today < `${year}-08-01`) return [];
  const techs = await applyAssignable(
    conn('technicians').where({ employment_type: 'w2', role: 'technician' }),
  )
    .orderBy('name', 'asc')
    .select('id', 'name', conn.raw(`${HIRE_DATE_SQL} AS hire_date`));
  const out = [];
  for (const tech of techs) {
    const paidCents = await seasonTopPrizePaidCents(conn, tech.id, year);
    if (paidCents != null) continue;
    const planEligibility = await readSignedPlanEligibility(conn, tech.id, { now });
    if (!planEligibility.coversSeason(year)) continue;
    const getMonth = await createMonthReader(conn, tech.id, tech.hire_date || null, today.slice(0, 7));
    const season = await readBusySeasonBlock(conn, tech.id, year, today, getMonth, planEligibility);
    if (!season.qualified) continue;
    out.push({
      technicianId: tech.id,
      technicianName: tech.name,
      seasonYear: year,
      goldMonths: season.goldMonths,
      choice: season.choice,
      payDate: season.payDate,
    });
  }
  return out;
}

async function readMissingHireDates(conn) {
  const rows = await applyAssignable(
    conn('technicians').where({ employment_type: 'w2', role: 'technician' }),
  )
    .whereRaw(`(${HIRE_DATE_SQL}) IS NULL`)
    .orderBy('name', 'asc')
    .select('id', 'name', conn.raw('hire_date IS NOT NULL AS hire_on_file'));
  return rows.map((row) => ({
    technicianId: row.id,
    technicianName: row.name,
    reason: row.hire_on_file ? 'invalid' : 'missing',
  }));
}

/**
 * Admin-only "Waiting on you" feed for Scoreboard v2:
 *   - Flagged payday truck photo checks (reused photos or tech "I disagree" appeals)
 *   - Qualified busy-season top prize choices ($500 cash vs 2 paid days off)
 *   - Active W-2 field technicians missing a valid hire date
 */
async function getWaitingOnYou({ now = new Date() } = {}) {
  const today = etDateString(now);
  return db.transaction(async (trx) => {
    const truckPhotoChecks = await truckPhotoCheck.listTruckPhotoReviewQueue(trx);
    const topPrizeChoices = await readPendingTopPrizeChoices(trx, today, now);
    const missingHireDates = await readMissingHireDates(trx);
    return {
      asOf: today,
      totalCount: truckPhotoChecks.length + topPrizeChoices.length + missingHireDates.length,
      truckPhotoChecks,
      topPrizeChoices,
      missingHireDates,
    };
  }, { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = {
  getScoreboardV2,
  getWaitingOnYou,
  PART_META,
  __private: {
    resolveTargetMonth,
    buildAvailableMonths,
    describePartDetail,
    formatParts,
    summarizeMonthlyReviews,
    buildStayBonusV2,
    countConsecutiveGoldPrior,
  },
};
