'use strict';

/**
 * CSV serializers for General Ledger financial statements and GL detail export.
 *
 * Reuses `csvRow` from `../csv-generators` so every text cell is protected against
 * Excel formula injection (= + - @ \t \r) and RFC-4180 quoting.
 * 1099 exports NEVER output full TINs (masked as `***-**-XXXX` from `tin_last4` only).
 */

const db = require('../../models/db');
const { csvRow } = require('../csv-generators');
const { dateCellText } = require('./coa-seed');
const { AccountingError, assertValidDate } = require('./ledger');
const statements = require('./statements');

function centsToDollars(cents) {
  const n = Math.trunc(Number(cents) || 0);
  return (n / 100).toFixed(2);
}

const VALID_CSV_NUMERIC_RE = /^-?\d+(?:\.\d+)?%?$/;

function moneyCell(cents) {
  return { __csvNumeric: centsToDollars(cents) };
}

function pctCell(val) {
  const n = Number(val);
  return Number.isFinite(n) ? { __csvNumeric: `${n}%` } : '';
}

function glCsvRow(vals) {
  return vals.map((v) => {
    if (v && typeof v === 'object' && typeof v.__csvNumeric === 'string' && VALID_CSV_NUMERIC_RE.test(v.__csvNumeric)) {
      return v.__csvNumeric;
    }
    return csvRow([v]);
  }).join(',');
}

function maskTinLast4(last4) {
  const clean = String(last4 || '').replace(/\D/g, '').slice(-4);
  return clean.length === 4 ? `***-**-${clean}` : '';
}

function glPnlToCsv(report) {
  const { sections = {}, totals = {} } = report;
  const basisLabel = report.basis === 'cash' ? 'Cash Basis' : 'Accrual Basis';
  const lines = [
    glCsvRow(['Waves Pest Control — Profit & Loss (General Ledger)', basisLabel, `${report.from} to ${report.to}`]),
    glCsvRow([]),
    glCsvRow(['Section', 'Account Code', 'Account Name', 'Schedule C Line', 'Deductible %', 'Amount']),
  ];

  const pushRows = (section, rows) => {
    for (const r of rows || []) {
      lines.push(glCsvRow([
        section,
        str(r.code),
        str(r.name),
        str(r.schedule_c_line),
        r.deductible_pct != null ? pctCell(r.deductible_pct) : '',
        moneyCell(r.amount_cents),
      ]));
    }
  };

  pushRows('Revenue', sections.revenue);
  lines.push(glCsvRow(['Total Revenue', '', '', '', '', moneyCell(totals.revenue_cents)]));

  pushRows('Cost of Goods Sold', sections.cogs);
  lines.push(glCsvRow(['Total COGS', '', '', '', '', moneyCell(totals.cogs_cents)]));
  lines.push(glCsvRow(['Gross Profit', '', '', '', pctCell(totals.gross_margin_pct ?? 0), moneyCell(totals.gross_profit_cents)]));

  pushRows('Operating Expenses', sections.expenses);
  lines.push(glCsvRow(['Total Operating Expenses', '', '', '', '', moneyCell(totals.operating_expenses_cents)]));
  lines.push(glCsvRow(['EBITDA', '', '', '', '', moneyCell(totals.ebitda_cents)]));
  lines.push(glCsvRow(['Net Income', '', '', '', pctCell(totals.net_margin_pct ?? 0), moneyCell(totals.net_income_cents)]));

  return lines.join('\n');
}

function str(v) {
  return v == null ? '' : v;
}

function appendAccountRows(lines, section, rows) {
  for (const r of rows || []) {
    lines.push(glCsvRow([section, str(r.code), str(r.name), moneyCell(r.amount_cents)]));
  }
}

