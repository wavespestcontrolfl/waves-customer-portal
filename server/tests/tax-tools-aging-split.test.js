// get_ar_aging (Intelligence Bar, tax) splits money owed the way every screen does: utils/aging-buckets.js.
jest.mock('../models/db', () => { const db = jest.fn(); db.raw = jest.fn((sql) => sql); return db; });
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require('../models/db');
const { executeTaxTool } = require('../services/intelligence-bar/tax-tools');

const rows = (list) => {
  const qb = { then: (ok, fail) => Promise.resolve(list).then(ok, fail) };
  for (const m of ['whereNull', 'whereNotIn', 'whereRaw', 'leftJoin', 'select', 'orderByRaw']) qb[m] = () => qb;
  return qb;
};
const bill = (amount, due_date) => ({ amount_due: String(amount), due_date, status: 'sent', first_name: 'Synthetic', last_name: 'Payer' });

afterEach(() => jest.useRealTimers());

test('day 30, 60 and 90 stay in their own bucket, and day 91 is over 90', async () => {
  jest.useFakeTimers({ now: new Date('2026-10-24T13:00:00Z') });
  db.mockImplementation(() => rows([
    bill(1, '2026-10-24'), bill(10, '2026-09-24'), bill(100, '2026-08-25'), bill(1000, '2026-07-26'), bill(5000, '2026-07-25'),
  ]));
  const result = await executeTaxTool('get_ar_aging', {});
  expect(result.aging).toEqual({ current: 1, '1_30_days': 10, '31_60_days': 100, '61_90_days': 1000, over_90_days: 5000 });
});
