/**
 * Review bonuses into pay runs (owner ruling 2026-10-29, D5 part 3a of the
 * first-technician pay plan: "Build the payroll pieces now, switched off", and the
 * plan's item 3, "also imports review bonuses into the pay run"). The import is dark
 * behind GATE_PAYROLL_REVIEW_BONUS_IMPORT and needs GATE_PAYROLL_PAY_LINES.
 *
 * review_incentive_payouts (services/review-incentives.js) holds one row per earned
 * Google review bonus, 'earned' until someone pays it. A pay run turns each earned
 * payout of a W-2 technician into an open 'review_bonus' pay line (source_type
 * 'review_incentive_payout', source_id the payout id), pays it with the check, and
 * finalizing marks the payout 'paid'. Voiding the run puts the payout back to 'earned'.
 *
 * Monthly step-up (owner ruling 2026-11-27): when review_incentives.policy sets both
 * stepThresholdCount (e.g. 8) and stepAmountCents (e.g. 2000 = $20), reaching the
 * threshold in an ET calendar month (within monthlyCapCount) pays stepAmountCents on
 * every counted review that month:
 *   - open 'review_incentive_payout' lines for earned reviews sync at max(base, stepAmountCents);
 *   - reviews already finalized on earlier weekly checks are never mutated; instead each
 *     underpaid paid review receives its own idempotent 'review_incentive_step_catchup'
 *     pay line (source_id = payout.id, kind = 'review_bonus', earned_week_start = that
 *     review's own earned workweek, no multi-week span) so payroll-regular-rate.js
 *     allocates the exact delta to the review's actual earned week (29 CFR 778.209).
 *
 * Audit events carry ids and counts, never an amount.
 */
const { recordAuditEvent } = require('./audit-log');
const { PayrollError } = require('./payroll-w4');
const { payrollPayLinesLive, payrollReviewBonusImportLive } = require('../config/feature-gates');
const { STAFF_TIME_ZONE, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
const { validDateOnly } = require('../utils/date-only');
// Only the sources the Reviews page shows and pays ('google_review'); legacy review_request
// payouts stay out of payroll as they stay out of the Reviews page's mark-paid.
const {
  PAYOUT_ELIGIBLE_SOURCES,
  getPolicyForPayment,
  overCapPayoutIds,
  computeMonthlyReviewStepPlan,
  lockPayoutRows,
  lockTechnicianCap,
} = require('./review-incentives');

const SOURCE_TYPE = 'review_incentive_payout';
const CATCHUP_SOURCE_TYPE = 'review_incentive_step_catchup';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATCHUP_SOURCE_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::\d+)*$/i;
const NOTE = 'Google review bonus';

function catchupSourceId(payoutId, priorPaidCatchupCents, targetRateCents) {
  return `${String(payoutId).toLowerCase()}:${Number(priorPaidCatchupCents || 0)}:${Number(targetRateCents)}`;
}

/**
 * A catch-up key no paid line already holds. A partial void can leave the same prior-paid total and
 * rate as a surviving paid installment; the unique (source_type, source_id) index would then drop the
 * new line silently, so a taken key gets the first free ':<n>' suffix. Stable while the paid set holds.
 */
function uniqueCatchupSourceId(baseKey, takenKeys) {
  if (!takenKeys.has(baseKey)) return baseKey;
  let n = 1;
  while (takenKeys.has(`${baseKey}:${n}`)) n += 1;
  return `${baseKey}:${n}`;
}

function payoutIdFromCatchupSourceId(sourceId) {
  const match = CATCHUP_SOURCE_ID_RE.exec(String(sourceId || ''));
  return match ? match[1].toLowerCase() : null;
}

// The typeof guards keep a test mock of feature-gates that lacks a reader working (off).
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const importOn = () => typeof payrollReviewBonusImportLive === 'function' && payrollReviewBonusImportLive();

