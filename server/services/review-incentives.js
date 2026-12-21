const db = require('../models/db');
const logger = require('./logger');
const {
  etParts, etDateString, addETDays, parseETDateTime, validCalendarDate,
} = require('../utils/datetime-et');
const { runExclusive, wasLockSkipped } = require('../utils/cron-lock');
const featureGates = require('../config/feature-gates');
const { STAFF_TIME_ZONE } = require('../utils/staff-time-work-date');
const OUTREACH = require('./review-outreach-templates');

const DELIVERED_REVIEW_REQUEST_STATUSES = ['sent', 'opened', 'submitted', 'completed', 'reviewed', 'rated', 'reminded'];
// Paid payouts are immutable payroll history; unpaid payouts tied to a Google
// review stay valid only while that review is live on Google and meets minRating.
const ELIGIBLE_PAYOUT_REVIEW_SQL = "(p.status = 'paid' OR p.google_review_id IS NULL OR (gr.id IS NOT NULL AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))";

// Looked up on the module at call time: tests load this file under partial
// feature-gates mocks, and a missing reader must read as "gate off".
const reviewBonusAskFirstLive = () => typeof featureGates.reviewBonusAskFirstLive === 'function'
  && featureGates.reviewBonusAskFirstLive();

const POLICY_KEY = 'review_incentives.policy';
const DEFAULT_POLICY = {
  enabled: true,
  amountCents: 500,
  currency: 'USD',
  eligibleSources: ['google_review'],
  minRating: 1,
  requireCustomerMatchForGoogle: true,
  programStartsAt: null,
  // Reviews a technician can be paid for in one ET calendar month (owner 2026-11-20 D4: 15). null = no cap.
  monthlyCapCount: null,
  // Owner 2026-11-27: once a technician reaches stepThresholdCount reviews in an ET calendar month (8),
  // every counted review that month pays stepAmountCents (2000 = $20). Both null = no step.
  stepThresholdCount: null,
  stepAmountCents: null,
};

const PAYOUT_ELIGIBLE_SOURCES = ['google_review'];

const DAY_MS = 24 * 60 * 60 * 1000;
// Offer Letter v12 & Employee Handbook v17 (owner 2026-12-21, E4):
// credit verified Google reviews when the customer was served (or sent a delivered review ask) within the prior 60 days.
const REVIEW_ATTRIBUTION_WINDOW_DAYS = 60;

function toInt(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asDate(value, fallback = new Date()) {
  const d = value ? new Date(value) : new Date(fallback);
  return Number.isNaN(d.getTime()) ? new Date(fallback) : d;
}

function validDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizedIsoDate(value) {
  const d = validDate(value);
  return d ? d.toISOString() : null;
}

function dateOnly(date) {
  return asDate(date).toISOString().slice(0, 10);
}

function isDateOnlyString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function etBusinessDateAnchor(date) {
  if (isDateOnlyString(date)) {
    const [year, month, day] = date.trim().split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  }
  return asDate(date);
}

function etBusinessDate(date) {
  return etDateString(etBusinessDateAnchor(date));
}

function etBusinessDateOffset(date, days) {
  return etDateString(addETDays(etBusinessDateAnchor(date), days));
}

function weekPeriodFor(date) {
  const d = etBusinessDateAnchor(date);
  const { dayOfWeek } = etParts(d);
  const start = addETDays(d, dayOfWeek === 0 ? -6 : 1 - dayOfWeek);
  const end = addETDays(start, 6);
  return {
    start: etDateString(start),
    end: etDateString(end),
  };
}

// Owner 2026-11-20 D4: a whole number 1..1000 is a cap; 0, a fraction, text or anything else means no cap.
function normalizeMonthlyCap(value) {
  return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : null;
}

// Owner 2026-11-27: monthly step threshold (2..1000) and stepped rate (> amountCents, <= PG integer max)
// work strictly as a pair. Lenient reads normalize incomplete or contradictory pairs to null/null.
function normalizeStepFields({ amountCents, monthlyCapCount, stepThresholdCount, stepAmountCents }) {
  const threshold = Number.isInteger(stepThresholdCount) && stepThresholdCount >= 2 && stepThresholdCount <= 1000
    ? stepThresholdCount
    : null;
  const amount = Number.isInteger(stepAmountCents) && stepAmountCents >= 0 && stepAmountCents <= 2147483647
    ? stepAmountCents
    : null;
  if (threshold === null || amount === null) return { stepThresholdCount: null, stepAmountCents: null };
  if (amount <= amountCents) return { stepThresholdCount: null, stepAmountCents: null };
  if (monthlyCapCount !== null && threshold > monthlyCapCount) return { stepThresholdCount: null, stepAmountCents: null };
  return { stepThresholdCount: threshold, stepAmountCents: amount };
}

function parsePolicy(value) {
  if (!value) return { ...DEFAULT_POLICY };
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_POLICY };
    }
    const amountCents = Math.max(0, toInt(parsed.amountCents, DEFAULT_POLICY.amountCents));
    const monthlyCapCount = normalizeMonthlyCap(parsed.monthlyCapCount);
    return {
      ...DEFAULT_POLICY,
      ...parsed,
      amountCents,
      minRating: Math.max(1, Math.min(5, toInt(parsed.minRating, DEFAULT_POLICY.minRating))),
      eligibleSources: PAYOUT_ELIGIBLE_SOURCES,
      programStartsAt: normalizedIsoDate(parsed.programStartsAt) || null,
      monthlyCapCount,
      ...normalizeStepFields({
        amountCents,
        monthlyCapCount,
        stepThresholdCount: parsed.stepThresholdCount,
        stepAmountCents: parsed.stepAmountCents,
      }),
    };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

function reviewEarnedAt(review) {
  return validDate(review?.review_created_at || review?.created_at) || new Date();
}

function programStart(policy) {
  return validDate(policy?.programStartsAt);
}

function reviewWithinProgramWindow(review, policy) {
  const startsAt = programStart(policy);
  if (!startsAt) return true;
  return reviewEarnedAt(review).getTime() >= startsAt.getTime();
}

function operationalError(message, statusCode = 400, code = 'review_incentive_error') {
  const err = new Error(message);
  err.isOperational = true;
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Ids of the payouts over the monthly cap (owner 2026-11-20 D4), computed on read: no
 * status or amount column ever changes for the cap. Each technician's payouts are ranked
 * per ET calendar month, paid rows first, then earned_at, then id, so a late-arriving
 * earlier-dated review can never push an already-paid row out. A payout ranked past `cap`
 * is over it. Counts only the payout sources with an amount. `technicianIds` (an array or a
 * subquery) only narrows the scan; ranks stay whole-month. No cap returns an empty set.
 */
async function overCapPayoutIds(conn, { cap, technicianIds = null, minRating = 1 } = {}) {
  if (!normalizeMonthlyCap(cap)) return new Set();
  const ranked = monthRankQuery(conn, { minRating });
  if (technicianIds) ranked.whereIn('p.technician_id', technicianIds);
  const rows = await conn.select('ranked.id').from(ranked.as('ranked')).where('ranked.month_rank', '>', cap);
  return new Set(rows.map((row) => row.id));
}

// The ranking behind the cap: one row per counted payout with its rank in its technician's ET month.
function monthRankQuery(conn, { minRating = 1 } = {}) {
  const ratingFloor = Math.max(1, toInt(minRating, 1));
  return conn('review_incentive_payouts as p')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .whereIn('p.source', PAYOUT_ELIGIBLE_SOURCES)
    .where('p.amount_cents', '>', 0)
    .whereNotNull('p.technician_id')
    .whereRaw(ELIGIBLE_PAYOUT_REVIEW_SQL, [ratingFloor])
    .select('p.id', conn.raw(
      `row_number() over (partition by p.technician_id, date_trunc('month', p.earned_at AT TIME ZONE ?)
        order by (p.status = 'paid') desc, p.earned_at, p.id) as month_rank`,
      [STAFF_TIME_ZONE],
    ));
}

/**
 * Adds each row's cap rank to a query on `review_incentive_payouts as p`, in the SAME statement, so the
 * rows and their ranks come from one snapshot (owner 2026-11-20 D4). Read it back with isOverMonthlyCap.
 */
function withMonthRank(conn, query, { minRating = 1 } = {}) {
  return query.with('ranked', monthRankQuery(conn, { minRating })).leftJoin('ranked as rk', 'rk.id', 'p.id').select('rk.month_rank');
}

/** True for an unpaid payout ranked past the cap. No cap, or a row the ranking does not count, is never over. */
function isOverMonthlyCap(row, cap) {
  return Boolean(normalizeMonthlyCap(cap)) && row.status !== 'paid' && Number(row.month_rank) > cap;
}

async function getPolicy(conn = db) {
  try {
    const row = await conn('system_settings').where({ key: POLICY_KEY }).first();
    return parsePolicy(row?.value);
  } catch (err) {
    logger.warn(`[review-incentives] policy lookup failed; using defaults (${err?.code || err?.name || 'Error'})`);
    return { ...DEFAULT_POLICY };
  }
}

// One strict validator for the review bonus policy (owner 2026-11-20 D4). Every known field is checked by
// type first, then range; no coercion (a numeric string, an object, NaN or "12abc" is refused). Unknown keys
// pass through as the lenient parser lets them. Used on a save (the patch and the merged result), on the
// stored row, and so on every payment read.
// The program cutoff as a SAVE accepts it (owner 2026-11-20 D4): a real calendar date-only value (stored as
// the instant of that Eastern midnight, via the repo's parseETDateTime) or a timestamp with an explicit offset
// (Z or +hh:mm). An impossible date or time, or an offset-free timestamp (Railway's UTC would decide it), is
// refused. Returns the UTC ISO instant to store, or null. Read paths do not use it: a stored value keeps the
// meaning it always had.
const CUTOFF_STAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;
function parseProgramCutoffForSave(value) {
  if (typeof value !== 'string') return null;
  if (validCalendarDate(value)) {
    const startOfDay = parseETDateTime(`${value}T00:00`);
    return Number.isNaN(startOfDay.getTime()) ? null : startOfDay.toISOString();
  }
  const m = CUTOFF_STAMP.exec(value);
  if (!m || !validCalendarDate(m[1])) return null;
  const [, , hh, mm, ss, , oh, om] = m;
  if (Number(hh) > 23 || Number(mm) > 59 || Number(ss || 0) > 59 || Number(oh || 0) > 23 || Number(om || 0) > 59) return null;
  const stamp = new Date(value);
  return Number.isNaN(stamp.getTime()) ? null : stamp.toISOString();
}

const POLICY_FIELD_CHECKS = {
  enabled: (v) => typeof v === 'boolean',
  // Upper bound = the payout amount_cents column (PG integer).
  amountCents: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2147483647,
  currency: (v) => typeof v === 'string' && /^[A-Za-z]{3}$/.test(v),
  eligibleSources: (v) => Array.isArray(v) && v.every((source) => typeof source === 'string'),
  minRating: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5,
  requireCustomerMatchForGoogle: (v) => typeof v === 'boolean',
  programStartsAt: (v) => v === null || (typeof v === 'string' && normalizedIsoDate(v) !== null),
  monthlyCapCount: (v) => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1000),
  stepThresholdCount: (v) => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 2 && v <= 1000),
  stepAmountCents: (v) => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2147483647),
};

function assertValidStepCrossFields(policy) {
  const hasThreshold = policy.stepThresholdCount !== null;
  const hasAmount = policy.stepAmountCents !== null;
  if (!hasThreshold && !hasAmount) return;
  if (hasThreshold !== hasAmount) {
    throw operationalError(
      'The review bonus settings "stepThresholdCount" and "stepAmountCents" must both be set or both be null',
      422,
      'review_policy_invalid',
    );
  }
  if (policy.stepAmountCents <= policy.amountCents) {
    throw operationalError(
      'The review bonus setting "stepAmountCents" must be greater than "amountCents"',
      422,
      'review_policy_invalid',
    );
  }
  if (policy.monthlyCapCount !== null && policy.stepThresholdCount > policy.monthlyCapCount) {
    throw operationalError(
      'The review bonus setting "stepThresholdCount" cannot exceed "monthlyCapCount"',
      422,
      'review_policy_invalid',
    );
  }
}

