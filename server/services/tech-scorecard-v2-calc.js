/**
 * Monthly Technician Scorecard v2 calculator (pure functions, no DB, no routes, no gate).
 *
 * Owner rulings 2026-11-27 / 2026-11-28 (tech-scorecard-monthly-ruling + Waterfall flat-cap lock):
 *   - Monthly 0..100 score across 6 parts (default weights):
 *       callbacks 25, arrival 20, productUse 20, truck 15, closeout 10, reviews 10.
 *   - Owner-side missing data ('owner_missing') scores 100 so the tech is never penalized.
 *   - Low-volume parts ('low_volume') are re-weighted proportionally across remaining active parts.
 *   - Safety cap: an at-fault accident or wrong product application caps the month's score at 79.
 *   - Flat monthly bonus tiers:
 *       Silver (80..89.99): $100 (10000 cents)
 *       Gold   (90..100):   $200 (20000 cents)
 *       Gold streak (3rd+ consecutive Gold month): $300 (30000 cents)
 *   - Busy-season (Mar 1 - Aug 31) top prize:
 *       Gold in at least 5 of 6 season months -> $500 flat (50000 cents) or 2 paid days off.
 *   - Part scorers:
 *       callbacks: rolling 3 months; 100 at <= 2 per 100 visits, 0 at >= 6 per 100, linear between.
 *       productUse: rolling 3 months; 100 within +/-15% of expected protocol use, 0 at >= 40% off.
 *       reviews: >= 4 Google reviews -> 100; 2 or 3 -> 50; 0 or 1 -> 0.
 */

const { validCalendarDate } = require('../utils/datetime-et');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');

const MONTHLY_PART_KEYS = Object.freeze([
  'callbacks', 'arrival', 'productUse', 'truck', 'closeout', 'reviews',
]);

const MONTHLY_DEFAULT_WEIGHTS = Object.freeze({
  callbacks: 33,
  arrival: 27,
  productUse: 27,
  truck: 0,
  closeout: 13,
  reviews: 0,
});

// Owner 2026-12-28: truck care is 15% for a technician who signed the letter that says so (tech-truck-care.js).
const MONTHLY_TRUCK_CARE_WEIGHTS = Object.freeze({
  callbacks: 28,
  arrival: 23,
  productUse: 23,
  truck: 15,
  closeout: 11,
  reviews: 0,
});

const MONTHLY_DEFAULT_CUT_LINES = Object.freeze({ gold: 90, silver: 80 });

const MONTHLY_BONUS_CENTS = Object.freeze({
  gold: 20000,
  silver: 10000,
  goldStreak: 30000,
  none: 0,
});

const GOLD_STREAK_PRIOR_REQUIRED = 2; // 2 prior consecutive Gold months -> 3rd straight Gold = $300
const SAFETY_CAP_SCORE = 79;
const SEASON_TOP_PRIZE_CENTS = 50000;
const SEASON_TOP_PRIZE_PAID_DAYS_OFF = 0; // Retired (owner 2026-12-20): cash only if ever activated
const SEASON_TOP_PRIZE_MIN_GOLD_MONTHS = 5;
const SEASON_MONTH_COUNT = 6;
const SEASON_START_MONTH = 3;
const SEASON_END_MONTH = 8;
const SEASON_END_DAY = 31;
const FRIDAY = 5;

// Retired (owner 2026-12-20): anniversary stay bonuses cut to $0.
const STAY_BONUS_FLAT_MILESTONES = Object.freeze([]);

const CALLBACK_FULL_PER_100 = 2;
const CALLBACK_ZERO_PER_100 = 6;

const PRODUCT_USE_FULL_BAND_PCT = 15;
const PRODUCT_USE_ZERO_BAND_PCT = 40;

const REVIEW_FULL_COUNT = 4;
const REVIEW_HALF_MIN_COUNT = 2;

const YEAR_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

class TechScorecardV2Error extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TechScorecardV2Error';
    this.code = code;
  }
}

function fail(code, message) {
  throw new TechScorecardV2Error(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, code, label) {
  if (!isPlainObject(value)) fail(code, `${label} must be an object`);
  return value;
}

function requireFiniteInRange(value, min, max, code, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(code, `${label} must be a finite number`);
  }
  if (value < min || value > max) {
    fail(code, `${label} must be between ${min} and ${max}`);
  }
  return value;
}