function glBalanceSheetToCsv(report) {
  const { sections = {}, totals = {} } = report;
  const lines = [
    glCsvRow(['Waves Pest Control — Balance Sheet (General Ledger)', `As of ${report.as_of}`, totals.balanced ? 'Balanced' : 'Out of Balance']),
    glCsvRow([]),
    glCsvRow(['Section', 'Account Code', 'Account Name', 'Balance']),
  ];

  appendAccountRows(lines, 'Current Assets', sections.current_assets);
  lines.push(glCsvRow(['Total Current Assets', '', '', moneyCell(totals.current_assets_cents)]));

  appendAccountRows(lines, 'Fixed Assets', sections.fixed_assets);
  lines.push(glCsvRow(['Total Fixed Assets (Net)', '', '', moneyCell(totals.fixed_assets_net_cents)]));

  if (sections.other_assets && sections.other_assets.length > 0) {
    appendAccountRows(lines, 'Other Assets', sections.other_assets);
  }
  lines.push(glCsvRow(['TOTAL ASSETS', '', '', moneyCell(totals.total_assets_cents)]));

  appendAccountRows(lines, 'Current Liabilities', sections.current_liabilities);
  lines.push(glCsvRow(['Total Current Liabilities', '', '', moneyCell(totals.current_liabilities_cents)]));

  appendAccountRows(lines, 'Long-Term Liabilities', sections.long_term_liabilities);
  lines.push(glCsvRow(['Total Liabilities', '', '', moneyCell(totals.total_liabilities_cents)]));

  appendAccountRows(lines, 'Equity', sections.equity);
  lines.push(glCsvRow(['Equity', '', 'Current Period Net Income', moneyCell(totals.net_income_cents)]));
  lines.push(glCsvRow(['Total Equity', '', '', moneyCell(totals.total_equity_cents)]));
  lines.push(glCsvRow(['TOTAL LIABILITIES & EQUITY', '', '', moneyCell(totals.liabilities_and_equity_cents)]));

  return lines.join('\n');
}

function glTrialBalanceToCsv(report) {
  const lines = [
    glCsvRow(['Waves Pest Control — Trial Balance (General Ledger)', `As of ${report.as_of}`, report.balanced ? 'Balanced' : 'Out of Balance']),
    glCsvRow([]),
    glCsvRow(['Account Code', 'Account Name', 'Type', 'Debit', 'Credit']),
  ];
  for (const r of report.rows || []) {
    lines.push(glCsvRow([
      str(r.code),
      str(r.name),
      str(r.account_type),
      r.debit_balance_cents ? moneyCell(r.debit_balance_cents) : '',
      r.credit_balance_cents ? moneyCell(r.credit_balance_cents) : '',
    ]));
  }
  lines.push(glCsvRow([
    'TOTALS',
    '',
    '',
    moneyCell(report.total_debit_cents),
    moneyCell(report.total_credit_cents),
  ]));
  return lines.join('\n');
}

function glCashFlowToCsv(report) {
  const { operating = {}, investing = {}, financing = {}, summary = {} } = report;
  const lines = [
    glCsvRow(['Waves Pest Control — Statement of Cash Flows', `${report.from} to ${report.to}`, summary.reconciles_to_cash ? 'Reconciles to Cash' : 'Variance']),
    glCsvRow([]),
    glCsvRow(['Activity', 'Code', 'Line Item', 'Amount']),
    glCsvRow(['Operating', '', 'Net Income', moneyCell(operating.net_income_cents)]),
    glCsvRow(['Operating', '', 'Non-Cash Depreciation Add-Back', moneyCell(operating.depreciation_addback_cents)]),
  ];
  if (operating.disposal_gain_loss_adjustment_cents) {
    lines.push(glCsvRow(['Operating', '', 'Loss / (Gain) on Fixed Asset Disposals', moneyCell(operating.disposal_gain_loss_adjustment_cents)]));
  }
  if (operating.owner_contributed_expense_adjustment_cents) {
    lines.push(glCsvRow(['Operating', '', 'Non-Cash Owner-Paid Expenses', moneyCell(operating.owner_contributed_expense_adjustment_cents)]));
  }
  appendAccountRows(lines, 'Operating', operating.working_capital);
  lines.push(glCsvRow(['Operating', '', 'Net Cash Provided by Operating Activities', moneyCell(operating.total_cents)]));

  appendAccountRows(lines, 'Investing', investing.items);
  lines.push(glCsvRow(['Investing', '', 'Net Cash Used in Investing Activities', moneyCell(investing.total_cents)]));

  appendAccountRows(lines, 'Financing', financing.items);
  lines.push(glCsvRow(['Financing', '', 'Net Cash from Financing Activities', moneyCell(financing.total_cents)]));

  lines.push(glCsvRow(['Summary', '', 'Net Change in Cash', moneyCell(summary.net_cash_change_cents)]));
  lines.push(glCsvRow(['Summary', '', 'Beginning Cash & Clearing', moneyCell(summary.beginning_cash_cents)]));
  lines.push(glCsvRow(['Summary', '', 'Ending Cash & Clearing', moneyCell(summary.ending_cash_cents)]));
  return lines.join('\n');
}

