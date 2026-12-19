'use strict';

/**
 * Tax Package General Ledger bundle tests (PR 2B):
 *  1. GATE_ACCOUNTING_GL off -> returns null without touching GL tables.
 *  2. GATE_ACCOUNTING_GL true with 0 posted GL entries -> returns null (legacy ZIP unchanged).
 *  3. GATE_ACCOUNTING_GL true with posted GL entries:
 *     - Preserves `pnl.csv` as Subledger Tax Worksheet P&L.
 *     - Adds `gl/pnl-cash.csv` (Cash Basis), `gl/balance-sheet.csv` (Accrual Basis),
 *       `gl/trial-balance.csv` (Accrual Basis), and `gl/sales-tax.csv` (Accrual Basis 2100).
 *     - Excludes closing entries AND reversals of closing entries (`re.root_entry_type <> 'closing'`)
 *       through `WITH RECURSIVE entry_roots` so same-year and cross-year reversals classify cleanly.
 *     - Reports observed cash-basis window honestly and warns when either start or end is missing.
 *     - Reports worksheet tax deductions and GL book depreciation separately.
 */

const actualStatements = jest.requireActual('../services/accounting/statements');
const mockStatements = {
  nonClosingRootSql: actualStatements.nonClosingRootSql,
  getProfitAndLoss: jest.fn(),
  getBalanceSheet: jest.fn(),
  getTrialBalance: jest.fn(),
  getSalesTaxLiabilitySummary: jest.fn(),
};
jest.mock('../services/accounting/statements', () => mockStatements);

const csv = require('../services/csv-generators');
const {
  GL_REVENUE_BRIDGE_SQL,
  loadTaxPackageGlBundle,
  appendTaxPackageStatements,
} = require('../services/accounting/tax-package-gl');

const OLD_GATE = process.env.GATE_ACCOUNTING_GL;

function makeMockConn({
  postedCount = 100,
  cashEntryCount = 95,
  earliestCashDate = '2026-01-15',
  latestCashDate = '2026-12-19',
  priorProcessorCents = 3500000,
  manualCents = 100000,
} = {}) {
  const makeChain = (table) => {
    const c = {
      join: () => c,
      where: (a) => { if (typeof a === 'function') a.call(c, c); return c; },
      whereBetween: () => c,
      select: () => c,
      first: async () => {
        if (table === 'gl_journal_entries' || table === 'gl_journal_entries as e') {
          return {
            posted_count: postedCount,
            cash_entry_count: cashEntryCount,
            earliest_cash_date: earliestCashDate,
            latest_cash_date: latestCashDate,
          };
        }
        return null;
      },
    };
    return c;
  };
  const conn = jest.fn((table) => makeChain(table));
  conn.raw = jest.fn((sql) => {
    if (String(sql).includes('WITH RECURSIVE entry_roots')) {
      return Promise.resolve({
        rows: [{ prior_processor_cents: String(priorProcessorCents), manual_adjustments_cents: String(manualCents) }],
      });
    }
    return sql;
  });
  conn.schema = { hasTable: async () => true };
  return conn;
}

function stubGlStatements({ glRevenueCents = 13650000, depreciationCents = 0 } = {}) {
  mockStatements.getProfitAndLoss.mockResolvedValue({
    basis: 'cash',
    from: '2026-01-01',
    to: '2026-12-31',
    sections: { revenue: [{ code: '4000', name: 'Service Revenue', schedule_c_line: '1', deductible_pct: 100, amount_cents: glRevenueCents }], cogs: [], expenses: [] },
    totals: {
      revenue_cents: glRevenueCents,
      cogs_cents: 0,
      gross_profit_cents: glRevenueCents,
      gross_margin_pct: 100,
      operating_expenses_cents: 0,
      depreciation_cents: depreciationCents,
      ebitda_cents: glRevenueCents,
      net_income_cents: glRevenueCents,
      net_margin_pct: 100,
    },
  });
  mockStatements.getBalanceSheet.mockResolvedValue({
    as_of: '2026-12-31',
    sections: { current_assets: [], fixed_assets: [], other_assets: [], current_liabilities: [], long_term_liabilities: [], equity: [] },
    totals: { balanced: true, current_assets_cents: 0, fixed_assets_net_cents: 0, total_assets_cents: 0, current_liabilities_cents: 0, total_liabilities_cents: 0, net_income_cents: 0, total_equity_cents: 0, liabilities_and_equity_cents: 0 },
  });
  mockStatements.getTrialBalance.mockResolvedValue({
    as_of: '2026-12-31',
    balanced: true,
    rows: [],
    total_debit_cents: 10000,
    total_credit_cents: 10000,
  });
  mockStatements.getSalesTaxLiabilitySummary.mockResolvedValue({
    from: '2026-01-01',
    to: '2026-12-31',
    opening_payable_cents: 0,
    tax_accrued_cents: 4994,
    tax_reversed_on_refunds_cents: 0,
    net_tax_due_for_period_cents: 4994,
    tax_remitted_cents: 0,
    ending_payable_cents: 4994,
  });
}