/** Checks the fields present in `fields` and returns them normalized; throws a 422 on any bad one. */
function checkPolicyFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw operationalError('The review bonus settings must be an object', 422, 'review_policy_invalid');
  }
  const checked = {};
  for (const [name, value] of Object.entries(fields)) {
    const check = POLICY_FIELD_CHECKS[name];
    if (value === undefined) continue;
    if (check && !check(value)) {
      throw operationalError(`The review bonus setting "${name}" is not valid`, 422, 'review_policy_invalid');
    }
    checked[name] = name === 'programStartsAt' && value !== null ? normalizedIsoDate(value) : value;
  }
  return checked;
}

/** A whole policy: absent fields take the defaults, every present field must be valid. Throws on a bad one. */
function validatePolicyStrict(fields) {
  const policy = { ...DEFAULT_POLICY, ...checkPolicyFields(fields), eligibleSources: PAYOUT_ELIGIBLE_SOURCES };
  assertValidStepCrossFields(policy);
  return policy;
}

/**
 * The policy for a payment decision. Unlike getPolicy it THROWS on a database error and on a stored
 * row that is not a decodable policy object (malformed JSON, an array, a scalar): a failed or garbled
 * read must stop the payment, never read as "no cap". Only a missing row, or a valid legacy object
 * without monthlyCapCount, is uncapped.
 */
async function getPolicyStrict(conn = db, key = POLICY_KEY) {
  const row = await conn('system_settings').where({ key }).first();
  if (!row) return { ...DEFAULT_POLICY };
  let decoded = row.value;
  try {
    if (typeof decoded === 'string') decoded = JSON.parse(decoded);
  } catch {
    decoded = null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw operationalError('The review bonus policy is stored in a form that cannot be read', 500, 'review_policy_malformed');
  }
  try {
    return validatePolicyStrict(decoded);
  } catch (err) {
    if (err.code !== 'review_policy_invalid') throw err;
    throw operationalError(`The stored review bonus policy cannot be read (${err.message})`, 500, 'review_policy_malformed');
  }
}

/**
 * The settings lock of a policy key: one advisory lock both sides take (owner 2026-11-20 D4). A save takes
 * it exclusive; every payment decision takes it SHARED, before it reads the policy, held to commit. So a
 * save waits for open payments, and a payment that starts after a save sees the saved policy. Lock order
 * everywhere: this lock first, then the payout rows (lockPayoutRows), then the technician locks.
 */
async function lockPolicy(conn, { key = POLICY_KEY, shared = false } = {}) {
  const fn = shared ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await conn.raw(`select ${fn}(hashtext(?))`, [`system_settings:${key}`]);
}

/** The policy for a payment decision: the shared settings lock first, then the strict read. */
async function getPolicyForPayment(trx, key = POLICY_KEY) {
  await lockPolicy(trx, { key, shared: true });
  return getPolicyStrict(trx, key);
}

/**
 * Locks the given payout rows FOR UPDATE in ONE statement ordered by id, and returns them. Every path
 * that pays a review bonus takes its full id set through here before any technician lock, so two paths
 * can never hold rows the other needs in a different order (owner 2026-11-20 D4).
 */
async function lockPayoutRows(conn, ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  return conn('review_incentive_payouts')
    .whereIn('id', unique).orderBy('id').forUpdate()
    .select('id', 'technician_id', 'source', 'status', 'google_review_id');
}

/**
 * Takes the monthly-cap lock of each technician (a transaction advisory lock, held to commit), in id
 * order. Every path that pays a review bonus takes it before ranking, so a manual mark-paid and a pay
 * run serialize per technician (owner 2026-11-20 D4). Call it inside a transaction, after the payout
 * rows are locked, so every caller locks rows first and the technician lock second.
 */
async function lockTechnicianCap(conn, technicianIds) {
  const ids = [...new Set((technicianIds || []).filter(Boolean))].sort();
  for (const id of ids) {
    await conn.raw('select pg_advisory_xact_lock(hashtext(?))', [`review-bonus-cap:${id}`]);
  }
}

// Every policy field a full replacement must carry (eligibleSources is fixed by the code;
// stepThresholdCount and stepAmountCents stay optional on replace: true and default to null).
const OPTIONAL_REPLACEMENT_FIELDS = new Set(['eligibleSources', 'stepThresholdCount', 'stepAmountCents']);
const REPLACEMENT_FIELDS = Object.keys(DEFAULT_POLICY).filter((key) => !OPTIONAL_REPLACEMENT_FIELDS.has(key));

function compareMonthlyPayouts(a, b) {
  const paidDiff = (b.status === 'paid' ? 1 : 0) - (a.status === 'paid' ? 1 : 0);
  if (paidDiff !== 0) return paidDiff;
  if (a.earned_at && b.earned_at) {
    const timeDiff = asDate(a.earned_at).getTime() - asDate(b.earned_at).getTime();
    if (timeDiff !== 0) return timeDiff;
  } else {
    const aDay = a.earned_on || '';
    const bDay = b.earned_on || '';
    if (aDay !== bDay) return aDay < bDay ? -1 : 1;
  }
  const aId = String(a.id || '');
  const bId = String(b.id || '');
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}

function payoutEarnedOn(payout) {
  if (isDateOnlyString(payout.earned_on)) return payout.earned_on.trim();
  return payout.earned_at ? etBusinessDate(payout.earned_at) : null;
}

function lookupPaidLineAmount(paidLineAmountByPayoutId, payoutId) {
  if (!paidLineAmountByPayoutId) return undefined;
  if (paidLineAmountByPayoutId instanceof Map) return paidLineAmountByPayoutId.get(payoutId);
  return Object.hasOwn(paidLineAmountByPayoutId, payoutId) ? paidLineAmountByPayoutId[payoutId] : undefined;
}

function accumulatePaidCatchup(cappedPayouts, stepAmountCents, paidLineAmountByPayoutId, paidCatchupByPayoutId) {
  let grossCatchupOwed = 0;
  let netCatchupCents = 0;
  const catchupByPayoutId = new Map();
  const underpaidPayoutIds = [];
  for (const payout of cappedPayouts) {
    if (payout.status !== 'paid') continue;
    const linePaid = lookupPaidLineAmount(paidLineAmountByPayoutId, payout.id);
    const actualPaidCents = linePaid != null ? Number(linePaid) : Number(payout.amount_cents);
    const grossDelta = Math.max(0, stepAmountCents - actualPaidCents);
    if (grossDelta <= 0) continue;
    grossCatchupOwed += grossDelta;
    const priorCatchup = Math.max(0, Number(lookupPaidLineAmount(paidCatchupByPayoutId, payout.id)) || 0);
    const netDelta = Math.max(0, grossDelta - priorCatchup);
    if (netDelta <= 0) continue;
    netCatchupCents += netDelta;
    underpaidPayoutIds.push(payout.id);
    catchupByPayoutId.set(payout.id, {
      payoutId: payout.id,
      amountCents: netDelta,
      earnedOn: payoutEarnedOn(payout),
    });
  }
  return { grossCatchupOwed, netCatchupCents, catchupByPayoutId, underpaidPayoutIds };
}

function buildEffectiveAmounts(cappedPayouts, stepReached, stepAmountCents, paidCatchupByPayoutId) {
  const effectiveAmountByPayoutId = new Map();
  for (const payout of cappedPayouts) {
    if (payout.status !== 'earned') continue;
    const base = Number(payout.amount_cents);
    const gross = stepReached ? Math.max(base, stepAmountCents) : base;
    const priorCatchup = Math.max(0, Number(lookupPaidLineAmount(paidCatchupByPayoutId, payout.id)) || 0);
    effectiveAmountByPayoutId.set(payout.id, Math.max(0, gross - priorCatchup));
  }
  return effectiveAmountByPayoutId;
}

/**
 * Pure monthly review step calculation for one technician in one ET calendar month (owner 2026-11-27).
 * Ranks eligible payouts by (status = 'paid') DESC, earned_at ASC, id ASC, applies monthlyCapCount,
 * determines whether stepThresholdCount is reached, computes effectiveAmountCents for each earned
 * within-cap payout, and calculates per-payout retroactive catch-up owed across already-paid within-cap
 * payouts (allocating each catch-up to that review's own earned workweek for exact FLSA overtime).
 */
function computeMonthlyReviewStepPlan({
  policy = DEFAULT_POLICY,
  payouts = [],
  paidLineAmountByPayoutId = new Map(),
  paidCatchupByPayoutId = new Map(),
} = {}) {
  const cfg = policy || DEFAULT_POLICY;
  const cap = normalizeMonthlyCap(cfg.monthlyCapCount);
  const step = normalizeStepFields({
    amountCents: Number.isInteger(cfg.amountCents) ? cfg.amountCents : 0,
    monthlyCapCount: cap,
    stepThresholdCount: cfg.stepThresholdCount,
    stepAmountCents: cfg.stepAmountCents,
  });
  const eligible = (payouts || [])
    .filter((p) => p && Number(p.amount_cents) > 0
      && (p.source == null || PAYOUT_ELIGIBLE_SOURCES.includes(p.source))
      && (p.status == null || p.status === 'earned' || p.status === 'paid'))
    .sort(compareMonthlyPayouts);
  const cappedPayouts = cap ? eligible.slice(0, cap) : eligible;
  const overCapIds = new Set((cap ? eligible.slice(cap) : []).map((p) => p.id));
  const stepReached = Boolean(step.stepThresholdCount && step.stepAmountCents && cappedPayouts.length >= step.stepThresholdCount);
  const effectiveAmountByPayoutId = buildEffectiveAmounts(cappedPayouts, stepReached, step.stepAmountCents, paidCatchupByPayoutId);
  const {
    grossCatchupOwed,
    netCatchupCents,
    catchupByPayoutId,
    underpaidPayoutIds,
  } = stepReached
    ? accumulatePaidCatchup(cappedPayouts, step.stepAmountCents, paidLineAmountByPayoutId, paidCatchupByPayoutId)
    : { grossCatchupOwed: 0, netCatchupCents: 0, catchupByPayoutId: new Map(), underpaidPayoutIds: [] };
  return {
    stepReached,
    countedCount: cappedPayouts.length,
    stepThresholdCount: step.stepThresholdCount,
    stepAmountCents: step.stepAmountCents,
    monthlyCapCount: cap,
    cappedPayouts,
    overCapPayoutIds: overCapIds,
    effectiveAmountByPayoutId,
    catchupByPayoutId,
    grossCatchupOwed,
    netCatchupCents,
    underpaidPayoutIds,
  };
}

async function savePolicy(rawPatch = {}, conn = db, { key = POLICY_KEY } = {}) {
  // Read, merge and upsert in one transaction under a lock per settings key, taken BEFORE the read so
  // it also works when the row is absent: two PATCHes cannot overwrite each other's fields (owner
  // 2026-11-20 D4). A failed read must not overwrite a stored cap with the defaults. While the stored
  // row is unreadable a partial patch is refused: only an explicit full replacement (replace: true
  // with every field) overwrites it.
  // The body must be a plain object before anything is read from it (an array or scalar would otherwise
  // spread into fields); nothing is read or written otherwise.
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throw operationalError('The review bonus settings must be an object', 422, 'review_policy_invalid');
  }
  const { replace = false, ...rawFields } = rawPatch;
  // A bad field is refused (422) before anything is read or written: the stored row stays as it was.
  const policyPatch = checkPolicyFields(rawFields);
  // The cutoff is stricter on a save: what is stored is always an unambiguous instant.
  if (typeof rawFields.programStartsAt === 'string') {
    const instant = parseProgramCutoffForSave(rawFields.programStartsAt);
    if (!instant) throw operationalError('The review bonus setting "programStartsAt" is not valid', 422, 'review_policy_invalid');
    policyPatch.programStartsAt = instant;
  }
  return conn.transaction(async (trx) => {
    await lockPolicy(trx, { key });
    let current;
    try {
      current = await getPolicyStrict(trx, key);
    } catch (err) {
      if (err.code !== 'review_policy_malformed') throw err;
      if (replace !== true) {
        throw operationalError('The review bonus settings are unreadable; save the full settings to replace them', 409, 'review_policy_unreadable');
      }
      current = { ...DEFAULT_POLICY };
    }
    if (replace === true) {
      const missing = REPLACEMENT_FIELDS.filter((key) => !(key in policyPatch));
      if (missing.length) {
        throw operationalError(`A full replacement needs every setting (missing: ${missing.join(', ')})`, 422, 'review_policy_incomplete');
      }
      current = {};
    }
    const policy = validatePolicyStrict({ ...current, ...policyPatch });
    const now = new Date();
    await trx('system_settings')
      .insert({
        key,
        value: JSON.stringify(policy),
        category: 'reviews',
        description: 'Technician review incentive automation policy',
        created_at: now,
        updated_at: now,
      })
      .onConflict('key')
      .merge({
        value: JSON.stringify(policy),
        category: 'reviews',
        description: 'Technician review incentive automation policy',
        updated_at: now,
      });
    return policy;
  });
}

