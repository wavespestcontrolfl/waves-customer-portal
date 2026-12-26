// A campaign's past budget, worked out from its logged changes, and the endpoint the PPC charts read.
jest.mock('../models/db', () => jest.fn());
const service = require('../services/ads/ppc-charts');
const { budgetOn } = service;

const change = (day, previous_budget, new_budget) => ({ created_at: new Date(`${day}T16:00:00Z`), previous_budget, new_budget });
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
