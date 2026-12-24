/**
 * Route tests: GET /api/admin/dashboard/report-engagement and /cash-runway.
 * The organic-traffic route and its service left with the dashboard card (owner 2026-12-21);
 * the SEO screen shows search and site traffic.
 */
const mockDashboardTool = jest.fn();
const mockLoadForecastInput = jest.fn();
const mockComputeForecast = jest.fn();

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../utils/route-cache', () => ({
  cacheRoute: () => (_req, _res, next) => next(),
}));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({
  executeDashboardTool: (...args) => mockDashboardTool(...args),
  INTERNAL_TEST_CUSTOMERS: [],
}));

describe('admin-dashboard /report-engagement and /cash-runway routes', () => {
  let router;
  beforeAll(() => {
    jest.doMock('../services/cash-forecast/load', () => ({
      loadForecastInput: (...args) => mockLoadForecastInput(...args),
    }));
    jest.doMock('../services/cash-forecast/engine', () => ({
      computeForecast: (...args) => mockComputeForecast(...args),
    }));
    router = require('../routes/admin-dashboard');
  });

  async function invokeGet(path, query = {}) {
    const layer = router.stack.find((e) => e.route?.path === path && e.route?.methods?.get);
    if (!layer) throw new Error(`GET ${path} not found`);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const req = { query, technicianId: 'admin-1' };
    const result = { status: 200, body: null };
    const res = {
      status(c) { result.status = c; return res; },
      json(p) { result.body = p; return res; },
    };
    await handler(req, res, (err) => { if (err) throw err; });
    return result;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('GET /report-engagement validates optional date_from/date_to and forwards to get_report_engagement', async () => {
    const bad = await invokeGet('/report-engagement', { date_from: 'not-a-date' });
    expect(bad.status).toBe(400);
    expect(mockDashboardTool).not.toHaveBeenCalled();

    mockDashboardTool.mockResolvedValueOnce({
      total: { sent: 100, opened: 62, open_rate_pct: 62 },
      reserviceWithin14Days: { pest: { visits: 80, reserviced: 1, rate_pct: 1.3 }, lawn: { visits: 20, reserviced: 0, rate_pct: 0 } },
    });
    const ok = await invokeGet('/report-engagement', { date_from: '2026-11-01', date_to: '2026-11-26' });
    expect(ok.status).toBe(200);
    expect(mockDashboardTool).toHaveBeenCalledWith('get_report_engagement', { date_from: '2026-11-01', date_to: '2026-11-26' });
    expect(ok.body.total.open_rate_pct).toBe(62);
  });

  test('GET /cash-runway enforces requireFullAccess and returns cached forecast summary fields', async () => {
    const layer = router.stack.find((e) => e.route?.path === '/cash-runway' && e.route?.methods?.get);
    expect(layer).toBeTruthy();
    const { requireFullAccess } = require('../services/intelligence-bar/ib-access');
    expect(layer.route.stack.map((s) => s.handle)).toContain(requireFullAccess);

    mockLoadForecastInput.mockResolvedValueOnce({ balances: {} });
    mockComputeForecast.mockReturnValueOnce({
      today: '2026-11-29',
      window_end: '2027-02-28',
      opening: { bank_usd: 18500, card_owed_usd: 1100, partial: false },
      expected_available: true,
      lowest: {
        booked: { usd: 14000, week_start: '2026-12-21' },
        expected: { usd: 16500, week_start: '2026-12-21' },
      },
      weeks: [{ week_start: '2026-12-07', end_booked: 15200, end_expected: 17000, money_out: { payroll: 900 } }],
      missing: [],
    });
    const res = await invokeGet('/cash-runway');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      today: '2026-11-29',
      window_end: '2027-02-28',
      opening: { bank_usd: 18500, card_owed_usd: 1100, partial: false },
      expected_available: true,
    });
    expect(res.body.weeks).toBeUndefined();
    expect(res.body.week_ends).toEqual([{ week_start: '2026-12-07', booked: 15200, expected: 17000 }]);
    expect(typeof res.body.fetched_at).toBe('string');
  });

  test.each([
    ['balance_unavailable', {}], ['card_balance_unavailable', {}], ['card_not_in_feed', {}],
    ['account_unavailable', { reason: 'login_required', may_hold_card: true }],
  ])('GET /cash-runway sends a partial card total, never $0 owed, when the forecast reports %s', async (kind, detail) => {
    const opening = async (owed) => {
      mockLoadForecastInput.mockResolvedValueOnce({});
      mockComputeForecast.mockReturnValueOnce({ opening: { bank_usd: 18500, card_owed_usd: owed, partial: true }, missing: [{ kind, ...detail }] });
      return (await invokeGet('/cash-runway')).body.opening;
    };
    expect(await opening(0)).toEqual({ bank_usd: 18500, card_owed_usd: null, card_partial: true, partial: true });
    expect(await opening(1100)).toEqual({ bank_usd: 18500, card_owed_usd: 1100, card_partial: true, partial: true });
  });

  test.each([
    ['another gap in the forecast', { kind: 'draft_invoices' }],
    ['a failed connection that holds no card', { kind: 'account_unavailable', reason: 'login_required', may_hold_card: false }],
  ])('GET /cash-runway: $0 owed stays a real $0 beside %s', async (_name, gap) => {
    mockLoadForecastInput.mockResolvedValueOnce({});
    mockComputeForecast.mockReturnValueOnce({ opening: { bank_usd: 18500, card_owed_usd: 0, partial: true }, missing: [gap] });
    expect((await invokeGet('/cash-runway')).body.opening).toEqual({ bank_usd: 18500, card_owed_usd: 0, card_partial: false, partial: true });
  });

  describe('GET /cash-runway months of cash', () => {
    const weeks = Array.from({ length: 13 }, (_, i) => ({
      days: 7, money_out: { payroll: 500, repeating_bills: 200, card_owed: i === 0 ? 1100 : 0, hire: i > 6 ? 700 : 0 },
    }));
    const months = async (forecast) => {
      mockLoadForecastInput.mockResolvedValueOnce({});
      mockComputeForecast.mockReturnValueOnce({ missing: [], weeks, ...forecast });
      return (await invokeGet('/cash-runway')).body.months_of_cash;
    };

    test('(checking less card owed) / a month of money out; the card is not counted twice and the hire is its own figure', async () => {
      // $9,100 a quarter of 91 days = $3,041.67 a month; the hire adds $4,200.
      expect(await months({ opening: { bank_usd: 7183.33, card_owed_usd: 1100 } })).toEqual({ months: 2, with_hire: 1.4 });
    });

    test('no planned hire has no second figure, and a card bill over the balance is zero months, not a negative', async () => {
      const noHire = weeks.map((week) => ({ ...week, money_out: { ...week.money_out, hire: 0 } }));
      expect(await months({ weeks: noHire, opening: { bank_usd: 500, card_owed_usd: 1100 } })).toEqual({ months: 0, with_hire: null });
    });

    test.each([
      ['no bank balance', { opening: { bank_usd: null, card_owed_usd: 0 } }],
      ['a partial bank balance', { opening: { bank_usd: 9000, card_owed_usd: 0, partial: true } }],
      ['a card the forecast could not read', { opening: { bank_usd: 9000, card_owed_usd: 0 }, missing: [{ kind: 'card_not_in_feed' }] }],
      ['no forecast weeks', { opening: { bank_usd: 9000, card_owed_usd: 0 }, weeks: [] }],
    ])('is unknown with %s', async (_name, forecast) => {
      expect(await months(forecast)).toBeNull();
    });
  });
});
