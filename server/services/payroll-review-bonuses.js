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
 *   - reviews already finalized on earlier weekly checks are never mutated; instead one
 *     idempotent 'review_incentive_step_catchup' pay line (kind 'review_bonus',
 *     covers_from..covers_to spanning the earlier reviews' ET dates for 29 CFR 778.209
 *     regular-rate overtime) pays the net retroactive delta minus prior paid catch-ups.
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
const CATCHUP_SOURCE_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{4}-\d{2})(?::(\d+))?$/i;
const NOTE = 'Google review bonus';

// The typeof guards keep a test mock of feature-gates that lacks a reader working (off).
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const importOn = () => typeof payrollReviewBonusImportLive === 'function' && payrollReviewBonusImportLive();

// The ET calendar date of earned_at, as text so a server time zone can never move a day.
const earnedOnSql = (conn) => conn.raw("to_char((p.earned_at AT TIME ZONE ?)::date, 'YYYY-MM-DD') as earned_on", [STAFF_TIME_ZONE]);
const PAYOUT_COLUMNS = ['p.id', 'p.technician_id', 'p.amount_cents', 'p.status', 'p.source', 'p.earned_at'];

const isStepEnabled = (policy) => Boolean(policy && policy.stepThresholdCount && policy.stepAmountCents);
const monthOfDate = (dateStr) => (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr.slice(0, 7) : null);
const monthKey = (technicianId, yearMonth) => `${String(technicianId).toLowerCase()}:${yearMonth}`;

function parseCatchupSourceId(sourceId) {
  const m = CATCHUP_SOURCE_ID_RE.exec(String(sourceId || ''));
  if (!m) return null;
  return { technicianId: m[1].toLowerCase(), yearMonth: m[2], seq: m[3] ? Number(m[3]) : 1 };
}

function catchupNote(policy) {
  const dollars = Math.round(policy.stepAmountCents / 100);
  return `Google review bonus step-up ($${dollars} rate at ${policy.stepThresholdCount}+ reviews)`;
}

