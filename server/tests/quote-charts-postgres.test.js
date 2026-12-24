// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// The Quotes cards: medians by month, booked share by speed, and each decided estimate once in the month it was decided.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

postgres('Quotes charts against migrated PostgreSQL', () => {
  // A year no migration seed writes leads or estimates in.
  const NOW = new Date('2003-06-20T16:00:00Z');
  let database;
  let trx;
  let charts;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (!local || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    charts = require('../services/quote-charts');
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const lead = (first_contact_at, response_time_minutes, status = 'contacted', fields = {}) => ({
    id: randomUUID(), first_name: 'Synthetic', last_name: 'Fixture', phone: `+1202555${String(Math.floor(Math.random() * 9000) + 1000)}`, first_contact_at, response_time_minutes, status, ...fields,
  });

  test('speed: the median of each month, and the booked share of each speed', async () => {
    const [first, ...rest] = INTERNAL_TEST_CUSTOMERS[0].split(' ');
    await trx('leads').insert([
      lead('2003-06-02T15:00:00Z', 10, 'won'), lead('2003-06-03T15:00:00Z', 15), lead('2003-06-04T15:00:00Z', 200, 'won'), lead('2003-06-05T15:00:00Z', null),
      // 11 PM ET on May 31 is June in UTC and must stay in May.
      lead('2003-06-01T03:00:00Z', 5000),
      lead('2003-06-06T15:00:00Z', 1, 'spam'), lead('2003-06-06T15:00:00Z', 1, 'won', { first_name: first, last_name: rest.join(' ') }), lead('2002-06-30T15:00:00Z', 1, 'won'),
    ]);
    const { months, booked, reach } = await charts.speedToLead(NOW);
    expect(months).toHaveLength(12);
    expect(months.slice(-2)).toEqual([{ month: '2003-05-01', minutes: 5000, leads: 1 }, { month: '2003-06-01', minutes: 15, leads: 3 }]);
    expect(booked).toEqual([{ key: 'min15', leads: 2, won: 1 }, { key: 'hour', leads: 0, won: 0 }, { key: 'day', leads: 1, won: 1 }, { key: 'later', leads: 1, won: 0 }]);
    expect(reach.cohort + reach.notJudged).toBe(5);
    expect(reach.withinMinutes).toBe(15);
  });

  test('results: each decided estimate once, a booked-another-way one as accepted without dollars', async () => {
    const estimate = (status, fields) => ({ id: randomUUID(), token: randomUUID(), customer_name: 'Synthetic Fixture', status, monthly_total: 10, onetime_total: 30, created_at: '2003-05-01T15:00:00Z', updated_at: '2003-05-01T15:00:00Z', ...fields });
    await trx('estimates').insert([
      estimate('accepted', { sent_at: '2003-06-01T15:00:00Z', viewed_at: '2003-06-02T15:00:00Z', accepted_at: '2003-06-03T15:00:00Z' }),
      estimate('expired', { expires_at: '2003-06-05T15:00:00Z' }), estimate('expired', { expires_at: '2003-06-06T15:00:00Z', disposition: 'converted_other_path' }),
      estimate('declined', { sent_at: '2003-05-28T15:00:00Z', declined_at: '2003-05-31T15:00:00Z' }),
      estimate('expired', { expires_at: '2003-06-30T15:00:00Z' }), estimate('accepted', { accepted_at: '2003-06-04T15:00:00Z', archived_at: '2003-06-05T15:00:00Z' }),
      estimate('accepted', { accepted_at: '2003-06-04T15:00:00Z', customer_name: INTERNAL_TEST_CUSTOMERS[0] }), estimate('draft', {}),
    ]);
    const { months, steps } = await charts.estimateResults(NOW);
    const none = { count: 0, value: 0 };
    expect(months.slice(-2)).toEqual([
      { month: '2003-05-01', accepted: none, expired: none, declined: { count: 1, value: 150 } },
      { month: '2003-06-01', accepted: { count: 2, value: 150 }, expired: { count: 1, value: 150 }, declined: none },
    ]);
    expect(steps).toEqual({ sent: 2, viewed: 1, accepted: 1 });
  });
});
