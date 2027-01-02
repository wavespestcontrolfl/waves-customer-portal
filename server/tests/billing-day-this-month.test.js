const { billingDayThisMonth } = require('../services/billing-helpers');
const { readDuesDays } = require('../services/monthly-dues-eligibility');

const NOW = new Date('2026-11-12T13:00:00Z');
const reads = (rows) => {
  const q = { orderBy: () => q, select: async () => rows };
  q.where = jest.fn(() => q);
  return Object.assign(jest.fn(() => q), { q });
};

describe('the day this month is charged after a billing day change', () => {
  test.each([
    ['to a day already past: the old day stands', [[10, 20, 5]], 20],
    ['to a day still ahead: the new day', [[10, 20, 25]], 25],
    ['to today, after the 8:00 run: the old day stands', [[10, 20, 10]], 20],
    ['after the old day was already billed: the new day', [[10, 5, 3]], 3],
    ['past, then past again: the first old day stands', [[10, 20, 5], [12, 5, 3]], 20],
    ['past, then ahead: the newest day', [[10, 20, 5], [12, 5, 25]], 25],
  ])('%s', (_label, changes, day) => {
    expect(billingDayThisMonth(changes.map(([on, previous, next]) => ({ on, previous, next })))).toBe(day);
  });
});

describe('readDuesDays', () => {
  beforeEach(() => { process.env.GATE_BILLING_MONTHLY_CATCHUP = 'true'; });
  afterEach(() => { delete process.env.GATE_BILLING_MONTHLY_CATCHUP; });

  test('with the catch-up gate off it reads nothing and uses the stored day', async () => {
    delete process.env.GATE_BILLING_MONTHLY_CATCHUP;
    const dbh = reads([{ customer_id: 'a', details: { previous: 9, next: 4 }, created_at: NOW }]);
    expect((await readDuesDays(dbh, NOW))({ id: 'a', billing_day: 4 })).toBe(4);
    expect(dbh).not.toHaveBeenCalled();
  });

  test('uses the Eastern day of the change and a missing old day is the 1st', async () => {
    const dbh = reads([
      // 11:30 PM ET on the 9th.
      { customer_id: 'a', details: { previous: 9, next: 4 }, created_at: new Date('2026-11-10T04:30:00Z') },
      { customer_id: 'b', details: '{"previous":null,"next":25}', created_at: new Date('2026-11-10T17:00:00Z') },
    ]);
    const duesDay = await readDuesDays(dbh, NOW);
    expect(['a', 'b', 'unchanged'].map((id) => duesDay({ id, billing_day: 15 }))).toEqual([9, 25, 15]);
    expect(dbh.q.where).toHaveBeenCalledWith('created_at', '>=', new Date('2026-11-01T04:00:00Z'));
  });

  test('a failed read falls back to the stored days and never stops the run', async () => {
    const dbh = () => { throw new Error('pool timeout'); };
    expect((await readDuesDays(dbh, NOW))({ id: 'a', billing_day: 4 })).toBe(4);
  });
});
