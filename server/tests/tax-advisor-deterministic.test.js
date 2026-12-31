/**
 * Regression tests for deterministic weekly Tax Advisor, canonical P&L YTD reads,
 * YTD expense_date boundaries, ET date-only filing calendar handling (incl. extended_due_date),
 * exact filing periods in prompt, AI fallback honesty, and partial/failed storage status.
 */
const mockAnthropicCreate = jest.fn();
const mockPaidRevenueForWindow = jest.fn();
const mockSalesTaxCollectedForWindow = jest.fn();
const mockRecordOwnerAlert = jest.fn();

const dbState = {
  tablesQueried: [],
  whereClauses: [],
  inserts: [],
  deadlines: [],
  expensesRow: { total: '0', deductible: '0', count: '0' },
  failTables: new Set(),
  failAlertSync: false,
};

const mockDb = jest.fn((table) => {
  dbState.tablesQueried.push(table);
  const q = {
    where(...args) { dbState.whereClauses.push({ table, op: 'where', args }); return q; },
    whereRaw(...args) { dbState.whereClauses.push({ table, op: 'whereRaw', args }); return q; },
    whereBetween(...args) { dbState.whereClauses.push({ table, op: 'whereBetween', args }); return q; },
    andWhere(...args) { dbState.whereClauses.push({ table, op: 'andWhere', args }); return q; },
    whereNotIn(...args) { dbState.whereClauses.push({ table, op: 'whereNotIn', args }); return q; },
    whereIn(...args) { dbState.whereClauses.push({ table, op: 'whereIn', args }); return q; },
    clone() { return q; },
    whereILike() { return q; },
    join() { return q; },
    leftJoin() { return q; },
    select() { return q; },
    sum() { return q; },
    count() { return q; },
    groupBy() { return q; },
    orderBy() { return q; },
    orderByRaw() { return q; },
    limit() { return q; },
    update: jest.fn(async (row) => { dbState.updates.push({ table, row }); return 1; }),
    insert(row) {
      if (dbState.failTables.has(table)) {
        return { returning: async () => { throw new Error(`${table} insert failed`); } };
      }
      if (table === 'tax_advisor_alerts' && dbState.failAlertSync) {
        return Promise.reject(new Error('alert insert failed'));
      }
      dbState.inserts.push({ table, row });
      return { returning: async () => [{ id: 'saved-report-1' }] };
    },
    first() {
      if (dbState.failTables.has(table)) return Promise.reject(new Error(`${table} failed`));
      if (table === 'stripe_sync_state') return Promise.resolve(dbState.balanceSync);
      return Promise.resolve(null);
    },
    then(resolve, reject) {
      if (dbState.failTables.has(table)) return Promise.reject(new Error(`${table} failed`)).then(resolve, reject);
      if (table === 'expenses') return Promise.resolve([dbState.expensesRow]).then(resolve, reject);
      if (table === 'tax_filing_calendar') return Promise.resolve(dbState.deadlines).then(resolve, reject);
      if (table === 'tax_advisor_alerts' && dbState.failAlertSync) {
        return Promise.reject(new Error('alert query failed')).then(resolve, reject);
      }
      if (table === 'tax_advisor_alerts') return Promise.resolve(dbState.openAlerts).then(resolve, reject);
      return Promise.resolve([]).then(resolve, reject);
    },
    catch(fn) {
      return this.then((v) => v, fn);
    },
  };
  return q;
});
mockDb.raw = jest.fn((sql) => sql);
mockDb.fn = { now: jest.fn(() => 'NOW()') };
mockDb.transaction = jest.fn(async (fn) => fn(mockDb));

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/models', () => ({ FLAGSHIP: 'claude-flagship-test' }));
jest.mock('../services/llm/anthropic-wire', () => ({
  anthropicMaxTokens: (_m, n) => n,
  anthropicEffortConfig: () => ({}),
}));
jest.mock('../services/llm-dispatch-metrics', () => ({
  ledgerCall: (_p, _m, fn) => fn(),
  ledgerCallRejected: jest.fn(),
}));
jest.mock('@anthropic-ai/sdk', () => jest.fn(() => ({
  messages: { create: (...args) => mockAnthropicCreate(...args) },
})));
jest.mock('../services/pnl-report', () => ({
  ...jest.requireActual('../services/pnl-report'),
  paidRevenueForWindow: (...args) => mockPaidRevenueForWindow(...args),
  salesTaxCollectedForWindow: (...args) => mockSalesTaxCollectedForWindow(...args),
}));
jest.mock('../services/owner-alerts', () => ({
  recordOwnerAlert: (...args) => mockRecordOwnerAlert(...args),
  whyFromFreeText: (s) => s,
}));