/** The open imported payout lines, locked FOR UPDATE when `lock` is set. */
async function readOpenLines(trx, lock) {
  const query = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' })
    .select('id', 'technician_id', 'amount_cents', 'source_id', trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"));
  if (lock) query.forUpdate();
  return query;
}

/** The open step catch-up lines, locked FOR UPDATE when `lock` is set. */
async function readOpenCatchupLines(trx, lock) {
  const query = trx('payroll_pay_lines').where({ source_type: CATCHUP_SOURCE_TYPE, status: 'open' })
    .select(
      'id',
      'technician_id',
      'amount_cents',
      'source_id',
      trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"),
      trx.raw("to_char(covers_from, 'YYYY-MM-DD') as covers_from"),
      trx.raw("to_char(covers_to, 'YYYY-MM-DD') as covers_to"),
    );
  if (lock) query.forUpdate();
  return query;
}

const lineIds = (lines) => lines.map((line) => line.source_id).filter((id) => UUID_RE.test(id));

/** The payouts the open lines point at, keyed by id. Lock them first (lockPayoutRows) when it matters. */
async function readLinePayouts(trx, lines) {
  if (!lines.length) return new Map();
  const query = trx('review_incentive_payouts as p')
    .whereIn('p.id', lineIds(lines))
    .select([...PAYOUT_COLUMNS, earnedOnSql(trx)]);
  return new Map((await query).map((row) => [row.id, row]));
}

/** Every earned payout of a W-2 technician up to weekEnd. Lock them first (lockPayoutRows) when it matters. */
async function readCandidates(trx, weekEnd) {
  const query = trx('review_incentive_payouts as p')
    .join('technicians as t', 't.id', 'p.technician_id')
    .where('p.status', 'earned')
    .whereIn('p.source', PAYOUT_ELIGIBLE_SOURCES)
    .where('p.amount_cents', '>', 0)
    .where('t.employment_type', 'w2')
    .whereRaw('(p.earned_at AT TIME ZONE ?)::date <= ?::date', [STAFF_TIME_ZONE, weekEnd])
    .orderBy([{ column: 'p.earned_at' }, { column: 'p.id' }])
    .select([...PAYOUT_COLUMNS, earnedOnSql(trx)]);
  return query;
}

/**
 * Every eligible earned or paid payout of W-2 technicians earned on or before `weekEnd`
 * (or all months present in `extraTechMonths`). Used only when step pricing is enabled so
 * monthly counts and paid-review catch-up math share one locked snapshot.
 */
async function readStepMonthPayouts(trx, { weekEnd, technicianIds = null, yearMonths = null }) {
  const query = trx('review_incentive_payouts as p')
    .join('technicians as t', 't.id', 'p.technician_id')
    .whereIn('p.status', ['earned', 'paid'])
    .whereIn('p.source', PAYOUT_ELIGIBLE_SOURCES)
    .where('p.amount_cents', '>', 0)
    .where('t.employment_type', 'w2')
    .orderBy([{ column: 'p.earned_at' }, { column: 'p.id' }])
    .select([...PAYOUT_COLUMNS, earnedOnSql(trx)]);
  if (weekEnd) {
    query.whereRaw('(p.earned_at AT TIME ZONE ?)::date <= ?::date', [STAFF_TIME_ZONE, weekEnd]);
  }
  if (technicianIds && technicianIds.length) {
    query.whereIn('p.technician_id', technicianIds);
  }
  if (yearMonths && yearMonths.length) {
    query.whereRaw("to_char((p.earned_at AT TIME ZONE ?)::date, 'YYYY-MM') = ANY(?)", [STAFF_TIME_ZONE, yearMonths]);
  }
  return query;
}

/** Paid payroll_pay_lines amounts for individual payouts (excluding `excludeRunId` when finalizing). */
async function readPaidLineAmounts(trx, payoutIds, excludeRunId = null) {
  if (!payoutIds.length) return new Map();
  const query = trx('payroll_pay_lines as l')
    .where({ 'l.source_type': SOURCE_TYPE, 'l.status': 'paid' })
    .whereIn('l.source_id', payoutIds)
    .select('l.source_id', 'l.amount_cents');
  if (excludeRunId) {
    query.whereNotIn('l.check_id', trx('payroll_checks').where({ run_id: excludeRunId }).select('id'));
  }
  return new Map((await query).map((row) => [row.source_id, Number(row.amount_cents)]));
}

/** Paid catch-up totals and used sequence numbers per `techId:YYYY-MM` (excluding `excludeRunId` when finalizing). */
async function readPaidCatchupHistory(trx, technicianIds, excludeRunId = null) {
  const byMonth = new Map();
  if (!technicianIds.length) return byMonth;
  const query = trx('payroll_pay_lines as l')
    .where({ 'l.source_type': CATCHUP_SOURCE_TYPE, 'l.status': 'paid' })
    .whereIn('l.technician_id', technicianIds)
    .select('l.technician_id', 'l.source_id', 'l.amount_cents');
  if (excludeRunId) {
    query.whereNotIn('l.check_id', trx('payroll_checks').where({ run_id: excludeRunId }).select('id'));
  }
  for (const row of await query) {
    const parsed = parseCatchupSourceId(row.source_id);
    if (!parsed) continue;
    const key = monthKey(parsed.technicianId, parsed.yearMonth);
    const cur = byMonth.get(key) || { paidCents: 0, maxSeq: 0 };
    cur.paidCents += Number(row.amount_cents) || 0;
    cur.maxSeq = Math.max(cur.maxSeq, parsed.seq);
    byMonth.set(key, cur);
  }
  return byMonth;
}

function nextCatchupSourceId(technicianId, yearMonth, historyEntry) {
  const base = monthKey(technicianId, yearMonth);
  if (!historyEntry || historyEntry.maxSeq === 0) return base;
  return `${base}:${historyEntry.maxSeq + 1}`;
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
  const techIds = [...new Set(monthPayouts.map((p) => p.technician_id).filter(Boolean))];
  const paidLineAmounts = await readPaidLineAmounts(trx, paidIds, excludeRunId);
  const catchupHistory = await readPaidCatchupHistory(trx, techIds, excludeRunId);

  const effectiveAmounts = new Map();
  const plansByMonth = new Map();
  for (const [key, group] of grouped) {
    const hist = catchupHistory.get(key) || { paidCents: 0, maxSeq: 0 };
    const plan = computeMonthlyReviewStepPlan({
      policy,
      payouts: group.payouts,
      paidLineAmountByPayoutId: paidLineAmounts,
      paidCatchupCents: hist.paidCents,
    });
    plansByMonth.set(key, {
      technicianId: group.technicianId,
      yearMonth: group.yearMonth,
      plan,
      nextSourceId: nextCatchupSourceId(group.technicianId, group.yearMonth, hist),
    });
    for (const [payoutId, cents] of plan.effectiveAmountByPayoutId) {
      effectiveAmounts.set(payoutId, cents);
    }
  }
  return { effectiveAmounts, plansByMonth };
}

/**
 * The payout ids over the monthly cap, decided ONCE per sync (owner 2026-11-20 D4), after the rows
 * are locked and under the cap lock of every technician the sync touches.
 */
async function decideOverCap(trx, cap, technicianIds) {
  if (!technicianIds.length) return new Set();
  await lockTechnicianCap(trx, technicianIds);
  if (!cap) return new Set();
  return overCapPayoutIds(trx, { cap, technicianIds });
}

function targetAmountFor(payout, effectiveAmounts) {
  if (effectiveAmounts && effectiveAmounts.has(payout.id)) return effectiveAmounts.get(payout.id);
  return Number(payout.amount_cents);
}

/**
 * Deletes the open imported lines whose payout no longer matches them (paid, gone,
 * moved to another technician, other amount or week, or in the over-cap set: owner 2026-11-20
 * D4), or every open imported line with dropAll (the import gate is off). Returns payout ids dropped.
 */
async function dropStaleLines(trx, { lines, payouts, dropAll, overCap, effectiveAmounts }) {
  if (!lines.length) return [];
  const stale = dropAll ? lines : lines.filter((line) => {
    const payout = payouts.get(line.source_id);
    if (!payout || payout.status !== 'earned' || !PAYOUT_ELIGIBLE_SOURCES.includes(payout.source)) return true;
    if (payout.technician_id !== line.technician_id || overCap.has(line.source_id)) return true;
    if (targetAmountFor(payout, effectiveAmounts) !== Number(line.amount_cents)) return true;
    return staffWeekStartForWorkDate(payout.earned_on) !== line.earned_week_start;
  });
  if (stale.length) await trx('payroll_pay_lines').whereIn('id', stale.map((line) => line.id)).del();
  return stale.map((line) => line.source_id);
}

/**
 * Inserts a line for every candidate payout (the sync's snapshot) that has none, except a payout in
 * the over-cap set (owner 2026-11-20 D4). Uses stepped effective amount when step threshold is reached.
 */
async function addMissingLines(trx, candidates, overCap, effectiveAmounts) {
  const payouts = candidates.filter((payout) => !overCap.has(payout.id));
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

function catchupMatchesDesired(line, desired) {
  return Boolean(desired)
    && line.source_id === desired.source_id
    && Number(line.amount_cents) === Number(desired.amount_cents)
    && line.earned_week_start === desired.earned_week_start
    && line.covers_from === desired.covers_from
    && line.covers_to === desired.covers_to;
}

function buildDesiredCatchupByMonth({ plansByMonth, policy, runWeekStart, dropAll }) {
  const desiredByMonth = new Map();
  if (dropAll || !isStepEnabled(policy)) return desiredByMonth;
  const note = catchupNote(policy);
  for (const [key, entry] of plansByMonth) {
    const { plan } = entry;
    if (!plan.stepReached || !(plan.netCatchupCents > 0) || !plan.coversFrom || !plan.coversTo) continue;
    if (staffWeekStartForWorkDate(plan.coversTo) > runWeekStart) continue;
    desiredByMonth.set(key, {
      technician_id: entry.technicianId,
      kind: 'review_bonus',
      amount_cents: plan.netCatchupCents,
      earned_week_start: runWeekStart,
      covers_from: plan.coversFrom,
      covers_to: plan.coversTo,
      source_type: CATCHUP_SOURCE_TYPE,
      source_id: entry.nextSourceId,
      note,
      created_by: null,
    });
  }
  return desiredByMonth;
}

function classifyOpenCatchupLines({ openCatchupLines, desiredByMonth, policy, weekEnd, dropAll }) {
  const stale = [];
  const keptMonths = new Set();
  const activeStep = !dropAll && isStepEnabled(policy);
  for (const line of openCatchupLines) {
    if (!activeStep) {
      stale.push(line);
      continue;
    }
    if (line.earned_week_start > weekEnd) continue;
    const parsed = parseCatchupSourceId(line.source_id);
    const key = parsed ? monthKey(parsed.technicianId, parsed.yearMonth) : null;
    const desired = key ? desiredByMonth.get(key) : null;
    if (catchupMatchesDesired(line, desired) && !keptMonths.has(key)) {
      keptMonths.add(key);
    } else {
      stale.push(line);
    }
  }
  return { stale, keptMonths };
}

/**
 * Syncs open 'review_incentive_step_catchup' lines for all touched technician-months.
 * Leaves open catch-up lines belonging to a LATER pay week untouched while the gate and
 * step policy remain active (multi-draft safety).
 */
async function syncCatchupLines(trx, { openCatchupLines, plansByMonth, policy, weekEnd, dropAll }) {
  const runWeekStart = staffWeekStartForWorkDate(weekEnd);
  const desiredByMonth = buildDesiredCatchupByMonth({ plansByMonth, policy, runWeekStart, dropAll });
  const { stale, keptMonths } = classifyOpenCatchupLines({ openCatchupLines, desiredByMonth, policy, weekEnd, dropAll });

  if (stale.length) {
    await trx('payroll_pay_lines').whereIn('id', stale.map((line) => line.id)).del();
  }

  const toInsert = [...desiredByMonth.entries()]
    .filter(([key]) => !keptMonths.has(key))
    .map(([, desired]) => desired);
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

async function lockSyncSnapshot(trx, { importing, stepOn, lines, weekEnd }) {
  const seen = importing ? await readCandidates(trx, weekEnd) : [];
  const stepSeen = stepOn ? await readStepMonthPayouts(trx, { weekEnd }) : [];
  const lockIds = [...lineIds(lines), ...seen.map((p) => p.id), ...stepSeen.map((p) => p.id)];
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
  // then the pay lines and payout rows, then the technician locks.
  const policy = importing ? await getPolicyForPayment(trx) : null;
  const cap = policy ? policy.monthlyCapCount : null;
  const stepOn = Boolean(importing && isStepEnabled(policy));
  const lines = await readOpenLines(trx, lock);
  const openCatchupLines = await readOpenCatchupLines(trx, lock);
  const snapshotIds = lock ? await lockSyncSnapshot(trx, { importing, stepOn, lines, weekEnd }) : null;
  const inSnapshot = (payout) => !snapshotIds || snapshotIds.has(payout.id);

  const linePayouts = await readLinePayouts(trx, lines);
  const candidates = importing ? (await readCandidates(trx, weekEnd)).filter(inSnapshot) : [];
  const monthPayouts = stepOn ? (await readStepMonthPayouts(trx, { weekEnd })).filter(inSnapshot) : [];

  const technicianIds = collectTouchedTechnicians({ lines, openCatchupLines, linePayouts, candidates, monthPayouts });
  const overCap = importing && (cap || stepOn) ? await decideOverCap(trx, cap, technicianIds) : new Set();
  const { effectiveAmounts, plansByMonth } = stepOn
    ? await computeStepState(trx, { policy, monthPayouts })
    : { effectiveAmounts: null, plansByMonth: new Map() };

  const removedIds = await dropStaleLines(trx, { lines, payouts: linePayouts, dropAll: !importing, overCap, effectiveAmounts });
  const addedIds = importing ? await addMissingLines(trx, candidates, overCap, effectiveAmounts) : [];
  const catchup = await syncCatchupLines(trx, {
    openCatchupLines, plansByMonth, policy, weekEnd, dropAll: !importing,
  });
  return recordSyncAudit(trx, { actorId, weekEnd, removedIds, addedIds, catchup });
}

function assertFinalizeStepAmounts({ payoutLines, catchupLines, effectiveAmounts, plansByMonth, changedError }) {
  for (const line of payoutLines) {
    const expected = effectiveAmounts.get(line.source_id);
    if (expected === undefined || Number(line.amount_cents) !== expected) throw changedError;
  }
  for (const line of catchupLines) {
    const parsed = parseCatchupSourceId(line.source_id);
    if (!parsed || parsed.technicianId !== String(line.technician_id).toLowerCase()) throw changedError;
    const entry = plansByMonth.get(monthKey(parsed.technicianId, parsed.yearMonth));
    if (!entry || !entry.plan.stepReached || Number(line.amount_cents) !== entry.plan.netCatchupCents) {
      throw changedError;
    }
  }
}

async function readRunWeekEnd(trx, runId) {
  const row = await trx('payroll_runs')
    .where({ id: runId })
    .first(trx.raw("to_char(week_start + 6, 'YYYY-MM-DD') as week_end"));
  return row?.week_end || null;
}

/**
 * Verifies finalize-time monthly cap AND step-up consistency under the exact lock order:
 * policy lock -> payout rows lock -> technician cap lock. Refuses finalize (409) if any
 * payout moved over cap, if a stepped payout rate no longer matches, or if a catch-up
 * line's threshold or net delta changed.
 */
async function guardFinalizeReviewLines(trx, { runId, payoutLines, catchupLines, changedError }) {
  const policy = await getPolicyForPayment(trx);
  const stepOn = isStepEnabled(policy);
  if (catchupLines.length && !stepOn) throw changedError;

  const techIds = [...new Set([...payoutLines, ...catchupLines].map((l) => l.technician_id).filter(Boolean))];
  const payoutIds = payoutLines.map((l) => l.source_id);
  const weekEnd = stepOn ? await readRunWeekEnd(trx, runId) : null;
  const stepMonthPayouts = stepOn && techIds.length
    ? await readStepMonthPayouts(trx, { weekEnd, technicianIds: techIds })
    : [];

  await lockPayoutRows(trx, [...payoutIds, ...stepMonthPayouts.map((p) => p.id)]);
  if (policy.monthlyCapCount || stepOn) await lockTechnicianCap(trx, techIds);

  if (policy.monthlyCapCount && payoutIds.length) {
    const overCap = await overCapPayoutIds(trx, { cap: policy.monthlyCapCount, technicianIds: techIds });
    if (payoutIds.some((id) => overCap.has(id))) throw changedError;
  }
  if (!stepOn) return;

  // Re-read month payouts under lock and recompute step plans EXCLUDING this finalizing run's own lines.
  const lockedMonthPayouts = await readStepMonthPayouts(trx, { weekEnd, technicianIds: techIds });
  const { effectiveAmounts, plansByMonth } = await computeStepState(trx, {
    policy, monthPayouts: lockedMonthPayouts, excludeRunId: runId,
  });
  assertFinalizeStepAmounts({ payoutLines, catchupLines, effectiveAmounts, plansByMonth, changedError });
}

/**
 * Finalize: the payouts behind the review bonus lines this run's checks paid become
 * 'paid' (paid_at now, paid_by the finalizing admin). Each must still be 'earned',
 * still belong to the line's technician, and still satisfy monthly cap and step pricing,
 * or the finalize is refused and rolls back.
 */
async function markPayoutsPaid(trx, runId, actorId) {
  const runChecks = trx('payroll_checks').where({ run_id: runId }).select('id');
  const allLines = await trx('payroll_pay_lines')
    .whereIn('check_id', runChecks)
    .whereIn('source_type', [SOURCE_TYPE, CATCHUP_SOURCE_TYPE])
    .select('source_type', 'source_id', 'technician_id', 'amount_cents');
  const payoutLines = allLines.filter((l) => l.source_type === SOURCE_TYPE);
  const catchupLines = allLines.filter((l) => l.source_type === CATCHUP_SOURCE_TYPE);

  const changedError = new PayrollError(409, 'A review bonus changed while the run was finalized. Review the new numbers.');
  const allIds = payoutLines.map((line) => line.source_id);
  if (!allIds.every((id) => UUID_RE.test(id))) throw changedError;

  if (allIds.length || catchupLines.length) {
    await guardFinalizeReviewLines(trx, { runId, payoutLines, catchupLines, changedError });
  }

  const byTech = new Map();
  for (const line of payoutLines) byTech.set(line.technician_id, [...(byTech.get(line.technician_id) || []), line.source_id]);
  for (const [technicianId, ids] of byTech) {
    const changed = await trx('review_incentive_payouts')
      .whereIn('id', ids).where({ technician_id: technicianId, status: 'earned' }).whereIn('source', PAYOUT_ELIGIBLE_SOURCES)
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
