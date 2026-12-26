// A campaign's past budget, worked out from its logged changes, and the endpoint the PPC charts read.
jest.mock('../models/db', () => jest.fn());
const service = require('../services/ads/ppc-charts');
const { budgetOn } = service;

// A change of mode, which logs the budget Google was running. sameMode is an edit of the base budget.
const change = (day, previous_budget, new_budget) => ({ previous_mode: 'stop', new_mode: 'base', created_at: new Date(`${day}T16:00:00Z`), previous_budget, new_budget });
const sameMode = (day, from, to, mode) => ({ ...change(day, from, to), previous_mode: mode, new_mode: mode });
const on = (changes, current, days) => days.map(budgetOn(changes, current));

describe('budgetOn', () => {
  test('is the current budget all along when no change was logged', () => {
    expect(on([], '25.00', ['2026-01-05', '2026-12-05'])).toEqual([25, 25]);
    expect(on([], null, ['2026-12-05'])).toEqual([null]);
  });

  test('goes back through the changes, and takes the higher one on the day of a change', () => {
    const changes = [change('2026-12-05', '20.00', '40.00'), change('2026-12-10', '40.00', '0.40')];
    expect(on(changes, '0.40', ['2026-12-04', '2026-12-05', '2026-12-09', '2026-12-10', '2026-12-11'])).toEqual([20, 40, 40, 40, 0.4]);
  });

  test('is not known between two changes that do not meet, or since the last one when the budget is now another', () => {
    const changes = [change('2026-12-05', 20, 40), change('2026-12-10', 55, 60)];
    expect(on(changes, 60, ['2026-12-04', '2026-12-05', '2026-12-08', '2026-12-10', '2026-12-11'])).toEqual([20, null, null, null, 60]);
    expect(on(changes, 75, ['2026-12-11'])).toEqual([null]);
  });

  test('is not known around a change made while throttled, which logs the full budget and not the one that ran', () => {
    const stopped = { ...change('2026-12-02', 100, 1), previous_mode: 'base', new_mode: 'stop' };
    const throttled = [stopped, sameMode('2026-12-05', 100, 200, 'stop'), sameMode('2026-12-10', 200, 300, 'stop')];
    expect(on(throttled, 3, ['2026-12-01', '2026-12-04', '2026-12-07', '2026-12-11'])).toEqual([100, null, null, null]);
  });

  test('is not known before an edit of the base budget, which logs the base and not what Google ran', () => {
    expect(on([sameMode('2026-12-05', 100, 60, 'base')], 60, ['2026-12-04', '2026-12-06'])).toEqual([null, 60]);
    expect(on([change('2026-12-01', 1, 100), sameMode('2026-12-05', 100, 60, 'base')], 60, ['2026-11-30', '2026-12-04', '2026-12-06'])).toEqual([1, null, 60]);
  });
});

describe('a change Google refused', () => {
  const refused = (...args) => ({ ...change(...args), google_ads_updated: false });

  test('was never in force', () => {
    expect(on([refused('2026-12-05', 40, 50)], 40, ['2026-12-04', '2026-12-06'])).toEqual([40, 40]);
    expect(on([refused('2026-12-05', 40, 50), change('2026-12-10', 40, 60)], 60, ['2026-12-06', '2026-12-11'])).toEqual([40, 60]);
  });

  test('leaves the budget not known since the last change when it was saved as the budget now', () => {
    expect(on([refused('2026-12-05', 40, 0.4)], 0.4, ['2026-12-04', '2026-12-06'])).toEqual([null, null]);
    expect(on([change('2026-12-01', 30, 40), refused('2026-12-05', 40, 0.4)], 0.4, ['2026-11-30', '2026-12-04'])).toEqual([30, null]);
  });

  test('leaves the budget before the next change not known when that change logged it as the one it replaced', () => {
    expect(on([refused('2026-12-05', 40, 50), change('2026-12-10', 50, 60)], 60, ['2026-12-04', '2026-12-06', '2026-12-11'])).toEqual([null, null, 60]);
  });
});

test('GET /charts takes a period, 90 days when none is asked for, and refuses anything else', async () => {
  const read = jest.spyOn(service, 'ppcCharts').mockResolvedValue({ buckets: [] });
  const { handle } = require('../routes/admin-ads').stack.find((l) => l.route?.path === '/charts').route.stack.at(-1);
  const ask = async (query) => {
    const res = { json: jest.fn(), status: jest.fn(() => res) };
    await handle({ query }, res, (err) => { throw err; });
    return res;
  };
  await ask({});
  await ask({ period: 'year' });
  expect(read.mock.calls.map(([period]) => period)).toEqual(['90d', 'year']);
  expect((await ask({ period: '180d' })).status).toHaveBeenCalledWith(400);
});
