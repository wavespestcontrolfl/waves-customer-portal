// Real migrated PostgreSQL, synthetic records, rolled back: the Local Services agent reads the schedule and keeps its state.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/ads/google-ads', () => ({ findPostalGeoTargets: async (zips) => Object.fromEntries(zips.map((z) => [z, `9${z}`])) }));
jest.mock('../services/ads/google-lsa-targets', () => ({
  ...jest.requireActual('../services/ads/google-lsa-targets'),
  readTargets: async () => ({ campaign: 'customers/1/campaigns/5', places: [{ resource: 'customers/1/campaignCriteria/5~1', geoId: '777' }], excluded: [], services: [], names: {} }),
  sendChange: jest.fn(async () => {}),
}));

const { runLsaGapFill, loadGapFillLines, workByDate } = require('../services/ads/lsa-gap-fill');
const { sendChange } = require('../services/ads/google-lsa-targets');

jest.setTimeout(120000);

postgres('the Local Services agent on real tables', () => {
  let database;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database.destroy(); });

  test('counts Matt\'s open places, aims at the area of a booked stop, saves it and tells it once', async () => {
    const trx = await database.transaction();
    mockConnection = trx;
    try {
      const id = randomUUID();
      await trx('customers').insert({ id, first_name: 'Pat', last_name: 'Synthetic', phone: '+12025550147', email: `${id}@example.invalid`, property_type: 'residential', zip: '34219' });
      await trx('scheduled_services').insert({ customer_id: id, scheduled_date: '2031-03-10', window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control', status: 'confirmed' });
      // A hold nobody confirmed, past its time: no work on the route.
      await trx('scheduled_services').insert({ scheduled_date: '2031-03-11', window_start: '09:00', window_end: '10:00', service_type: 'Termite Inspection', status: 'pending', reservation_expires_at: new Date(Date.now() - 3600000) });
      const now = new Date('2031-03-05T10:10:00Z');
      const state = await runLsaGapFill({ conn: trx, now, mode: 'shadow' });
      expect(state.plan.mattOpen).toBe(8 * 11 - 1); // eight Mondays to Thursdays, one stop
      expect(await workByDate(trx, ['2031-03-10', '2031-03-11'])).toEqual({ '2031-03-10': ['general'] });
      expect(state.plan.areas).toContain('north_river');
      expect(state.plan.zips).toContain('34219');
      expect(sendChange).toHaveBeenCalledWith(expect.any(Array), { checkOnly: true });
      process.env.GATE_LSA_GAP_FILL = 'shadow';
      expect(await loadGapFillLines({ conn: trx, now })).toEqual([expect.stringContaining('87 of them Matt\'s')]);
      expect(await loadGapFillLines({ conn: trx, now: new Date('2031-03-06T10:10:00Z') })).toEqual([]);
    } finally {
      delete process.env.GATE_LSA_GAP_FILL;
      await trx.rollback();
    }
  });
});