function qualifiesReviewRequest(request, policy) {
  return false;
}

function qualifiesGoogleReview(review, policy) {
  if (!policy.enabled) return false;
  if (!policy.eligibleSources.includes('google_review')) return false;
  if (!review || review.reviewer_name === '_stats') return false;
  if (!reviewWithinProgramWindow(review, policy)) return false;
  // A click-tracking auto-link is probabilistic evidence, and paid payouts
  // block later reassignment — heuristic links never mint money until a
  // human confirms the match (manual attribution restamps link_source to
  // 'manual', which lifts this exclusion). Pre-push P0.
  if (review.link_source === 'click_auto') return false;
  // 'manual_no_visit' = a human confirmed the link explicitly WITHOUT a
  // payable visit — later-resolvable technician evidence must not silently
  // mint the bonus that confirmation declined (pre-push P0). A human
  // attribution WITH a visit restamps 'manual', which is payout-eligible.
  if (review.link_source === 'manual_no_visit') return false;
  if (policy.requireCustomerMatchForGoogle && !review.customer_id) return false;
  const rating = toInt(review.star_rating, 0);
  return rating >= Math.max(1, toInt(policy.minRating, 1));
}

async function resolveTechnicianForReviewRequest(request, conn = db) {
  if (!request) return null;
  if (request.technician_id) {
    return {
      technicianId: request.technician_id,
      serviceRecordId: request.service_record_id || null,
      method: 'review_request.technician_id',
    };
  }

  if (request.service_record_id) {
    const record = await conn('service_records')
      .where({ 'service_records.id': request.service_record_id })
      .leftJoin('scheduled_services', 'service_records.scheduled_service_id', 'scheduled_services.id')
      .select(
        'service_records.id',
        'service_records.technician_id as record_technician_id',
        'scheduled_services.technician_id as scheduled_technician_id',
      )
      .first();
    const technicianId = record?.record_technician_id || record?.scheduled_technician_id || null;
    if (technicianId) {
      return {
        technicianId,
        serviceRecordId: request.service_record_id,
        method: record.record_technician_id ? 'service_records.technician_id' : 'scheduled_services.technician_id',
      };
    }
  }

  if (request.customer_id) {
    const serviceDate = request.service_date || request.rated_at || request.submitted_at || request.created_at || new Date();
    const record = await conn('service_records')
      .where({ customer_id: request.customer_id })
      .whereNotNull('technician_id')
      .where('service_date', '<=', dateOnly(serviceDate))
      .orderBy('service_date', 'desc')
      .first();
    if (record?.technician_id) {
      return {
        technicianId: record.technician_id,
        serviceRecordId: record.id,
        method: 'nearest_prior_service_record',
      };
    }
  }

  return null;
}

// GATE_REVIEW_BONUS_ASK_FIRST (census M8, second technician): the latest visit
// before a review is not always the visit that earned it. A pest + lawn
// customer can see both technicians in one week, and two visits on one date tie.
// The review ask that reached the customer names the visit: the latest ask
// DELIVERED in the 60 days before the review, by email (sent_at) or by text
// (sms_sent_at; the completion-SMS and composer asks stamp only that one).
// A click on the ask link (redirected_at) is not used: nothing proves the
// customer made it, and an undelivered ask's link can be opened by anyone who
// holds it (Codex #6755 security review). Nothing found: the caller falls
// through to today's order.
async function reviewAskTechnician(review, conn, reviewDate) {
  const reviewAt = asDate(reviewDate);
  const since = new Date(reviewAt.getTime() - REVIEW_ATTRIBUTION_WINDOW_DAYS * DAY_MS);
  const inSpan = (value) => {
    const at = validDate(value);
    return at && at <= reviewAt && at >= since ? at : null;
  };
  const asks = await conn('review_requests')
    .where({ customer_id: review.customer_id })
    .whereNotNull('technician_id')
    .where('created_at', '<=', reviewAt)
    .whereRaw(OUTREACH.ASK_TOUCH_SQL);
  let best = null;
  for (const ask of asks) {
    if (!OUTREACH.isAskTemplate(ask.template_key)) continue;
    const at = [inSpan(ask.sent_at), inSpan(ask.sms_sent_at)].filter(Boolean).sort((a, b) => b - a)[0];
    if (at && (!best || at > best.at)) best = { ask, at };
  }
  if (!best) return null;
  return {
    technicianId: best.ask.technician_id,
    serviceRecordId: best.ask.service_record_id || null,
    reviewRequestId: best.ask.id,
    method: 'delivered_review_request',
  };
}

async function resolveTechnicianForGoogleReview(review, conn = db) {
  if (!review?.customer_id) return null;
  const reviewDate = review.review_created_at || review.created_at || new Date();
  const reviewDateOnly = etBusinessDate(reviewDate);
  const cutoff = etBusinessDateOffset(reviewDate, -REVIEW_ATTRIBUTION_WINDOW_DAYS);

  if (reviewBonusAskFirstLive()) {
    const fromAsk = await reviewAskTechnician(review, conn, reviewDate);
    if (fromAsk) return fromAsk;
  }

  const serviceRecord = await conn('service_records')
    .where({ customer_id: review.customer_id, status: 'completed' })
    .whereNotNull('technician_id')
    .where('service_date', '<=', reviewDateOnly)
    .where('service_date', '>=', cutoff)
    .orderBy([
      { column: 'service_date', order: 'desc' },
      { column: 'ended_at', order: 'desc', nulls: 'last' },
      { column: 'updated_at', order: 'desc', nulls: 'last' },
      { column: 'created_at', order: 'desc', nulls: 'last' },
      { column: 'id', order: 'desc' },
    ])
    .first();
  if (serviceRecord?.technician_id) {
    return {
      technicianId: serviceRecord.technician_id,
      serviceRecordId: serviceRecord.id,
      method: 'nearest_prior_service_record',
    };
  }

  const scheduled = await conn('scheduled_services')
    .where({ customer_id: review.customer_id, status: 'completed' })
    .whereNotNull('technician_id')
    .where('scheduled_date', '<=', reviewDateOnly)
    .where('scheduled_date', '>=', cutoff)
    .orderBy([
      { column: 'scheduled_date', order: 'desc' },
      { column: 'completed_at', order: 'desc', nulls: 'last' },
      { column: 'window_start', order: 'desc', nulls: 'last' },
      { column: 'updated_at', order: 'desc', nulls: 'last' },
      { column: 'id', order: 'desc' },
    ])
    .first();
  if (scheduled?.technician_id) {
    return {
      technicianId: scheduled.technician_id,
      serviceRecordId: null,
      method: 'nearest_prior_scheduled_service',
    };
  }

  const reviewAt = asDate(reviewDate);
  const since = new Date(reviewAt.getTime() - REVIEW_ATTRIBUTION_WINDOW_DAYS * DAY_MS);
  const request = await conn('review_requests')
    .where({ customer_id: review.customer_id })
    .whereNotNull('technician_id')
    .whereRaw(OUTREACH.ASK_TOUCH_SQL)
    .whereRaw('(sms_sent_at IS NOT NULL OR sent_at IS NOT NULL)')
    .whereIn('status', DELIVERED_REVIEW_REQUEST_STATUSES)
    .where('created_at', '<=', reviewAt)
    .whereRaw('((sms_sent_at >= ? AND sms_sent_at <= ?) OR (sent_at >= ? AND sent_at <= ?))', [since, reviewAt, since, reviewAt])
    .orderBy([
      { column: 'created_at', order: 'desc' },
      { column: 'id', order: 'desc' },
    ])
    .first();
  if (request?.technician_id) {
    return {
      technicianId: request.technician_id,
      serviceRecordId: request.service_record_id || null,
      reviewRequestId: request.id,
      method: 'recent_review_request',
    };
  }

  return null;
}

async function existingPayoutForSource({ reviewRequestId, googleReviewId, serviceRecordId, technicianId }, conn = db) {
  if (googleReviewId) {
    const row = await conn('review_incentive_payouts').where({ google_review_id: googleReviewId }).first();
    if (row) return row;
  }
  if (!googleReviewId && reviewRequestId) {
    const row = await conn('review_incentive_payouts').where({ review_request_id: reviewRequestId }).first();
    if (row) return row;
  }
  if (!googleReviewId && serviceRecordId && technicianId) {
    const row = await conn('review_incentive_payouts')
      .where({ service_record_id: serviceRecordId, technician_id: technicianId })
      .first();
    if (row) return row;
  }
  return null;
}

async function insertPayout(attrs, conn = db, { syncLockHeld = false } = {}) {
  // Money boundary: never create (or correct) a payout for a review Google
  // has removed. Two layers, mirroring the graphic-persist gate:
  //  1. The per-location `gbp-review-sync:<loc>` advisory lock — the row's
  //     stamp alone can't be trusted mid-cycle: a sync may already hold an
  //     authoritative feed proving the review absent with the reconcile's
  //     stamp still queued. Holding the sync lock means no cycle is in
  //     flight; a busy lock defers the payout (retryable — the hourly scan
  //     retries next tick). Callers already inside the lock pass
  //     syncLockHeld to compose (the advisory lock is per-connection and
  //     would not re-enter).
  //  2. A transaction with the source review row locked FOR UPDATE through
  //     the INSERT, so the stamping UPDATE serializes against it. Fail
  //     closed on a vanished row too.
  if (attrs.googleReviewId) {
    const moneyBoundary = () => conn.transaction(async (trx) => {
      const liveRow = await trx('google_reviews')
        .where({ id: attrs.googleReviewId })
        .whereNull('missing_since')
        .forUpdate()
        .first();
      if (!liveRow) {
        return { created: false, skipped: true, reason: 'removed_from_google' };
      }
      return _insertPayoutRow(attrs, trx);
    });
    if (syncLockHeld) return moneyBoundary();
    const current = await conn('google_reviews').where({ id: attrs.googleReviewId }).first();
    if (!current || current.missing_since != null) {
      return { created: false, skipped: true, reason: 'removed_from_google' };
    }
    const outcome = await runExclusive(
      `gbp-review-sync:${current.location_id}`,
      moneyBoundary,
      { recordHealth: false },
    );
    if (wasLockSkipped(outcome)) {
      return { created: false, skipped: true, reason: 'sync_in_progress' };
    }
    return outcome;
  }
  return _insertPayoutRow(attrs, conn);
}

async function _insertPayoutRow(attrs, conn) {
  const existing = await existingPayoutForSource(attrs, conn);
  if (existing) return { payout: existing, created: false, reason: 'duplicate' };

  const earnedAt = asDate(attrs.earnedAt || new Date());
  const period = weekPeriodFor(earnedAt);
  const row = {
    technician_id: attrs.technicianId,
    customer_id: attrs.customerId || null,
    service_record_id: attrs.serviceRecordId || null,
    review_request_id: attrs.reviewRequestId || null,
    google_review_id: attrs.googleReviewId || null,
    source: attrs.source,
    amount_cents: attrs.amountCents,
    currency: attrs.currency || DEFAULT_POLICY.currency,
    status: 'earned',
    earned_at: earnedAt,
    pay_period_start: period.start,
    pay_period_end: period.end,
    notes: attrs.notes || null,
    attribution_snapshot: JSON.stringify(attrs.attributionSnapshot || {}),
  };

  try {
    const [payout] = await conn('review_incentive_payouts').insert(row).returning('*');
    return { payout: payout || row, created: true };
  } catch (err) {
    if (err?.code === '23505') {
      const duplicate = await existingPayoutForSource(attrs, conn);
      if (duplicate) return { payout: duplicate, created: false, reason: 'duplicate' };
    }
    throw err;
  }
}

