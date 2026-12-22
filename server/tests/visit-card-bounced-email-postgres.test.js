'use strict';

/**
 * "Email bounced" on the visit card, against migrated PostgreSQL: the real
 * day and week schedule feeds, synthetic rows, rolled back after every test.
 */
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  ...jest.requireActual('../services/weather-forecast'),
  getDailyRainOutlookBounded: jest.fn(async () => null),
}));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('bounced email on the visit card (PostgreSQL)', () => {
  const DAY = '2041-04-02';
  const WEEK_START = '2041-04-01';
  const router = require('../routes/admin-schedule');
  const { markBouncedEmails } = require('../services/email-bounce-notice');
  const logger = require('../services/logger');
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function get(path, query) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.get);
    let payload;
    let failure;
    const res = { status() { return this; }, json(body) { payload = body; return this; } };
    await layer.route.stack.at(-1).handle({ query, params: {}, headers: {} }, res, (err) => { failure = err; });
    if (failure) throw failure;
    return payload;
  }

  async function visit({ email, status = 'confirmed' }) {
    const customerId = randomUUID();
    const id = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', email, phone: `fixture-${customerId.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', state: 'FL', zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    await trx('scheduled_services').insert({
      id, customer_id: customerId, scheduled_date: DAY, service_type: 'Quarterly Pest Control', status, window_start: '09:00', window_end: '10:00',
    });
    return { id, customer_id: customerId, status };
  }
  const suppress = (email, overrides = {}) => trx('email_suppressions').insert({
    email, suppression_type: 'bounce', status: 'active', group_key: null, ...overrides,
  });
  const address = () => `synthetic-${randomUUID().slice(0, 8)}@example.invalid`;
  async function flagged(row) {
    const copy = { ...row };
    await markBouncedEmails([copy], { dbh: trx });
    return copy.email_bounced === true;
  }

  test('the day and week feeds flag the bounced customer only', async () => {
    const bad = address();
    const bounced = await visit({ email: bad.toUpperCase() });
    const fine = await visit({ email: address() });
    await suppress(bad);

    const day = (await get('/', { date: DAY })).services;
    const week = (await get('/week', { start: WEEK_START })).days.flatMap((d) => d.services);
    for (const feed of [day, week]) {
      expect(feed.find((s) => s.id === bounced.id).emailBounced).toBe(true);
      expect(feed.find((s) => s.id === fine.id)).not.toHaveProperty('emailBounced');
    }
  });

  test.each([
    ['an unsubscribe', { suppression_type: 'unsubscribe' }],
    ['a spam complaint', { suppression_type: 'spam_complaint' }],
    ['a bounce that was cleared', { status: 'released' }],
  ])('%s is not flagged', async (_label, overrides) => {
    const email = address();
    const row = await visit({ email });
    await suppress(email, overrides);
    expect(await flagged(row)).toBe(false);
  });

  test.each(['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled'])('a %s visit is not flagged', async (status) => {
    const email = address();
    const row = await visit({ email, status });
    await suppress(email);
    expect(await flagged(row)).toBe(false);
  });

  test('it goes away once the email is changed, and a customer with no email is not flagged', async () => {
    const email = address();
    const row = await visit({ email });
    await suppress(email);
    expect(await flagged(row)).toBe(true);
    await trx('customers').where({ id: row.customer_id }).update({ email: address() });
    expect(await flagged(row)).toBe(false);
    await trx('customers').where({ id: row.customer_id }).update({ email: null });
    expect(await flagged(row)).toBe(false);
  });

  test('a Gmail address spelled with dots matches the same mailbox', async () => {
    const local = `synthetic${randomUUID().slice(0, 8)}`;
    const row = await visit({ email: `${local.slice(0, 4)}.${local.slice(4)}@gmail.com` });
    await suppress(`${local}@gmail.com`);
    expect(await flagged(row)).toBe(true);
  });

  test('one query for the whole feed; a failed lookup leaves the rows alone', async () => {
    const rows = [{ customer_id: randomUUID(), status: 'confirmed' }, { customer_id: randomUUID(), status: 'confirmed' }];
    let queries = 0;
    const count = () => { queries += 1; };
    trx.on('query', count);
    await markBouncedEmails(rows, { dbh: trx });
    expect(queries).toBe(1);

    const broken = () => { throw Object.assign(new Error('synthetic failure'), { code: 'XX000' }); };
    await expect(markBouncedEmails(rows, { dbh: broken })).resolves.toBe(rows);
    expect(rows.every((row) => !('email_bounced' in row))).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
