// What the Local Services ad should spend for the open places there are (services/ads/lsa-spend-plan.js, owner 2026-12-30).
const { levelOf, raisedOn, spendFor } = require('../services/ads/lsa-spend-plan');

const TODAY = '2027-02-15';
const call = (date, over = {}) => ({ date, type: 'calls', answered: true, won: false, ...over });
const calls = (n, over) => Array.from({ length: n }, () => call('2027-01-20', over));
const good = [...calls(20), call('2027-02-12', { won: true })];
const plan = (over) => spendFor({ open: 60, weekNow: 300, leads: good, today: TODAY, ...over });

test('the four levels start where the owner saw them start', () => {
  expect([0, 4, 5, 15, 16, 40, 41, 100].map((open) => levelOf(open).key)).toEqual(['full', 'full', 'small', 'small', 'gap', 'gap', 'big', 'big']);
  expect([2, 10, 30].map((open) => plan({ open }).week)).toEqual([75, 150, 300]);
});

test('a big gap goes up $100 a week, and never above $1,000', () => {
  expect(plan()).toEqual({ level: 'big', open: 60, callsToGo: 0, week: 400, bidding: 'maximize_leads', wait: null });
  expect([950, 1000, 1400].map((weekNow) => plan({ weekNow }).week)).toEqual([1000, 1000, 1000]);
});

test('no raise before 20 paid calls; a message is no call', () => {
  const leads = [...calls(18), call('2027-02-12', { won: true }), { ...call('2027-02-12'), type: 'messages' }];
  expect(plan({ leads })).toMatchObject({ week: 300, wait: 'calls', callsToGo: 1, bidding: 'max_per_lead' });
});

test('a missed call or a raise less than a week ago keeps the budget where it is', () => {
  expect(plan({ weekNow: 500, leads: [...good, call('2027-02-13', { answered: false })] })).toMatchObject({ week: 500, wait: 'missed' });
  expect(plan({ weekNow: 500, raisedAt: '2027-02-10' })).toMatchObject({ week: 500, wait: 'recent' });
  expect(plan({ weekNow: 500, raisedAt: '2027-02-08' })).toMatchObject({ week: 600, wait: null });
});

test('a week without a new customer goes back to $300, and an unknown budget is never raised', () => {
  expect(plan({ weekNow: 700, leads: calls(25) })).toMatchObject({ week: 300, wait: 'no_customers' });
  expect(plan({ weekNow: null })).toMatchObject({ week: 300, wait: 'budget_unknown' });
});

test('the last raise is read from the days the agent wrote down: a lower budget or an unknown one is no raise', () => {
  const days = (...budgets) => budgets.map((weekNow, i) => ({ date: `2027-02-0${i + 1}`, spend: weekNow === undefined ? null : { weekNow } }));
  expect(raisedOn(days(300, 400, 400, undefined, 300), 300, TODAY)).toBe('2027-02-02');
  expect(raisedOn(days(300, undefined, null), 400, TODAY)).toBe(TODAY);
  expect(raisedOn(days(400, 300), 300, TODAY)).toBeNull();
  expect(raisedOn([], 300, TODAY)).toBeNull();
});