function glSalesTaxToCsv(report) {
  const lines = [
    glCsvRow(['Waves Pest Control — Florida DR-15 Sales Tax Summary', `${report.from} to ${report.to}`]),
    glCsvRow([]),
    glCsvRow(['Line Item', 'Amount']),
    glCsvRow(['Opening FL Sales Tax Payable (2100)', moneyCell(report.opening_payable_cents)]),
    glCsvRow(['Sales Tax Accrued on Taxable Invoices', moneyCell(report.tax_accrued_cents)]),
    glCsvRow(['Less: Sales Tax Reversed on Refunds', moneyCell(-(report.tax_reversed_on_refunds_cents || 0))]),
    glCsvRow(['Net Period DR-15 Tax Due', moneyCell(report.net_tax_due_for_period_cents)]),
    glCsvRow(['Less: FL DOR Remittances Paid', moneyCell(-(report.tax_remitted_cents || 0))]),
    glCsvRow(['Ending Sales Tax Payable (2100)', moneyCell(report.ending_payable_cents)]),
  ];
  return lines.join('\n');
}

function gl1099ToCsv(report) {
  const unlinked = Array.isArray(report.unlinked_contractor_entries) ? report.unlinked_contractor_entries : [];
  const readiness = report.ready_for_filing === false || unlinked.length > 0
    ? 'INCOMPLETE — Resolve Exceptions Before Filing'
    : 'Ready for Filing';
  const lines = [
    glCsvRow(['Waves Pest Control — 1099-NEC Vendor Summary', `Tax Year ${str(report.year)}`, `Threshold $${centsToDollars(report.threshold_cents)}`, readiness]),
    glCsvRow([]),
    glCsvRow(['Vendor', 'Legal Name', 'Entity Type', 'Masked TIN', 'W-9 On File', 'Payments', 'Reportable Amount', 'Excluded (1099-K Card/Platform)', 'Filing Required']),
  ];
  for (const v of report.vendors || []) {
    lines.push(glCsvRow([
      str(v.display_name),
      str(v.legal_name),
      str(v.entity_type),
      maskTinLast4(v.tin_last4),
      v.w9_on_file ? 'Yes' : 'No',
      v.payment_count ?? 0,
      moneyCell(v.total_paid_cents),
      moneyCell(v.excluded_1099k_cents),
      v.filing_required ? 'Yes' : 'No',
    ]));
  }
  if (unlinked.length > 0) {
    const unlinkedTotalCents = report.unlinked_contractor_cents
      ?? unlinked.reduce((s, u) => s + (Number(u.amount_cents) || 0), 0);
    lines.push(glCsvRow([]));
    lines.push(glCsvRow(['WARNING: Unlinked Contractor Payments (Missing Vendor)', `${unlinked.length} entry(s)`, 'Total Unlinked', moneyCell(unlinkedTotalCents)]));
    lines.push(glCsvRow(['Entry #', 'Date', 'Memo', 'Reportable Amount']));
    for (const u of unlinked) {
      lines.push(glCsvRow([str(u.entry_number), str(u.entry_date), str(u.memo), moneyCell(u.amount_cents)]));
    }
  }
  return lines.join('\n');
}

function glDetailLinesToCsv(rows, { from = '', to = '' } = {}) {
  const lines = [
    glCsvRow(['Waves Pest Control — General Ledger Detail', `${from || 'Start'} to ${to || 'End'}`]),
    glCsvRow([]),
    glCsvRow(['Entry #', 'Date', 'Entry Type', 'Source Type', 'Reference', 'Account Code', 'Account Name', 'Debit', 'Credit', 'Memo', 'Line Memo']),
  ];
  for (const r of rows || []) {
    lines.push(glCsvRow([
      str(r.entry_number),
      str(r.entry_date),
      str(r.entry_type),
      str(r.source_type),
      str(r.reference),
      str(r.account_code),
      str(r.account_name),
      r.debit_cents ? moneyCell(r.debit_cents) : '',
      r.credit_cents ? moneyCell(r.credit_cents) : '',
      str(r.entry_memo),
      str(r.line_memo),
    ]));
  }
  return lines.join('\n');
}

const MAX_GL_DETAIL_ROWS = 25000;

