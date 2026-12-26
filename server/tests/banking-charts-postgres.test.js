// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// The Dashboard tab in Banking: what came in and went out in each month, and what it was spent on.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// Far enough ahead that no seeded row is near it.
const NOW = new Date('2031-07-21T15:00:00Z');

postgres('banking charts against migrated PostgreSQL', () => {
  let database;
  let trx;
  let bankingCharts;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    ({ bankingCharts } = require('../services/banking-charts'));
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    const [customer] = await trx('customers').insert({ first_name: 'Synthetic', last_name: 'Payer', phone: '+19415550199' }).returning('id');
    const paid = (payment_date, amount, status = 'paid') => ({ customer_id: customer.id, payment_date, amount, status });
    await trx('payments').insert([paid('2031-01-31', 999), paid('2031-02-01', 100), paid('2031-07-01', 250.25), paid('2031-07-21', 50), paid('2031-07-21', 70, 'failed'), paid('2031-07-22', 999)]);
    const [supplies] = await trx('expense_categories').insert({ name: 'Synthetic supplies' }).returning('id');
    const payroll = await trx('expense_categories').where({ counted_from_pay_runs: true }).first('id');
    const spent = (expense_date, amount, category_id = null) => ({ description: 'Synthetic', expense_date, amount, category_id });
    await trx('expenses').insert([spent('2031-02-10', 40, supplies.id), spent('2031-07-02', 60, supplies.id), spent('2031-07-03', 300, payroll.id), spent('2031-07-04', 5.5), spent('2031-08-01', 999, supplies.id)]);
    // 03:00Z on July 1 is 11 PM Eastern on June 30.
    await trx('stripe_payout_transactions').insert([{ created_at_stripe: '2031-07-01T03:00:00Z', fee: 2 }, { created_at_stripe: '2031-07-05T15:00:00Z', fee: 3 }]);
  });

  afterEach(async () => {
    await trx.rollback();
    require('../models/db').connection = database;
  });
  afterAll(() => database.destroy());

  test('puts each dollar in its Eastern month, through today', async () => {
    const feed = await bankingCharts('6m', NOW);
    expect([feed.unit, feed.unfinished]).toEqual(['month', true]);
    expect(feed.buckets.map((b) => [b.start, b.in, b.out])).toEqual([
      ['2031-02-01', 100, 40], ['2031-03-01', 0, 0], ['2031-04-01', 0, 0], ['2031-05-01', 0, 0], ['2031-06-01', 0, 2], ['2031-07-01', 300.25, 368.5],
    ]);
  });

  test('names what it was spent on, and the names and fees add up to what went out', async () => {
    const feed = await bankingCharts('6m', NOW);
    expect(feed.categories).toEqual([{ name: 'Payroll', total: 300 }, { name: 'Synthetic supplies', total: 100 }, { name: null, total: 5.5 }]);
    expect(feed.stripeFees).toBe(5);
    expect(feed.categories.reduce((all, c) => all + c.total, feed.stripeFees)).toBe(feed.buckets.reduce((all, b) => all + b.out, 0));
  });
});