describe('tax-package-gl bundle & reconciliation bridge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_ACCOUNTING_GL;
  });
  afterAll(() => {
    if (OLD_GATE === undefined) delete process.env.GATE_ACCOUNTING_GL;
    else process.env.GATE_ACCOUNTING_GL = OLD_GATE;
  });

  test('returns null without querying GL when GATE_ACCOUNTING_GL is off', async () => {
    const conn = makeMockConn();
    const out = await loadTaxPackageGlBundle({ conn, from: '2026-01-01', to: '2026-12-31' });
    expect(out).toBeNull();
    expect(conn).not.toHaveBeenCalled();
  });

  test('returns null when GATE_ACCOUNTING_GL is true but year has zero posted GL entries', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    const conn = makeMockConn({ postedCount: 0, cashEntryCount: 0, earliestCashDate: null, latestCashDate: null });
    const out = await loadTaxPackageGlBundle({ conn, from: '2025-01-01', to: '2025-12-31' });
    expect(out).toBeNull();
    expect(mockStatements.getProfitAndLoss).not.toHaveBeenCalled();
  });

  test('keeps pnl.csv tax worksheet intact, adds gl/ statements with true basis labels, excludes closing reversals, and reports depreciation separately', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    stubGlStatements({ glRevenueCents: 13650000, depreciationCents: 120000 });

    const conn = makeMockConn({ priorProcessorCents: 3500000, manualCents: 100000 });
    const legacyPnlData = {
      period: { startDate: '2026-01-01', endDate: '2026-12-31' },
      revenue: { total: 100000.00 },
      cogs: { total: 0 },
      grossProfit: 100000.00,
      operatingExpenses: { total: 0, byCategory: [] },
      deductions: { total: 4250.50 },
      netIncome: 95749.50,
    };

    const glBundle = await loadTaxPackageGlBundle({
      conn,
      from: '2026-01-01',
      to: '2026-12-31',
      legacyPnlData,
      now: new Date('2026-12-19T15:00:00Z'),
    });
    expect(GL_REVENUE_BRIDGE_SQL).toMatch(/WITH RECURSIVE entry_roots/i);
    expect(GL_REVENUE_BRIDGE_SQL).toMatch(/WITH RECURSIVE closing_chain/i);
    expect(GL_REVENUE_BRIDGE_SQL).not.toMatch(/square/i);
    expect(glBundle.coverage.status).toBe('unverified_complete');
    expect(glBundle.revenueBridge).toEqual({
      legacy_revenue_cents: 10000000,
      gl_cash_revenue_cents: 13650000,
      total_delta_cents: 3650000,
      prior_processor_cents: 3500000,
      manual_adjustments_cents: 100000,
      unexplained_variance_cents: 50000,
      legacy_tax_deductions_cents: 425050,
      legacy_depreciation_complete: true,
      legacy_depreciation_note: null,
      gl_depreciation_cents: 120000,
    });

    const files = new Map();
    const archive = { append: (content, { name }) => files.set(name, content) };
    appendTaxPackageStatements(archive, { year: '2026', pnlData: legacyPnlData, glBundle, csv, w2Labor: false, payRunWages: false });

    expect([...files.keys()].sort()).toEqual([
      'README.txt',
      'gl/balance-sheet.csv',
      'gl/pnl-cash.csv',
      'gl/sales-tax.csv',
      'gl/trial-balance.csv',
      'pnl.csv',
    ]);
    const readme = files.get('README.txt');
    expect(readme).toContain('General Ledger Cash-Basis Book P&L');
    expect(readme).toContain('General Ledger Accrual-Basis Balance Sheet');
    expect(readme).toContain('General Ledger Accrual-Basis Trial Balance');
    expect(readme).toContain('Accrual-Basis GL Account 2100');
    expect(readme).toContain('Subledger pnl.csv tax deductions (depreciation schedule): $4250.50');
    expect(readme).toContain('GL Cash-Basis book depreciation posted in gl/pnl-cash:    $1200.00');
    expect(readme).not.toMatch(/square/i);
  });

  test('flags partial GL coverage loudly when only January or only late-year cash entries exist', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    stubGlStatements({ glRevenueCents: 100000 });
    const janOnlyConn = makeMockConn({
      postedCount: 5,
      cashEntryCount: 5,
      earliestCashDate: '2026-01-10',
      latestCashDate: '2026-01-20',
      priorProcessorCents: 0,
      manualCents: 0,
    });
    const janOnly = await loadTaxPackageGlBundle({
      conn: janOnlyConn,
      from: '2026-01-01',
      to: '2026-12-31',
      legacyPnlData: { revenue: { total: 50000 }, deductions: { total: 0 } },
      now: new Date('2026-12-19T15:00:00Z'),
    });
    expect(janOnly.coverage.status).toBe('partial');
    expect(janOnly.coverage.warnings.join(' ')).toMatch(/Latest cash-basis GL entry is 2026-01-20/);
  });

  test('carries incomplete depreciation disclosure into README and runs GL reads in a repeatable-read read-only transaction', async () => {
    process.env.GATE_ACCOUNTING_GL = 'true';
    stubGlStatements({ glRevenueCents: 100000, depreciationCents: 0 });
    const trx = makeMockConn({ priorProcessorCents: 0, manualCents: 0 });
    trx.isTransaction = true;
    const rawCalls = [];
    const origRaw = trx.raw;
    trx.raw = jest.fn((sql) => {
      rawCalls.push(String(sql));
      return origRaw(sql);
    });
    const outerConn = makeMockConn();
    outerConn.transaction = jest.fn(async (cb) => cb(trx));

    const legacyPnlData = {
      period: { startDate: '2026-01-01', endDate: '2026-12-31' },
      revenue: { total: 1000.00 },
      cogs: { total: 0 },
      grossProfit: 1000.00,
      operatingExpenses: { total: 0, byCategory: [] },
      deductions: { total: 0, depreciationComplete: false },
      depreciationDisclosure: {
        reason: 'uncomputed_macrs',
        assets: ['Service Van'],
        note: '1 MACRS asset(s) could not be auto-computed for this period.',
      },
      netIncome: 1000.00,
    };

    const glBundle = await loadTaxPackageGlBundle({
      conn: outerConn,
      from: '2026-01-01',
      to: '2026-12-31',
      legacyPnlData,
      now: new Date('2026-12-19T15:00:00Z'),
    });

    expect(outerConn.transaction).toHaveBeenCalledTimes(1);
    expect(rawCalls[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    expect(mockStatements.getProfitAndLoss).toHaveBeenCalledWith(expect.objectContaining({ conn: trx }));
    expect(mockStatements.getBalanceSheet).toHaveBeenCalledWith(expect.objectContaining({ conn: trx }));
    expect(mockStatements.getTrialBalance).toHaveBeenCalledWith(expect.objectContaining({ conn: trx }));
    expect(mockStatements.getSalesTaxLiabilitySummary).toHaveBeenCalledWith(expect.objectContaining({ conn: trx }));
    expect(glBundle.revenueBridge.legacy_depreciation_complete).toBe(false);
    expect(glBundle.revenueBridge.legacy_depreciation_note).toMatch(/1 MACRS asset/);

    const files = new Map();
    const archive = { append: (content, { name }) => files.set(name, content) };
    appendTaxPackageStatements(archive, { year: '2026', pnlData: legacyPnlData, glBundle, csv, w2Labor: false, payRunWages: false });
    const readme = files.get('README.txt');
    expect(readme).toContain('[INCOMPLETE — SEE NOTE]');
    expect(readme).toContain('DEPRECIATION NOTE: 1 MACRS asset(s) could not be auto-computed for this period.');
  });
});
