// The period the Dashboard tab in Quotes reads, and the one endpoint that takes it.
jest.mock('../models/db', () => jest.fn());
const { PERIODS, chartWindow } = require('../services/chart-window');

const spans = (period, now) => chartWindow(period, new Date(now)).buckets.map(({ start, end }) => `${start} ${end}`);

describe('chartWindow', () => {
  // 11 PM ET on December 25 is already the 26th in UTC.
  const NOW = '2026-12-26T04:00:00Z';

  test('this month is weeks of its dates, through today', () => {
    expect(spans('month', NOW)).toEqual(['2026-12-01 2026-12-07', '2026-12-08 2026-12-14', '2026-12-15 2026-12-21', '2026-12-22 2026-12-25']);
    expect(spans('month', '2026-12-01T15:00:00Z')).toEqual(['2026-12-01 2026-12-01']);
  });

  test('30 and 90 days end on full weeks, with a couple of odd days joined to the first', () => {
    expect(spans('30d', NOW)).toEqual(['2026-11-26 2026-12-04', '2026-12-05 2026-12-11', '2026-12-12 2026-12-18', '2026-12-19 2026-12-25']);
    const ninety = spans('90d', NOW);
    expect([ninety.length, ninety[0], ninety.at(-1)]).toEqual([13, '2026-09-27 2026-10-02', '2026-12-19 2026-12-25']);
  });

  test('longer periods are calendar months, and only a finished one ends on its last day', () => {
    expect(spans('6m', NOW)).toHaveLength(6);
    expect([spans('6m', NOW)[0], spans('6m', NOW)[5]]).toEqual(['2026-07-01 2026-07-31', '2026-12-01 2026-12-25']);
    expect(spans('year', '2026-02-10T15:00:00Z')).toEqual(['2026-01-01 2026-01-31', '2026-02-01 2026-02-10']);
    const last = spans('last_year', '2026-02-10T15:00:00Z');
    expect([last.length, last[0], last[11]]).toEqual([12, '2025-01-01 2025-01-31', '2025-12-01 2025-12-31']);
  });

  test('starts and stops at midnight Eastern, across the clock change', () => {
    const { from, before } = chartWindow('last_year', new Date('2026-02-10T15:00:00Z'));
    expect([from.toISOString(), before.toISOString()]).toEqual(['2025-01-01T05:00:00.000Z', '2026-01-01T05:00:00.000Z']);
    expect(chartWindow('6m', new Date(NOW)).from.toISOString()).toBe('2026-07-01T04:00:00.000Z');
  });
});

describe('GET /analytics/quotes', () => {
  const service = require('../services/quote-charts');
  const route = require('../routes/admin-leads').stack.findIndex((l) => l.route?.path === '/analytics/quotes');
  const layers = require('../routes/admin-leads').stack;
  const ask = async (query) => {
    const res = { json: jest.fn(), status: jest.fn(() => res) };
    await layers[route].route.stack[0].handle({ query }, res, (err) => { throw err; });
    return res;
  };
  afterEach(() => jest.restoreAllMocks());

  test('sits above the one-lead route', () => {
    expect(route).toBeGreaterThan(-1);
    expect(route).toBeLessThan(layers.findIndex((l) => l.route?.path === '/:id'));
  });

  test('takes each period, 6 months when none is asked for, and refuses anything else', async () => {
    const read = jest.spyOn(service, 'quoteCharts').mockResolvedValue({ buckets: [] });
    for (const period of PERIODS) await ask({ period });
    await ask({});
    expect(read.mock.calls.map(([period]) => period)).toEqual([...PERIODS, '6m']);
    for (const period of ['', 'week', ['6m'], 'constructor']) expect((await ask({ period })).status).toHaveBeenCalledWith(400);
    expect(read).toHaveBeenCalledTimes(PERIODS.length + 1);
  });
});
