'use strict';

/**
 * General Ledger bundle for `GET /api/admin/tax/export/tax-package`.
 *
 * When `GATE_ACCOUNTING_GL=true` and posted GL entries exist inside `[from, to]`:
 *   - Keeps `pnl.csv` as the Subledger Tax Worksheet P&L so supporting schedules
 *     (`transactions.csv`, `refunds.csv`, `expenses.csv`, `mileage.csv`, `depreciation.csv`,
 *     `w2-payroll.csv`) continue to foot to `pnl.csv` with tax adjustments preserved.
 *   - Appends General Ledger statements under `gl/` with each statement's true accounting
 *     basis labeled explicitly: `gl/pnl-cash.csv` (Cash Basis), `gl/balance-sheet.csv`
 *     (Accrual Basis), `gl/trial-balance.csv` (Accrual Basis), and `gl/sales-tax.csv`
 *     (Accrual Basis, Account 2100).
 *   - Resolves multi-level reversal chains via `WITH RECURSIVE` (excluding closing entries
 *     and reversals of closing entries to match `statements.js`), reports the observed
 *     cash-basis date range honestly without overclaiming full-year completeness, and prints
 *     a code-computed revenue & depreciation bridge in `README.txt`.
 */

const { accountingGlLive } = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { addStaffWorkDays } = require('../../utils/staff-time-work-date');
const { dateCellText } = require('./coa-seed');
const statements = require('./statements');
const {
  glPnlToCsv,
  glBalanceSheetToCsv,
  glTrialBalanceToCsv,
  glSalesTaxToCsv,
} = require('./csv-export');