async function createPayoutForReviewRequest(requestId, options = {}) {
  return { created: false, skipped: true, reason: 'confirmed_google_review_required' };
}

async function createPayoutForGoogleReview(reviewId, options = {}) {
  const conn = options.conn || db;
  const policy = options.policy || await getPolicyStrict(conn);
  const review = typeof reviewId === 'object'
    ? reviewId
    : await conn('google_reviews').where({ id: reviewId }).first();
  // A stamped row is retained evidence of a review Google has removed — it
  // must never earn a payout (the sync scan filters these too; this guards
  // direct callers passing a row or id).
  if (review && review.missing_since != null) {
    return { created: false, skipped: true, reason: 'removed_from_google' };
  }
  if (review && !reviewWithinProgramWindow(review, policy)) {
    return { created: false, skipped: true, reason: 'before_program_start' };
  }
  if (!qualifiesGoogleReview(review, policy)) {
    return { created: false, skipped: true, reason: 'not_eligible' };
  }

  const attribution = await resolveTechnicianForGoogleReview(review, conn);
  if (!attribution?.technicianId) {
    return { created: false, skipped: true, reason: 'unattributed' };
  }

  return insertPayout({
    technicianId: attribution.technicianId,
    customerId: review.customer_id,
    serviceRecordId: attribution.serviceRecordId || null,
    reviewRequestId: attribution.reviewRequestId || null,
    googleReviewId: review.id,
    source: 'google_review',
    amountCents: policy.amountCents,
    currency: policy.currency,
    earnedAt: review.review_created_at || review.created_at || new Date(),
    attributionSnapshot: {
      method: attribution.method,
      locationId: review.location_id || null,
      starRating: review.star_rating || null,
      googleReviewId: review.google_review_id || null,
    },
  }, conn);
}

