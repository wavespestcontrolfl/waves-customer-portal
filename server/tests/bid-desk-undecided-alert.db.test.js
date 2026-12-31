// The daily alert for bids with no decision (bid-desk/undecided-alert.js) through PostgreSQL and the real notification
// service. Every write runs in a transaction that is rolled back. Synthetic names only. Skips without DATABASE_URL.
let mockTrx = null;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockTrx[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockTrx[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockBanner = jest.fn();
jest.mock('../services/bell-banners', () => ({ ...jest.requireActual('../services/bell-banners'), bannerAfterWrite: (...args) => mockBanner(...args) }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const logger = require('../services/logger');
const { remindUndecidedBids, UNDECIDED_KEY } = require('../services/bid-desk/undecided-alert');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const NOW = new Date('2026-10-01T14:00:00Z'); // Thursday, 10 AM Eastern
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const later = (ms) => new Date(NOW.getTime() + ms);

describeDb('undecided bids alert (PostgreSQL)', () => {
  let database;
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    mockTrx = await database.transaction();
    await mockTrx('bid_opportunities').where({ status: 'new' }).update({ status: 'no_bid' });
    mockBanner.mockReset();
    logger.error.mockReset();
  });
  afterEach(async () => { expect(logger.error).not.toHaveBeenCalled(); await mockTrx.rollback(); });
  afterAll(() => database.destroy());

  const bid = async (over = {}) => (await mockTrx('bid_opportunities').insert({
    source: 'manual', status: 'new', project_title: `Sample Ridge ${randomUUID().slice(0, 4)}`, created_at: later(-2 * DAY), ...over,
  }).returning('*'))[0];
  const decide = (row, status = 'no_bid') => mockTrx('bid_opportunities').where({ id: row.id }).update({ status });
  const rows = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [UNDECIDED_KEY]);
  const rings = () => mockBanner.mock.calls.filter(([written]) => written && (!written.deduped || written.rung)).length;

  test('one alert names every waiting bid, soonest due first, and rings once a day', async () => {
    await bid({ project_title: 'Undated Plaza' });
    await bid({ project_title: 'Sample Ridge', due_at: later(9 * DAY), due_confirmed: true });
    expect(await remindUndecidedBids({ now: NOW })).toBe(2);
    await remindUndecidedBids({ now: later(HOUR) });
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ title: 'Estimates — 2 bids need a decision', body: 'Next is Sample Ridge, due Oct 10; 1 has no due date.', link: '/admin/bids', read_at: null, done_at: null });
    expect(row.detail).toContain('Undated Plaza');
    expect(rings()).toBe(1);

    await mockTrx('notifications').where({ id: row.id }).update({ done_at: later(2 * HOUR), done_by: 'person', read_at: later(2 * HOUR) });
    await remindUndecidedBids({ now: later(3 * HOUR) });
    expect((await rows())[0].done_at).not.toBeNull(); // Done stands for the day
    await remindUndecidedBids({ now: later(DAY) });
    expect(await rows()).toEqual([expect.objectContaining({ id: row.id, done_at: null, read_at: null })]);
    expect(rings()).toBe(2);
    expect(mockBanner.mock.calls[0][1].metadata.triggerKey).toBe('bids_undecided');
  });

  test('a decision updates the words quietly; the last one closes the alert, and a later bid rings again', async () => {
    const [one, two] = [await bid({ project_title: 'Sample Ridge' }), await bid({ project_title: 'Test Commons' })];
    await remindUndecidedBids({ now: NOW });
    await decide(one, 'bid');
    await remindUndecidedBids({ now: later(HOUR) });
    expect((await rows())[0]).toMatchObject({ title: 'Estimates — bid or no bid: Test Commons', body: 'No decision yet, due date not read.', link: `/admin/bids?bid=${two.id}` });
    await decide(two);
    expect(await remindUndecidedBids({ now: later(12 * HOUR) })).toBe(0); // closes at night too
    expect((await rows())[0].done_at).not.toBeNull();
    expect(rings()).toBe(1);

    const third = await bid({ created_at: later(3 * DAY) });
    await remindUndecidedBids({ now: later(5 * DAY) });
    expect((await rows())[0].done_at).toBeNull();
    expect(rings()).toBe(2);
    await decide(third);
    await remindUndecidedBids({ now: later(5 * DAY + HOUR) });
    expect((await rows())[0].done_at).not.toBeNull();
  });

  test('a new bid due within 2 days rings the same day, once, even after the day has rung', async () => {
    await bid({ project_title: 'Sample Ridge' });
    await remindUndecidedBids({ now: NOW });
    expect(rings()).toBe(1);
    await bid({ project_title: 'Rush Plaza', created_at: later(HOUR), due_at: later(20 * HOUR) });
    await bid({ project_title: 'Later Commons', created_at: later(HOUR), due_at: later(5 * DAY) }); // has its first day
    expect(await remindUndecidedBids({ now: later(HOUR) })).toBe(2);
    expect((await rows())[0]).toMatchObject({ title: 'Estimates — 2 bids need a decision', body: expect.stringContaining('Next is Rush Plaza, due Oct 2') });
    expect(rings()).toBe(2);
    await remindUndecidedBids({ now: later(2 * HOUR) });
    expect(rings()).toBe(2);
  });

  test('silent for a first-day, past-due, historical, decided or Check bid', async () => {
    await bid({ trade_unclear: true });
    await bid({ trade_unclear: true, created_at: later(-HOUR), due_at: later(20 * HOUR) }); // due within 2 days, still silent
    await bid({ created_at: later(-23 * HOUR) });
    await bid({ due_at: later(-HOUR) });
    await bid({ historical: true });
    await bid({ status: 'bid' });
    expect(await remindUndecidedBids({ now: NOW })).toBe(0);
    expect(await rows()).toEqual([]);
  });

  test.each([['before 8 AM', '2026-10-01T11:59:00Z'], ['from 6 PM', '2026-10-01T22:00:00Z'], ['on Sunday', '2026-10-04T14:00:00Z']])('no ring %s Eastern', async (_when, at) => {
    await bid();
    expect(await remindUndecidedBids({ now: new Date(at) })).toBe(1);
    expect(await rows()).toEqual([]);
  });
});