function requireNonNegInt(value, code, label) {
  if (!Number.isInteger(value) || value < 0) {
    fail(code, `${label} must be a non-negative integer`);
  }
  return value;
}

function toHundredths(value) {
  const scaled = Math.round(value * 100);
  return Number.isFinite(value) && scaled / 100 === value ? scaled : null;
}

function divideRoundHalfUp(num, den) {
  return (num * 2n + den) / (den * 2n);
}

/**
 * Parse a non-negative finite JS number into an exact BigInt rational { num, den }
 * from its decimal string representation (including scientific notation).
 */
function toExactRational(value) {
  const str = String(value).toLowerCase();
  const [mantissa, expStr] = str.split('e');
  const exp = expStr ? Number(expStr) : 0;
  const dotIdx = mantissa.indexOf('.');
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const digits = BigInt(dotIdx === -1 ? mantissa : mantissa.replace('.', ''));
  const netExp = exp - fracLen;
  if (netExp >= 0) {
    return { num: digits * (10n ** BigInt(netExp)), den: 1n };
  }
  return { num: digits, den: 10n ** BigInt(-netExp) };
}

function absDiffRational(a, b) {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  return { num: lhs >= rhs ? lhs - rhs : rhs - lhs, den: a.den * b.den };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseYearMonth(yearMonth) {
  if (typeof yearMonth !== 'string') fail('INVALID_MONTH', 'yearMonth must be YYYY-MM');
  const match = YEAR_MONTH_RE.exec(yearMonth);
  if (!match) fail('INVALID_MONTH', 'yearMonth must be YYYY-MM');
  return { year: Number(match[1]), month: Number(match[2]) };
}

/** Calendar window for one month ('YYYY-MM') as ET dates { month, from, to }. */
function monthWindow(yearMonth) {
  const { year, month } = parseYearMonth(yearMonth);
  const lastDay = daysInMonth(year, month);
  return {
    month: yearMonth,
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(lastDay)}`,
  };
}

/** Rolling 3-month window ending on the last day of `yearMonth` (inclusive). */
function rollingThreeMonthWindow(yearMonth) {
  const { year, month } = parseYearMonth(yearMonth);
  const startMonthIndex = year * 12 + (month - 1) - 2;
  const startYear = Math.floor(startMonthIndex / 12);
  const startMonth = (startMonthIndex % 12) + 1;
  const lastDay = daysInMonth(year, month);
  return {
    month: yearMonth,
    from: `${startYear}-${pad2(startMonth)}-01`,
    to: `${year}-${pad2(month)}-${pad2(lastDay)}`,
  };
}

function validateMonthlyCutLines(cutLines) {
  requireObject(cutLines, 'INVALID_CUT_LINES', 'cutLines');
  const extra = Object.keys(cutLines).filter((k) => k !== 'gold' && k !== 'silver');
  if (extra.length) fail('INVALID_CUT_LINES', `cutLines has unknown keys: ${extra.join(', ')}`);
  const gold = requireFiniteInRange(cutLines.gold, 0, 100, 'INVALID_CUT_LINES', 'cutLines.gold');
  const silver = requireFiniteInRange(cutLines.silver, 0, 100, 'INVALID_CUT_LINES', 'cutLines.silver');
  if (!(silver > SAFETY_CAP_SCORE)) {
    fail('INVALID_CUT_LINES', `cutLines.silver must be greater than safety cap (${SAFETY_CAP_SCORE})`);
  }
  if (!(gold > silver)) fail('INVALID_CUT_LINES', 'cutLines must satisfy gold > silver');
  return { gold, silver };
}

function validateMonthlyWeights(weights) {
  requireObject(weights, 'INVALID_WEIGHTS', 'weights');
  const extra = Object.keys(weights).filter((k) => !MONTHLY_PART_KEYS.includes(k));
  if (extra.length) fail('INVALID_WEIGHTS', `weights has unknown keys: ${extra.join(', ')}`);
  const out = {};
  let sum = 0n;
  for (const key of MONTHLY_PART_KEYS) {
    requireFiniteInRange(weights[key], 0, 100, 'INVALID_WEIGHTS', `weights.${key}`);
    const h = toHundredths(weights[key]);
    if (h === null) fail('INVALID_WEIGHTS', `weights.${key} must have at most 2 decimals`);
    out[key] = BigInt(h);
    sum += out[key];
  }
  if (sum !== 10000n) {
    fail('INVALID_WEIGHTS', `weights must sum to 100 (got ${Number(sum) / 100})`);
  }
  return out;
}

function normalizePartEntry(key, raw) {
  if (typeof raw === 'number') {
    requireFiniteInRange(raw, 0, 100, 'INVALID_PARTS', `parts.${key}`);
    const h = toHundredths(raw);
    if (h === null) fail('INVALID_PARTS', `parts.${key} must have at most 2 decimals`);
    return { status: 'scored', score: raw, hundredths: BigInt(h) };
  }
  requireObject(raw, 'INVALID_PARTS', `parts.${key}`);
  if (raw.status === 'owner_missing') {
    return { status: 'owner_missing', score: 100, hundredths: 10000n };
  }
  if (raw.status === 'low_volume') {
    return { status: 'low_volume', score: null, hundredths: null };
  }
  if (raw.status === 'scored') {
    requireFiniteInRange(raw.score, 0, 100, 'INVALID_PARTS', `parts.${key}.score`);
    const h = toHundredths(raw.score);
    if (h === null) fail('INVALID_PARTS', `parts.${key}.score must have at most 2 decimals`);
    return { status: 'scored', score: raw.score, hundredths: BigInt(h) };
  }
  fail('INVALID_PARTS', `parts.${key}.status must be scored, owner_missing, or low_volume`);
  return null;
}

/** Monthly score (0..100) -> 'gold' | 'silver' | 'none'. */
function monthlyTier(score, cutLines = MONTHLY_DEFAULT_CUT_LINES) {
  const { gold, silver } = validateMonthlyCutLines(cutLines);
  requireFiniteInRange(score, 0, 100, 'INVALID_SCORE', 'score');
  if (score >= gold) return 'gold';
  if (score >= silver) return 'silver';
  return 'none';
}

/**
 * Six-part monthly weighted score with owner_missing (100), low_volume (re-weighted),
 * and safety cap (79). Exact BigInt math, rounded half-up once to 2 decimals.
 */
function monthlyWeightedScore(parts, weights = MONTHLY_DEFAULT_WEIGHTS, opts = {}) {
  requireObject(parts, 'INVALID_PARTS', 'parts');
  requireObject(opts, 'INVALID_OPTIONS', 'opts');
  const extraParts = Object.keys(parts).filter((k) => !MONTHLY_PART_KEYS.includes(k));
  if (extraParts.length) fail('INVALID_PARTS', `parts has unknown keys: ${extraParts.join(', ')}`);
  const cutLines = validateMonthlyCutLines(opts.cutLines || MONTHLY_DEFAULT_CUT_LINES);
  if (opts.safetyCapTriggered !== undefined && typeof opts.safetyCapTriggered !== 'boolean') {
    fail('INVALID_OPTIONS', 'opts.safetyCapTriggered must be a boolean');
  }
  const safetyCapTriggered = opts.safetyCapTriggered === true;
  const w = validateMonthlyWeights(weights);

  let activeWeightSum = 0n;
  let weightedSum = 0n;
  let measured = false;
  const effectiveParts = {};
  for (const key of MONTHLY_PART_KEYS) {
    const entry = normalizePartEntry(key, parts[key]);
    effectiveParts[key] = { status: entry.status, score: entry.score };
    if (entry.status !== 'low_volume' && w[key] > 0n) {
      activeWeightSum += w[key];
      weightedSum += entry.hundredths * w[key];
      measured ||= entry.status === 'scored';
    }
  }

  // Full points for missing office data never make a score on their own (owner 2026-12-27).
  if (!measured) {
    return {
      complete: false,
      score: null,
      uncappedScore: null,
      tier: 'none',
      safetyCapped: false,
      activeWeightSum: 0,
      effectiveParts,
    };
  }

  const uncappedHundredths = Number(divideRoundHalfUp(weightedSum, activeWeightSum));
  const uncappedScore = uncappedHundredths / 100;
  const safetyCapped = safetyCapTriggered && uncappedScore > SAFETY_CAP_SCORE;
  const score = safetyCapped ? SAFETY_CAP_SCORE : uncappedScore;

  return {
    complete: true,
    score,
    uncappedScore,
    tier: monthlyTier(score, cutLines),
    safetyCapped,
    activeWeightSum: Number(activeWeightSum) / 100,
    effectiveParts,
  };
}

/** Flat monthly bonus in cents ($100 Silver, $200 Gold, $300 on 3rd+ consecutive Gold). */
function monthlyBonusCents(opts) {
  requireObject(opts, 'INVALID_OPTIONS', 'monthlyBonusCents options');
  const { score, consecutiveGoldPrior = 0, cutLines = MONTHLY_DEFAULT_CUT_LINES } = opts;
  requireNonNegInt(consecutiveGoldPrior, 'INVALID_STREAK', 'consecutiveGoldPrior');
  const tier = monthlyTier(score, cutLines);
  if (tier === 'gold') {
    return consecutiveGoldPrior >= GOLD_STREAK_PRIOR_REQUIRED
      ? MONTHLY_BONUS_CENTS.goldStreak
      : MONTHLY_BONUS_CENTS.gold;
  }
  if (tier === 'silver') return MONTHLY_BONUS_CENTS.silver;
  return MONTHLY_BONUS_CENTS.none;
}

/**
 * Callbacks part (v2, 25 pts): rolling 3-month rate per 100 completed non-callback visits.
 * Full 100 at <= 2 per 100; 0 at >= 6 per 100; linear between. Null when completedVisits === 0.
 */
function callbackScoreV2(opts) {
  requireObject(opts, 'INVALID_OPTIONS', 'callbackScoreV2 options');
  const callbacks = requireNonNegInt(opts.callbacks, 'INVALID_CALLBACKS', 'callbacks');
  const completedVisits = requireNonNegInt(opts.completedVisits, 'INVALID_VISITS', 'completedVisits');
  if (completedVisits === 0) return null;

  const cbBig = BigInt(callbacks);
  const vBig = BigInt(completedVisits);
  // Compare rate = callbacks * 100 / completedVisits against 2 and 6 without floats:
  if (cbBig * 100n <= BigInt(CALLBACK_FULL_PER_100) * vBig) return 100;
  if (cbBig * 100n >= BigInt(CALLBACK_ZERO_PER_100) * vBig) return 0;

  // score (in hundredths) = 10000 * (6*v - 100*cb) / ((6 - 2) * v)
  const span = BigInt(CALLBACK_ZERO_PER_100 - CALLBACK_FULL_PER_100);
  const num = 10000n * (BigInt(CALLBACK_ZERO_PER_100) * vBig - 100n * cbBig);
  const den = span * vBig;
  return Number(divideRoundHalfUp(num, den)) / 100;
}

/**
 * Product use in line (v2, 20 pts): SiteOne buys vs expected protocol product use.
 * Full 100 within +/-fullBandPct (15%); 0 at >= zeroBandPct (40%) off; linear between.
 * Returns null when expectedQty === 0.
 */
function productUseScoreV2(opts) {
  requireObject(opts, 'INVALID_OPTIONS', 'productUseScoreV2 options');
  const actualQty = requireFiniteInRange(opts.actualQty, 0, Number.MAX_SAFE_INTEGER, 'INVALID_QTY', 'actualQty');
  const expectedQty = requireFiniteInRange(opts.expectedQty, 0, Number.MAX_SAFE_INTEGER, 'INVALID_QTY', 'expectedQty');
  const fullBandPct = opts.fullBandPct == null ? PRODUCT_USE_FULL_BAND_PCT : opts.fullBandPct;
  const zeroBandPct = opts.zeroBandPct == null ? PRODUCT_USE_ZERO_BAND_PCT : opts.zeroBandPct;
  requireFiniteInRange(fullBandPct, 0, 100, 'INVALID_BAND', 'fullBandPct');
  requireFiniteInRange(zeroBandPct, 0, 1000, 'INVALID_BAND', 'zeroBandPct');
  if (!(zeroBandPct > fullBandPct)) fail('INVALID_BAND', 'zeroBandPct must be greater than fullBandPct');
  if (expectedQty === 0) return null;

  // Exact rational deviationPct = |actual - expected| * 100 / expected
  const actualR = toExactRational(actualQty);
  const expectedR = toExactRational(expectedQty);
  const diffR = absDiffRational(actualR, expectedR);
  const devNum = diffR.num * expectedR.den * 100n;
  const devDen = diffR.den * expectedR.num;

  const fullR = toExactRational(fullBandPct);
  const zeroR = toExactRational(zeroBandPct);
  if (devNum * fullR.den <= fullR.num * devDen) return 100;
  if (devNum * zeroR.den >= zeroR.num * devDen) return 0;

  // scoreHundredths = 10000 * (zero - dev) / (zero - full), rounded half-up once
  const numer = 10000n * (zeroR.num * devDen - devNum * zeroR.den) * fullR.den;
  const denom = (zeroR.num * fullR.den - fullR.num * zeroR.den) * devDen;
  return Number(divideRoundHalfUp(numer, denom)) / 100;
}

/** Reviews part (v2, 10 pts): 4+ Google reviews -> 100; 2 or 3 -> 50; 0 or 1 -> 0. */
function reviewScoreV2(reviewCount) {
  requireNonNegInt(reviewCount, 'INVALID_REVIEWS', 'reviewCount');
  if (reviewCount >= REVIEW_FULL_COUNT) return 100;
  if (reviewCount >= REVIEW_HALF_MIN_COUNT) return 50;
  return 0;
}

/**
 * Busy-season top prize (Mar 1 - Aug 31, 6 months):
 * Gold in >= 5 of 6 months earns $500 flat (or 2 paid days off).
 */
function seasonTopPrize(opts) {
  requireObject(opts, 'INVALID_OPTIONS', 'seasonTopPrize options');
  const { monthlyScores, cutLines = MONTHLY_DEFAULT_CUT_LINES } = opts;
  const validatedCutLines = validateMonthlyCutLines(cutLines);
  if (!Array.isArray(monthlyScores) || monthlyScores.length > SEASON_MONTH_COUNT) {
    fail('INVALID_SEASON_SCORES', `monthlyScores must be an array of at most ${SEASON_MONTH_COUNT} entries`);
  }

  let goldMonths = 0;
  let scoredMonths = 0;
  let sumHundredths = 0n;
  for (let i = 0; i < monthlyScores.length; i += 1) {
    const val = monthlyScores[i];
    if (val === null) continue;
    requireFiniteInRange(val, 0, 100, 'INVALID_SEASON_SCORES', `monthlyScores[${i}]`);
    const h = toHundredths(val);
    if (h === null) fail('INVALID_SEASON_SCORES', `monthlyScores[${i}] must have at most 2 decimals`);
    scoredMonths += 1;
    sumHundredths += BigInt(h);
    if (val >= validatedCutLines.gold) goldMonths += 1;
  }

  const averageScore = scoredMonths
    ? Number(divideRoundHalfUp(sumHundredths, BigInt(scoredMonths))) / 100
    : null;
  const qualified = goldMonths >= SEASON_TOP_PRIZE_MIN_GOLD_MONTHS;

  return {
    qualified,
    goldMonths,
    scoredMonths,
    averageScore,
    prizeCents: qualified ? SEASON_TOP_PRIZE_CENTS : 0,
    altPaidDaysOff: qualified ? SEASON_TOP_PRIZE_PAID_DAYS_OFF : 0,
  };
}

function parseDateParts(ymdStr, code, label) {
  const valid = typeof ymdStr === 'string' ? validCalendarDate(ymdStr) : null;
  if (!valid) fail(code, `${label} must be a valid YYYY-MM-DD date`);
  const [year, month, day] = valid.split('-').map(Number);
  return { year, month, day };
}

function addCalendarYears(ymdStr, years, code = 'INVALID_DATE', label = 'date') {
  const { year, month, day } = parseDateParts(ymdStr, code, label);
  const targetYear = year + years;
  // Match Waves anniversary rule (tech-rewards-calc.js): Feb 29 becomes Mar 1 in non-leap years.
  if (month === 2 && day === 29 && daysInMonth(targetYear, 2) < 29) {
    return `${String(targetYear).padStart(4, '0')}-03-01`;
  }
  return `${String(targetYear).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/** Calendar month immediately before `yearMonth` ('YYYY-MM'). */
function previousYearMonth(yearMonth) {
  const { year, month } = parseYearMonth(yearMonth);
  return month === 1 ? `${year - 1}-12` : `${year}-${pad2(month - 1)}`;
}

/** First payday (Friday) strictly after the calendar month `yearMonth` ends. */
function firstFridayAfterMonth(yearMonth) {
  const { to } = monthWindow(yearMonth);
  const endDow = new Date(`${to}T12:00:00Z`).getUTCDay(); // 0=Sun..6=Sat
  const delta = ((FRIDAY - endDow + 7) % 7) || 7; // strictly after month end: 1..7 days
  return addStaffWorkDays(to, delta);
}

/** Busy-season window (Mar 1 - Aug 31) for `year`. */
function seasonWindowV2(year) {
  if (!Number.isInteger(year) || year < 2000 || year > 2200) {
    fail('INVALID_YEAR', 'year must be an integer between 2000 and 2200');
  }
  return {
    start: `${year}-${pad2(SEASON_START_MONTH)}-01`,
    end: `${year}-${pad2(SEASON_END_MONTH)}-${pad2(SEASON_END_DAY)}`,
  };
}

/** Last Friday of September of `year` (ET calendar date): busy-season top prize payday. */
function seasonTopPrizePayDate(year) {
  if (!Number.isInteger(year) || year < 2000 || year > 2200) {
    fail('INVALID_YEAR', 'year must be an integer between 2000 and 2200');
  }
  const sep30 = `${year}-09-30`;
  const dow = new Date(`${sep30}T12:00:00Z`).getUTCDay();
  const delta = (dow - FRIDAY + 7) % 7;
  return addStaffWorkDays(sep30, -delta);
}

/**
 * Flat anniversary stay bonus schedule for `hireDate` (Nov 27 Waterfall lock):
 * Year 1 = $1,500, Year 3 = $3,000, Year 5 = $5,000.
 */
function stayBonusFlatSchedule(hireDate) {
  parseDateParts(hireDate, 'INVALID_HIRE_DATE', 'hireDate');
  return STAY_BONUS_FLAT_MILESTONES.map(({ years, cents }) => ({
    years,
    cents,
    dueDate: addCalendarYears(hireDate, years, 'INVALID_HIRE_DATE', 'hireDate'),
  }));
}

/** Next flat anniversary stay bonus on or after `asOf`, or null after Year 5. */
function nextFlatStayBonus(opts) {
  requireObject(opts, 'INVALID_OPTIONS', 'nextFlatStayBonus options');
  const { hireDate, asOf } = opts;
  parseDateParts(hireDate, 'INVALID_HIRE_DATE', 'hireDate');
  parseDateParts(asOf, 'INVALID_AS_OF', 'asOf');
  if (hireDate > asOf) fail('INVALID_HIRE_DATE', 'hireDate must not be after asOf');
  return stayBonusFlatSchedule(hireDate).find((m) => m.dueDate >= asOf) || null;
}

module.exports = {
  TechScorecardV2Error,
  MONTHLY_PART_KEYS,
  MONTHLY_DEFAULT_WEIGHTS,
  MONTHLY_TRUCK_CARE_WEIGHTS,
  MONTHLY_DEFAULT_CUT_LINES,
  MONTHLY_BONUS_CENTS,
  GOLD_STREAK_PRIOR_REQUIRED,
  SAFETY_CAP_SCORE,
  SEASON_TOP_PRIZE_CENTS,
  SEASON_TOP_PRIZE_PAID_DAYS_OFF,
  SEASON_TOP_PRIZE_MIN_GOLD_MONTHS,
  STAY_BONUS_FLAT_MILESTONES,
  CALLBACK_FULL_PER_100,
  CALLBACK_ZERO_PER_100,
  PRODUCT_USE_FULL_BAND_PCT,
  PRODUCT_USE_ZERO_BAND_PCT,
  REVIEW_FULL_COUNT,
  REVIEW_HALF_MIN_COUNT,
  monthWindow,
  rollingThreeMonthWindow,
  previousYearMonth,
  firstFridayAfterMonth,
  seasonWindowV2,
  seasonTopPrizePayDate,
  stayBonusFlatSchedule,
  nextFlatStayBonus,
  monthlyTier,
  monthlyWeightedScore,
  monthlyBonusCents,
  callbackScoreV2,
  productUseScoreV2,
  reviewScoreV2,
  seasonTopPrize,
};
