'use strict';

/**
 * Closed-period & finalized-reconciliation guard for General Ledger writes, plus
 * bounded portal-era invoice sync window (`>= 2026-04-15` cutover).
 */

const { dateCellText } = require('./coa-seed');

function addDaysToIsoDate(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function appendOrigDateMemo(memo, origDate) {
  const base = String(memo || '').trim();
  const tag = `[Orig date ${origDate}]`;
  if (base.includes(tag)) return base.slice(0, 500);
  return `${base.slice(0, Math.max(0, 500 - tag.length - 1)).trimEnd()} ${tag}`.trim();
}

function computeSameYearOpenDate(origDate, { closedOrLockedMonths = new Set(), maxReconciledEndDate = null } = {}) {
  const year = origDate.slice(0, 4);
  let candidate = maxReconciledEndDate && origDate <= maxReconciledEndDate
    ? addDaysToIsoDate(maxReconciledEndDate, 1)
    : origDate;
  if (candidate.slice(0, 4) !== year) return null;

  for (let m = Number(candidate.slice(5, 7)); m <= 12; m += 1) {
    const ym = `${year}-${String(m).padStart(2, '0')}`;
    if (!closedOrLockedMonths.has(ym)) {
      const monthFirst = `${ym}-01`;
      return candidate > monthFirst ? candidate : monthFirst;
    }
    candidate = `${year}-${String(m + 1).padStart(2, '0')}-01`;
  }
  return null;
}

async function loadMaxReconciledEndDateForAccounts(trx, resolvedLines) {
  const accountIds = [...new Set((resolvedLines || []).map((l) => String(l.account_id || '').toLowerCase()).filter(Boolean))];
  if (!accountIds.length) return null;
  if (trx.schema && typeof trx.schema.hasTable === 'function' && !(await trx.schema.hasTable('gl_reconciliations'))) {
    return null;
  }
  const q = trx('gl_reconciliations').where({ status: 'reconciled' });
  const rows = await (typeof q.whereIn === 'function' ? q.whereIn('account_id', accountIds) : q)
    .select('account_id', trx.raw('statement_end_date::text as statement_end_date'));
  const idSet = new Set(accountIds);
  let maxDate = null;
  for (const r of rows || []) {
    if (!idSet.has(String(r.account_id || '').toLowerCase())) continue;
    const d = dateCellText(r.statement_end_date);
    if (d && (!maxDate || d > maxDate)) maxDate = d;
  }
  return maxDate;
}

async function loadClosedAndLockedMonthsForYear(trx, year) {
  const rows = await trx('gl_periods')
    .where('period_month', '>=', `${year}-01`)
    .where('period_month', '<=', `${year}-12`)
    .select('period_month', 'status');
  return new Set((rows || []).filter((r) => r.status === 'soft_closed' || r.status === 'locked').map((r) => r.period_month));
}

async function resolveAutoShiftedDate(trx, entryDate, origMonth, opts) {
  const { blockedBySoftClose, blockedByReconcile, maxReconciledEndDate, assertPeriodOpen, AccountingError } = opts;
  const year = entryDate.slice(0, 4);
  const closedOrLockedMonths = await loadClosedAndLockedMonthsForYear(trx, year);
  if (blockedBySoftClose) closedOrLockedMonths.add(origMonth);
  const shiftedDate = computeSameYearOpenDate(entryDate, { closedOrLockedMonths, maxReconciledEndDate });
  if (!shiftedDate) {
    throw new AccountingError(
      409,
      `Accounting period ${origMonth} is closed or reconciled and cannot auto-shift across the ${year} tax year boundary. Reopen the period or post an explicit prior-period adjustment.`,
      'PERIOD_CLOSED_CROSS_YEAR',
    );
  }
  const targetMonth = shiftedDate.slice(0, 7);
  if (targetMonth !== origMonth && (await assertPeriodOpen(trx, shiftedDate)) === 'soft_closed') {
    throw new AccountingError(409, `Target accounting period ${targetMonth} became closed during auto-shift. Retry sync.`, 'PERIOD_SOFT_CLOSED');
  }
  const shiftReason = blockedBySoftClose && blockedByReconcile
    ? 'soft_closed_and_reconciled'
    : (blockedByReconcile ? 'reconciled_statement' : 'soft_closed_period');
  return { effectiveDate: shiftedDate, shiftedFromDate: entryDate, shiftReason, softClosedOverrideReason: null };
}

async function resolveEffectivePostingPeriod(trx, entryDate, resolvedLines, opts = {}) {
  const { assertPeriodOpen, AccountingError, autoShiftClosedPeriod = false, allowSoftClosed = false, softClosedReason = '' } = opts;
  const origMonth = entryDate.slice(0, 7);
  const periodStatus = await assertPeriodOpen(trx, entryDate);
  const maxReconciledEndDate = await loadMaxReconciledEndDateForAccounts(trx, resolvedLines);
  const blockedBySoftClose = periodStatus === 'soft_closed';
  const blockedByReconcile = Boolean(maxReconciledEndDate && entryDate <= maxReconciledEndDate);

  if (!blockedBySoftClose && !blockedByReconcile) {
    return { effectiveDate: entryDate, shiftedFromDate: null, shiftReason: null, softClosedOverrideReason: null };
  }
  if (autoShiftClosedPeriod) {
    return resolveAutoShiftedDate(trx, entryDate, origMonth, { blockedBySoftClose, blockedByReconcile, maxReconciledEndDate, assertPeriodOpen, AccountingError });
  }
  if (allowSoftClosed) {
    const cleanReason = String(softClosedReason || '').trim().slice(0, 300);
    if (!cleanReason) {
      throw new AccountingError(400, 'A reason (softClosedReason) is required when posting into a soft-closed or reconciled period.');
    }
    return { effectiveDate: entryDate, shiftedFromDate: null, shiftReason: null, softClosedOverrideReason: cleanReason };
  }
  if (blockedBySoftClose) {
    throw new AccountingError(409, `Accounting period ${origMonth} is soft-closed. Post in an open period or pass allowSoftClosed with a reason.`, 'PERIOD_SOFT_CLOSED');
  }
  throw new AccountingError(409, `Entry date ${entryDate} is on or before a finalized account reconciliation (${maxReconciledEndDate}). Post after ${maxReconciledEndDate} or pass allowSoftClosed with a reason.`, 'PERIOD_RECONCILED');
}

async function loadPeriodAndReconcileCaches(conn) {
  const hasRecs = conn.schema && typeof conn.schema.hasTable === 'function' ? await conn.schema.hasTable('gl_reconciliations') : false;
  const [periods, recs] = await Promise.all([
    conn('gl_periods').whereIn('status', ['locked', 'soft_closed']).select('period_month', 'status'),
    hasRecs ? conn('gl_reconciliations').where({ status: 'reconciled' }).select('account_id', conn.raw('statement_end_date::text as statement_end_date')) : Promise.resolve([]),
  ]);
  const lockedMonths = new Set();
  const softClosedMonths = new Set();
  for (const p of periods || []) (p.status === 'soft_closed' ? softClosedMonths : lockedMonths).add(p.period_month);
  const reconciledEndByAccountId = new Map();
  for (const r of recs || []) {
    const id = String(r.account_id || '').toLowerCase();
    const d = dateCellText(r.statement_end_date);
    if (id && d && (!reconciledEndByAccountId.get(id) || d > reconciledEndByAccountId.get(id))) reconciledEndByAccountId.set(id, d);
  }
  return { lockedMonths, softClosedMonths, reconciledEndByAccountId };
}

function previewMaxReconciledEndDate(lines, caches) {
  let maxDate = null;
  for (const l of lines || []) {
    const acct = l.account_id ? caches.accountsById.get(String(l.account_id).toLowerCase()) : caches.accountsByCode.get(l.account_code);
    const endDate = acct ? caches.reconciledEndByAccountId?.get(String(acct.id).toLowerCase()) : null;
    if (endDate && (!maxDate || endDate > maxDate)) maxDate = endDate;
  }
  return maxDate;
}

function recordPreviewPeriodShift(entryDate, lines, key, bucket, ctx) {
  const periodMonth = entryDate.slice(0, 7);
  const blockedBySoftClose = Boolean(ctx.caches.softClosedMonths?.has(periodMonth));
  const maxReconciledEndDate = lines ? previewMaxReconciledEndDate(lines, ctx.caches) : null;
  const blockedByReconcile = Boolean(maxReconciledEndDate && entryDate <= maxReconciledEndDate);
  if (!blockedBySoftClose && !blockedByReconcile) return true;

  const closedOrLockedMonths = new Set([...(ctx.caches.lockedMonths || []), ...(ctx.caches.softClosedMonths || [])]);
  const shiftedDate = computeSameYearOpenDate(entryDate, { closedOrLockedMonths, maxReconciledEndDate });
  if (!shiftedDate) {
    ctx.stats[bucket].errors.push({ idempotencyKey: key, message: `Accounting period ${periodMonth} is closed or reconciled and cannot auto-shift across the ${entryDate.slice(0, 4)} tax year boundary.` });
    return false;
  }
  const reason = blockedBySoftClose && blockedByReconcile ? 'soft_closed_and_reconciled' : (blockedByReconcile ? 'reconciled_statement' : 'soft_closed_period');
  ctx.stats.shifted_entries.push({ bucket, idempotencyKey: key, originalDate: entryDate, postedDate: shiftedDate, reason });
  return true;
}

function applySyncInvoicesWindow(win, conn, { from, to, hasPayerStatements, issuedStatementStatuses = [] }) {
  const alreadyBookedExists = function alreadyBooked() {
    this.select(conn.raw('1')).from('gl_journal_entries as ge').where('ge.status', 'posted').where((sub) => {
      sub.whereRaw("ge.source_type = 'invoice' AND ge.source_id = i.id::text")
        .orWhereRaw("ge.source_type = 'unearned_recognition' AND ge.source_id = 'covered-inv:' || i.id::text");
    });
  };
  win.whereRaw("COALESCE(i.service_date, DATE(i.sent_at AT TIME ZONE 'America/New_York'), DATE(i.created_at AT TIME ZONE 'America/New_York')) BETWEEN ?::date AND ?::date", [from, to])
    .orWhere((edited) => {
      edited.whereRaw("DATE(i.updated_at AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date", [from, to]).whereExists(alreadyBookedExists);
    })
    .orWhere((unbookedSettled) => {
      unbookedSettled
        .whereRaw("COALESCE(i.service_date, DATE(i.sent_at AT TIME ZONE 'America/New_York'), DATE(i.created_at AT TIME ZONE 'America/New_York')) >= '2026-04-15'::date")
        .whereRaw("DATE(COALESCE(i.paid_at, i.sent_at) AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date", [from, to])
        .whereNotExists(alreadyBookedExists);
    })
    .orWhere((refundedInWin) => {
      refundedInWin.where('i.status', 'refunded').whereRaw("DATE(i.updated_at AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date", [from, to]);
    });
  if (hasPayerStatements) {
    win.orWhere((stmtWin) => {
      stmtWin.whereNotNull('i.payer_statement_id').whereIn('ps.status', issuedStatementStatuses)
        .whereRaw("DATE(COALESCE(ps.finalized_at, ps.sent_at, ps.period_end::timestamp) AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date", [from, to]);
    });
  }
}

async function previewReversalEntry(origEntry, reversalDate, revKey, ctx, bucket) {
  if (origEntry.reversed_by_entry_id || ctx.caches.seenPreviewKeys.has(revKey)) {
    ctx.stats[bucket].skipped += 1;
    return false;
  }
  if (await ctx.conn('gl_journal_entries').where({ idempotency_key: revKey }).first('id')) {
    ctx.stats[bucket].skipped += 1;
    return false;
  }
  const periodMonth = reversalDate.slice(0, 7);
  if (ctx.caches.lockedMonths.has(periodMonth)) {
    ctx.stats[bucket].errors.push({ idempotencyKey: revKey, message: `Accounting period ${periodMonth} is locked. Reopen or reverse in an open period.` });
    return false;
  }
  const origLines = await ctx.conn('gl_journal_lines').where({ entry_id: origEntry.id }).select('account_id');
  if (!recordPreviewPeriodShift(reversalDate, origLines, revKey, bucket, ctx)) return false;
  ctx.caches.seenPreviewKeys.add(revKey);
  ctx.stats[bucket].would_reverse += 1;
  return true;
}

module.exports = {
  addDaysToIsoDate,
  appendOrigDateMemo,
  computeSameYearOpenDate,
  loadMaxReconciledEndDateForAccounts,
  loadClosedAndLockedMonthsForYear,
  resolveEffectivePostingPeriod,
  loadPeriodAndReconcileCaches,
  previewMaxReconciledEndDate,
  recordPreviewPeriodShift,
  previewReversalEntry,
  applySyncInvoicesWindow,
};
