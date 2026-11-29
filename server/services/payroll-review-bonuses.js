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
 * The imported lines are derived data. syncReviewBonusLines runs at the start of
 * draft, recompute and finalize, under the payroll lock, and makes the open imported
 * lines match the payouts again: a bonus the owner marked paid by hand on the Reviews
 * page, or moved to another technician, is never paid by payroll too.
 *
 * Audit events carry ids and counts, never an amount.
 */
const { recordAuditEvent } = require('./audit-log');
const { PayrollError } = require('./payroll-w4');
const { payrollPayLinesLive, payrollReviewBonusImportLive } = require('../config/feature-gates');
const { STAFF_TIME_ZONE, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
// Only the sources the Reviews page shows and pays ('google_review'); legacy review_request
// payouts stay out of payroll as they stay out of the Reviews page's mark-paid.
const {
  PAYOUT_ELIGIBLE_SOURCES, getPolicyForPayment, overCapPayoutIds, lockPayoutRows, lockTechnicianCap,
} = require('./review-incentives');

const SOURCE_TYPE = 'review_incentive_payout';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTE = 'Google review bonus';

// The typeof guards keep a test mock of feature-gates that lacks a reader working (off).
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const importOn = () => typeof payrollReviewBonusImportLive === 'function' && payrollReviewBonusImportLive();

// The ET calendar date of earned_at, as text so a server time zone can never move a day.
const earnedOnSql = (conn) => conn.raw("to_char((p.earned_at AT TIME ZONE ?)::date, 'YYYY-MM-DD') as earned_on", [STAFF_TIME_ZONE]);
const PAYOUT_COLUMNS = ['p.id', 'p.technician_id', 'p.amount_cents', 'p.status', 'p.source', 'p.google_review_id'];
const REVIEW_LIVE_SQL = '(p.google_review_id IS NULL OR (gr.id IS NOT NULL AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))';
const minRatingOf = (policy) => Math.max(1, Number.parseInt(policy?.minRating, 10) || 1);

function isPayoutReviewEligible(payout, minRating) {
  if (!payout.google_review_id) return true;
  return Boolean(payout.review_exists) && payout.review_missing_since == null
    && Number(payout.review_star_rating || 0) >= minRating;
}

/** The open imported lines, locked FOR UPDATE when `lock` is set. */
async function readOpenLines(trx, lock) {
  const query = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' })
    .select('id', 'technician_id', 'amount_cents', 'source_id', trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"));
  if (lock) query.forUpdate();
  return query;
}

const lineIds = (lines) => lines.map((line) => line.source_id).filter((id) => UUID_RE.test(id));

/** The payouts the open lines point at, keyed by id. Lock them first (lockPayoutRows) when it matters. */
async function readLinePayouts(trx, lines) {
  if (!lines.length) return new Map();
  const query = trx('review_incentive_payouts as p')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .whereIn('p.id', lineIds(lines))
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
  const query = trx('review_incentive_payouts as p')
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
  return query;
}

/**
 * The payout ids over the monthly cap, decided ONCE per sync (owner 2026-11-20 D4), after the rows
 * are locked and under the cap lock of every technician the sync touches. The removal and the
 * insertion below both use this one set, so a payout that lands mid-sync cannot make payroll keep
 * the old winner and add the new one: it is not in the snapshot, and waits for the next sync.
 */
async function decideOverCap(trx, cap, { lines, linePayouts, candidates, minRating = 1 }) {
  if (!cap) return new Set();
  const technicianIds = [...new Set([
    ...lines.map((line) => line.technician_id),
    ...[...linePayouts.values()].map((payout) => payout.technician_id),
    ...candidates.map((payout) => payout.technician_id),
  ].filter(Boolean))];
  await lockTechnicianCap(trx, technicianIds);
  return overCapPayoutIds(trx, { cap, technicianIds, minRating });
}

/**
 * Deletes the open imported lines whose payout no longer matches them (paid, gone,
 * moved to another technician, other amount or week, underlying review removed or
 * below policy minRating, or in the over-cap set: owner 2026-11-20 D4), or every
 * open imported line with dropAll (the import gate is off: payroll stops paying
 * review bonuses and they wait on the Reviews page again). Returns the payout ids dropped.
 */
async function dropStaleLines(trx, { lines, payouts, dropAll, overCap, minRating = 1 }) {
  if (!lines.length) return [];
  const stale = dropAll ? lines : lines.filter((line) => {
    const payout = payouts.get(line.source_id);
    return !payout || payout.status !== 'earned' || !PAYOUT_ELIGIBLE_SOURCES.includes(payout.source)
      || !isPayoutReviewEligible(payout, minRating)
      || payout.technician_id !== line.technician_id || overCap.has(line.source_id)
      || Number(payout.amount_cents) !== Number(line.amount_cents)
      || staffWeekStartForWorkDate(payout.earned_on) !== line.earned_week_start;
  });
  if (stale.length) await trx('payroll_pay_lines').whereIn('id', stale.map((line) => line.id)).del();
  return stale.map((line) => line.source_id);
}

/**
 * Inserts a line for every candidate payout (the sync's snapshot) that has none, except a payout in
 * the over-cap set (owner 2026-11-20 D4).
 */
async function addMissingLines(trx, candidates, overCap) {
  const payouts = candidates.filter((payout) => !overCap.has(payout.id));
  if (!payouts.length) return [];
  const inserted = await trx('payroll_pay_lines')
    .insert(payouts.map((payout) => ({
      technician_id: payout.technician_id,
      kind: 'review_bonus',
      amount_cents: payout.amount_cents,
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

/**
 * Makes the open review bonus lines match the payouts, for the pay run of the week ending
 * `weekEnd`. Take it inside the pay run's transaction, after the payroll lock and before
 * the run is worked out. With pay lines off it does nothing. With the import gate off it
 * only drops lines: every open imported line, so payroll stops paying review bonuses. With
 * lock, the payout rows and the open imported lines are read FOR UPDATE, so a manual
 * mark-paid waits for the pay run's transaction. Returns { removed, added } (counts).
 */
async function syncReviewBonusLines(trx, { weekEnd, lock = false, actorId = null } = {}) {
  if (!payLinesOn()) return { removed: 0, added: 0 };
  const importing = importOn();
  // Lock order everywhere (owner 2026-11-20 D4): the settings lock with the strict policy read first,
  // then the pay lines and payout rows, then the technician locks. The cap policy is read only when
  // this sync can add lines (with the import off payroll never reads it); a failed read stops the sync,
  // it must never read as "no cap".
  const policy = importing ? await getPolicyForPayment(trx) : null;
  const cap = policy ? policy.monthlyCapCount : null;
  const minRating = minRatingOf(policy);
  const lines = await readOpenLines(trx, lock);
  // The full id set (the lines' payouts and the candidates), locked in ONE statement ordered by id,
  // before any technician lock. A candidate that lands after this read is not in the snapshot and
  // waits for the next sync.
  let snapshotIds = null;
  if (lock) {
    const seen = importing ? await readCandidates(trx, weekEnd, { minRating }) : [];
    snapshotIds = new Set((await lockPayoutRows(trx, [...lineIds(lines), ...seen.map((payout) => payout.id)])).map((row) => row.id));
  }
  const linePayouts = await readLinePayouts(trx, lines);
  const candidates = importing
    ? (await readCandidates(trx, weekEnd, { minRating })).filter((payout) => !snapshotIds || snapshotIds.has(payout.id))
    : [];
  const overCap = importing ? await decideOverCap(trx, cap, { lines, linePayouts, candidates, minRating }) : new Set();
  const removedIds = await dropStaleLines(trx, { lines, payouts: linePayouts, dropAll: !importing, overCap, minRating });
  const addedIds = importing ? await addMissingLines(trx, candidates, overCap) : [];
  if (removedIds.length || addedIds.length) {
    await recordAuditEvent({
      trx, critical: true, actor_type: 'admin', actor_id: actorId,
      action: 'payroll.review_bonus_lines_synced', resource_type: 'payroll_pay_lines', resource_id: null,
      metadata: {
        week_end: weekEnd, removed_count: removedIds.length, added_count: addedIds.length,
        removed_payout_ids: removedIds, added_payout_ids: addedIds,
      },
    });
  }
  return { removed: removedIds.length, added: addedIds.length };
}

/**
 * Finalize's pay step shares the manual mark-paid's cap lock (owner 2026-11-20 D4): lock the payout
 * rows, then each technician's cap lock, and refuse the finalize if one of the payouts is over the cap.
 */
async function guardMonthlyCap(trx, ids, technicianIds, changedError) {
  const policy = await getPolicyForPayment(trx);
  const { monthlyCapCount: cap } = policy;
  const minRating = minRatingOf(policy);
  await lockPayoutRows(trx, ids);
  if (!cap) return minRating;
  await lockTechnicianCap(trx, technicianIds);
  const overCap = await overCapPayoutIds(trx, { cap, technicianIds, minRating });
  if (ids.some((id) => overCap.has(id))) throw changedError;
  return minRating;
}

/**
 * Finalize: the payouts behind the review bonus lines this run's checks paid become
 * 'paid' (paid_at now, paid_by the finalizing admin). Each must still be 'earned',
 * belong to the line's technician, and (if tied to a Google review) still reference
 * a live review meeting minRating, or the finalize is refused and rolls back.
 */
async function markPayoutsPaid(trx, runId, actorId) {
  const lines = await trx('payroll_pay_lines')
    .whereIn('check_id', trx('payroll_checks').where({ run_id: runId }).select('id'))
    .where({ source_type: SOURCE_TYPE })
    .select('source_id', 'technician_id');
  const byTech = new Map();
  for (const line of lines) byTech.set(line.technician_id, [...(byTech.get(line.technician_id) || []), line.source_id]);
  const changedError = new PayrollError(409, 'A review bonus changed while the run was finalized. Review the new numbers.');
  const allIds = lines.map((line) => line.source_id);
  if (!allIds.every((id) => UUID_RE.test(id))) throw changedError;
  const minRating = allIds.length ? await guardMonthlyCap(trx, allIds, [...byTech.keys()], changedError) : 1;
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

module.exports = { SOURCE_TYPE, syncReviewBonusLines, markPayoutsPaid, reopenPayoutsOfRun };