const originalWages = process.env.GATE_PNL_PAY_RUN_WAGES;
const mockTotals = jest.fn();
const mockExcludeCategory = jest.fn();
jest.mock('../services/pay-run-books', () => ({
  PAY_RUN_CATEGORY_NAME: 'Payroll (counted from pay runs)',
  payRunTotals: (...args) => mockTotals(...args),
  leaveOutPayRunCategory: (q) => mockExcludeCategory(q),
}));

const TaxAdvisor = require('../services/tax-advisor');
const { taxDate, formatFilingPeriods } = TaxAdvisor;

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-04-20T11:00:00Z'));
  jest.clearAllMocks();
  dbState.tablesQueried = [];
  dbState.whereClauses = [];
  dbState.inserts = [];
  dbState.openAlerts = [];
  dbState.updates = [];
  dbState.balanceSync = { last_sync_at: '2099-01-01T12:00:00Z' };
  delete process.env.GATE_PNL_PAY_RUN_WAGES;
  dbState.deadlines = [];
  dbState.expensesRow = { total: '0', deductible: '0', count: '0' };
  dbState.failTables.clear();
  dbState.failAlertSync = false;
  mockPaidRevenueForWindow.mockResolvedValue(0);
  mockSalesTaxCollectedForWindow.mockResolvedValue(0);
  process.env.ANTHROPIC_API_KEY = 'test-key-present';
});

afterEach(() => {
  if (originalWages === undefined) delete process.env.GATE_PNL_PAY_RUN_WAGES;
  else process.env.GATE_PNL_PAY_RUN_WAGES = originalWages;
  jest.useRealTimers();
  delete process.env.ANTHROPIC_API_KEY;
});

