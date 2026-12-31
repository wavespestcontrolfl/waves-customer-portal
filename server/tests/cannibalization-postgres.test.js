// Real SQL on a disposable database. Skips without DATABASE_URL.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.fn = { now: () => db.connection.fn.now() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const cannibalization = require('../services/seo/cannibalization');
const { etDateString, addETDays } = require('../utils/datetime-et');

const SITE = 'example.test';
const OTHER = 'other.test';

describeDb('overlap flags', () => {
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
    await trx('gsc_query_page_map').del();
    await trx('seo_cannibalization_flags').del();
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  const seen = (query, page, impressions, { domain = SITE, daysAgo = 3 } = {}) => {
    const day = etDateString(addETDays(new Date(), -daysAgo));
    return trx('gsc_query_page_map').insert({ query, page_url: `https://${domain}/${page}/`, domain, date_from: day, date_to: day, impressions, clicks: 1 });
  };
  const flag = (query, domain = SITE, status = 'open') => trx('seo_cannibalization_flags')
    .insert({ query, domain, status, urls: '[]', impressions_split: '{}', clicks_split: '{}' });
  const flags = async () => (await trx('seo_cannibalization_flags').orderBy(['domain', 'query'])).map((row) => [row.domain, row.query, row.status]);

  test('an overlap found again stays open, and one that is gone is resolved', async () => {
    await flag('ants');
    await flag('roaches');
    await seen('ants', 'a', 50);
    await seen('ants', 'b', 50);
    await seen('roaches', 'a', 95);
    await seen('roaches', 'b', 12);
    expect(await cannibalization.detect()).toEqual({ flagged: 1, resolved: 1 });
    expect(await flags()).toEqual([[SITE, 'ants', 'open'], [SITE, 'roaches', 'resolved']]);
    expect(await trx('seo_cannibalization_flags').where({ query: 'ants' }).first()).toMatchObject({
      impressions_split: { 'https://example.test/a/': 50, 'https://example.test/b/': 50 }, winner_clicks: 1, total_waste_impressions: 50,
    });
  });

  test('a site with no search numbers for a week keeps its flags', async () => {
    await flag('ants');
    await flag('ants', OTHER);
    await seen('ants', 'a', 100);
    await seen('ants', 'a', 100, { domain: OTHER, daysAgo: 12 });
    expect(await cannibalization.detect()).toEqual({ flagged: 0, resolved: 1 });
    expect(await flags()).toEqual([[SITE, 'ants', 'resolved'], [OTHER, 'ants', 'open']]);
  });

  test('a run for one site leaves the flags of the others alone', async () => {
    await flag('ants');
    await flag('ants', OTHER);
    await seen('ants', 'a', 100);
    await seen('ants', 'a', 100, { domain: OTHER });
    expect(await cannibalization.detect(SITE)).toEqual({ flagged: 0, resolved: 1 });
    expect(await flags()).toEqual([[SITE, 'ants', 'resolved'], [OTHER, 'ants', 'open']]);
  });

  test('an overlap that comes back opens a new flag', async () => {
    await flag('ants', SITE, 'resolved');
    await seen('ants', 'a', 50);
    await seen('ants', 'b', 50);
    expect(await cannibalization.detect()).toEqual({ flagged: 1, resolved: 0 });
    expect((await flags()).map((row) => row[2]).sort()).toEqual(['open', 'resolved']);
  });
});