// The ET calendar date of earned_at, as text so a server time zone can never move a day.
const earnedOnSql = (conn) => conn.raw("to_char((p.earned_at AT TIME ZONE ?)::date, 'YYYY-MM-DD') as earned_on", [STAFF_TIME_ZONE]);
const PAYOUT_COLUMNS = ['p.id', 'p.technician_id', 'p.amount_cents', 'p.status', 'p.source', 'p.earned_at', 'p.google_review_id'];
const REVIEW_LIVE_SQL = '(p.google_review_id IS NULL OR (gr.id IS NOT NULL AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))';
const minRatingOf = (policy) => Math.max(1, Number.parseInt(policy?.minRating, 10) || 1);

function isPayoutReviewEligible(payout, minRating) {
  if (!payout.google_review_id) return true;
  return Boolean(payout.review_exists) && payout.review_missing_since == null
    && Number(payout.review_star_rating || 0) >= minRating;
}

const isStepEnabled = (policy) => Boolean(policy && policy.stepThresholdCount && policy.stepAmountCents);
const monthOfDate = (dateStr) => (validDateOnly(dateStr) ? dateStr.slice(0, 7) : null);
const monthKey = (technicianId, yearMonth) => `${String(technicianId).toLowerCase()}:${yearMonth}`;

function catchupNote(policy) {
  const dollars = Math.round(policy.stepAmountCents / 100);
  return `Google review bonus step-up ($${dollars} rate at ${policy.stepThresholdCount}+ reviews)`;
}

