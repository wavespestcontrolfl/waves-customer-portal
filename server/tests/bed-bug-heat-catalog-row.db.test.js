// Bed bug heat and hybrid work books its own catalog row (migration 20261228235700), on real Postgres.
// Everything runs inside one transaction per test that is always rolled back.
jest.mock('../models/db', () => {
  const state = { connection: null };
  return new Proxy((...args) => state.connection(...args), {
    get: (_, prop) => {
      if (prop === 'use') return (connection) => { state.connection = connection; };
      const value = state.connection?.[prop];
      return typeof value === 'function' ? value.bind(state.connection) : value;
    },
  });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

jest.setTimeout(60000);
// The quote made before 2026-12-29 was worked out with 20 minutes of driving. price-drive-time-12.test.js has the prices at today's 12.
require('../services/pricing-engine/constants').GLOBAL.DRIVE_TIME = 20;
const SKIP = !process.env.DATABASE_URL;
const CHEMICAL = { key: 'bed_bug_treatment', name: 'Bed Bug Treatment Service' };
const HEAT = { key: 'bed_bug_heat_treatment', name: 'Bed Bug Heat Treatment Service' };
// One room of 200 sq ft, light, ready, single-family home of 1,500 sq ft: the prices for a new quote, and for one made before
// the prices of 2026-12-29, which it keeps.
const SOLD = [['CHEMICAL', 549, CHEMICAL], ['HEAT', 1295, HEAT], ['HYBRID', 1545, HEAT]];
const SOLD_BEFORE = [['CHEMICAL', 449, CHEMICAL], ['HEAT', 1150, HEAT], ['HYBRID', 1400, HEAT]];

(SKIP ? describe.skip : describe)('bed bug heat work has its own catalog row (real PG)', () => {
  const migration = require('../models/migrations/20261228235700_bed_bug_heat_catalog_row');
  const db = require('../models/db');
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(async () => { if (knex) await knex.destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); db.use(trx); });
  afterEach(async () => { await trx.rollback(); });

  const service = (key) => trx('services').where({ service_key: key }).first();

  function quote(method, stamp = {}) {
    const { generateEstimate } = require('../services/pricing-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const engineResult = generateEstimate({
      homeSqFt: 1500, stories: 1, lotSqFt: 8000, propertyType: 'single_family', ...stamp,
      services: { bedBug: { method, rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily', equipment: 'INHOUSE', heatScope: 'ROOMS_ONLY', heatAreaSqFt: 200 } },
    });
    return { engineResult, result: mapV1ToLegacyShape(engineResult) };
  }
  // What an estimate saved before the key existed holds.
  const withoutKey = (data) => JSON.parse(JSON.stringify(data, (field, value) => (field === 'catalogServiceKey' ? undefined : value)));

  async function saveEstimate(estimateData, total) {
    const [customer] = await trx('customers').insert({ first_name: 'Synthetic', phone: '+19415550199' }).returning('id');
    const [estimate] = await trx('estimates').insert({
      customer_id: customer.id, status: 'accepted', onetime_total: total, monthly_total: 0, annual_total: 0,
      estimate_data: JSON.stringify(estimateData), token: `synthetic-${customer.id}`, service_interest: 'Bed Bug',
    }).returning('*');
    return estimate;
  }

  // The lines the New Appointment form books from.
  async function officeLines(estimate) {
    const router = require('../routes/admin-customers');
    const route = router.stack.find((layer) => layer.route?.path === '/:id/schedule-estimates').route;
    let payload;
    await route.stack.at(-1).handle({ params: { id: estimate.customer_id } }, { json: (value) => { payload = value; } }, (error) => { throw error; });
    return payload.estimates.find((row) => row.id === estimate.id).lines;
  }

  // The catalog row the customer's own acceptance stamps on the visit.
  function acceptedLink(estimate) {
    const profile = require('../services/estimate-slot-availability').resolveEstimateSlotProfile(estimate, { serviceMode: 'one_time' });
    return require('../services/slot-reservation').catalogLinkForProfile(trx, profile);
  }

  async function expectBooks(data, price, row) {
    const estimate = await saveEstimate(data, price);
    expect((await officeLines(estimate)).map((line) => [line.serviceKey, line.name, Number(line.price)])).toEqual([[row.key, row.name, price]]);
    expect(await acceptedLink(estimate)).toMatchObject({ service_key: row.key, name: row.name });
  }

  test.each(SOLD)('a new %s estimate at $%i books its own service', (method, price, row) => expectBooks(quote(method), price, row));
  test.each(SOLD_BEFORE)('a %s estimate saved before the key books the same service at the same price', (method, price, row) => (
    expectBooks(withoutKey(quote(method, { legacyBedBugPrices1228: true })), price, row)));

  const saved = (item) => ({ result: { oneTime: { total: 900, items: [], specItems: [{ price: 900, ...item }] } } });

  test('the oldest saved lines go by the name the estimator gave them, and a line that does not say stays on the bed bug row', async () => {
    await expectBooks(saved({ service: 'bed_bug_heat', name: 'Bed Bug (Heat)' }), 900, HEAT);
    expect(await acceptedLink(await saveEstimate(saved({ service: 'bed_bug_chemical', name: 'Bed Bug (Chemical)' }), 900))).toMatchObject({ service_key: CHEMICAL.key });
    await expectBooks(saved({ service: 'bed_bug', name: 'Bed Bug Service' }), 900, CHEMICAL);
    const [line] = await officeLines(await saveEstimate(saved({ name: 'Bed Bug Heat' }), 900));
    expect(line.serviceKey).toBe(HEAT.key);
  });

  test('a visit booked on the old row before this change still finds its accepted heat price', async () => {
    const { matchServiceLine } = require('../services/completion-pricing');
    const { indexServicesForSchedule, scheduleLinesFromEstimate } = require('../routes/admin-customers')._private;
    const estimate = await saveEstimate(saved({ service: 'bed_bug', name: 'Bed Bug Heat Treatment — 1 room(s) — INHOUSE' }), 900);
    const lines = scheduleLinesFromEstimate(estimate, indexServicesForSchedule(await trx('services')), { includeSourceLines: true });
    const old = await service(CHEMICAL.key);
    const match = matchServiceLine({ service_id: old.id, service_key_snapshot: CHEMICAL.key, is_recurring: false }, lines);
    expect(match).toMatchObject({ status: 'matched', line: { serviceKey: HEAT.key } });
  });

  test('the row copies the live bed bug settings, and percent discounts stay off both', async () => {
    const [heat, chemical] = [await service(HEAT.key), await service(CHEMICAL.key)];
    const own = ['id', 'service_key', 'name', 'short_name', 'description', 'internal_notes', 'engine_keys', 'public_quote_selectable', 'created_at', 'updated_at',
      'service_name_snapshot', 'notes'];
    const settings = (row) => Object.fromEntries(Object.entries(row).filter(([column]) => !own.includes(column)));
    expect(settings(heat)).toEqual(settings(chemical));
    expect([heat.engine_keys, chemical.engine_keys]).toEqual([['bed_bug_heat'], ['bed_bug', 'bed_bug_chemical']]);
    expect(heat.public_quote_selectable).toBe(false);
    const profile = async (key) => settings(await trx('service_completion_profiles').where({ service_key: key }).first());
    expect(await profile(HEAT.key)).toEqual(await profile(CHEMICAL.key));
    const { buildPercentExclusionCatalog } = require('../routes/admin-schedule')._test;
    const verdicts = buildPercentExclusionCatalog(await trx('services').whereNotNull('engine_keys'));
    expect([verdicts.get(HEAT.key), verdicts.get(CHEMICAL.key)]).toEqual([true, true]);
  });

  test('the migration runs twice, rolls back without removing a row, and comes back', async () => {
    const before = [await service(HEAT.key), await service(CHEMICAL.key)];
    await migration.up(trx);
    expect([await service(HEAT.key), await service(CHEMICAL.key)]).toEqual(before);
    await migration.down(trx);
    expect(await service(HEAT.key)).toMatchObject({ id: before[0].id, is_active: false });
    expect((await service(CHEMICAL.key)).engine_keys).toEqual(['bed_bug', 'bed_bug_chemical', 'bed_bug_heat']);
    // Rolled back, the office form books heat on the bed bug row again.
    expect((await officeLines(await saveEstimate(quote('HEAT'), 1295))).map((line) => line.serviceKey)).toEqual([CHEMICAL.key]);
    await migration.up(trx);
    expect(await service(HEAT.key)).toMatchObject({ id: before[0].id, is_active: true });
    expect((await service(CHEMICAL.key)).engine_keys).toEqual(['bed_bug', 'bed_bug_chemical']);
  });

  test('a row the office made itself is left alone', async () => {
    await trx('services').where({ service_key: HEAT.key }).update({ name: 'Office heat', internal_notes: null, is_active: false });
    await migration.up(trx);
    await migration.down(trx);
    expect(await service(HEAT.key)).toMatchObject({ name: 'Office heat', is_active: false });
  });

  test('visit 2 books itself 14 days later at $0 on the same service, as it does for chemical', async () => {
    const saved = process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
    process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'true';
    try {
      const { ensurePackageFollowUpVisit } = require('../services/package-followup-booking');
      const shape = {};
      for (const row of [CHEMICAL, HEAT]) {
        const [customer] = await trx('customers').insert({ first_name: 'Synthetic', phone: '+19415550199' }).returning('id');
        const catalog = await service(row.key);
        const [primary] = await trx('scheduled_services').insert({
          customer_id: customer.id, scheduled_date: '2027-03-01', window_start: '09:00', window_end: '13:00', status: 'confirmed',
          service_type: row.name, service_id: catalog.id, service_key_snapshot: row.key, estimated_price: 1150,
        }).returning('*');
        const child = await ensurePackageFollowUpVisit({ trx, primary, cols: await trx('scheduled_services').columnInfo() });
        expect(child).toMatchObject({ service_id: catalog.id, service_key_snapshot: row.key, service_type: row.name });
        shape[row.key] = await trx('scheduled_services').where({ id: child.id })
          .first(trx.raw('scheduled_date::text as day'), 'window_start', 'window_end', 'status', 'followup_included', 'estimated_price', 'estimated_duration_minutes');
      }
      expect(shape[HEAT.key]).toEqual(shape[CHEMICAL.key]);
      expect(shape[HEAT.key]).toMatchObject({ day: '2027-03-15', followup_included: true });
      expect(Number(shape[HEAT.key].estimated_price)).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK; else process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = saved;
    }
  });
});
