// The ring for a broken job or look-up (broken-work-alert.js) and the morning email line, through PostgreSQL and the
// real notification service. Every write is rolled back. Skips without DATABASE_URL.
let mockTrx = null;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockTrx[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockTrx[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: async () => ({ ok: true }) }));
const mockBanner = jest.fn();
jest.mock('../services/bell-banners', () => ({ ...jest.requireActual('../services/bell-banners'), bannerAfterWrite: (...args) => mockBanner(...args) }));

const knex = require('knex');
const { runBrokenWorkAlert, RING_JOBS, DEDUPE_KEY, BANNER_KIND } = require('../services/broken-work-alert');
const { runBrokenLookupsCheck, STATE_KEY } = require('../services/broken-lookups-check');
const { checkBrokenLookups } = require('../services/morning-ops-audit-checks')._private;
const { getRegisteredCronJobs } = require('../utils/registered-cron-jobs');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const NOW = new Date('2026-12-30T15:05:00Z');
const failing = (job, failures = 2) => ({
  job, state: 'failing', consecutive_failures: failures, last_error: 'could not text Pat Sample 941-555-0100',
  last_started_at: new Date(NOW - 5 * 60000).toISOString(), last_success_at: new Date(NOW - 26 * 3600000).toISOString(),
});
const look = (...jobs) => runBrokenWorkAlert({ now: NOW, readHealth: async () => ({ jobs }) });

test('every job that rings is a job the scheduler runs, listed once', () => {
  const names = Object.values(RING_JOBS).flat();
  const { exact } = getRegisteredCronJobs();
  expect(names.filter((name) => !exact.has(name))).toEqual([]);
  expect(new Set(names).size).toBe(names.length);
  // Both checks are on the scheduler and have a job_health row of their own.
  for (const name of ['broken-lookups-check', 'broken-work-alert']) expect(exact.has(name)).toBe(true);
  const scheduler = require('fs').readFileSync(require.resolve('../services/scheduler'), 'utf8');
  expect(scheduler).toMatch(/Failing jobs check failed[\s\S]{0,120}brokenLookupsTick\(\)/);
  expect(scheduler).toMatch(/External heartbeat watch tick failed[\s\S]{0,120}brokenWorkTick\(\)/);
});

describeDb('broken work alert (PostgreSQL)', () => {
  let database;
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    mockTrx = await database.transaction();
    await mockTrx('system_settings').where({ key: STATE_KEY }).del();
    await mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [DEDUPE_KEY]).del();
    mockBanner.mockReset();
  });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  const rows = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [DEDUPE_KEY]);
  const rings = () => mockBanner.mock.calls.filter(([written]) => written && !written.suppressed && (!written.deduped || written.rung)).length;
  const lookupsBreak = (...names) => runBrokenLookupsCheck({ ask: async (name) => !names.includes(name), wait: async () => {}, now: () => NOW });

  test('a job that touches money rings once, a second one rings again, and it closes itself when both work', async () => {
    await look(failing('billing-monthly'));
    await look(failing('billing-monthly', 3));
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ title: 'System — fix billing monthly', read_at: null, done_at: null });
    expect(JSON.stringify(row)).not.toMatch(/Pat Sample|555-0100/);
    expect(rings()).toBe(1);
    expect(mockBanner.mock.calls[0][1].metadata.triggerKey).toBe(BANNER_KIND);

    await look(failing('billing-monthly', 4), failing('appointment-reminders'));
    expect((await rows())[0].title).toBe('System — fix 2 broken jobs');
    expect(rings()).toBe(2);

    expect(await look()).toEqual([]);
    expect((await rows())[0].done_at).not.toBeNull();
    await look(failing('billing-monthly'));
    expect(rings()).toBe(3);
  });

  test('one failure, or a job that touches none of the three, rings nobody', async () => {
    expect(await look(failing('billing-monthly', 1), failing('restaurant-prospect-sync', 9))).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test('a broken look-up is in the morning email until it works; only one that touches customers, money or the schedule rings', async () => {
    expect((await checkBrokenLookups(mockTrx)).items).toEqual([]);
    await lookupsBreak('get_lost_analysis');
    expect((await checkBrokenLookups(mockTrx)).items).toEqual([expect.objectContaining({ title: "1 Ask Waves look-up broken, on Claude's list", detail: 'lost analysis' })]);
    expect(await look()).toEqual([]);

    await lookupsBreak('get_lost_analysis', 'get_schedule_view');
    expect(await look()).toEqual(['lookup:get_schedule_view']);
    expect((await rows())[0].title).toBe('System — fix the schedule view look-up');

    await lookupsBreak();
    expect((await checkBrokenLookups(mockTrx)).items).toEqual([]);
    expect(await look()).toEqual([]);
    expect((await rows())[0].done_at).not.toBeNull();
  });
});