async function syncReviewIncentives(options = {}) {
  const conn = options.conn || db;
  const policy = options.policy || await getPolicyStrict(conn);
  const sinceDays = Math.max(1, Math.min(365, toInt(options.sinceDays, 90)));
  const since = new Date(Date.now() - sinceDays * DAY_MS);
  const startsAt = programStart(policy);
  const effectiveSince = startsAt && startsAt > since ? startsAt : since;
  const summary = {
    scannedGoogleReviews: 0,
    created: 0,
    duplicates: 0,
    skipped: 0,
    unattributed: 0,
  };

  if (!policy.enabled) return { ...summary, policyEnabled: false };

  const googleReviews = await conn('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    .whereNull('missing_since')
    .where('review_created_at', '>=', effectiveSince.toISOString())
    .limit(500);

  for (const review of googleReviews) {
    summary.scannedGoogleReviews++;
    const result = await createPayoutForGoogleReview(review, { conn, policy });
    if (result.created) summary.created++;
    else if (result.reason === 'duplicate') summary.duplicates++;
    else if (result.reason === 'unattributed') summary.unattributed++;
    else summary.skipped++;
  }

  if (summary.created > 0) {
    logger.info(`[review-incentives] created=${summary.created} duplicates=${summary.duplicates} unattributed=${summary.unattributed}`);
  }

  return { ...summary, policyEnabled: true };
}

function dollars(cents) {
  return Math.round(toInt(cents, 0)) / 100;
}

function customerName(row) {
  return [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim() || null;
}

function serializePayout(row) {
  return {
    id: row.id,
    technicianId: row.technician_id,
    technicianName: row.technician_name || 'Unassigned',
    customerId: row.customer_id,
    customerName: [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' ') || null,
    source: row.source,
    amountCents: toInt(row.amount_cents, 0),
    amount: dollars(row.amount_cents),
    currency: row.currency || 'USD',
    status: row.status,
    earnedAt: row.earned_at,
    payPeriodStart: row.pay_period_start,
    payPeriodEnd: row.pay_period_end,
    paidAt: row.paid_at,
    exportedAt: row.exported_at,
    rating: row.request_rating || row.review_star_rating || null,
    serviceType: row.request_service_type || null,
    reviewText: row.review_text || null,
  };
}

function serializeCustomer(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: customerName(row) || 'Customer',
    phone: row.phone || null,
    email: row.email || null,
    address: [row.address_line1, row.address_line2].filter(Boolean).join(' ') || null,
    city: row.city || null,
    state: row.state || null,
    zip: row.zip || null,
  };
}

function serializeServiceCandidate(row, type = 'service_record') {
  if (!row) return null;
  const isServiceRecord = type === 'service_record';
  return {
    id: row.id,
    type,
    serviceRecordId: isServiceRecord ? row.id : null,
    scheduledServiceId: isServiceRecord ? (row.scheduled_service_id || null) : row.id,
    serviceDate: row.service_date || row.scheduled_date || null,
    serviceType: row.service_type || null,
    technicianId: row.technician_id || null,
    technicianName: row.technician_name || row.tech_name || 'Technician',
  };
}

async function recentServiceCandidatesForCustomer(customerId, review, conn = db, limit = 8) {
  if (!customerId) return [];
  const reviewDate = review?.review_created_at || review?.created_at || new Date();
  const reviewDateOnly = etBusinessDate(reviewDate);
  const cutoff = etBusinessDateOffset(reviewDate, -90);

  const records = await conn('service_records as sr')
    .leftJoin('technicians as t', 'sr.technician_id', 't.id')
    .where({ 'sr.customer_id': customerId })
    .whereNotNull('sr.technician_id')
    .where('sr.service_date', '<=', reviewDateOnly)
    .where('sr.service_date', '>=', cutoff)
    .orderBy('sr.service_date', 'desc')
    .limit(limit)
    .select(
      'sr.id',
      'sr.scheduled_service_id',
      'sr.service_date',
      'sr.service_type',
      'sr.technician_id',
      't.name as technician_name',
    );

  const services = records.map(row => serializeServiceCandidate(row, 'service_record')).filter(Boolean);
  if (services.length >= limit) return services.slice(0, limit);

  const scheduled = await conn('scheduled_services as ss')
    .leftJoin('technicians as t', 'ss.technician_id', 't.id')
    .where({ 'ss.customer_id': customerId, 'ss.status': 'completed' })
    .whereNotNull('ss.technician_id')
    .where('ss.scheduled_date', '<=', reviewDateOnly)
    .where('ss.scheduled_date', '>=', cutoff)
    .orderBy('ss.scheduled_date', 'desc')
    .limit(limit - services.length)
    .select(
      'ss.id',
      'ss.scheduled_date',
      'ss.service_type',
      'ss.technician_id',
      't.name as technician_name',
    );

  return [
    ...services,
    ...scheduled.map(row => serializeServiceCandidate(row, 'scheduled_service')).filter(Boolean),
  ];
}

function serializeAttributionQueueItem(review, customer, reason) {
  return {
    id: review.id,
    googleReviewId: review.google_review_id || null,
    locationId: review.location_id || null,
    reviewerName: review.reviewer_name || 'Google reviewer',
    starRating: review.star_rating || null,
    reviewText: review.review_text || null,
    reviewCreatedAt: review.review_created_at || review.created_at || null,
    customerId: review.customer_id || null,
    customerName: customerName(customer),
    reason,
  };
}

// The review matcher's decisions this queue lists (services/review-name-match.js): each names one customer for a person to confirm with Match or rule out
// with Dismiss. 'disputed' is a link whose customer's first contact came after the review.
const NAME_MATCH_REASONS = Object.freeze({
  link: 'name_match_link',
  link_confirm: 'name_match_confirm',
  pause: 'name_match_pause',
  household: 'name_match_household',
  disputed: 'name_match_disputed',
});

// A decision row still open: unlinked for a suggestion, still on the disputed customer for a dispute.
function openNameMatch(review) {
  if (!NAME_MATCH_REASONS[review.name_match_result] || !review.name_match_customer_id) return false;
  if (review.name_match_result === 'disputed') return String(review.customer_id || '') === String(review.name_match_customer_id);
  return !review.customer_id;
}

// One open decision as a queue item. customerName stays the LINKED customer (set for a dispute
// only); suggestedCustomerName names the customer the matcher points at.
async function nameMatchQueueItem(review, conn) {
  const suggested = await conn('customers').where({ id: review.name_match_customer_id }).first();
  return {
    ...serializeAttributionQueueItem(review, review.customer_id ? suggested : null, NAME_MATCH_REASONS[review.name_match_result]),
    suggestedCustomerId: review.name_match_customer_id,
    suggestedCustomerName: customerName(suggested),
    // Sent back with Not this customer / Keep link so the dismissal applies only to what was shown.
    nameMatchResult: review.name_match_result,
  };
}

async function getAttributionQueue(options = {}) {
  const conn = options.conn || db;
  const policy = options.policy || await getPolicy(conn);
  const days = Math.max(1, Math.min(365, toInt(options.days, 30)));
  const limit = Math.max(1, Math.min(250, toInt(options.limit, 100)));
  const since = new Date(Date.now() - days * DAY_MS);
  const startsAt = programStart(policy);
  const effectiveSince = startsAt && startsAt > since ? startsAt : since;

  // NOT gated on policy.enabled: click_auto rows must stay confirmable /
  // correctable through this queue even when the payout program is off (GH
  // codex #3483 r1 P1) — only the payout-driven reasons below require the
  // policy. policyEnabled still reports the real flag for the UI.
  // Scan by the PERIOD only — the program-start cutoff would hide click_auto
  // rows predating the payout program from their only correction surface
  // (pre-push P1); the payout-driven branches re-apply the cutoff below.
  const scanned = await conn('google_reviews')
    .where('reviewer_name', '!=', '_stats')
    .whereNull('missing_since')
    .where('review_created_at', '>=', since.toISOString())
    .orderBy('review_created_at', 'desc')
    .limit(limit);
  // Correction rows fetched INDEPENDENTLY of the scan cap AND the reporting
  // period: a busy period can push an older click_auto row past `limit`
  // before eligibility filtering (GH codex #3483 r2 P2), and the UI's 90-day
  // max period would age an unconfirmed link out of its only correction
  // surface while the suppression flag persists forever (pre-push P1).
  // Unresolved click_auto rows are by definition awaiting action — the set
  // stays small because every confirm/re-match restamps them 'manual'.
  // UNCAPPED (pre-push P1): this queue is the ONLY surface that can confirm
  // or re-match a probabilistic link, so every unresolved row must stay
  // reachable — any newest-first cap would suppress the oldest links
  // forever. The result set is bounded in practice by the auto-linker
  // itself (single-digit organic volume; the retro sweep caps at 200 per
  // run and only unconfirmed rows accumulate).
  const clickAutoRows = await conn('google_reviews')
    .where({ link_source: 'click_auto' })
    .whereNotNull('customer_id')
    .whereNull('missing_since')
    .orderBy('review_created_at', 'desc');
  const clickAutoIds = new Set(clickAutoRows.map(r => r.id));
  // The matcher's open decisions, uncapped and outside the period for the same reason: this queue is
  // where a person settles them (a pause can sit on a review from last year).
  const nameMatchRows = (await conn('google_reviews')
    .whereIn('name_match_result', Object.keys(NAME_MATCH_REASONS))
    .whereNotNull('name_match_customer_id')
    .whereNull('missing_since')
    .orderBy('review_created_at', 'desc'))
    .filter((r) => openNameMatch(r) && !clickAutoIds.has(r.id));
  const nameMatchIds = new Set(nameMatchRows.map(r => r.id));
  const reviews = [...clickAutoRows, ...nameMatchRows, ...scanned.filter(r => !clickAutoIds.has(r.id) && !nameMatchIds.has(r.id))];

  const reviewIds = reviews.map(row => row.id).filter(Boolean);
  const paidRows = reviewIds.length
    ? await conn('review_incentive_payouts').whereIn('google_review_id', reviewIds).select('google_review_id')
    : [];
  const paidReviewIds = new Set(paidRows.map(row => row.google_review_id).filter(Boolean));

  const items = [];
  for (const review of reviews) {
    // Before the payout check: a disputed link stays visible even after its bonus was paid.
    if (nameMatchIds.has(review.id)) {
      items.push(await nameMatchQueueItem(review, conn));
      continue;
    }
    if (paidReviewIds.has(review.id)) continue;

    // A click auto-link is excluded from payouts until a human confirms
    // (qualifiesGoogleReview) — and confirmation happens through THIS queue.
    // Checked BEFORE the payout-policy gates: an auto-linked review must be
    // confirmable/correctable even when the program is disabled or the
    // rating is below the payout bar (GH codex #3483 r1 P1), and without
    // this row an auto-linked review with a resolvable technician would be
    // skipped by payout sync yet absent from the only UI that can restamp
    // it 'manual' (pre-push P0 r9): unattributable forever.
    if (review.link_source === 'click_auto' && review.customer_id) {
      const customer = await conn('customers').where({ id: review.customer_id }).first();
      items.push(serializeAttributionQueueItem(review, customer, 'click_auto_confirm'));
      continue;
    }

    if (!policy.enabled) continue;
    // Payout-driven reasons only exist inside the program window.
    if (!reviewWithinProgramWindow(review, policy)) continue;
    const rating = toInt(review.star_rating, 0);
    if (rating < Math.max(1, toInt(policy.minRating, 1))) continue;

    if (!review.customer_id) {
      items.push(serializeAttributionQueueItem(review, null, 'missing_customer'));
      continue;
    }

    // 'manual_no_visit' = a human already confirmed this link knowing there
    // is no attributable visit — re-parking it as missing_technician would
    // make the confirmation unresolvable forever (GH codex #3483 r4).
    if (review.link_source === 'manual_no_visit') continue;

    const customer = await conn('customers').where({ id: review.customer_id }).first();
    const attribution = await resolveTechnicianForGoogleReview(review, conn);
    if (!attribution?.technicianId) {
      items.push(serializeAttributionQueueItem(review, customer, 'missing_technician'));
    }
  }

  return {
    items,
    count: items.length,
    policyEnabled: !!policy.enabled,
    period: {
      days,
      since: effectiveSince.toISOString(),
      programStartsAt: policy.programStartsAt || null,
    },
  };
}

// The customer surname as the attribution search compares it: lowercased and
// apostrophe-free in every form (ASCII ', typographic ’ ‘, modifier ʼ) —
// mirroring normalizeName in review-click-correlation — and then de-accented
// the same way it is (combining marks only: every precomposed Latin letter
// NFD splits into base + mark; ß ø ł æ are NOT folded on either side). No
// unaccent extension exists, so `translate()` carries the table; one
// expression for both spelling directions — a reviewer typed without accents
// against a record stored with them, and the reverse (GH codex r4 P1, r5 P2,
// r8 P2). Every dash form (U+2010–2015, U+2212) folds to "-" the way
// normalizeName folds it, so a typographic hyphen typed or stored still
// equates "Smith‑Jones" with "Smith-Jones" (GH codex r9 P2).
const FOLD = [
  ['-', '\u2010\u2011\u2012\u2013\u2014\u2015\u2212'],
  ['a', 'áàâäãåāąǎạảấầẩẫậắằẳẵặ'], ['c', 'çćčĉċ'], ['d', 'ď'], ['e', 'éèêëēęěėĕẹẻẽếềểễệ'], ['g', 'ğĝġģ'],
  ['i', 'íìîïīįǐĩỉị'], ['l', 'ĺļľ'], ['n', 'ñńňņ'], ['o', 'óòôöõōőǒơọỏốồổỗộớờởỡợ'], ['r', 'řŕŗ'],
  ['s', 'śšşŝș'], ['t', 'ťţț'], ['u', 'úùûüūůűųǔũưụủứừửữự'], ['w', 'ŵ'], ['y', 'ýÿŷỳỵỷỹ'], ['z', 'źžż'],
];
const FOLD_FROM = FOLD.map(([, chars]) => chars).join('');
const FOLD_TO = FOLD.map(([base, chars]) => base.repeat(chars.length)).join('');
const LAST_NAME_FOLDED = `translate(regexp_replace(LOWER(last_name), '[''’‘ʼ]', '', 'g'), '${FOLD_FROM}', '${FOLD_TO}')`;

async function searchAttributionCandidates(options = {}) {
  const conn = options.conn || db;
  const reviewId = options.reviewId;
  const limit = Math.max(1, Math.min(25, toInt(options.limit, 10)));
  if (!reviewId) throw operationalError('reviewId required', 400, 'review_id_required');

  const review = await conn('google_reviews').where({ id: reviewId }).first();
  if (!review || review.reviewer_name === '_stats') {
    throw operationalError('Google review not found', 404, 'review_not_found');
  }
  if (review.missing_since != null) {
    throw operationalError('This review has been removed from Google and can no longer be attributed', 409, 'review_removed_from_google');
  }

  const search = String(options.q || '').trim();
  const fallbackName = String(review.reviewer_name || '').trim();
  const terms = search || fallbackName;
  // Proximity to service ranks in SQL, BEFORE the page is cut (pre-push P1
  // r3/r4): a customer with a completed visit in the same 90-day window the
  // service picker uses (recentServiceCandidatesForCustomer) leads, then
  // last name. Owner ruling 2026-09-03.
  const reviewAt = review.review_created_at || review.created_at || new Date();
  const reviewDateOnly = etBusinessDate(reviewAt);
  const serviceCutoff = etBusinessDateOffset(reviewAt, -90);
  // Live customers only: `active` survives archiving (the archive path stamps
  // deleted_at alone), and an archived record must never be offered for a
  // link it could not be confirmed against (GH codex r8 P2).
  let query = conn('customers')
    .where({ active: true })
    .whereNull('deleted_at')
    .orderByRaw(
      `(EXISTS (SELECT 1 FROM service_records sr WHERE sr.customer_id = customers.id AND sr.technician_id IS NOT NULL AND sr.service_date BETWEEN ? AND ?)
        OR EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.customer_id = customers.id AND ss.status = 'completed' AND ss.technician_id IS NOT NULL AND ss.scheduled_date BETWEEN ? AND ?)) DESC, last_name ASC`,
      [serviceCutoff, reviewDateOnly, serviceCutoff, reviewDateOnly],
    )
    .limit(limit)
    .select(
      'id',
      'first_name',
      'last_name',
      'phone',
      'email',
      'address_line1',
      'address_line2',
      'city',
      'state',
      'zip',
    );

  if (terms) {
    const like = `%${terms}%`;
    const likeLower = `%${terms.toLowerCase()}%`;
    // A two-token Google display name ("slim northgate") rarely equals the
    // customer record ("Sam Northgate"): the COMPLETE surname alone is also a
    // hit (owner ruling 2026-09-03) — every whole-word suffix of the name,
    // so "De La Cruz" is found and not just "Cruz" (GH codex r1 P1). The
    // suffixes are normalized (lowercase, de-accented, apostrophe-free,
    // dashes canonical) and the column is folded the same way
    // (LAST_NAME_FOLDED), so "Muñoz-Pérez" / "Munoz-Perez" typed finds the
    // record whichever way it is stored (GH codex r1 P2, r8 P2), and
    // "O’Connor" finds "O'Connor" or "OConnor" (GH codex r4 P1, r5 P2).
    // Surnames derive from the REVIEWER NAME fallback only — an explicit
    // search-box value keeps the plain field matching ("10 Main Street" must
    // not add every customer surnamed Street, ranked ahead of the address
    // hit; GH codex r2 P2).
    const { reviewerSurnames } = require('./review-click-correlation');
    const surnames = search ? [] : reviewerSurnames(fallbackName);
    query = query.where(function searchCustomers() {
      this.whereILike('first_name', like)
        .orWhereILike('last_name', like)
        .orWhereRaw("LOWER(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) LIKE ?", [likeLower]);
      if (surnames.length) {
        this.orWhereRaw(`${LAST_NAME_FOLDED} IN (${surnames.map(() => '?').join(', ')})`, surnames);
      }
      this.orWhereILike('phone', like)
        .orWhereILike('email', like)
        .orWhereILike('address_line1', like)
        .orWhereILike('city', like);
    });
  }

  const customers = await query;
  // The row's currently linked customer leads the list: pinned first
  // wherever the search returned them (pre-push P1 r2), and for a
  // click_auto/manual_no_visit row ALWAYS present (pre-push P1) — the
  // correlation module's linked-customer suppression keeps them out of
  // likelyReviewers, and a handle reviewer name ("SunshineGal88") matches
  // no customer search, so the confirm queue's own subject would otherwise
  // open with no card and no confirm button, forcing the admin to retype
  // the displayed name. Strict active === true, matching the search filter
  // — an inactive customer is never offered for confirmation (GH codex
  // #3483 r5/r8).
  if (review.customer_id) {
    const linkedId = String(review.customer_id);
    const at = customers.findIndex((c) => String(c.id) === linkedId);
    if (at > 0) customers.unshift(...customers.splice(at, 1));
    else if (at < 0 && (review.link_source === 'click_auto' || review.link_source === 'manual_no_visit')) {
      const current = await conn('customers')
        .where({ id: review.customer_id, active: true })
        .whereNull('deleted_at')
        .first(
          'id',
          'first_name',
          'last_name',
          'phone',
          'email',
          'address_line1',
          'address_line2',
          'city',
          'state',
          'zip',
        );
      if (current) customers.unshift(current);
    }
  }
  await pinSuggestedCustomer(review, customers, conn);
  const candidates = [];
  for (const customer of customers) {
    const services = await recentServiceCandidatesForCustomer(customer.id, review, conn);
    candidates.push({
      ...serializeCustomer(customer),
      services,
    });
  }

  // Click-time correlation: customers whose tracked review-link click landed
  // near this review's timestamp. Rendered as a separate "likely reviewers"
  // section so a name mismatch ("SunshineGal88") still surfaces the probable
  // customer. Suggestion only — attribution stays a manual confirm.
  const { findLikelyReviewers } = require('./review-click-correlation');
  const likelyRaw = await findLikelyReviewers(review, { conn, limit: 4 });
  const likelyReviewers = [];
  for (const l of likelyRaw) {
    const services = await recentServiceCandidatesForCustomer(l.customerId, review, conn);
    likelyReviewers.push({
      ...serializeCustomer({
        id: l.customerId,
        first_name: l.firstName,
        last_name: l.lastName,
        phone: l.phone,
        email: l.email,
        address_line1: l.addressLine1,
        address_line2: l.addressLine2,
        city: l.city,
        state: l.state,
        zip: l.zip,
      }),
      services,
      clickedAt: l.clickedAt,
      clickOffsetLabel: l.clickOffsetLabel,
      clickedBeforeReview: l.clickedBeforeReview,
      locationMatch: l.locationMatch,
      alreadyFlagged: l.alreadyFlagged,
      nameMatch: l.nameMatch === true,
    });
  }

  await attachLinkEvidence(review, [...candidates, ...likelyReviewers], conn);

  return {
    review: serializeAttributionQueueItem(review, null, review.customer_id ? 'missing_technician' : 'missing_customer'),
    candidates,
    likelyReviewers,
  };
}

// The matcher's suggestion for an unlinked review leads the candidate list, so its one tap is there
// even when the name search missed it ("Rebecca Shively" does not find "Shivley").
async function pinSuggestedCustomer(review, customers, conn) {
  if (review.customer_id || !openNameMatch(review)) return;
  const id = String(review.name_match_customer_id);
  const at = customers.findIndex((c) => String(c.id) === id);
  if (at === 0) return;
  if (at > 0) {
    customers.unshift(...customers.splice(at, 1));
    return;
  }
  const suggested = await conn('customers')
    .where({ id: review.name_match_customer_id, active: true })
    .whereNull('deleted_at')
    .first('id', 'first_name', 'last_name', 'phone', 'email', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  if (suggested) customers.unshift(suggested);
}

// Why each candidate fits this review or not (owner 2026-10-31): the name evidence, the first known
// contact against the review date, and activity around it (review-link-evidence.js). Display only:
// nothing here links, marks or sends. A failed read leaves the cards without evidence.
async function attachLinkEvidence(review, cards, conn) {
  const ids = [...new Set(cards.map((card) => String(card.id)))];
  if (!ids.length) return;
  try {
    const { loadEvidenceCandidates } = require('./review-link-candidates');
    const { describeCandidate } = require('./review-link-evidence');
    const found = await loadEvidenceCandidates(conn, { customerIds: ids });
    // Other live reviews already linked to these customers: one Google account reviews a profile once.
    const linked = await conn('google_reviews')
      .whereIn('customer_id', ids)
      .whereNull('missing_since')
      .whereNot('id', review.id)
      .select('customer_id', 'location_id');
    const byId = new Map(found.map((c) => [String(c.customerId), c]));
    const subject = { reviewerName: review.reviewer_name, reviewedAt: review.review_created_at, locationId: review.location_id };
    for (const card of cards) {
      const candidate = byId.get(String(card.id));
      if (!candidate) continue;
      const linkedProfiles = linked.filter((r) => String(r.customer_id) === String(card.id)).map((r) => r.location_id);
      const seen = describeCandidate(subject, { ...candidate, linkedProfiles });
      const reviewedAt = review.review_created_at ? new Date(review.review_created_at).getTime() : NaN;
      card.evidence = seen && {
        nameKind: seen.nameKind,
        role: seen.role,
        dates: seen.dates,
        firstContactAt: seen.firstContactAt ? seen.firstContactAt.toISOString() : null,
        // Plain chronology for the person matching: true even inside the matcher's 3-day allowance.
        contactAfterReview: Boolean(seen.firstContactAt && Number.isFinite(reviewedAt) && seen.firstContactAt.getTime() > reviewedAt),
        tap: seen.activity.tap,
        recent: seen.activity.recent,
        saidReviewed: seen.activity.saidReviewed,
        alreadyLinkedHere: seen.alreadyLinkedHere,
      };
    }
  } catch (err) {
    logger.warn(`[review-incentives] link evidence for review ${review.id} failed: ${err.message}`);
  }
}

async function reconcileExistingPayoutInTrx(trx, existingPayout, {
  payoutEligible, customerId, technicianId, serviceRecordId, review, adminId,
}) {
  if (!existingPayout) return null;
  // Unpaid payout for a no-visit or policy-ineligible attribution: delete it
  // atomically with the relink so an ineligible link never retains a bonus.
  if (!payoutEligible || !technicianId) {
    await trx('review_incentive_payouts')
      .where({ id: existingPayout.id })
      .whereNot('status', 'paid')
      .del();
    return { created: false, skipped: true, reason: 'payout_policy_ineligible', payoutRemoved: true };
  }
  // The caller already locked this payout. Read only the existing audit data.
  const { attribution_snapshot: priorSnapshot } = await trx('review_incentive_payouts')
    .where({ id: existingPayout.id }).first('attribution_snapshot');
  const recordId = serviceRecordId || null;
  const changed = existingPayout.technician_id !== technicianId
    || existingPayout.customer_id !== customerId
    || (existingPayout.service_record_id || null) !== recordId;
  const payoutPatch = {
    customer_id: customerId,
    technician_id: technicianId,
    service_record_id: recordId,
    // Keep the audit snapshot consistent with the identity columns.
    attribution_snapshot: JSON.stringify({
      method: 'manual_admin_match',
      adminId: adminId || null,
      customerId,
      technicianId,
      serviceRecordId: recordId,
      locationId: review.location_id || null,
      starRating: review.star_rating || null,
      googleReviewId: review.google_review_id || null,
      reattributedFrom: existingPayout.technician_id || null,
      // A payout keeps its original creation date. Keep the credit time
      // across repeated confirmations and later payment updates.
      technicianAssignedAtMs: existingPayout.technician_id !== technicianId
        ? Date.now() : priorSnapshot?.technicianAssignedAtMs,
    }),
    updated_at: new Date(),
  };
  const updatedCount = await trx('review_incentive_payouts')
    .where({ id: existingPayout.id })
    .whereNot('status', 'paid')
    .update(payoutPatch);
  const updated = updatedCount
    ? await trx('review_incentive_payouts').where({ id: existingPayout.id }).first()
    : null;
  return {
    payout: updated || existingPayout,
    created: false,
    reattributed: changed && Boolean(updatedCount),
    reason: changed ? 'reattributed' : 'duplicate',
  };
}

async function manualAttributeGoogleReview(attrs = {}, options = {}) {
  const conn = options.conn || db;
  const policy = options.policy || await getPolicyStrict(conn);
  const reviewId = attrs.reviewId;
  const customerId = attrs.customerId;
  let technicianId = attrs.technicianId || null;
  let serviceRecordId = attrs.serviceRecordId || null;

  if (!reviewId) throw operationalError('reviewId required', 400, 'review_id_required');
  if (!customerId) throw operationalError('customerId required', 400, 'customer_id_required');

  const review = await conn('google_reviews').where({ id: reviewId }).first();
  if (!review || review.reviewer_name === '_stats') {
    throw operationalError('Google review not found', 404, 'review_not_found');
  }
  // Attributing a Google-removed review would set customer_id and flip
  // has_left_google_review (suppressing future review asks) off evidence that
  // is no longer live — same lockout as the reply/dismiss/publish surfaces.
  if (review.missing_since != null) {
    throw operationalError('This review has been removed from Google and can no longer be attributed', 409, 'review_removed_from_google');
  }
  // Payout-policy checks gate the MONEY, not the correction: this endpoint is
  // also the only UI path that confirms or re-matches a click auto-link, and
  // that must stay available when the incentive program is disabled, the
  // review predates it, or the rating is below the payout bar — otherwise a
  // wrong probabilistic link (and the wrong customer's suppression flag) is
  // permanent in those configurations (GH codex #3483 r1 P1). For a
  // click_auto row the failures downgrade to payoutEligible=false; fresh
  // manual matches keep the strict throws (unchanged behavior).
  // 'manual_no_visit' stays re-correctable under the same relaxation — it is
  // a human's earlier technician-less confirm, and re-matching it must not
  // demand the technician the first confirm proved absent.
  // The review matcher's open suggestion on an UNLINKED review (review-name-match.js) is confirmed
  // through this endpoint too, from a queue that lists reviews of any age and rating: the same
  // relaxation applies, and an ineligible review links without a payout. Not a disputed link: moving
  // a name-matched link to another customer would strand the first customer's review flag (only the
  // click_auto reversal below can prove it owns that flag), so a dispute is kept or moved under the
  // usual rules.
  const isClickAutoCorrection = review.link_source === 'click_auto' || review.link_source === 'manual_no_visit'
    || (openNameMatch(review) && !review.customer_id);
  // A disputed link (its customer's first contact came after the review) cannot move to another
  // customer here: nothing can prove the first customer's review flag came from this link, so it
  // would stay set with no review behind it. Keep link settles the dispute; a move waits for a safe
  // flag reversal. A click auto-link keeps its own correction path: its reversal below owns the flag.
  if (openNameMatch(review) && review.customer_id && review.link_source !== 'click_auto'
    && String(review.customer_id) !== String(customerId)) {
    throw operationalError('This link is disputed: its customer\'s first contact came after the review. Use Keep link, or ask for the link to be fixed by hand.', 409, 'disputed_link_move');
  }
  let payoutEligible = true;
  if (!policy.enabled) {
    if (!isClickAutoCorrection) throw operationalError('Review incentive policy is disabled', 422, 'policy_disabled');
    payoutEligible = false;
  }
  if (!reviewWithinProgramWindow(review, policy)) {
    if (!isClickAutoCorrection) throw operationalError('Google review predates the review incentive program start', 422, 'review_before_program_start');
    payoutEligible = false;
  }
  if (toInt(review.star_rating, 0) < Math.max(1, toInt(policy.minRating, 1))) {
    if (!isClickAutoCorrection) throw operationalError('Google review does not meet the minimum rating policy', 422, 'review_below_min_rating');
    payoutEligible = false;
  }

  const customer = await conn('customers').where({ id: customerId }).first();
  if (!customer) throw operationalError('Customer not found', 404, 'customer_not_found');

  let serviceRecord = null;
  if (serviceRecordId) {
    serviceRecord = await conn('service_records')
      .where({ id: serviceRecordId, customer_id: customerId })
      .first();
    if (!serviceRecord) {
      throw operationalError('Service record not found for selected customer', 404, 'service_record_not_found');
    }
    technicianId = technicianId || serviceRecord.technician_id || null;
  }

  // Explicit no-visit intent (pre-push P0): "Confirm match (no visit on
  // file)" means the admin is confirming WITHOUT a payable visit — automatic
  // technician resolution must not hijack that into a paid 'manual' link
  // (the resolver can produce a technician from a review_requests row or a
  // nearest-prior service even when the candidate card showed no visit).
  // Skipping resolution routes the confirm through the technician-less
  // branch below: link_source 'manual_no_visit', payout eligibility drops.
  // Explicit ids win over the flag — a request that names a technician or
  // service record is a normal attribution, whatever it claims.
  const explicitNoVisit = attrs.noVisit === true && !technicianId && !serviceRecordId;
  if (!technicianId && !explicitNoVisit) {
    const attribution = await resolveTechnicianForGoogleReview({ ...review, customer_id: customerId }, conn);
    technicianId = attribution?.technicianId || null;
    serviceRecordId = serviceRecordId || attribution?.serviceRecordId || null;
  }

  // A technician-less click_auto confirmation is always allowed — the link
  // and reversal don't need one, and without a technician there is nobody to
  // pay, so payout eligibility simply drops (GH codex #3483 r3: the earlier
  // relaxation only covered payout-INELIGIBLE rows, 422ing the UI's only
  // confirm action for an eligible no-visit customer). Non-click_auto manual
  // attribution keeps requiring a technician (it exists to mint the payout).
  if (!technicianId) {
    if (isClickAutoCorrection) {
      payoutEligible = false;
    } else {
      throw operationalError('technicianId required for manual attribution', 422, 'technician_id_required');
    }
  }

  const technician = technicianId
    ? await conn('technicians').where({ id: technicianId }).first()
    : null;
  if (technicianId && !technician) throw operationalError('Technician not found', 404, 'technician_not_found');

  // If a PAID payout already binds this review, payroll is closed and the
  // payout can't move — so DON'T relink google_reviews.customer_id either, or
  // the review would point at a new customer while the bonus stays on the old
  // one. Reject the correction up front, before any mutation.
  const priorPayout = await conn('review_incentive_payouts').where({ google_review_id: review.id }).first();
  if (priorPayout && priorPayout.status === 'paid') {
    return {
      payout: priorPayout,
      created: false,
      reattributed: false,
      alreadyPaid: true,
      reviewId: review.id,
      customer: serializeCustomer(customer),
      technician: technician ? { id: technician.id, name: technician.name || 'Technician' } : null,
    };
  }

  // Every attribution mutation runs under the per-location sync advisory
  // lock: the row's stamp alone can't be trusted mid-cycle — a sync may
  // already hold an authoritative feed proving this review absent with the
  // reconcile's stamp still queued, and the customer link, review-ask
  // suppression, thank-you enrollment, and payout would all land against a
  // review about to be marked removed. Holding the lock means no cycle is in
  // flight; a busy lock is a retryable 409 BEFORE any side effect.
  const attributionOutcome = await runExclusive(`gbp-review-sync:${review.location_id}`, async () => {
  // Live prior-state read INSIDE the lock (pre-push P1 r7): the outer
  // `review` snapshot predates the lock, so two concurrent re-matches would
  // both see the same original owner and the second would reverse the wrong
  // customer. The click-auto reversal below keys off who the row points at
  // NOW, not who it pointed at when the request loaded.
  const prior = await conn('google_reviews')
    .where({ id: review.id })
    .first('customer_id', 'link_source', 'auto_linked_at');

  // Reject ANY request whose live provenance/customer no longer matches the
  // row the admin loaded (GH codex #3483 r10) — not only the payout-ineligible
  // ones. Two admins can submit different candidate buttons for the same
  // eligible click_auto row: the location lock merely serializes them, and the
  // second request would otherwise overwrite the first's fresh 'manual' link
  // while the click-auto reversal below (keyed on the LIVE link_source) skips,
  // stranding the first replacement customer's suppression flag and thank-you
  // enrollment. A mismatch means the admin decided off stale state — 409 so
  // they reload and re-decide. This also subsumes the earlier payout-exemption
  // re-validation: a click_auto row restamped 'manual' mid-flight is a
  // provenance change.
  const provenanceChanged = (prior?.link_source || null) !== (review.link_source || null)
    || String(prior?.customer_id ?? '') !== String(review.customer_id ?? '');
  if (provenanceChanged) {
    throw operationalError('Review attribution changed while this request was in flight — reload and retry', 409, 'attribution_conflict');
  }

  // Conditional write, not a snapshot re-check: a stamp can still have
  // committed before the lock was free. Zero rows updated means liveness was
  // lost — abort BEFORE any side effect (the has_left_google_review mark,
  // thank-you enrollment, and the payout).
  //
  // The reassignment and the click-auto reversal are ONE transaction
  // (pre-push P1 r8): once the row is restamped 'manual' a failed reversal
  // becomes unretryable (prior.link_source is gone), permanently silencing
  // the wrongly linked customer's review asks — so a reversal failure must
  // roll the reassignment back too. Reversal of a wrong click auto-link
  // (pre-push P1 r6): re-matching to a DIFFERENT customer un-suppresses the
  // previously linked one when this review was their only linked review;
  // another linked review still proves they reviewed. Only the audit-log
  // insert stays best-effort, outside the transaction.
  let reversedCustomerId = null;
  // Auto-reply reconciliation (codex r36): a POSTED automatic reply may
  // carry the PREVIOUS customer's public-safe facts (city, tenure,
  // categories); a pending pipeline draft was grounded on them. Inside the
  // same transaction the row is parked / requeued exactly like a reviewer
  // edit; the action bell rings after commit.
  let autoReplyParkedPosted = false;
  let txPayoutOutcome = null;
  const linkedCount = await conn.transaction(async (trx) => {
    // Paid-payout serialization INSIDE the relink transaction (pre-push
    // P0 ×2): lock the payout row FOR UPDATE regardless of status so a
    // concurrent markPaid queues behind this relink instead of racing it.
    // Already paid → abort before any write (payroll is closed). Unpaid →
    // re-attribute (or delete on no-visit / ineligible) HERE, in the same
    // transaction, so a markPaid waiting on the lock sees the corrected state.
    const existingPayout = await trx('review_incentive_payouts')
      .where({ google_review_id: review.id })
      .forUpdate()
      .first('id', 'status', 'technician_id', 'customer_id', 'service_record_id');
    if (existingPayout?.status === 'paid') {
      throw operationalError('A paid bonus already binds this review — payroll is closed, so the attribution cannot move', 409, 'payout_already_paid');
    }
    // Relink FIRST, payout patch second — both in this transaction. A
    // review that lost liveness (removal stamped since the pre-lock check)
    // must roll BOTH back: committing a re-attributed payout beside an
    // un-relinked review leaves an inconsistency payroll could pay (GH
    // codex #3483 r6 P1) — so a zero-row relink throws INSIDE the trx.
    // The FULL row as it is now, locked for this transaction (hook P1): the
    // outer `review` read predates the location lock, and an automatic
    // publish may have completed since. The auto-reply reconciliation below
    // must CAS against the live state, and a publish in flight (live claim)
    // must not have its customer moved underneath it.
    const beforeRelink = { ...((await trx('google_reviews').where({ id: review.id }).forUpdate().first()) || review) };
    if (beforeRelink.publish_claimed_until && new Date(beforeRelink.publish_claimed_until) > new Date()) {
      throw operationalError('A reply is being posted for this review right now — try again in a moment', 409, 'reply_publish_in_flight');
    }
    const count = await trx('google_reviews')
      .where({ id: review.id })
      .whereNull('missing_since')
      .update({
        customer_id: customerId,
        // Human confirmation: a manual attribution touch (including a
        // missing_technician repair over a click-auto link) upgrades the
        // provenance, which lifts the click_auto payout exclusion in
        // qualifiesGoogleReview. A technician-less confirm records
        // 'manual_no_visit' — resolved by a human, nothing to pay — so the
        // queue doesn't re-park it as missing_technician forever (GH codex
        // #3483 r4).
        link_source: technicianId ? 'manual' : 'manual_no_visit',
        updated_at: new Date(),
      });
    const linked = (Array.isArray(count) ? count.length : count) > 0;
    if (!linked) {
      throw operationalError('This review has been removed from Google and can no longer be attributed', 409, 'review_removed_from_google');
    }
    // Run the reconciliation on EVERY relink (codex r58): a same-customer
    // confirmation over a click_auto link changes the grounding identity
    // (review-only → customer-grounded) even though customer_id is unchanged;
    // applyReviewEditFields is a no-op when nothing moved.
    {
      const { applyReviewEditFields } = require('./review-reply/runner');
      const n = await applyReviewEditFields(beforeRelink.id, beforeRelink, {
        star_rating: beforeRelink.star_rating, review_text: beforeRelink.review_text, reviewer_name: beforeRelink.reviewer_name, customer_id: customerId,
        // A manual confirmation moves the link off click_auto: the grounding
        // now USES the customer, so the identity changes even when the
        // customer id itself is unchanged.
        link_source: technicianId ? 'manual' : 'manual_no_visit',
      }, { conn: trx });
      if (n > 0 && beforeRelink.auto_reply_status === 'posted') autoReplyParkedPosted = true;
    }
    if (existingPayout) {
      txPayoutOutcome = await reconcileExistingPayoutInTrx(trx, existingPayout, {
        payoutEligible,
        customerId,
        technicianId,
        serviceRecordId,
        review,
        adminId: attrs.adminId,
      });
    }
    if (prior?.link_source === 'click_auto' && prior.customer_id && prior.customer_id !== customerId) {
      const otherLink = await trx('google_reviews')
        .where({ customer_id: prior.customer_id })
        .whereNot('id', review.id)
        .first('id');
      // Ownership check (GH codex r6): a review_marked_at LATER than the
      // auto-link's own stamp means a human independently confirmed this
      // customer reviewed (Customer 360 re-confirm bumps the stamp) — that
      // flag is not the auto-link's to clear.
      const priorCust = await trx('customers')
        .where({ id: prior.customer_id })
        .first('review_marked_at');
      const ownedByAutoLink = prior.auto_linked_at && priorCust?.review_marked_at
        && new Date(priorCust.review_marked_at) <= new Date(prior.auto_linked_at);
      if (!otherLink && ownedByAutoLink) {
        // Ownership predicate IN the write (GH codex r8): a human mark
        // landing between the read above and this update bumps
        // review_marked_at — the conditional then no-ops and the human's
        // confirmation survives. The sole-basis check ALSO lives in the
        // write (GH codex r10): the per-location lock doesn't serialize an
        // attribution linking another review to this same customer at a
        // different location, so the otherLink pre-read can miss a link
        // that commits between the read and this update — the subquery is
        // re-evaluated at write time and refuses the clear once any other
        // linked review proves the customer reviewed. The audit entry
        // follows the actual outcome (GH codex r9): reversedCustomerId
        // only on a real clear.
        const cleared = await trx('customers')
          .where({ id: prior.customer_id })
          .where({ review_marked_at: priorCust.review_marked_at })
          .whereNotExists(function soleBasis() {
            this.select(1)
              .from('google_reviews')
              .where('google_reviews.customer_id', prior.customer_id)
              .whereNot('google_reviews.id', review.id);
          })
          .update({ has_left_google_review: false, review_marked_at: null });
        if (cleared) reversedCustomerId = prior.customer_id;
      }
    }
    // Mirror the sync paths' _markCustomerLeftReview on EVERY manual
    // attribution touch: this customer verifiably left a review, so future
    // review ASKS must stop (the completion-SMS bundler and review-request
    // suppression both read has_left_google_review). Runs even for
    // missing_technician repairs where the customer link is unchanged — the
    // flag can still be false there from an older import. The WRITE is
    // unconditional even when the loaded row already showed true (GH codex
    // #3483 r10): the loaded flag may be a click-auto stamp a concurrent
    // sole-basis reversal is about to clear — skipping the write here would
    // leave that clear standing although THIS attribution now independently
    // proves the customer reviewed. Always restamping review_marked_at means
    // the reversal's conditional clear either sees the bumped stamp and
    // no-ops, or is overwritten by this later mark — a human attribution
    // touch is meant to claim ownership either way. In THIS transaction: a
    // committed link can never leave flag-only ask checks eligible, and a
    // failed mark rolls the attribution back for the admin to retry.
    await trx('customers')
      .where({ id: customerId })
      .update({ has_left_google_review: true, review_marked_at: new Date() });
    return count;
  });
  if (autoReplyParkedPosted) {
    const { notifyReviewEditedAfterPost } = require('./review-reply/runner');
    await notifyReviewEditedAfterPost(review, { location_id: review.location_id, star_rating: review.star_rating, cause: 'attribution', conn });
  }
  if (!((Array.isArray(linkedCount) ? linkedCount.length : linkedCount) > 0)) {
    throw operationalError('This review has been removed from Google and can no longer be attributed', 409, 'review_removed_from_google');
  }

  if (reversedCustomerId) {
    try {
      await conn('activity_log').insert({
        customer_id: reversedCustomerId,
        admin_user_id: attrs.adminId || null,
        action: 'review_automark_reversed',
        description: 'Click auto-link re-matched to a different customer — "already left a Google review" cleared; review asks resume.',
      });
    } catch (revErr) {
      logger.warn(`[review-incentives] auto-mark reversal audit log failed for customer ${reversedCustomerId}: ${revErr.message}`);
    }
  }

  // The mark itself committed with the relink above. Only its activity_log
  // entry stays here, guarded on the loaded row so repeat repairs don't spam
  // the log, and best-effort — a log hiccup must not fail attribution.
  if (customer.has_left_google_review !== true) {
    try {
      await conn('activity_log').insert({
        customer_id: customerId,
        admin_user_id: attrs.adminId || null,
        action: 'review_manual_marked',
        description: 'Manual review match — customer marked as having left a Google review; review asks stop.',
      });
    } catch (markErr) {
      logger.warn(`[review-incentives] review_manual_marked log failed for customer ${customerId}: ${markErr.message}`);
    }
  }

  // Thank-you sequence ONLY when the customer link actually changed: the
  // missing_technician repair queue flows through this same path with the
  // review already attributed, and a months-later "thanks for your review"
  // from that repair would read as noise. (Gate, 4-5-star bar, cross-location
  // once-ever dedupe all live in the shared helper; it never throws.)
  // Exception: confirming a click AUTO-link with the SAME customer — the
  // auto-link deliberately defers customer-facing copy to this human
  // confirmation (GH codex #3483 r2 P1), so the confirm IS the attribution
  // moment. prior = live pre-write state read under the lock.
  if (prior?.customer_id !== customerId || prior?.link_source === 'click_auto') {
    const { enrollReviewThankYou } = require('./automation-enroll');
    await enrollReviewThankYou({
      customerId,
      locationId: review.location_id,
      starRating: review.star_rating,
      reviewCreatedAt: review.review_created_at,
      source: 'google_review_manual_match',
    });
  }

  const attributionSnapshot = {
    method: 'manual_admin_match',
    adminId: attrs.adminId || null,
    customerId,
    technicianId,
    serviceRecordId,
    locationId: review.location_id || null,
    starRating: review.star_rating || null,
    googleReviewId: review.google_review_id || null,
  };

  // A correction under a disabled/ineligible payout policy links the review
  // and runs the reversal (deleting any prior unpaid payout inside the trx)
  // without minting money (GH codex #3483 r1 P1). Existing unpaid payouts were
  // already re-attributed or removed inside the relink transaction above.
  let result;
  if (txPayoutOutcome) {
    result = txPayoutOutcome;
  } else if (payoutEligible) {
    result = await insertPayout({
      technicianId,
      customerId,
      serviceRecordId,
      reviewRequestId: null,
      googleReviewId: review.id,
      source: 'google_review',
      amountCents: policy.amountCents,
      currency: policy.currency,
      earnedAt: review.review_created_at || review.created_at || new Date(),
      attributionSnapshot,
    }, conn, { syncLockHeld: true });
    if (result && result.created === false && result.payout) {
      result = result.payout.status === 'paid'
        ? { ...result, reattributed: false, alreadyPaid: true }
        : { ...result, reattributed: false };
    }
  } else {
    result = { created: false, skipped: true, reason: 'payout_policy_ineligible' };
  }

  try {
    await conn('activity_log').insert({
      admin_user_id: attrs.adminId || null,
      customer_id: customerId,
      action: 'review_incentive_attributed',
      description: 'Manually attributed Google review incentive',
      metadata: JSON.stringify({
        googleReviewId: review.id,
        technicianId,
        serviceRecordId,
        payoutId: result.payout?.id || null,
      }),
    });
  } catch (err) {
    logger.warn(`[review-incentives] manual attribution activity log failed (${err?.code || err?.name || 'Error'})`);
  }

  return result;
  }, { recordHealth: false });
  if (wasLockSkipped(attributionOutcome)) {
    throw operationalError('Review sync is in progress for this location — retry the attribution in a moment', 409, 'review_sync_in_progress');
  }

  return {
    ...attributionOutcome,
    reviewId: review.id,
    customer: serializeCustomer(customer),
    technician: technician ? {
      id: technician.id,
      name: technician.name || 'Technician',
    } : null,
  };
}

async function getDashboard(options = {}) {
  const conn = options.conn || db;
  const days = Math.max(1, Math.min(365, toInt(options.days, 30)));
  const periodStart = options.periodStart
    ? asDate(options.periodStart)
    : new Date(Date.now() - days * DAY_MS);
  const periodEnd = options.periodEnd ? asDate(options.periodEnd) : new Date();
  // Strict: a failed settings read must never show over-cap bonuses as pending (owner 2026-11-20 D4).
  const policy = options.policy || await getPolicyStrict(conn);
  const startsAt = programStart(policy);
  const effectivePeriodStart = startsAt && startsAt > periodStart ? startsAt : periodStart;

  const minRating = Math.max(1, toInt(policy.minRating, 1));
  const payoutQuery = conn('review_incentive_payouts as p')
    .leftJoin('technicians as t', 'p.technician_id', 't.id')
    .leftJoin('customers as c', 'p.customer_id', 'c.id')
    .leftJoin('review_requests as rr', 'p.review_request_id', 'rr.id')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .where('p.source', 'google_review')
    .where('p.earned_at', '>=', effectivePeriodStart)
    .where('p.earned_at', '<=', periodEnd)
    .whereRaw(ELIGIBLE_PAYOUT_REVIEW_SQL, [minRating])
    .orderBy('p.earned_at', 'desc')
    .select(
      'p.*',
      't.name as technician_name',
      'c.first_name as customer_first_name',
      'c.last_name as customer_last_name',
      'rr.rating as request_rating',
      'rr.service_type as request_service_type',
      'gr.star_rating as review_star_rating',
      'gr.review_text as review_text',
      'gr.missing_since as review_missing_since',
      'gr.link_source as review_link_source',
    );
  // Owner 2026-11-20 D4: an unpaid payout over the monthly cap is shown but never counted as pending.
  // The rows and their ranks come from one statement (one snapshot); no cap, no ranking.
  const rows = await (normalizeMonthlyCap(policy.monthlyCapCount) ? withMonthRank(conn, payoutQuery, { minRating }) : payoutQuery);
  const payouts = rows.map((row) => ({
    ...serializePayout(row),
    overMonthlyCap: isOverMonthlyCap(row, policy.monthlyCapCount),
  }));
  const leaderboardByTech = new Map();
  for (const payout of payouts) {
    const key = payout.technicianId;
    if (!leaderboardByTech.has(key)) {
      leaderboardByTech.set(key, {
        technicianId: key,
        technicianName: payout.technicianName,
        reviewCount: 0,
        earnedCents: 0,
        paidCents: 0,
        pendingCents: 0,
      });
    }
    const row = leaderboardByTech.get(key);
    row.reviewCount += 1;
    row.earnedCents += payout.amountCents;
    if (payout.status === 'paid') row.paidCents += payout.amountCents;
    else if (!payout.overMonthlyCap) row.pendingCents += payout.amountCents;
  }

  const leaderboard = Array.from(leaderboardByTech.values())
    .map(row => ({
      ...row,
      earned: dollars(row.earnedCents),
      paid: dollars(row.paidCents),
      pending: dollars(row.pendingCents),
    }))
    .sort((a, b) => b.earnedCents - a.earnedCents || b.reviewCount - a.reviewCount);

  let confirmedGoogleReviews = 0;
  let unattributedGoogleReviews = 0;
  try {
    // The headline count is EVERY live in-window review — the client shows it
    // as "Post-Launch Reviews", so a human-confirmed manual_no_visit link or a
    // pending click_auto link must not decrement the apparent public-review
    // total (GH codex #3483 r10; the r8 exclusion below now applies only to
    // the needs-attribution derivation).
    const confirmedRow = await conn('google_reviews')
      .where('reviewer_name', '!=', '_stats')
      .whereNull('missing_since')
      .where('review_created_at', '>=', effectivePeriodStart.toISOString())
      .where('review_created_at', '<=', periodEnd.toISOString())
      .where('star_rating', '>=', minRating)
      .count('* as count')
      .first();
    confirmedGoogleReviews = toInt(confirmedRow?.count, 0);
    const payoutTrackRow = await conn('google_reviews')
      .where('reviewer_name', '!=', '_stats')
      .whereNull('missing_since')
      // Provenances that can never mint a payout are not "needing
      // attribution": manual_no_visit is human-RESOLVED with nothing to
      // pay, and click_auto waits in its own confirm queue — counting
      // either inflates the metric forever (GH codex #3483 r8).
      .whereRaw("(link_source IS NULL OR link_source NOT IN ('manual_no_visit', 'click_auto'))")
      .where('review_created_at', '>=', effectivePeriodStart.toISOString())
      .where('review_created_at', '<=', periodEnd.toISOString())
      .where('star_rating', '>=', minRating)
      .count('* as count')
      .first();
    // "Needs attribution" must match the attribution QUEUE: only subtract
    // payouts whose underlying review is ALSO inside payoutTrackRow (live,
    // meets minRating, and not manual_no_visit/click_auto) so an immutable paid
    // payout for a later-removed or downgraded review never hides an unattributed
    // live review.
    const liveEligiblePayoutCount = rows.filter((row) => {
      if (!row.google_review_id) return true;
      if (row.review_missing_since != null) return false;
      if (row.review_star_rating != null && toInt(row.review_star_rating, 0) < minRating) return false;
      if (['manual_no_visit', 'click_auto'].includes(row.review_link_source)) return false;
      return true;
    }).length;
    unattributedGoogleReviews = Math.max(0, toInt(payoutTrackRow?.count, 0) - liveEligiblePayoutCount);
  } catch {
    confirmedGoogleReviews = 0;
    unattributedGoogleReviews = 0;
  }

  const pendingPayouts = payouts.filter(p => p.status !== 'paid' && !p.overMonthlyCap);
  const earnedCents = payouts.reduce((sum, p) => sum + p.amountCents, 0);
  const paidCents = payouts.filter(p => p.status === 'paid').reduce((sum, p) => sum + p.amountCents, 0);
  const pendingCents = pendingPayouts.reduce((sum, p) => sum + p.amountCents, 0);

  return {
    policy,
    period: {
      start: periodStart.toISOString(),
      effectiveStart: effectivePeriodStart.toISOString(),
      end: periodEnd.toISOString(),
      days,
      programStartsAt: policy.programStartsAt || null,
    },
    summary: {
      confirmedGoogleReviews,
      payoutCount: payouts.length,
      attributedReviews: payouts.length,
      earnedCents,
      earned: dollars(earnedCents),
      paidCents,
      paid: dollars(paidCents),
      pendingCents,
      pending: dollars(pendingCents),
      pendingCount: pendingPayouts.length,
      paidCount: payouts.filter(p => p.status === 'paid').length,
      unattributedGoogleReviews,
      unattributedReviewRequests: 0,
    },
    leaderboard,
    payouts,
  };
}

async function filterLiveEligibleUnpaidPayouts(trx, rows, minRating) {
  const reviewIds = [...new Set(rows.map((row) => row.google_review_id).filter(Boolean))];
  if (!reviewIds.length) return rows;
  const reviews = await trx('google_reviews')
    .whereIn('id', reviewIds)
    .select('id', 'missing_since', 'star_rating');
  const byId = new Map(reviews.map((row) => [row.id, row]));
  return rows.filter((row) => {
    if (!row.google_review_id) return true;
    const gr = byId.get(row.google_review_id);
    return Boolean(gr && gr.missing_since == null && toInt(gr.star_rating, 0) >= minRating);
  });
}

async function markPaid(ids = [], options = {}) {
  const conn = options.conn || db;
  const cleanIds = [...new Set(ids.filter(Boolean).map((id) => String(id).toLowerCase()))];
  if (!cleanIds.length) return { updated: 0, skippedOverCap: 0 };
  // One transaction (owner 2026-11-20 D4): lock the rows, then each technician's cap lock, rank, and
  // update only the rows that rank inside the cap under the technician they were ranked under.
  return conn.transaction(async (trx) => {
    // Lock order: the settings lock (with the strict policy read), the payout rows, the technician locks.
    const policy = await getPolicyForPayment(trx, options.policyKey);
    const { monthlyCapCount } = policy;
    const minRating = Math.max(1, toInt(policy.minRating, 1));
    const unpaidRows = (await lockPayoutRows(trx, cleanIds))
      .filter((row) => row.source === 'google_review' && row.status !== 'paid');
    const rows = await filterLiveEligibleUnpaidPayouts(trx, unpaidRows, minRating);
    if (!rows.length) return { updated: 0, skippedOverCap: 0 };
    const technicianIds = [...new Set(rows.map((row) => row.technician_id).filter(Boolean))];
    await lockTechnicianCap(trx, technicianIds);
    const overCap = await overCapPayoutIds(trx, { cap: monthlyCapCount, technicianIds, minRating });
    const patch = {
      status: 'paid', paid_at: new Date(), paid_by: options.paidBy || null, updated_at: new Date(),
    };
    const payableByTech = new Map();
    for (const row of rows.filter((r) => !overCap.has(r.id))) {
      payableByTech.set(row.technician_id, [...(payableByTech.get(row.technician_id) || []), row.id]);
    }
    let updated = 0;
    for (const [technicianId, payable] of payableByTech) {
      const query = trx('review_incentive_payouts').whereIn('id', payable).where('source', 'google_review').whereNot('status', 'paid');
      updated += toInt(await (technicianId ? query.where('technician_id', technicianId) : query.whereNull('technician_id')).update(patch), 0);
    }
    return { updated, skippedOverCap: rows.filter((row) => overCap.has(row.id)).length };
  });
}

function toCsv(rows = []) {
  const header = [
    'Technician',
    'Customer',
    'Source',
    'Amount',
    'Status',
    'Earned At',
    'Pay Period Start',
    'Pay Period End',
  ];
  // Neutralize spreadsheet formula injection: a cell beginning with = + - @
  // (or a leading tab/CR that Excel trims back to one of those) executes as a
  // formula when the payroll CSV is opened in Excel/Sheets. Customer and
  // technician names are user-influenced, so prefix risky cells with a single
  // quote. Wrapped in the quoted CSV field, the leading ' is inert on re-parse.
  const neutralizeFormula = (str) =>
    /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  const escape = (value) => {
    const str = neutralizeFormula(String(value ?? ''));
    return `"${str.replace(/"/g, '""')}"`;
  };
  const body = rows.map(row => [
    row.technicianName,
    row.customerName,
    row.source,
    row.amount.toFixed(2),
    row.overMonthlyCap ? 'over monthly cap - not paid' : row.status,
    row.earnedAt,
    row.payPeriodStart,
    row.payPeriodEnd,
  ].map(escape).join(','));
  return [header.join(','), ...body].join('\n');
}

module.exports = {
  POLICY_KEY,
  DEFAULT_POLICY,
  // The payout sources the Reviews page shows and pays; payroll imports the same (payroll-review-bonuses.js).
  PAYOUT_ELIGIBLE_SOURCES,
  getPolicy,
  savePolicy,
  createPayoutForReviewRequest,
  createPayoutForGoogleReview,
  syncReviewIncentives,
  getAttributionQueue,
  searchAttributionCandidates,
  manualAttributeGoogleReview,
  getDashboard,
  markPaid,
  overCapPayoutIds,
  withMonthRank,
  isOverMonthlyCap,
  computeMonthlyReviewStepPlan,
  getPolicyStrict,
  validatePolicyStrict,
  getPolicyForPayment,
  lockPolicy,
  lockPayoutRows,
  lockTechnicianCap,
  toCsv,
  __private: {
    parsePolicy,
    parseProgramCutoffForSave,
    qualifiesReviewRequest,
    qualifiesGoogleReview,
    weekPeriodFor,
    resolveTechnicianForReviewRequest,
    resolveTechnicianForGoogleReview,
    recentServiceCandidatesForCustomer,
    insertPayout,
  },
};