async function queryGlDetailLines({ from = null, to = null, conn = db } = {}) {
  const fromDate = from ? assertValidDate(from, 'from') : null;
  const toDate = to ? assertValidDate(to, 'to') : null;
  if (fromDate && toDate && fromDate > toDate) {
    throw new AccountingError(400, 'from date must be on or before to date.');
  }
  let q = conn('gl_journal_lines as l')
    .join('gl_journal_entries as e', 'e.id', 'l.entry_id')
    .join('gl_accounts as a', 'a.id', 'l.account_id')
    .where('e.status', 'posted');
  if (fromDate) q = q.where('e.entry_date', '>=', fromDate);
  if (toDate) q = q.where('e.entry_date', '<=', toDate);
  const rows = await q
    .orderBy('e.entry_date', 'asc')
    .orderBy('e.entry_number', 'asc')
    .orderBy('l.line_order', 'asc')
    .limit(MAX_GL_DETAIL_ROWS + 1)
    .select(
      'e.entry_number',
      conn.raw('e.entry_date::text as entry_date'),
      'e.entry_type',
      'e.source_type',
      'e.reference',
      'e.memo as entry_memo',
      'a.code as account_code',
      'a.name as account_name',
      'l.debit_cents',
      'l.credit_cents',
      'l.memo as line_memo',
    );
  if (rows.length > MAX_GL_DETAIL_ROWS) {
    throw new AccountingError(
      400,
      `GL detail export exceeds ${MAX_GL_DETAIL_ROWS.toLocaleString('en-US')} lines; narrow the date range.`,
    );
  }
  return rows.map((r) => ({
    ...r,
    entry_date: dateCellText(r.entry_date),
    debit_cents: Number(r.debit_cents),
    credit_cents: Number(r.credit_cents),
  }));
}

function safeSlug(val) {
  return String(val || '').replace(/[^0-9A-Za-z_-]/g, '');
}

const REPORT_EXPORT_BUILDERS = {
  pnl: async (query, conn) => {
    const basis = query.basis === 'cash' ? 'cash' : 'accrual';
    const data = await statements.getProfitAndLoss({ from: query.from || null, to: query.to || null, basis, conn });
    return {
      filename: `waves-gl-pnl-${basis}-${safeSlug(data.from)}-to-${safeSlug(data.to)}.csv`,
      csv: glPnlToCsv(data),
    };
  },
  'balance-sheet': async (query, conn) => {
    const data = await statements.getBalanceSheet({ asOf: query.asOf || null, conn });
    return {
      filename: `waves-gl-balance-sheet-${safeSlug(data.as_of)}.csv`,
      csv: glBalanceSheetToCsv(data),
    };
  },
  'trial-balance': async (query, conn) => {
    const data = await statements.getTrialBalance({ asOf: query.asOf || null, conn });
    return {
      filename: `waves-gl-trial-balance-${safeSlug(data.as_of)}.csv`,
      csv: glTrialBalanceToCsv(data),
    };
  },
  'cash-flow': async (query, conn) => {
    const data = await statements.getCashFlowStatement({ from: query.from || null, to: query.to || null, conn });
    return {
      filename: `waves-gl-cash-flow-${safeSlug(data.from)}-to-${safeSlug(data.to)}.csv`,
      csv: glCashFlowToCsv(data),
    };
  },
  'sales-tax': async (query, conn) => {
    const data = await statements.getSalesTaxLiabilitySummary({ from: query.from || null, to: query.to || null, conn });
    return {
      filename: `waves-gl-sales-tax-${safeSlug(data.from)}-to-${safeSlug(data.to)}.csv`,
      csv: glSalesTaxToCsv(data),
    };
  },
  1099: async (query, conn) => {
    const data = await statements.get1099VendorSummary({ year: query.year || null, conn });
    return {
      filename: `waves-gl-1099-${safeSlug(data.year)}.csv`,
      csv: gl1099ToCsv(data),
    };
  },
  'journal-entries': async (query, conn) => {
    const from = query.from || null;
    const to = query.to || null;
    const rows = await queryGlDetailLines({ from, to, conn });
    const rangeTag = from || to ? `${safeSlug(from || 'start')}-to-${safeSlug(to || 'end')}` : 'all';
    return {
      filename: `waves-gl-detail-${rangeTag}.csv`,
      csv: glDetailLinesToCsv(rows, { from: from || '', to: to || '' }),
    };
  },
};

async function exportAccountingReportCsv({ reportType, query = {}, conn = db } = {}) {
  const key = String(reportType || '').trim().toLowerCase();
  const builder = REPORT_EXPORT_BUILDERS[key];
  if (!builder) {
    throw new AccountingError(
      400,
      `Unsupported report export type "${key}". Supported: ${Object.keys(REPORT_EXPORT_BUILDERS).join(', ')}.`,
    );
  }
  return builder(query, conn);
}

module.exports = {
  centsToDollars,
  maskTinLast4,
  glPnlToCsv,
  glBalanceSheetToCsv,
  glTrialBalanceToCsv,
  glCashFlowToCsv,
  glSalesTaxToCsv,
  gl1099ToCsv,
  glDetailLinesToCsv,
  queryGlDetailLines,
  exportAccountingReportCsv,
};