/** The open imported lines of `sourceType`, locked FOR UPDATE when `lock` is set. */
async function readOpenLinesBySource(trx, sourceType, lock) {
  const query = trx('payroll_pay_lines').where({ source_type: sourceType, status: 'open' })
    .select('id', 'technician_id', 'amount_cents', 'source_id', trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"));
  if (lock) query.forUpdate();
  return query;
}

const lineIds = (lines) => lines.map((line) => line.source_id).filter((id) => UUID_RE.test(id));
const catchupPayoutIds = (lines) => lines.map((line) => payoutIdFromCatchupSourceId(line.source_id)).filter(Boolean);

/** The payouts the open lines point at, keyed by id. Lock them first (lockPayoutRows) when it matters. */
async function readLinePayouts(trx, lines) {
  const ids = lineIds(lines);
  if (!ids.length) return new Map();
  const query = trx('review_incentive_payouts as p')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .whereIn('p.id', ids)
    .select([
      ...PAYOUT_COLUMNS,
      earnedOnSql(trx),
      'gr.id as review_exists',
      'gr.missing_since as review_missing_since',
      'gr.star_rating as review_star_rating',
    ]);
  return new Map((await query).map((row) => [row.id, row]));
}

/** Every earned payout of a W-2 technician up to weekEnd. Lock them first (lockPayoutRows) when it matters. */
async function readCandidates(trx, weekEnd, { minRating = 1 } = {}) {
  return trx('review_incentive_payouts as p')
    .join('technicians as t', 't.id', 'p.technician_id')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .where('p.status', 'earned')
    .whereIn('p.source', PAYOUT_ELIGIBLE_SOURCES)
    .where('p.amount_cents', '>', 0)
    .where('t.employment_type', 'w2')
    .whereRaw(REVIEW_LIVE_SQL, [minRating])
    .whereRaw('(p.earned_at AT TIME ZONE ?)::date <= ?::date', [STAFF_TIME_ZONE, weekEnd])
    .orderBy([{ column: 'p.earned_at' }, { column: 'p.id' }])
    .select([...PAYOUT_COLUMNS, earnedOnSql(trx)]);
}

/** Eligible earned (live review) or paid payouts of W-2 technicians earned on or before `weekEnd`. */
async function readStepMonthPayouts(trx, { weekEnd, technicianIds = null, minRating = 1 }) {
  const query = trx('review_incentive_payouts as p')
    .join('technicians as t', 't.id', 'p.technician_id')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .whereIn('p.status', ['earned', 'paid'])
    // Paid rows are immutable; an unpaid payout counts only while its review is live and meets minRating.
    .whereRaw(`(p.status = 'paid' OR ${REVIEW_LIVE_SQL})`, [minRating])
    .whereIn('p.source', PAYOUT_ELIGIBLE_SOURCES)
    .where('p.amount_cents', '>', 0)
    .where('t.employment_type', 'w2')
    .orderBy([{ column: 'p.earned_at' }, { column: 'p.id' }])
    .select([...PAYOUT_COLUMNS, earnedOnSql(trx)]);
  if (weekEnd) query.whereRaw('(p.earned_at AT TIME ZONE ?)::date <= ?::date', [STAFF_TIME_ZONE, weekEnd]);
  if (technicianIds && technicianIds.length) query.whereIn('p.technician_id', technicianIds);
  return query;
}

/** Paid payroll_pay_lines amounts keyed by payout id (`source_id`), excluding `excludeRunId` when finalizing. */
async function readPaidLinesBySource(trx, sourceType, payoutIds, excludeRunId = null) {
  const totals = new Map();
  if (!payoutIds.length) return totals;
  const query = trx('payroll_pay_lines as l')
    .where({ 'l.source_type': sourceType, 'l.status': 'paid' })
    .whereIn('l.source_id', payoutIds)
    .select('l.source_id', 'l.amount_cents');
  if (excludeRunId) {
    query.whereNotIn('l.check_id', trx('payroll_checks').where({ run_id: excludeRunId }).select('id'));
  }
  for (const row of await query) {
    totals.set(row.source_id, (totals.get(row.source_id) || 0) + Number(row.amount_cents));
  }
  return totals;
}

/**
 * Paid step catch-up amounts keyed by payout id (across all step tiers `<payoutId>:<rate>`
 * and legacy bare `<payoutId>`), excluding `excludeRunId` when finalizing.
 */
async function readPaidCatchupsByPayoutId(trx, payoutIds, excludeRunId = null) {
  const totals = new Map();
  const uniqueIds = [...new Set(payoutIds.map((id) => String(id).toLowerCase()).filter((id) => UUID_RE.test(id)))];
  if (!uniqueIds.length) return totals;
  // Only credit paid to the payout's CURRENT technician counts: a reopened payout moved to another
  // technician (manualAttributeGoogleReview) never has the old technician's catch-up taken off the new one's pay.
  const query = trx('payroll_pay_lines as l')
    .join('review_incentive_payouts as p', trx.raw("p.id::text = lower(split_part(l.source_id, ':', 1))"))
    .where({ 'l.source_type': CATCHUP_SOURCE_TYPE, 'l.status': 'paid' })
    .whereRaw("lower(split_part(l.source_id, ':', 1)) = ANY(?::text[])", [uniqueIds])
    .whereRaw('l.technician_id = p.technician_id')
    .select('l.source_id', 'l.amount_cents');
  if (excludeRunId) {
    query.whereNotIn('l.check_id', trx('payroll_checks').where({ run_id: excludeRunId }).select('id'));
  }
  for (const row of await query) {
    const payoutId = payoutIdFromCatchupSourceId(row.source_id);
    if (!payoutId) continue;
    totals.set(payoutId, (totals.get(payoutId) || 0) + Number(row.amount_cents));
  }
  return totals;
}

/** Every paid catch-up source_id of these payouts (any technician: the unique index is global), excluding `excludeRunId`. */
async function readPaidCatchupKeys(trx, payoutIds, excludeRunId = null) {
  const uniqueIds = [...new Set(payoutIds.map((id) => String(id).toLowerCase()).filter((id) => UUID_RE.test(id)))];
  if (!uniqueIds.length) return new Set();
  const query = trx('payroll_pay_lines as l')
    .where({ 'l.source_type': CATCHUP_SOURCE_TYPE, 'l.status': 'paid' })
    .whereRaw("lower(split_part(l.source_id, ':', 1)) = ANY(?::text[])", [uniqueIds])
    .select('l.source_id');
  if (excludeRunId) {
    query.whereNotIn('l.check_id', trx('payroll_checks').where({ run_id: excludeRunId }).select('id'));
  }
  return new Set((await query).map((row) => String(row.source_id).toLowerCase()));
}

function groupPayoutsByTechMonth(payouts) {
  const grouped = new Map();
  for (const payout of payouts) {
    const ym = monthOfDate(payout.earned_on);
    if (!ym || !payout.technician_id) continue;
    const key = monthKey(payout.technician_id, ym);
    const entry = grouped.get(key) || { technicianId: payout.technician_id, yearMonth: ym, payouts: [] };
    entry.payouts.push(payout);
    grouped.set(key, entry);
  }
  return grouped;
}

async function computeStepState(trx, { policy, monthPayouts, excludeRunId = null }) {
  const grouped = groupPayoutsByTechMonth(monthPayouts);
  const paidIds = monthPayouts.filter((p) => p.status === 'paid').map((p) => p.id);
  const allIds = monthPayouts.map((p) => p.id);
  const paidLineAmounts = await readPaidLinesBySource(trx, SOURCE_TYPE, paidIds, excludeRunId);
  const paidCatchupAmounts = await readPaidCatchupsByPayoutId(trx, allIds, excludeRunId);
  const takenCatchupKeys = await readPaidCatchupKeys(trx, allIds, excludeRunId);

  const effectiveAmounts = new Map();
  const desiredCatchups = new Map();
  for (const [, group] of grouped) {
    const plan = computeMonthlyReviewStepPlan({
      policy,
      payouts: group.payouts,
      paidLineAmountByPayoutId: paidLineAmounts,
      paidCatchupByPayoutId: paidCatchupAmounts,
    });
    for (const [payoutId, cents] of plan.effectiveAmountByPayoutId) {
      effectiveAmounts.set(payoutId, cents);
    }
    for (const [payoutId, item] of plan.catchupByPayoutId) {
      if (!item.earnedOn) continue;
      const priorPaid = paidCatchupAmounts.get(String(payoutId).toLowerCase()) || 0;
      const key = uniqueCatchupSourceId(catchupSourceId(payoutId, priorPaid, plan.stepAmountCents), takenCatchupKeys);
      desiredCatchups.set(key, {
        technicianId: group.technicianId,
        amountCents: item.amountCents,
        earnedWeekStart: staffWeekStartForWorkDate(item.earnedOn),
      });
    }
  }
  return { effectiveAmounts, desiredCatchups };
}

/**
 * When step pricing is disabled, still credit any surviving finalized catch-up lines
 * against reopened base payouts so voiding a base run never overpays a review.
 */
async function computeNonStepEffectiveAmounts(trx, { payouts, excludeRunId = null }) {
  if (!payouts.length) return null;
  const paidCatchups = await readPaidCatchupsByPayoutId(trx, payouts.map((p) => p.id), excludeRunId);
  if (!paidCatchups.size) return null;
  const effectiveAmounts = new Map();
  for (const payout of payouts) {
    const prior = paidCatchups.get(String(payout.id).toLowerCase()) || 0;
    if (prior > 0) effectiveAmounts.set(payout.id, Math.max(0, Number(payout.amount_cents) - prior));
  }
  return effectiveAmounts.size ? effectiveAmounts : null;
}

/**
 * The payout ids over the monthly cap, decided ONCE per sync (owner 2026-11-20 D4), after the rows
 * are locked and under the cap lock of every technician the sync touches.
 */
async function decideOverCap(trx, cap, technicianIds, minRating = 1) {
  if (!technicianIds.length) return new Set();
  await lockTechnicianCap(trx, technicianIds);
  if (!cap) return new Set();
  return overCapPayoutIds(trx, { cap, technicianIds, minRating });
}

function targetAmountFor(payout, effectiveAmounts) {
  if (effectiveAmounts && effectiveAmounts.has(payout.id)) return effectiveAmounts.get(payout.id);
  return Number(payout.amount_cents);
}

/**
 * Deletes open 'review_incentive_payout' lines that no longer match their payout or target rate
 * (paid, gone, moved, other amount or week, underlying review removed or below policy minRating,
 * or over the cap), or every open imported line with dropAll.
 */
async function dropStaleLines(trx, { lines, payouts, dropAll, overCap, effectiveAmounts, minRating = 1 }) {
  if (!lines.length) return [];
  const stale = dropAll ? lines : lines.filter((line) => {
    const payout = payouts.get(line.source_id);
    if (!payout || payout.status !== 'earned' || !PAYOUT_ELIGIBLE_SOURCES.includes(payout.source)) return true;
    if (!isPayoutReviewEligible(payout, minRating)) return true;
    if (payout.technician_id !== line.technician_id || overCap.has(line.source_id)) return true;
    if (targetAmountFor(payout, effectiveAmounts) !== Number(line.amount_cents)) return true;
    return staffWeekStartForWorkDate(payout.earned_on) !== line.earned_week_start;
  });
  if (stale.length) await trx('payroll_pay_lines').whereIn('id', stale.map((line) => line.id)).del();
  return stale.map((line) => line.source_id);
}

/** Inserts open 'review_incentive_payout' lines for earned within-cap candidates at their effective rate. */
async function addMissingLines(trx, candidates, overCap, effectiveAmounts) {
  const payouts = candidates.filter((payout) => !overCap.has(payout.id) && targetAmountFor(payout, effectiveAmounts) > 0);
  if (!payouts.length) return [];
  const inserted = await trx('payroll_pay_lines')
    .insert(payouts.map((payout) => ({
      technician_id: payout.technician_id,
      kind: 'review_bonus',
      amount_cents: targetAmountFor(payout, effectiveAmounts),
      earned_week_start: staffWeekStartForWorkDate(payout.earned_on),
      source_type: SOURCE_TYPE,
      source_id: payout.id,
      note: NOTE,
      created_by: null,
    })))
    .onConflict(trx.raw('(source_type, source_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL'))
    .ignore()
    .returning('source_id');
  return inserted.map((row) => (row && row.source_id ? row.source_id : row));
}

function catchupMatches(line, desired) {
  return Boolean(desired)
    && line.technician_id === desired.technicianId
    && Number(line.amount_cents) === Number(desired.amountCents)
    && line.earned_week_start === desired.earnedWeekStart;
}

/**
 * Syncs per-payout open 'review_incentive_step_catchup' lines (allocated to each
 * review's own earned workweek for exact 29 CFR 778.209 regular-rate overtime).
 */
async function syncCatchupLines(trx, { openCatchupLines, desiredCatchups, policy, dropAll }) {
  const activeStep = !dropAll && isStepEnabled(policy);
  const stale = [];
  const keptIds = new Set();
  for (const line of openCatchupLines) {
    const desired = activeStep ? desiredCatchups.get(line.source_id) : null;
    if (catchupMatches(line, desired) && !keptIds.has(line.source_id)) {
      keptIds.add(line.source_id);
    } else {
      stale.push(line);
    }
  }
  if (stale.length) {
    await trx('payroll_pay_lines').whereIn('id', stale.map((line) => line.id)).del();
  }

  const toInsert = [];
  if (activeStep) {
    const note = catchupNote(policy);
    for (const [payoutId, desired] of desiredCatchups) {
      if (keptIds.has(payoutId)) continue;
      toInsert.push({
        technician_id: desired.technicianId,
        kind: 'review_bonus',
        amount_cents: desired.amountCents,
        earned_week_start: desired.earnedWeekStart,
        source_type: CATCHUP_SOURCE_TYPE,
        source_id: payoutId,
        note,
        created_by: null,
      });
    }
  }

  let addedIds = [];
  if (toInsert.length) {
    const inserted = await trx('payroll_pay_lines')
      .insert(toInsert)
      .onConflict(trx.raw('(source_type, source_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL'))
      .ignore()
      .returning('source_id');
    addedIds = inserted.map((row) => (row && row.source_id ? row.source_id : row));
  }
  return { removedIds: stale.map((line) => line.source_id), addedIds };
}

function collectTouchedTechnicians({ lines, openCatchupLines, linePayouts, candidates, monthPayouts }) {
  return [...new Set([
    ...lines.map((line) => line.technician_id),
    ...openCatchupLines.map((line) => line.technician_id),
    ...[...linePayouts.values()].map((payout) => payout.technician_id),
    ...candidates.map((payout) => payout.technician_id),
    ...monthPayouts.map((payout) => payout.technician_id),
  ].filter(Boolean))];
}

async function lockSyncSnapshot(trx, { importing, stepOn, lines, openCatchupLines, weekEnd, minRating = 1 }) {
  const seen = importing ? await readCandidates(trx, weekEnd, { minRating }) : [];
  const stepSeen = stepOn ? await readStepMonthPayouts(trx, { weekEnd, minRating }) : [];
  const lockIds = [
    ...lineIds(lines),
    ...catchupPayoutIds(openCatchupLines),
    ...seen.map((p) => p.id),
    ...stepSeen.map((p) => p.id),
  ];
  return new Set((await lockPayoutRows(trx, lockIds)).map((row) => row.id));
}

async function recordSyncAudit(trx, { actorId, weekEnd, removedIds, addedIds, catchup }) {
  const totalRemoved = removedIds.length + catchup.removedIds.length;
  const totalAdded = addedIds.length + catchup.addedIds.length;
  if (!totalRemoved && !totalAdded) return { removed: 0, added: 0 };
  await recordAuditEvent({
    trx, critical: true, actor_type: 'admin', actor_id: actorId,
    action: 'payroll.review_bonus_lines_synced', resource_type: 'payroll_pay_lines', resource_id: null,
    metadata: {
      week_end: weekEnd,
      removed_count: totalRemoved,
      added_count: totalAdded,
      removed_payout_ids: removedIds,
      added_payout_ids: addedIds,
      ...(catchup.removedIds.length ? { removed_catchup_ids: catchup.removedIds } : {}),
      ...(catchup.addedIds.length ? { added_catchup_ids: catchup.addedIds } : {}),
    },
  });
  return { removed: totalRemoved, added: totalAdded };
}

/**
 * Makes the open review bonus lines match the payouts, for the pay run of the week ending
 * `weekEnd`. Take it inside the pay run's transaction, after the payroll lock and before
 * the run is worked out. With pay lines off it does nothing. With the import gate off it
 * drops every open imported line (payout and catch-up). Returns { removed, added } (counts).
 */
async function syncReviewBonusLines(trx, { weekEnd, lock = false, actorId = null } = {}) {
  if (!payLinesOn()) return { removed: 0, added: 0 };
  const importing = importOn();
  // Lock order everywhere (owner 2026-11-20 D4): the settings lock with the strict policy read first,
  // then the pay lines and payout rows, then the technician locks. A failed policy read stops the sync,
  // it must never read as "no cap".
  const policy = importing ? await getPolicyForPayment(trx) : null;
  const cap = policy ? policy.monthlyCapCount : null;
  const minRating = minRatingOf(policy);
  const stepOn = Boolean(importing && isStepEnabled(policy));
  const lines = await readOpenLinesBySource(trx, SOURCE_TYPE, lock);
  const openCatchupLines = await readOpenLinesBySource(trx, CATCHUP_SOURCE_TYPE, lock);
  const snapshotIds = lock ? await lockSyncSnapshot(trx, { importing, stepOn, lines, openCatchupLines, weekEnd, minRating }) : null;
  const inSnapshot = (payout) => !snapshotIds || snapshotIds.has(payout.id);

  const linePayouts = await readLinePayouts(trx, lines);
  const candidates = importing ? (await readCandidates(trx, weekEnd, { minRating })).filter(inSnapshot) : [];
  const monthPayouts = stepOn ? (await readStepMonthPayouts(trx, { weekEnd, minRating })).filter(inSnapshot) : [];

  const technicianIds = collectTouchedTechnicians({ lines, openCatchupLines, linePayouts, candidates, monthPayouts });
  const overCap = importing && (cap || stepOn) ? await decideOverCap(trx, cap, technicianIds, minRating) : new Set();
  const { effectiveAmounts, desiredCatchups } = stepOn
    ? await computeStepState(trx, { policy, monthPayouts })
    : {
      effectiveAmounts: importing
        ? await computeNonStepEffectiveAmounts(trx, { payouts: [...linePayouts.values(), ...candidates] })
        : null,
      desiredCatchups: new Map(),
    };

  const removedIds = await dropStaleLines(trx, { lines, payouts: linePayouts, dropAll: !importing, overCap, effectiveAmounts, minRating });
  const addedIds = importing ? await addMissingLines(trx, candidates, overCap, effectiveAmounts) : [];
  const catchup = await syncCatchupLines(trx, { openCatchupLines, desiredCatchups, policy, dropAll: !importing });
  return recordSyncAudit(trx, { actorId, weekEnd, removedIds, addedIds, catchup });
}

function assertFinalizeStepAmounts({ payoutLines, catchupLines, effectiveAmounts, desiredCatchups, changedError }) {
  for (const line of payoutLines) {
    const expected = effectiveAmounts.get(line.source_id);
    if (expected === undefined || Number(line.amount_cents) !== expected) throw changedError;
  }
  for (const line of catchupLines) {
    const desired = desiredCatchups.get(line.source_id);
    if (!catchupMatches(line, desired)) throw changedError;
  }
}

async function readRunWeekEnd(trx, runId) {
  const row = await trx('payroll_runs')
    .where({ id: runId })
    .first(trx.raw("to_char(week_start + 6, 'YYYY-MM-DD') as week_end"));
  return row?.week_end || null;
}

async function assertNonStepSurvivingCatchupCredits(trx, { runId, payoutLines, changedError }) {
  if (!payoutLines.length) return;
  const payoutIds = payoutLines.map((l) => l.source_id);
  const paidCatchups = await readPaidCatchupsByPayoutId(trx, payoutIds, runId);
  if (!paidCatchups.size) return;
  const rows = await trx('review_incentive_payouts').whereIn('id', payoutIds).select('id', 'amount_cents');
  const byId = new Map(rows.map((r) => [r.id, Number(r.amount_cents)]));
  for (const line of payoutLines) {
    const prior = paidCatchups.get(String(line.source_id).toLowerCase()) || 0;
    if (!prior) continue;
    const base = byId.get(line.source_id);
    if (base === undefined || Number(line.amount_cents) !== Math.max(0, base - prior)) throw changedError;
  }
}

/**
 * Verifies finalize-time monthly cap AND per-payout step-up consistency under the exact
 * lock order: policy lock -> payout rows lock -> technician cap lock.
 */
async function guardFinalizeReviewLines(trx, { runId, payoutLines, catchupLines, changedError }) {
  const policy = await getPolicyForPayment(trx);
  const minRating = minRatingOf(policy);
  const stepOn = isStepEnabled(policy);
  if (catchupLines.length && !stepOn) throw changedError;

  const techIds = [...new Set([...payoutLines, ...catchupLines].map((l) => l.technician_id).filter(Boolean))];
  const payoutIds = payoutLines.map((l) => l.source_id);
  const catchupIds = catchupPayoutIds(catchupLines);
  const weekEnd = stepOn ? await readRunWeekEnd(trx, runId) : null;
  const stepMonthPayouts = stepOn && techIds.length
    ? await readStepMonthPayouts(trx, { weekEnd, technicianIds: techIds, minRating })
    : [];

  // The finalize sync already holds the technician locks, so a payout another transaction holds (a manual
  // mark-paid locks the payout, then waits for the technician lock) is never waited for: that would deadlock.
  // SKIP LOCKED returns the rows this transaction holds or can take now; a missing one refuses the finalize.
  const wantIds = [...new Set([...payoutIds, ...catchupIds, ...stepMonthPayouts.map((p) => p.id)])];
  if (wantIds.length) {
    const got = await trx('review_incentive_payouts')
      .whereIn('id', wantIds).orderBy('id').forUpdate().skipLocked().select('id');
    if (got.length !== wantIds.length) throw changedError;
  }
  if (policy.monthlyCapCount || stepOn) await lockTechnicianCap(trx, techIds);

  if (policy.monthlyCapCount && payoutIds.length) {
    const overCap = await overCapPayoutIds(trx, { cap: policy.monthlyCapCount, technicianIds: techIds, minRating });
    if (payoutIds.some((id) => overCap.has(id))) throw changedError;
  }
  if (!stepOn) {
    await assertNonStepSurvivingCatchupCredits(trx, { runId, payoutLines, changedError });
    return minRating;
  }

  const lockedMonthPayouts = await readStepMonthPayouts(trx, { weekEnd, technicianIds: techIds, minRating });
  const { effectiveAmounts, desiredCatchups } = await computeStepState(trx, {
    policy, monthPayouts: lockedMonthPayouts, excludeRunId: runId,
  });
  assertFinalizeStepAmounts({ payoutLines, catchupLines, effectiveAmounts, desiredCatchups, changedError });
  return minRating;
}

/**
 * Finalize: the payouts behind the review bonus lines this run's checks paid become
 * 'paid' (paid_at now, paid_by the finalizing admin). Each must still be 'earned',
 * belong to the line's technician, (if tied to a Google review) still reference a live review
 * meeting minRating, and still satisfy monthly cap and step pricing, or the finalize is refused and rolls back.
 */
async function markPayoutsPaid(trx, runId, actorId) {
  const runChecks = trx('payroll_checks').where({ run_id: runId }).select('id');
  const allLines = await trx('payroll_pay_lines')
    .whereIn('check_id', runChecks)
    .whereIn('source_type', [SOURCE_TYPE, CATCHUP_SOURCE_TYPE])
    .select(
      'source_type',
      'source_id',
      'technician_id',
      'amount_cents',
      trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"),
    );
  const payoutLines = allLines.filter((l) => l.source_type === SOURCE_TYPE);
  const catchupLines = allLines.filter((l) => l.source_type === CATCHUP_SOURCE_TYPE);

  const changedError = new PayrollError(409, 'A review bonus changed while the run was finalized. Review the new numbers.');
  const idsValid = payoutLines.every((l) => UUID_RE.test(l.source_id))
    && catchupLines.every((l) => Boolean(payoutIdFromCatchupSourceId(l.source_id)));
  if (!idsValid) throw changedError;

  const minRating = allLines.length
    ? await guardFinalizeReviewLines(trx, { runId, payoutLines, catchupLines, changedError })
    : 1;

  const byTech = new Map();
  for (const line of payoutLines) byTech.set(line.technician_id, [...(byTech.get(line.technician_id) || []), line.source_id]);
  for (const [technicianId, ids] of byTech) {
    const changed = await trx('review_incentive_payouts')
      .whereIn('id', ids).where({ technician_id: technicianId, status: 'earned' }).whereIn('source', PAYOUT_ELIGIBLE_SOURCES)
      .whereRaw(
        '(google_review_id IS NULL OR EXISTS (SELECT 1 FROM google_reviews gr WHERE gr.id = review_incentive_payouts.google_review_id AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))',
        [minRating],
      )
      .update({ status: 'paid', paid_at: trx.fn.now(), paid_by: actorId || null, updated_at: trx.fn.now() });
    if (changed !== ids.length) throw changedError;
  }
}

/** Void: the payouts behind the review bonus lines this run paid go back to 'earned'. */
async function reopenPayoutsOfRun(trx, runId) {
  const lines = await trx('payroll_pay_lines')
    .whereIn('check_id', trx('payroll_checks').where({ run_id: runId }).select('id'))
    .where({ source_type: SOURCE_TYPE })
    .select('source_id');
  const ids = lines.map((line) => line.source_id).filter((id) => UUID_RE.test(id));
  if (!ids.length) return;
  await trx('review_incentive_payouts').whereIn('id', ids).where({ status: 'paid' })
    .update({ status: 'earned', paid_at: null, paid_by: null, updated_at: trx.fn.now() });
}

module.exports = { SOURCE_TYPE, CATCHUP_SOURCE_TYPE, syncReviewBonusLines, markPayoutsPaid, reopenPayoutsOfRun };
