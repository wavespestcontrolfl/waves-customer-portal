// Real migrated PostgreSQL, synthetic pages, rolled back after every test. Runs in the existing DB-gated CI step.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.fn = { now: () => db.connection.fn.now() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const contentDecay = require('../services/seo/content-decay');
const { etDateString, addETDays } = require('../utils/datetime-et');

const URL_ = 'https://example.test/sample-page/';

describeDb('content decay alerts', () => {
  let database;
  let trx;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('gsc_pages').del();
    await trx('seo_content_decay_alerts').del();
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  // One row stands for a whole 30-day period.
  const month = (daysAgo, clicks, impressions) => trx('gsc_pages')
    .insert({ page_url: URL_, domain: 'example.test', date: etDateString(addETDays(new Date(), -daysAgo)), clicks, impressions, position: 5 });
  const alert = (type, before, status = 'open') => trx('seo_content_decay_alerts')
    .insert({ url: URL_, alert_type: type, previous_value: before, current_value: 1, change_pct: -50, status });
  const alerts = async () => (await trx('seo_content_decay_alerts').orderBy('alert_type').orderBy('previous_value'))
    .map((row) => [row.alert_type, Number(row.previous_value), row.status]);

  test('a fall opens an alert, and the next run opens no second one', async () => {
    await month(45, 100, 1000);
    await month(10, 50, 1000);
    expect(await contentDecay.detect()).toEqual({ alerts: 1, resolved: 0 });
    expect(await contentDecay.detect()).toEqual({ alerts: 0, resolved: 0 });
    expect(await alerts()).toEqual([['traffic_drop', 100, 'open']]);
  });

  test('a page back within a fifth of its clicks before the fall is resolved, however few it had last month', async () => {
    await alert('traffic_drop', 100);
    await month(45, 3, 1000);
    await month(10, 80, 1000);
    expect(await contentDecay.detect()).toEqual({ alerts: 0, resolved: 1 });
    expect(await alerts()).toEqual([['traffic_drop', 100, 'resolved']]);
  });

  test('a page that settled at its lower level stays open', async () => {
    await alert('traffic_drop', 100);
    await month(45, 50, 1000);
    await month(10, 79, 1000);
    expect(await contentDecay.detect()).toEqual({ alerts: 0, resolved: 0 });
    expect(await alerts()).toEqual([['traffic_drop', 100, 'open']]);
  });

  test('clicks and impressions recover apart, and an alert someone dismissed is left alone', async () => {
    await alert('traffic_drop', 100);
    await alert('impression_drop', 1000);
    await alert('impression_drop', 900, 'dismissed');
    await month(45, 50, 700);
    await month(10, 50, 700);
    expect(await contentDecay.detect()).toEqual({ alerts: 0, resolved: 1 });
    expect(await alerts()).toEqual([['impression_drop', 900, 'dismissed'], ['impression_drop', 1000, 'resolved'], ['traffic_drop', 100, 'open']]);
  });

  test('a page with no recent traffic data stays open', async () => {
    await alert('traffic_drop', 100);
    await month(45, 100, 1000);
    expect(await contentDecay.detect()).toEqual({ alerts: 0, resolved: 0 });
  });

  test('a page that recovered and then fell from a new high gets a new alert with that high', async () => {
    await alert('traffic_drop', 100);
    await month(45, 200, 1000);
    await month(10, 120, 1000);
    expect(await contentDecay.detect()).toEqual({ alerts: 1, resolved: 1 });
    expect(await alerts()).toEqual([['traffic_drop', 100, 'resolved'], ['traffic_drop', 200, 'open']]);
  });
});