function formatUsd(cents) {
  const n = Math.trunc(Number(cents) || 0);
  const abs = (Math.abs(n) / 100).toFixed(2);
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

const NON_CLOSING_ROOT_PREDICATE = statements.nonClosingRootSql('e');

const GL_REVENUE_BRIDGE_SQL = `
  WITH RECURSIVE entry_roots AS (
    SELECT e.id, e.reverses_entry_id, e.entry_type AS root_entry_type,
           e.source_type AS root_source_type, e.reference AS root_reference, 0 AS depth
    FROM gl_journal_entries e
    WHERE e.status = 'posted'
      AND e.entry_date BETWEEN ?::date AND ?::date
      AND e.basis_scope <> 'accrual_only'
      AND ${NON_CLOSING_ROOT_PREDICATE}
    UNION ALL
    SELECT er.id, p.reverses_entry_id, p.entry_type AS root_entry_type,
           p.source_type AS root_source_type, p.reference AS root_reference, er.depth + 1
    FROM entry_roots er
    JOIN gl_journal_entries p ON p.id = er.reverses_entry_id
    WHERE er.reverses_entry_id IS NOT NULL AND er.depth < 16
  ),
  resolved_entries AS (
    SELECT DISTINCT ON (id) id, root_entry_type, root_source_type, root_reference
    FROM entry_roots
    ORDER BY id, depth DESC
  )
  SELECT
    COALESCE(SUM(CASE
      WHEN re.root_reference ILIKE 'SQ-%'
      THEN l.credit_cents - l.debit_cents ELSE 0 END), 0)::bigint AS prior_processor_cents,
    COALESCE(SUM(CASE
      WHEN COALESCE(re.root_reference, '') NOT ILIKE 'SQ-%'
        AND (re.root_entry_type IN ('adjusting', 'opening_balance')
          OR re.root_source_type IN ('manual', 'import', 'adjustment'))
      THEN l.credit_cents - l.debit_cents ELSE 0 END), 0)::bigint AS manual_adjustments_cents
  FROM gl_journal_lines l
  JOIN gl_journal_entries e ON e.id = l.entry_id
  JOIN resolved_entries re ON re.id = e.id
  JOIN gl_accounts a ON a.id = l.account_id
  WHERE e.status = 'posted'
    AND e.entry_date BETWEEN ?::date AND ?::date
    AND e.basis_scope <> 'accrual_only'
    AND ${NON_CLOSING_ROOT_PREDICATE}
    AND a.account_type = 'revenue'
`;

async function queryGlCoverageInWindow(conn, from, to) {
  const empty = { posted_count: 0, cash_entry_count: 0, earliest_cash_date: null, latest_cash_date: null };
  if (conn.schema && typeof conn.schema.hasTable === 'function') {
    if (!(await conn.schema.hasTable('gl_journal_entries'))) return empty;
  }
  try {
    const cashFilter = `e.basis_scope <> 'accrual_only' AND ${NON_CLOSING_ROOT_PREDICATE}`;
    const row = await conn('gl_journal_entries as e')
      .where('e.status', 'posted')
      .whereBetween('e.entry_date', [from, to])
      .select(
        conn.raw('COUNT(*)::int as posted_count'),
        conn.raw(`COUNT(*) FILTER (WHERE ${cashFilter})::int as cash_entry_count`),
        conn.raw(`MIN(e.entry_date) FILTER (WHERE ${cashFilter})::text as earliest_cash_date`),
        conn.raw(`MAX(e.entry_date) FILTER (WHERE ${cashFilter})::text as latest_cash_date`),
      )
      .first();
    return {
      posted_count: Number(row?.posted_count || 0),
      cash_entry_count: Number(row?.cash_entry_count || 0),
      earliest_cash_date: dateCellText(row?.earliest_cash_date) || null,
      latest_cash_date: dateCellText(row?.latest_cash_date) || null,
    };
  } catch (err) {
    if (err?.code === '42P01') return empty;
    throw err;
  }
}

async function queryNonSubledgerGlRevenueBreakdown({ conn, from, to }) {
  const res = await conn.raw(GL_REVENUE_BRIDGE_SQL, [from, to, from, to]);
  const row = (res?.rows ? res.rows[0] : res?.[0]) || {};
  return {
    prior_processor_cents: Number(row.prior_processor_cents || 0),
    manual_adjustments_cents: Number(row.manual_adjustments_cents || 0),
  };
}

function evaluateGlCoverage(coverage, { from, to, legacyRevenueCents, glRevenueCents, now = new Date() }) {
  const yearPrefix = from.slice(0, 4);
  const todayEt = etDateString(now);
  const effectiveCutoff = to < todayEt ? to : todayEt;
  const warnings = [];
  if (coverage.cash_entry_count === 0) {
    warnings.push('No cash-basis GL entries posted in this tax year (only accrual or closing entries exist).');
  }
  if (legacyRevenueCents > 0 && glRevenueCents === 0) {
    warnings.push('GL Cash-Basis Revenue is $0.00 while subledger receipts exist — run GL sync before relying on GL statements.');
  }
  if (coverage.earliest_cash_date && coverage.earliest_cash_date > `${yearPrefix}-02-01`) {
    warnings.push(`Earliest cash-basis GL entry is ${coverage.earliest_cash_date}; earlier months in ${yearPrefix} may not be synced.`);
  }
  if (coverage.latest_cash_date && effectiveCutoff > addStaffWorkDays(coverage.latest_cash_date, 35)) {
    warnings.push(`Latest cash-basis GL entry is ${coverage.latest_cash_date} (cutoff ${effectiveCutoff}); later months may not be synced.`);
  }
  return {
    ...coverage,
    status: warnings.length > 0 ? 'partial' : 'unverified_complete',
    warnings,
  };
}

function dollarsToCentsSafe(val) {
  return Math.round((Number(val) || 0) * 100);
}

async function withReadOnlySnapshot(conn, work) {
  if (!conn || typeof conn.transaction !== 'function' || conn.isTransaction) {
    return work(conn);
  }
  return conn.transaction(async (trx) => {
    await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return work(trx);
  });
}

async function readGlSnapshot(readConn, from, to) {
  const rawCoverage = await queryGlCoverageInWindow(readConn, from, to);
  if (rawCoverage.posted_count === 0) return null;

  const pnlCash = await statements.getProfitAndLoss({ from, to, basis: 'cash', conn: readConn });
  const balanceSheet = await statements.getBalanceSheet({ asOf: to, conn: readConn });
  const trialBalance = await statements.getTrialBalance({ asOf: to, conn: readConn });
  const salesTax = await statements.getSalesTaxLiabilitySummary({ from, to, conn: readConn });
  const bridgeSources = await queryNonSubledgerGlRevenueBreakdown({ conn: readConn, from, to });
  return { rawCoverage, pnlCash, balanceSheet, trialBalance, salesTax, bridgeSources };
}

function assembleGlBundle(snapshot, { from, to, legacyPnlData = null, now = new Date() }) {
  const { rawCoverage, pnlCash, balanceSheet, trialBalance, salesTax, bridgeSources } = snapshot;
  const legacy = legacyPnlData || {};
  const cashTotals = pnlCash.totals || {};
  const legacyRevenueCents = dollarsToCentsSafe(legacy.revenue && legacy.revenue.total);
  const glRevenueCents = Math.trunc(Number(cashTotals.revenue_cents) || 0);
  const totalDeltaCents = glRevenueCents - legacyRevenueCents;
  const explainedCents = bridgeSources.prior_processor_cents + bridgeSources.manual_adjustments_cents;
  const legacyTaxDeductionsCents = dollarsToCentsSafe(legacy.deductions && legacy.deductions.total);
  const legacyDepreciationComplete = legacy.deductions?.depreciationComplete !== false;
  const legacyDepreciationNote = legacy.depreciationDisclosure?.note || null;
  const glDepreciationCents = Math.trunc(Number(cashTotals.depreciation_cents) || 0);

  return {
    from,
    to,
    coverage: evaluateGlCoverage(rawCoverage, { from, to, legacyRevenueCents, glRevenueCents, now }),
    pnlCash,
    balanceSheet,
    trialBalance,
    salesTax,
    revenueBridge: {
      legacy_revenue_cents: legacyRevenueCents,
      gl_cash_revenue_cents: glRevenueCents,
      total_delta_cents: totalDeltaCents,
      prior_processor_cents: bridgeSources.prior_processor_cents,
      manual_adjustments_cents: bridgeSources.manual_adjustments_cents,
      unexplained_variance_cents: totalDeltaCents - explainedCents,
      legacy_tax_deductions_cents: legacyTaxDeductionsCents,
      legacy_depreciation_complete: legacyDepreciationComplete,
      legacy_depreciation_note: legacyDepreciationNote,
      gl_depreciation_cents: glDepreciationCents,
    },
  };
}

async function loadTaxPackageGlBundle({ conn, from, to, legacyPnlData = null, now = new Date() } = {}) {
  if (!accountingGlLive()) return null;
  const snapshot = await withReadOnlySnapshot(conn, (readConn) => readGlSnapshot(readConn, from, to));
  if (!snapshot) return null;
  return assembleGlBundle(snapshot, { from, to, legacyPnlData, now });
}

async function runPnlInsideSnapshot(readConn, from, to, buildPnlReport) {
  if (!readConn?.isTransaction || typeof readConn.raw !== 'function') {
    return buildPnlReport(readConn, from, to);
  }
  await readConn.raw('SAVEPOINT tax_pkg_pnl');
  try {
    const pnlData = await buildPnlReport(readConn, from, to);
    await readConn.raw('ROLLBACK TO SAVEPOINT tax_pkg_pnl');
    return pnlData;
  } catch (err) {
    await readConn.raw('ROLLBACK TO SAVEPOINT tax_pkg_pnl').catch(() => {});
    if (err?.code === '25P02' || err?.code === '42P01') return null;
    throw err;
  }
}

async function loadTaxPackagePnlAndGl({ conn, from, to, buildPnlReport, now = new Date() } = {}) {
  if (!accountingGlLive()) {
    return { pnlData: await buildPnlReport(conn, from, to), glBundle: null };
  }
  const result = await withReadOnlySnapshot(conn, async (readConn) => {
    const snapshot = await readGlSnapshot(readConn, from, to);
    if (!snapshot) return { snapshot: null, pnlData: null };
    const pnlData = await runPnlInsideSnapshot(readConn, from, to, buildPnlReport);
    return { snapshot, pnlData };
  });
  const pnlData = result.pnlData || await buildPnlReport(conn, from, to);
  const glBundle = result.snapshot ? assembleGlBundle(result.snapshot, { from, to, legacyPnlData: pnlData, now }) : null;
  return { pnlData, glBundle };
}

function appendGlTaxPackageFiles(archive, glBundle) {
  archive.append(glPnlToCsv(glBundle.pnlCash), { name: 'gl/pnl-cash.csv' });
  archive.append(glBalanceSheetToCsv(glBundle.balanceSheet), { name: 'gl/balance-sheet.csv' });
  archive.append(glTrialBalanceToCsv(glBundle.trialBalance), { name: 'gl/trial-balance.csv' });
  archive.append(glSalesTaxToCsv(glBundle.salesTax), { name: 'gl/sales-tax.csv' });
}

function buildGlUnifiedReadme(year, baseReadme, glBundle) {
  const { to, pnlCash, revenueBridge: bridge, coverage: cov, trialBalance } = glBundle;
  const totals = pnlCash.totals;
  const tbStatus = trialBalance.balanced ? 'Balanced' : 'OUT OF BALANCE';
  const labeledBase = baseReadme.replace(
    `Summary for ${year}:`,
    `Subledger Tax Worksheet Summary for ${year} (pnl.csv — foots to transactions/refunds/expenses/depreciation):`,
  );
  const covLabel = cov.status === 'partial'
    ? 'PARTIAL COVERAGE — review warnings below'
    : 'Observed cash-basis GL window (verify completeness against bank statements)';
  const incompleteDepr = bridge.legacy_depreciation_complete === false;
  const deprSuffix = incompleteDepr ? ' [INCOMPLETE — SEE NOTE]' : '';
  const windowRange = `${cov.earliest_cash_date || 'n/a'} to ${cov.latest_cash_date || 'n/a'}`;

  const sectionLines = [
    ``,
    `General Ledger Statements (gl/ folder — double-entry books):`,
    `  Coverage: ${covLabel} (${cov.cash_entry_count} cash-basis / ${cov.posted_count} posted entries, ${windowRange})`,
    `  - gl/pnl-cash.csv         — General Ledger Cash-Basis Book P&L (includes prior-processor historical summaries)`,
    `  - gl/balance-sheet.csv    — General Ledger Accrual-Basis Balance Sheet as of ${to}`,
    `  - gl/trial-balance.csv    — General Ledger Accrual-Basis Trial Balance as of ${to} (${tbStatus})`,
    `  - gl/sales-tax.csv        — Florida DR-15 Sales Tax Payable (Accrual-Basis GL Account 2100)`,
    ...(cov.warnings.length > 0 ? [`  COVERAGE WARNINGS:`, ...cov.warnings.map((w) => `    * ${w}`)] : []),
    ``,
    `General Ledger Cash-Basis Book Summary (${year}, gl/pnl-cash.csv):`,
    `  GL Book Revenue:        ${formatUsd(totals.revenue_cents)}`,
    `  GL Book COGS:           ${formatUsd(totals.cogs_cents)}`,
    `  GL Book Gross Profit:   ${formatUsd(totals.gross_profit_cents)}`,
    `  GL Book Operating Exp:  ${formatUsd(totals.operating_expenses_cents)}`,
    `  GL Book Net Income:     ${formatUsd(totals.net_income_cents)}`,
    ``,
    `Reconciliation Bridge (Subledger Worksheet pnl.csv -> GL Cash-Basis Book gl/pnl-cash.csv):`,
    `  Subledger Worksheet Revenue (pnl.csv):        ${formatUsd(bridge.legacy_revenue_cents)}`,
    `  + Prior-Processor Historical GL Summaries:    ${formatUsd(bridge.prior_processor_cents)}`,
    `  + Manual / Adjusting GL Revenue Entries:      ${formatUsd(bridge.manual_adjustments_cents)}`,
    `  + Timing / Other Revenue Variance:            ${formatUsd(bridge.unexplained_variance_cents)}`,
    `  = GL Cash-Basis Book Revenue (gl/pnl-cash):   ${formatUsd(bridge.gl_cash_revenue_cents)}`,
    `  Deductions / Depreciation Comparison (do not double-deduct):`,
    `    Subledger pnl.csv tax deductions (depreciation schedule): ${formatUsd(bridge.legacy_tax_deductions_cents)}${deprSuffix}`,
    ...(incompleteDepr && bridge.legacy_depreciation_note ? [`    DEPRECIATION NOTE: ${bridge.legacy_depreciation_note}`] : []),
    `    GL Cash-Basis book depreciation posted in gl/pnl-cash:    ${formatUsd(bridge.gl_depreciation_cents)}`,
  ];
  const section = sectionLines.join('\n');
  const footer = '\n\nPrepared for filing purposes.';
  const idx = labeledBase.lastIndexOf(footer);
  return idx === -1 ? `${labeledBase}\n${section}` : `${labeledBase.slice(0, idx)}\n${section}${labeledBase.slice(idx)}`;
}

function appendTaxPackageStatements(archive, { year, pnlData, glBundle, csv, w2Labor, payRunWages }) {
  archive.append(csv.pnlToCSV(pnlData), { name: 'pnl.csv' });
  const baseReadme = csv.generateReadme(year, pnlData, { w2Labor, payRunWages });
  if (glBundle) {
    appendGlTaxPackageFiles(archive, glBundle);
    archive.append(buildGlUnifiedReadme(year, baseReadme, glBundle), { name: 'README.txt' });
  } else {
    archive.append(baseReadme, { name: 'README.txt' });
  }
}

module.exports = {
  GL_REVENUE_BRIDGE_SQL,
  loadTaxPackageGlBundle,
  loadTaxPackagePnlAndGl,
  appendGlTaxPackageFiles,
  appendTaxPackageStatements,
  buildGlUnifiedReadme,
};
