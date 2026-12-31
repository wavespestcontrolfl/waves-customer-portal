/**
 * Regression tests for admin-tax advisor endpoints:
 * - GET /advisor/reports handles pg-hydrated JSONB objects/arrays AND serialized
 *   strings without double-parsing, applying per-field defaults for null/malformed/wrong-shape values.
 * - Legacy unreliable data-only reports are flagged unverified (including via the
 *   summary regex with punctuation/whitespace after ")" even when snapshot has no daysTracked)
 *   without mutating DB rows, hiding stale $0 totals and shifted alert dates on /advisor/reports and /dashboard.
 * - GET /advisor/alerts and /dashboard filter wrong legacy compliance alerts from BOTH counts and list
 *   using report association while keeping verified and non-compliance alerts.
 * - POST /advisor/run preserves the manual path and returns safe 503 without leaking raw SQL errors.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const state = {
  reports: [],
  alerts: [],
  dashboardLatest: null,
};

const mockGenerateWeeklyReport = jest.fn();

const mockDb = jest.fn((table) => {
  const filters = [];
  let dueSide = null;
  const b = {
    leftJoin: jest.fn(() => b),
    where: jest.fn((col, val) => {
      if (table === 'tax_filing_calendar' && col === 'due_date' && state.deadlines) dueSide = state.deadlines[val];
      if (table === 'tax_advisor_alerts' && (col === 'status' || col === 'tax_advisor_alerts.status')) {
        filters.push((r) => r.status === val);
      }
      return b;
    }),
    whereNotIn: jest.fn(() => b),
    whereIn: jest.fn(() => b),
    select: jest.fn(() => b),
    count: jest.fn(() => b),
    groupBy: jest.fn(() => b),
    orderBy: jest.fn(() => b),
    limit: jest.fn(async (n) => {
      if (dueSide) return dueSide.slice(0, n);
      if (state.offline.has(table)) throw new Error('unavailable');
      if (table === 'tax_filing_calendar' && state.filings) return state.filings;
      return table === 'tax_advisor_reports' ? state.reports : [];
    }),
    first: jest.fn(async () => {
      if (state.offline.has(table)) throw new Error('unavailable');
      if (table === 'tax_advisor_reports') return state.dashboardLatest;
      if (table === 'expenses') return { total: 0, deductible: 0, count: 0 };
      if (table === 'equipment_register') return { count: 0, total_cost: 0, book_value: 0, total_depreciation: 0 };
      if (table === 'tax_exemptions') return { count: 0 };
      return null;
    }),
    catch: (reject) => b.then((rows) => rows, reject),
    then: (resolve, reject) => {
      if (table === 'tax_filing_calendar' && state.filings === null) return Promise.reject(new Error('calendar offline')).then(resolve, reject);
      if (table === 'tax_filing_calendar') return Promise.resolve(dueSide || state.filings || []).then(resolve, reject);
      if (table === 'tax_advisor_alerts') {
        const rows = state.alerts.filter((r) => filters.every((f) => f(r)));
        return Promise.resolve(rows).then(resolve, reject);
      }
      if (table === 'equipment_register' && state.offline.has(table)) return Promise.reject(new Error('unavailable')).then(resolve, reject);
      return Promise.resolve([]).then(resolve, reject);
    },
  };
  return b;
});
mockDb.raw = jest.fn((sql) => sql);
mockDb.fn = { now: jest.fn(() => 'now()') };

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  requireAdmin: (_req, _res, next) => next(),
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/pnl-report', () => ({
  buildPnlReport: jest.fn(),
  getPeriodRange: jest.fn(),
  paidRevenueForWindow: jest.fn(async () => 0),
  salesTaxCollectedForWindow: jest.fn(async () => 0),
  rateAsOf: jest.fn(),
  dateCellStr: jest.fn(),
  prorateAssetDepreciation: jest.fn(),
  annotateMidQuarter: jest.fn(),
  outflowTransactionsQuery: jest.fn(),
  computeQuarterlyEstimate: jest.fn(),
}));
jest.mock('../services/invoice-helpers', () => ({ ...jest.requireActual('../services/invoice-helpers'), invoiceAmountDue: jest.fn(), invoiceWithdrawnFromCustomer: jest.fn() }));
jest.mock('../services/expense-categorizer', () => ({ autoCategorizeExpense: jest.fn(), categoryDeductibleAmount: jest.fn() }));
jest.mock('../services/bouncie-mileage', () => ({ getIrsRate: jest.fn(() => 0.7) }));
jest.mock('../services/bank-import', () => ({}));
jest.mock('../services/stripe-banking', () => ({ reconcilePayout: jest.fn() }));
jest.mock('../services/job-costing', () => ({ calculateJobCost: jest.fn() }));
jest.mock('../services/tax-deadline-reminders', () => ({ closeBellsForFiling: jest.fn(async () => 0) }));
jest.mock('../services/tax-advisor', () => ({
  gatherFinancialSnapshot: async () => ({ ytdRevenue: 405, ytdTaxCollected: 29, ytdExpenses: 35, ytdDeductibleExpenses: 20, expenseCount: 1 }),
  generateWeeklyReport: (...args) => mockGenerateWeeklyReport(...args),
}));

const express = require('express');
const taxRouter = require('../routes/admin-tax');

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/admin/tax', taxRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

beforeEach(() => {
  state.reports = [];
  state.alerts = [];
  state.filings = [];
  state.offline = new Set();
  state.dashboardLatest = null;
  mockGenerateWeeklyReport.mockReset();
});

describe('GET /admin/tax/advisor/reports', () => {
  test('accepts pg-hydrated JSONB objects/arrays and serialized JSON strings with safe per-field defaults', async () => {
    state.reports = [
      {
        id: 'rep-jsonb',
        report_date: new Date('2026-12-20T00:00:00.000Z'),
        period: 'Week of Dec 20, 2026',
        grade: 'N/A',
        model_used: null,
        executive_summary: 'Verified data-only tax report.',
        financial_snapshot: { reportSource: 'verified_records', ytdRevenue: 15200.5, ytdTaxCollected: 210.25 },
        regulation_changes: [{ change: 'FL update' }],
        savings_opportunities: JSON.stringify([{ title: 'Track mileage', priority: 'medium' }]),
        deduction_gaps: '{not valid json',
        compliance_alerts: { wrongShape: true },
        action_items: null,
        sms_sent: false,
      },
      {
        id: 'rep-bad-snapshot',
        report_date: '2026-12-13',
        period: 'Week of Dec 13, 2026',
        grade: 'B',
        model_used: 'claude-opus-test',
        executive_summary: 'AI reviewed quarter.',
        financial_snapshot: ['not-an-object'],
        regulation_changes: 'not-json',
        savings_opportunities: null,
        deduction_gaps: JSON.stringify([{ deduction: 'Home office' }]),
        compliance_alerts: JSON.stringify([null, [], { alert: {} }, { alert: 'Safe', action: {}, deadline: [] }, { alert: 'Q4 1040-ES due Jan 15, 2027', deadline: '2027-01-15', severity: 'high' }]),
        action_items: 42,
        sms_sent: false,
      },
    ];

    const res = await fetch(`${baseUrl}/admin/tax/advisor/reports`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reports).toHaveLength(2);

    expect(body.reports[0]).toMatchObject({
      id: 'rep-jsonb',
      date: '2026-12-20',
      modelUsed: null,
      unverified: false,
      unverifiedReason: null,
      financialSnapshot: { reportSource: 'verified_records', ytdRevenue: 15200.5, ytdTaxCollected: 210.25 },
      regulationChanges: [{ change: 'FL update' }],
      savingsOpportunities: [{ title: 'Track mileage', priority: 'medium' }],
      deductionGaps: [],
      complianceAlerts: [],
      actionItems: [],
    });

    expect(body.reports[1].complianceAlerts[0]).toEqual({ alert: 'Safe' });
    expect(body.reports[1]).toMatchObject({
      id: 'rep-bad-snapshot',
      date: '2026-12-13',
      modelUsed: 'claude-opus-test',
      unverified: false,
      financialSnapshot: {},
      regulationChanges: [],
      savingsOpportunities: [],
      deductionGaps: [{ deduction: 'Home office' }],
      complianceAlerts: [{ alert: 'Safe' }, { alert: 'Q4 1040-ES due Jan 15, 2027', deadline: '2027-01-15', severity: 'high' }],
      actionItems: [],
    });
  });

  test('flags legacy data-only reports via summary regex (with period/space after paren) even without daysTracked', async () => {
    state.reports = [
      {
        id: 'rep-legacy-summary-only',
        report_date: new Date('2026-12-13T00:00:00.000Z'),
        period: 'Week of Dec 13, 2026',
        grade: 'N/A',
        model_used: 'claude-opus-old',
        executive_summary: 'Data-only report (AI unavailable). 3 upcoming filing deadlines. Revenue: $0 YTD. Tax collected: $0.',
        financial_snapshot: {}, // no daysTracked — relies on legacy summary regex
        regulation_changes: [],
        savings_opportunities: [],
        deduction_gaps: [],
        compliance_alerts: [
          { alert: 'FL Sales Tax Return (DR-15) due 1/19/2027', severity: 'high', deadline: '2027-01-20T00:00:00.000Z' },
        ],
        action_items: [],
        sms_sent: false,
      },
    ];

    const res = await fetch(`${baseUrl}/admin/tax/advisor/reports`);
    expect(res.status).toBe(200);
    const { reports } = await res.json();
    expect(reports).toHaveLength(1);
    expect(reports[0].unverified).toBe(true);
    expect(reports[0].unverifiedReason).toMatch(/legacy data-only report/i);
    expect(reports[0].summary).not.toContain('Revenue: $0');
    expect(reports[0].financialSnapshot).toEqual({});
    expect(reports[0].complianceAlerts).toEqual([]);
  });
});

test('GET /admin/tax/dashboard lists every overdue filing, then the next five upcoming', async () => {
  const filing = (id) => ({ id, title: id, due_date: '2026-05-01', status: 'upcoming' });
  state.deadlines = {
    '<': ['late-1', 'late-2', 'late-3', 'late-4', 'late-5'].map(filing),
    '>=': ['next-1', 'next-2', 'next-3', 'next-4', 'next-5', 'next-6'].map(filing),
  };
  try {
    const body = await (await fetch(`${baseUrl}/admin/tax/dashboard`)).json();
    expect(body.nextDeadlines.map((d) => d.id)).toEqual([
      'late-1', 'late-2', 'late-3', 'late-4', 'late-5', 'next-1', 'next-2', 'next-3', 'next-4', 'next-5',
    ]);
  } finally {
    state.deadlines = null;
  }
});

describe('GET /admin/tax/advisor/alerts & /dashboard legacy alert filtering', () => {
  test('filters legacy compliance alerts from BOTH counts and list using report association while keeping verified alerts', async () => {
    state.alerts = [
      {
        id: 'alt-legacy-1',
        alert_type: 'compliance',
        priority: 'high',
        title: 'FL Sales Tax Return (DR-15) due 1/19/2027',
        description: 'Prepare and file dr15_sales_tax',
        status: 'new',
        action_by_date: new Date('2027-01-20T00:00:00.000Z'),
        report_summary: 'Data-only report (AI unavailable). 3 upcoming filing deadlines.',
        report_snapshot: {},
      },
      {
        id: 'alt-legacy-2',
        alert_type: 'compliance',
        priority: 'medium',
        title: 'Old shifted alert',
        status: 'reviewed',
        action_by_date: '2026-06-15',
        report_summary: 'Other legacy text',
        report_snapshot: { daysTracked: 0, ytdRevenue: 0 },
      },
      {
        id: 'alt-verified-1',
        alert_type: 'compliance',
        priority: 'high',
        title: 'FL Sales Tax Return (DR-15) — Q2 2026 due Jul 20, 2026',
        description: 'Prepare and file dr15_sales_tax',
        status: 'new',
        action_by_date: new Date('2026-07-20T00:00:00.000Z'),
        report_summary: 'Verified data-only tax report.',
        report_snapshot: { reportSource: 'verified_records', ytdRevenue: 12000 },
      },
      {
        id: 'alt-savings-1',
        alert_type: 'savings',
        priority: 'medium',
        title: 'Track vehicle mileage',
        estimated_savings: '1200.00',
        status: 'reviewed',
        action_by_date: null,
        report_summary: 'AI reviewed quarter.',
        report_snapshot: {},
      },
    ];

    const res = await fetch(`${baseUrl}/admin/tax/advisor/alerts?status=new`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]).toMatchObject({
      id: 'alt-verified-1',
      type: 'compliance',
      priority: 'high',
      actionByDate: '2026-07-20',
    });
    expect(body.counts).toEqual({ new: 1, reviewed: 1 });

    // Dashboard pendingAlerts also excludes legacy compliance alerts
    state.dashboardLatest = {
      report_date: new Date('2026-12-13T00:00:00.000Z'),
      grade: 'N/A',
      executive_summary: 'Data-only report (AI unavailable). 2 upcoming filing deadlines. Revenue: $0 YTD. Tax collected: $0.',
      financial_snapshot: {},
    };
    const dashRes = await fetch(`${baseUrl}/admin/tax/dashboard`);
    expect(dashRes.status).toBe(200);
    const dash = await dashRes.json();
    expect(dash.pendingAlerts).toEqual({ high: 1 });
    expect(dash.latestReport).toMatchObject({
      date: '2026-12-13',
      grade: 'N/A',
      unverified: true,
    });
    expect(dash.latestReport.summary).toMatch(/Unverified legacy data-only report/i);
    expect(dash.latestReport.summary).not.toContain('Revenue: $0');

    const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
    const history = await executeTaxTool('get_advisor_alerts', { status: 'all' });
    expect(history.counts).toEqual(body.counts);
    expect(history.alerts.map((a) => a.type).sort()).toEqual(['compliance', 'savings']);
    const overview = await executeTaxTool('get_tax_dashboard', {});
    expect(overview.latest_report).toEqual(dash.latestReport);
    expect(overview.pending_alerts).toBe(1);
    expect(overview.ytd_revenue).toBe(405);
    expect(overview.expenses.deductible).toBe(20);
  });
});

describe('POST /admin/tax/advisor/run', () => {
  test('returns safe 503 on storage failure without leaking raw SQL errors to UI', async () => {
    mockGenerateWeeklyReport.mockResolvedValue({
      status: 'failed',
      stored: false,
      storage_error: 'relation "tax_advisor_reports" does not exist at character 13',
      grade: 'N/A',
      executive_summary: 'Verified data-only tax report.',
    });

    const res = await fetch(`${baseUrl}/admin/tax/advisor/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ useAi: true }),
    });
    expect(res.status).toBe(503);
    expect(mockGenerateWeeklyReport).toHaveBeenCalledWith();
    const body = await res.json();
    expect(body).toEqual({
      success: false,
      status: 'failed',
      error: 'Failed to store tax advisor report',
    });
    expect(body.error).not.toContain('relation');
  });

  test('returns partial status and gaps when stored with partial data', async () => {
    mockGenerateWeeklyReport.mockResolvedValue({
      status: 'partial',
      stored: true,
      gaps: ['filing deadlines'],
      grade: 'N/A',
      executive_summary: 'Verified data-only tax report. Partial data: filing deadlines could not be read this week.',
    });

    const res = await fetch(`${baseUrl}/admin/tax/advisor/run`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      status: 'partial',
      partial: true,
      gaps: ['filing deadlines'],
    });
  });
});

test('a calendar alert leaves pending counts when its filing closes, without losing other items or history', async () => {
  const filingId = '80965745-e341-4c8f-8ced-90aef007df80';
  const title = 'FL Sales Tax Return due Jul 20, 2026';
  const due = '2026-07-20';
  const alert = {
    id: 'calendar', status: 'new', alert_type: 'compliance', title, action_by_date: due,
    report_snapshot: { reportSource: 'verified_records' },
    report_compliance: [{ filingId, alert: title.toUpperCase().replace('SALES', '  SALES'), deadline: due }],
  };
  state.alerts = [alert, { ...alert, id: 'other', title: 'Other item' }, { ...alert, id: 'history', status: 'dismissed' }];
  const { loadAdvisorAlerts } = require('../services/tax-advisor-records');
  for (const status of ['paid', 'filed', 'skipped', 'upcoming']) {
    state.filings = [{ id: filingId, status, due_date: due }];
    const ids = (await loadAdvisorAlerts()).map((a) => a.id);
    expect(ids).toEqual(status === 'upcoming' ? ['calendar', 'other', 'history'] : ['other', 'history']);
  }
  for (const filings of [[], [{ id: filingId, status: 'upcoming', due_date: '2026-08-20' }]]) {
    state.filings = filings;
    expect((await loadAdvisorAlerts()).map((a) => a.id)).toEqual(['other', 'history']);
  }
  state.filings = null;
  state.offline = new Set(['tax_filing_calendar']);
  const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
  const overview = await executeTaxTool('get_tax_dashboard', {});
  expect(overview).toMatchObject({ pending_alerts: null, upcoming_deadlines: null, ytd_revenue: 405 });
  expect(overview.unavailable_sections).toEqual(expect.arrayContaining(['filing deadlines', 'advisor alerts']));
  state.offline.add('tax_advisor_reports');
  const withoutHistory = await executeTaxTool('get_tax_dashboard', {});
  expect(withoutHistory).toMatchObject({ latest_report: null, ytd_revenue: 405 });
  expect(withoutHistory.unavailable_sections).toContain('report history');
  state.offline.delete('tax_advisor_reports');
  const res = await fetch(`${baseUrl}/admin/tax/dashboard`);
  expect(res.status).toBe(500);
});

test('the Intelligence Bar marks missing calendar and equipment reads without inventing zero totals', async () => {
  const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
  state.offline = new Set(['tax_filing_calendar', 'equipment_register']);
  const dashboard = await executeTaxTool('get_tax_dashboard', {});
  expect(dashboard).toMatchObject({ equipment: null, upcoming_deadlines: null, ytd_revenue: 405 });
  expect(dashboard.unavailable_sections.sort()).toEqual(['equipment', 'filing deadlines']);
});

test('the tax tool counts a calendar date at UTC midnight as the same calendar day', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-20T15:00:00Z'));
  try {
    state.filings = [{ due_date: new Date('2026-12-20T00:00:00Z'), title: 'Test', status: 'upcoming' }];
    const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');
    const dashboard = await executeTaxTool('get_tax_dashboard', {});
    expect(dashboard.upcoming_deadlines[0].days_until).toBe(0);
    const deadlines = await executeTaxTool('get_filing_deadlines', {});
    expect(deadlines).toMatchObject({
      filings: [{ days_until: 0, overdue: false }], overdue_count: 0, next_due: { days: 0 },
    });
  } finally { jest.useRealTimers(); }
});