describe('TaxAdvisor deterministic Sunday run', () => {
  test('never calls paid AI, uses canonical P&L YTD, expense_date bounds, COALESCE(extended_due_date, due_date), and model_used null', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T11:00:00.000Z')); // 7:00 AM EDT
    mockPaidRevenueForWindow.mockResolvedValue(10700.5);
    mockSalesTaxCollectedForWindow.mockResolvedValue(700.5);
    dbState.expensesRow = { total: '2500.25', deductible: '2400.00', count: '12' };
    dbState.deadlines = [
      {
        id: '80965745-e341-4c8f-8ced-90aef007df80',
        filing_type: 'dr15_sales_tax',
        title: 'FL Sales Tax Return (DR-15) — Q1 2026',
        period_label: 'Q1 2026',
        due_date: new Date('2026-04-20T00:00:00.000Z'), // due TODAY
        extended_due_date: null,
        status: 'upcoming',
        amount_due: '700.50',
      },
      {
        filing_type: 'annual_return',
        title: 'Federal Tax Return (Schedule C) — Tax Year 2025',
        period_label: 'Tax Year 2025',
        due_date: '2026-04-15',
        extended_due_date: '2026-10-15',
        status: 'upcoming',
        amount_due: null,
      },
    ];

    const report = await TaxAdvisor.generateWeeklyReport({ useAi: false });

    expect(mockAnthropicCreate).not.toHaveBeenCalled();
    expect(mockRecordOwnerAlert).not.toHaveBeenCalled();
    expect(dbState.tablesQueried).not.toContain('technicians');
    expect(dbState.tablesQueried).not.toContain('revenue_daily');
    expect(mockPaidRevenueForWindow).toHaveBeenCalledWith(mockDb, '2026-01-01', '2026-04-19');
    expect(mockSalesTaxCollectedForWindow).toHaveBeenCalledWith(mockDb, '2026-01-01', '2026-04-19');

    // Expenses bounded to YTD expense_date window
    const expBetween = dbState.whereClauses.filter((w) => w.table === 'expenses' && w.op === 'whereBetween');
    expect(expBetween.map((w) => w.args)).toEqual([
      ['expenses.expense_date', ['2026-01-01', '2026-04-19']],
    ]);

    // Includes filings due today and extended future filings via ET calendar date string
    const calDueWhere = dbState.whereClauses.find((w) => w.table === 'tax_filing_calendar' && w.op === 'whereRaw');
    expect(calDueWhere.args).toEqual(['COALESCE(extended_due_date, due_date) >= ?', ['2026-04-20']]);

    expect(report.status).toBe('ok');
    expect(report.stored).toBe(true);
    expect(report.grade).toBe('N/A');
    expect(report.model_used).toBeNull();
    expect(report.financial_snapshot).toMatchObject({
      reportSource: 'verified_records',
      windowStart: '2026-01-01',
      windowEnd: '2026-04-19',
      ytdRevenue: 10000,
      ytdTaxCollected: 700.5,
      ytdExpenses: 2500.25,
      ytdDeductibleExpenses: 2400,
      expenseCount: 12,
    });
    expect(report.executive_summary).toContain('2 open filings shown');
    expect(report.executive_summary).not.toContain('upcoming');
    expect(report.executive_summary).toContain('$10,000.00');
    expect(report.executive_summary).toContain('$700.50');

    // The seeded extension is a possibility, never proof of approval.
    expect(report.compliance_alerts).toEqual([
      {
        filingId: '80965745-e341-4c8f-8ced-90aef007df80',
        alert: 'FL Sales Tax Return (DR-15) — Q1 2026 due Apr 20, 2026',
        severity: 'high',
        deadline: '2026-04-20',
        action: 'Check the filing calendar and confirm the filing status.',
      },
      {
        alert: 'Federal Tax Return (Schedule C) — Tax Year 2025 due Apr 15, 2026',
        severity: 'high',
        deadline: '2026-04-15',
        action: 'Check the filing calendar and confirm the filing status. Possible extension to 2026-10-15. Confirm approval before relying on it.',
      },
    ]);

    const storedReport = dbState.inserts.find((i) => i.table === 'tax_advisor_reports');
    expect(storedReport.row.model_used).toBeNull();
    const storedAlerts = dbState.inserts.find((i) => i.table === 'tax_advisor_alerts');
    expect(storedAlerts.row[0].action_by_date).toBe('2026-04-20');
    expect(storedAlerts.row[1].action_by_date).toBe('2026-04-15');
  });

  test('a duplicate manual alert cannot replace a calendar reminder or detach its filing', async () => {
    dbState.openAlerts = [{ id: 'existing', alert_type: 'compliance', title: 'Tax filing', action_by_date: '2026-05-01', status: 'new' }];
    Object.assign(dbState.openAlerts[0], {
      report_snapshot: { reportSource: 'verified_records' },
      report_compliance: [{ alert: 'Tax filing', deadline: '2026-05-01', filingId: '80965745-e341-4c8f-8ced-90aef007df80' }],
    });
    const result = await TaxAdvisor.storeReport({ compliance_alerts: [
      { alert: 'Tax  Filing', deadline: '2026-05-01', action: 'Review the calendar.' },
      { alert: 'New item', deadline: '2026-05-03', action: 'Verify the record.' },
    ] }, {}, null, { modelUsed: 'test-model' });
    expect(result.syncResult).toEqual({ inserted: 1, updated: 0, dismissedDuplicates: 0 });
    const created = dbState.inserts.find((i) => i.table === 'tax_advisor_alerts');
    expect(created.row[0].title).toBe('New item');
    expect(created.row[0]).not.toHaveProperty('preserveExisting');
    expect(dbState.updates).toHaveLength(0);
  });

  test('a repeated manual item gets its current instructions when it has no calendar link', async () => {
    dbState.openAlerts = [{ id: 'manual', alert_type: 'compliance', title: 'Check notices', action_by_date: null, status: 'new', report_model: 'test-model' }];
    const result = await TaxAdvisor.storeReport({ compliance_alerts: [
      { alert: 'Check notices', severity: 'high', action: 'Check a new notice.' },
    ] }, {}, null, { modelUsed: 'test-model' });
    expect(result.syncResult.updated).toBe(1);
    expect(dbState.updates[0].row).toMatchObject({ priority: 'high', description: 'Check a new notice.' });
  });

  test('keeps legitimate $0 intact while keeping failed reads as null/unavailable', async () => {
    mockPaidRevenueForWindow.mockResolvedValue(0);
    mockSalesTaxCollectedForWindow.mockResolvedValue(0);
    dbState.expensesRow = { total: null, deductible: null, count: '0' };

    const zeroReport = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(zeroReport.status).toBe('ok');
    expect(zeroReport.financial_snapshot.ytdRevenue).toBe(0);
    expect(zeroReport.financial_snapshot.ytdTaxCollected).toBe(0);
    expect(zeroReport.financial_snapshot.ytdExpenses).toBe(0);
    expect(zeroReport.executive_summary).toContain('YTD net revenue (excl. sales tax): $0.00');

    mockPaidRevenueForWindow.mockRejectedValue(new Error('db timeout'));
    dbState.failTables.add('expenses');

    const partialReport = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(partialReport.status).toBe('partial');
    expect(partialReport.stored).toBe(true);
    expect(partialReport.gaps).toEqual(expect.arrayContaining(['revenue', 'year-to-date expenses']));
    expect(partialReport.financial_snapshot.ytdRevenue).toBeNull();
    expect(partialReport.financial_snapshot.ytdExpenses).toBeNull();
    expect(partialReport.executive_summary).toContain('YTD net revenue (excl. sales tax): unavailable');
    expect(partialReport.executive_summary).toContain('YTD expenses: unavailable');
  });

  test('reports honest failed status when report storage fails, and partial when alert sync fails', async () => {
    dbState.failTables.add('tax_advisor_reports');
    const failed = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(failed.stored).toBe(false);
    expect(failed.status).toBe('failed');
    expect(failed.storage_error).toContain('tax_advisor_reports insert failed');

    dbState.failTables.clear();
    dbState.failAlertSync = true;
    dbState.deadlines = [
      { filing_type: 'dr15_sales_tax', title: 'DR-15 Q2', period_label: 'Q2 2026', due_date: '2026-07-20', status: 'upcoming' },
    ];
    const alertPartial = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(alertPartial.stored).toBe(true);
    expect(alertPartial.alerts_stored).toBe(false);
    expect(alertPartial.status).toBe('partial');
    const saved = dbState.updates.find((r) => r.table === 'tax_advisor_reports');
    expect(saved.row.executive_summary.slice(0, 200)).toContain('some action items could not be saved');
    expect(JSON.parse(saved.row.financial_snapshot).partial).toBe(true);
  });

  test('matches the quarterly deduction expression and replaces bank wages with finalized totals once', async () => {
    process.env.GATE_PNL_PAY_RUN_WAGES = 'true';
    mockTotals.mockResolvedValue({ total: 250.29 });
    dbState.expensesRow = { total: '110.03', deductible: '101.11', count: '4' };
    const snap = await TaxAdvisor.gatherFinancialSnapshot();
    expect(mockDb.raw).toHaveBeenCalledWith(expect.stringContaining('LEAST(expenses.amount, GREATEST(0, COALESCE(expenses.tax_deductible_amount, expenses.amount)))'));
    expect(mockExcludeCategory).toHaveBeenCalledTimes(1);
    expect(mockTotals).toHaveBeenCalledWith(mockDb, snap.windowStart, snap.windowEnd);
    expect(snap).toMatchObject({ ytdExpenses: 360.32, ytdDeductibleExpenses: 351.4, expenseCount: 4 });
    expect(snap.expenseCategories).toMatchObject([
      { category: 'Uncategorized', total: 110.03, deductible: 101.11 },
      { category: 'Finalized payroll', total: 250.29, deductible: 250.29 },
    ]);
  });

  test('missing revenue tables never become verified zero receipts or zero sales tax', async () => {
    const raw = mockDb.raw.getMockImplementation();
    mockDb.raw.mockImplementation((sql) => {
      if (sql.includes('::regclass')) throw Object.assign(new Error('relation missing'), { code: '42P01' });
      return raw(sql);
    });
    try {
      const gaps = [];
      const result = await TaxAdvisor.gatherFinancialSnapshot(gaps);
      expect(result).toMatchObject({ ytdRevenue: null, ytdTaxCollected: null, ytdExpenses: 0 });
      expect(gaps).toEqual(expect.arrayContaining(['revenue', 'sales tax collected']));
      expect(mockPaidRevenueForWindow).not.toHaveBeenCalled();
    } finally { mockDb.raw.mockImplementation(raw); }
  });

  test('January 1 has no completed day in the new year and reads no unfinished books', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T12:00:00Z'));
    const report = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(mockPaidRevenueForWindow).not.toHaveBeenCalled();
    expect(mockSalesTaxCollectedForWindow).not.toHaveBeenCalled();
    expect(dbState.tablesQueried).not.toContain('expenses');
    expect(report.financial_snapshot).toMatchObject({ windowEnd: null, ytdRevenue: null, ytdExpenses: null, partial: true });
    expect(report.executive_summary).toMatch(/no completed days/i);
    expect(report.executive_summary).not.toContain('Through 2027-01-01');
    expect((await TaxAdvisor.gatherFinancialSnapshot([], '2026')).windowEnd).toBe('2026-12-31');
  });

  test('explicit historical expenses and payroll share one tax year and reject invalid or inverted ranges', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T11:00:00Z'));
    process.env.GATE_PNL_PAY_RUN_WAGES = 'true';
    mockExcludeCategory.mockImplementation((q) => q);
    mockTotals.mockResolvedValue({ total: 150, checks: 1 });
    const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
    const prior = await executeTaxTool('get_expenses', { date_from: '2025-03-01', date_to: '2025-04-30' });
    expect(prior).toMatchObject({ from: '2025-03-01', through: '2025-04-30', finalized_payroll: { total: 150 } });
    expect(mockTotals).toHaveBeenCalledWith(mockDb, '2025-03-01', '2025-04-30');
    expect(dbState.whereClauses).toContainEqual({ table: 'expenses', op: 'where', args: ['expenses.tax_year', '2025'] });
    expect(dbState.whereClauses).toContainEqual({ table: 'expenses', op: 'whereBetween', args: ['expenses.expense_date', ['2025-03-01', '2025-04-30']] });
    expect(await executeTaxTool('get_expenses', { date_to: '2025-04-30' })).toMatchObject({ from: '2025-01-01', through: '2025-04-30' });
    expect(await executeTaxTool('get_expenses', { date_from: '2025-04-01' })).toMatchObject({ from: '2025-04-01', through: '2025-12-31' });
    mockTotals.mockClear();
    for (const date_from of ['2024-01-01', '2025-02-29', '2025-03-02']) {
      expect(await executeTaxTool('get_expenses', { date_from, date_to: '2025-03-01' })).toHaveProperty('error');
    }
    expect(mockTotals).not.toHaveBeenCalled();
  });

  test('expense detail totals include finalized wages for the selected period without duplicating bank rows', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T11:00:00Z'));
    process.env.GATE_PNL_PAY_RUN_WAGES = 'true';
    mockExcludeCategory.mockImplementation((q) => q);
    mockTotals.mockResolvedValue({ total: 250.29, checks: 2 });
    const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
    const result = await executeTaxTool('get_expenses', { date_from: '2026-04-01', date_to: '2026-04-14' });
    expect(result.error).toBeUndefined();
    expect(mockTotals).toHaveBeenCalledWith(mockDb, '2026-04-01', '2026-04-14');
    expect(result.by_category).toContainEqual({ category: 'Finalized payroll', total: 250.29, deductible: 250.29, count: 2 });
    expect(result.finalized_payroll).toMatchObject({ total: 250.29, count: 2 });
    const category = await executeTaxTool('get_expenses', { category: 'Payroll (counted from pay runs)' });
    expect(category.finalized_payroll).toMatchObject({ total: 250.29, count: 2 });
    mockTotals.mockResolvedValue({ total: 250.29, wages: 230, employerTaxes: 20.29, checks: 2 });
    const payroll = await executeTaxTool('get_expenses', { category: 'pay' });
    expect(payroll.finalized_payroll).toMatchObject({ category: 'Finalized payroll', total: 250.29 });
    const taxes = await executeTaxTool('get_expenses', { category: 'employer taxes' });
    expect(taxes.finalized_payroll).toMatchObject({ total: 20.29, deductible: 20.29 });
    mockTotals.mockResolvedValue({ total: 280.29, employeeBenefits: 30, checks: 2 });
    const benefits = await executeTaxTool('get_expenses', { category: 'benefits' });
    expect(benefits.finalized_payroll).toMatchObject({ total: 30, deductible: 30 });
    mockTotals.mockClear();
    await executeTaxTool('get_expenses', { vendor: 'Auto shop' });
    expect(mockTotals).not.toHaveBeenCalled();
    await executeTaxTool('get_expenses', {});
    expect(mockTotals).toHaveBeenCalledWith(mockDb, '2026-01-01', '2026-04-19');
  });

  test('checks sync coverage before reading totals so a concurrent sync cannot certify an earlier read', async () => {
    await TaxAdvisor.gatherFinancialSnapshot();
    const ledger = mockDb.mock.calls.findIndex(([table]) => table === 'stripe_sync_state');
    expect(mockDb.mock.invocationCallOrder[ledger]).toBeLessThan(mockPaidRevenueForWindow.mock.invocationCallOrder[0]);
  });

  test('ledger coverage requires a sync after the final Eastern day, including across UTC midnight', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-20T11:00:00Z'));
    for (const last_sync_at of [null, '2026-04-20T03:59:59Z']) {
      dbState.balanceSync = { last_sync_at };
      const report = await TaxAdvisor.generateWeeklyReport({ useAi: false });
      expect(report).toMatchObject({ status: 'partial', financial_snapshot: { provisional: true, partial: true } });
      expect(report.executive_summary.slice(0, 200)).toMatch(/revenue and sales tax are provisional/);
    }
    dbState.balanceSync = { last_sync_at: '2026-04-20T04:00:00Z' };
    const complete = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(complete).toMatchObject({ status: 'ok', financial_snapshot: { provisional: false } });
    const prior = await TaxAdvisor.gatherFinancialSnapshot([], '2025');
    expect(prior).toMatchObject({ windowStart: '2025-01-01', windowEnd: '2025-12-31' });
    dbState.failTables.add('stripe_sync_state');
    expect((await TaxAdvisor.gatherFinancialSnapshot()).provisional).toBe(true);
  });

  test('flags discarded AI fields in stored history and preserves the usable report', async () => {
    mockAnthropicCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({
      executive_summary: 'Manual review.', grade: 'B', compliance_alerts: [{ alert: {} }, { alert: 'Keep this' }],
    }) }] });
    const result = await TaxAdvisor.generateWeeklyReport();
    expect(result).toMatchObject({ status: 'partial', financial_snapshot: { partial: true } });
    const stored = dbState.inserts.find((item) => item.table === 'tax_advisor_reports').row;
    expect(stored.executive_summary).toContain('removed or corrected invalid AI entries');
    expect(JSON.parse(stored.compliance_alerts)).toMatchObject([{ alert: 'Keep this' }]);
  });

  test('a missing AI key only marks a requested review as incomplete', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const manual = await TaxAdvisor.generateWeeklyReport();
    expect(manual).toMatchObject({ status: 'partial', ai_fallback: true, report_mode: 'fallback' });
    expect(manual.executive_summary).toContain('AI review unavailable');
    expect(manual.financial_snapshot.partial).toBe(true);
    const weekly = await TaxAdvisor.generateWeeklyReport({ useAi: false });
    expect(weekly).toMatchObject({ status: 'ok', ai_fallback: false, report_mode: 'data_only' });
    expect(mockAnthropicCreate).not.toHaveBeenCalled();
  });

  test('manual AI prompt uses exact filing periods from real records with no blanket taxable or monthly rules', async () => {
    dbState.deadlines = [
      { filing_type: 'dr15_sales_tax', title: 'FL DR-15 — Q2 2026', period_label: 'Q2 2026', due_date: '2026-07-20', status: 'upcoming' },
    ];
    mockAnthropicCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          report_date: '2026-04-20',
          period: 'Week of Apr 20, 2026',
          grade: 'B',
          executive_summary: 'Manual review complete.',
          financial_snapshot: {},
          compliance_alerts: [],
        }),
      }],
    });

    const report = await TaxAdvisor.generateWeeklyReport(null); // bad options input guarded safely
    expect(mockAnthropicCreate).toHaveBeenCalledTimes(1);
    const systemPrompt = mockAnthropicCreate.mock.calls[0][0].system;
    expect(systemPrompt).toMatch(/Employees: .*W-2 employee/);
    expect(systemPrompt).not.toContain('All services are taxable');
    expect(systemPrompt).not.toContain('Files monthly FL DR-15');
    expect(systemPrompt).not.toContain('7% across all service counties');
    expect(systemPrompt).toContain('dr15_sales_tax: Q2 2026 (due 2026-07-20)');
    expect(report.model_used).toBe('claude-flagship-test');
    expect(report.status).toBe('ok');
  });

  test('manual AI failure or invalid JSON fallback never masquerades as a clean AI report', async () => {
    mockAnthropicCreate.mockResolvedValueOnce({ content: [{ type: 'text', text: '{not valid json' }] });
    const badJson = await TaxAdvisor.generateWeeklyReport();
    expect(badJson.grade).toBe('N/A');
    expect(badJson.model_used).toBeNull();
    expect(badJson.report_mode).toBe('fallback');
    expect(badJson.ai_fallback).toBe(true);
    expect(badJson.status).toBe('partial');
    expect(badJson.financial_snapshot.reportSource).toBe('verified_records');
    expect(dbState.inserts.find((i) => i.table === 'tax_advisor_reports').row.model_used).toBeNull();
    expect(mockRecordOwnerAlert).not.toHaveBeenCalled();

    dbState.inserts = [];
  dbState.openAlerts = [];
    mockAnthropicCreate.mockRejectedValueOnce(new Error('provider down'));
    const thrown = await TaxAdvisor.generateWeeklyReport();
    expect(thrown.grade).toBe('N/A');
    expect(thrown.model_used).toBeNull();
    expect(thrown.report_mode).toBe('fallback');
    expect(thrown.ai_fallback).toBe(true);
    expect(thrown.status).toBe('partial');
    expect(dbState.inserts.find((i) => i.table === 'tax_advisor_reports').row.model_used).toBeNull();
    expect(mockRecordOwnerAlert).not.toHaveBeenCalled();
  });
});

describe('taxDate & formatFilingPeriods helpers', () => {
  test('taxDate preserves YYYY-MM-DD for Date instances and strings without timezone shift', () => {
    expect(taxDate(new Date('2026-04-20T00:00:00.000Z'))).toBe('2026-04-20');
    expect(taxDate('2026-04-20')).toBe('2026-04-20');
    expect(taxDate(new Date('invalid'))).toBeNull();
  });

  test('formatFilingPeriods lists exact periods from real records and guards empty/missing input', () => {
    expect(formatFilingPeriods([
      { type: 'dr15_sales_tax', period: 'Q1 2026', dueDate: '2026-04-20' },
      { type: 'annual_return', period: 'Tax Year 2025', dueDate: '2026-10-15' },
    ])).toBe('dr15_sales_tax: Q1 2026 (due 2026-04-20); annual_return: Tax Year 2025 (due 2026-10-15)');
    expect(formatFilingPeriods([])).toMatch(/do not assume/i);
    expect(formatFilingPeriods(null)).toMatch(/do not assume/i);
  });
});
