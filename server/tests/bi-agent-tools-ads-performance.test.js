/**
 * Regression tests for Weekly BI get_ads_performance:
 * - Reads the 7 complete ET days ending yesterday (excluding today), NOT Monday 00:00-05:00.
 * - Returns null (not false $0) when no daily rows exist; keeps legitimate $0 when rows exist.
 * - Reads the actual latest ad_advisor_reports row including its date, NOT ai_audits.
 */
const queryLog = [];
const mockState = {
  weekRow: null,
  monthRow: null,
  advisorRow: null,
};

function makeAdChain(table) {
  const filters = [];
  const chain = {
    where(...args) { filters.push(args); return chain; },
    select() { return chain; },
    orderBy(...args) { filters.push(['orderBy', ...args]); return chain; },
    first() {
      queryLog.push({ table, filters: [...filters] });
      if (table === 'ad_advisor_reports') return Promise.resolve(mockState.advisorRow);
      if (table === 'ad_performance_daily') {
        const isWeek = filters.some((f) => f[0] === 'date' && f[1] === '<=' && f[2] === '2026-12-20');
        return Promise.resolve(isWeek ? mockState.weekRow : mockState.monthRow);
      }
      throw new Error(`Unexpected table queried: ${table}`);
    },
  };
  return chain;
}

const mockDb = jest.fn((table) => makeAdChain(table));
mockDb.raw = (sql) => sql;

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/collections/collection-hold', () => ({ excludeNeverAttemptedHoldDeferrals: (q) => q }));
jest.mock('../services/mrr-breakdown', () => ({ computeMrrBreakdown: jest.fn(), computeRecurringPlans: jest.fn() }));
jest.mock('../services/mrr-snapshot', () => ({ tierBreakdown: jest.fn(), pendingPrepayIds: jest.fn() }));

const { executeBITool } = require('../services/bi-agent-tools');
const { BI_AGENT_CONFIG } = require('../services/bi-agent-config');

beforeEach(() => {
  jest.clearAllMocks();
  queryLog.length = 0;
  mockState.weekRow = null;
  mockState.monthRow = null;
  mockState.advisorRow = null;
  // Monday 2026-12-21 at 05:00 AM EST (10:00 UTC)
  jest.useFakeTimers().setSystemTime(new Date('2026-12-21T10:00:00.000Z'));
});

afterEach(() => {
  jest.useRealTimers();
});

test('reads 7 complete ET days excluding today and latest ad_advisor_reports (not ai_audits)', async () => {
  mockState.weekRow = { row_count: 7, spend: '420.50', clicks: '88', conversions: '7', impressions: '3100' };
  mockState.monthRow = { row_count: 20, spend: '1150.00', conversions: '20' };
  mockState.advisorRow = {
    date: new Date('2026-12-20T00:00:00.000Z'),
    grade: 'B+',
    report_data: { grade: 'B+', overall_assessment: 'Solid CPA.' },
  };

  const out = await executeBITool('get_ads_performance', {});

  expect(queryLog.map((q) => q.table)).toEqual([
    'ad_performance_daily',
    'ad_performance_daily',
    'ad_advisor_reports',
  ]);
  expect(queryLog[0].filters).toEqual([
    ['date', '>=', '2026-12-14'],
    ['date', '<=', '2026-12-20'],
  ]);
  expect(queryLog[1].filters).toEqual([
    ['date', '>=', '2026-12-01'],
    ['date', '<=', '2026-12-21'],
  ]);
  expect(queryLog[2].filters).toEqual([['orderBy', 'date', 'desc'], ['orderBy', 'created_at', 'desc']]);

  expect(out).toEqual({
    weekWindow: { from: '2026-12-14', to: '2026-12-20', days: 7, label: '7 complete ET days ending yesterday' },
    monthWindow: { from: '2026-12-01', to: '2026-12-21' },
    weekDataAvailable: true,
    monthDataAvailable: true,
    weekSpend: 420.5,
    weekClicks: 88,
    weekConversions: 7,
    weekImpressions: 3100,
    weekCPA: 60,
    monthSpend: 1150,
    monthConversions: 20,
    monthCPA: 58,
    advisorGrade: 'B+',
    advisorDate: '2026-12-20',
  });
});

test('returns null (not false zeros) when no daily rows exist, while keeping legitimate zero rows as 0', async () => {
  mockState.weekRow = { row_count: 0, spend: null, clicks: null, conversions: null, impressions: null };
  mockState.monthRow = { row_count: 3, spend: '0', conversions: '0' };
  mockState.advisorRow = null;

  const out = await executeBITool('get_ads_performance', {});

  expect(out.weekDataAvailable).toBe(false);
  expect(out.weekSpend).toBeNull();
  expect(out.weekClicks).toBeNull();
  expect(out.weekConversions).toBeNull();
  expect(out.weekImpressions).toBeNull();
  expect(out.weekCPA).toBeNull();

  expect(out.monthDataAvailable).toBe(true);
  expect(out.monthSpend).toBe(0);
  expect(out.monthConversions).toBe(0);
  expect(out.monthCPA).toBeNull();
  expect(out.advisorGrade).toBeNull();
  expect(out.advisorDate).toBeNull();
});

test('BI_AGENT_CONFIG describes the 7-day window, unavailable null contract, and ad_advisor_reports date', () => {
  const adsTool = BI_AGENT_CONFIG.tools.find((t) => t.name === 'get_ads_performance');
  expect(adsTool.description).toContain('7 complete ET days ending yesterday');
  expect(adsTool.description).toContain('ad_advisor_reports');
  expect(adsTool.description).toContain('never $0');
  expect(BI_AGENT_CONFIG.system).toContain('7 complete ET days ending yesterday');
  expect(BI_AGENT_CONFIG.system).toContain('advisorDate');
});
