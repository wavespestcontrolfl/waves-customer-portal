// A booked powderpost beetle visit says which job it is: heat at the home, furniture sent to an outside chamber, or bare wood
// (Bora-Care). Prices a real quote, then runs the two paths that book it against the migrated PostgreSQL database, in a
// transaction that is rolled back (skips without DATABASE_URL; CI runs it). Synthetic data only.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000); // The first test loads the whole estimate page module.

let mockTrx;
jest.mock('../models/db', () => Object.assign((...args) => mockTrx(...args), {
  raw: (...args) => mockTrx.raw(...args), transaction: (work) => mockTrx.transaction(work), fn: { now: () => mockTrx.fn.now() },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const knexLib = require('knex');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
const { catalogLinkForProfile } = require('../services/slot-reservation')._internals;

const HEAT = { beetleItem: 'finished_trim', beetleAreaSqFt: 100, beetlePriceReviewed: true };
const FURNITURE = { beetleItem: 'furniture', beetleSubcontractCost: 400 };
const BARE_WOOD = { beetleItem: 'bare_floor', beetleAreaSqFt: 100 };
const JOBS = [
  ['heat', HEAT, 'powderpost_beetle', 600],
  ['furniture', FURNITURE, 'powderpost_beetle_furniture', 60],
  ['bare wood', BARE_WOOD, 'bora_care', null],
];

function estimateFor(options) {
  const quote = generateEstimate(translateV2CallToV1Input({ homeSqFt: 1400, lotSqFt: 7500, stories: 1 }, ['POWDERPOST_BEETLE'], options));
  const result = mapV1ToLegacyShape(quote);
  return { estimate_data: { result }, onetime_total: result.oneTime.total, monthly_total: 0, annual_total: 0, pricing_authority: 'SERVER', service_interest: 'Powderpost Beetle Treatment Service' };
}

(SKIP ? describe.skip : describe)('the library row a beetle job books', () => {
  let knex; let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => { trx = await knex.transaction(); mockTrx = trx; });
  afterEach(() => trx.rollback());

  test.each(JOBS)('online booking: %s', async (_name, options, serviceKey, minutes) => {
    const profile = resolveEstimateSlotProfile(estimateFor(options), { serviceMode: 'one_time' });
    const link = await catalogLinkForProfile(trx, profile);
    expect(link).toMatchObject({ service_key: serviceKey, ...(minutes && { default_duration_minutes: minutes }) });
  });

  test.each(JOBS)('office booking from the estimate: %s', async (_name, options, serviceKey, minutes) => {
    const [customer] = await trx('customers').insert({
      first_name: 'Test', last_name: 'Beetle', email: 'beetle-identity-test@example.com', phone: '+19415550143', address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211', active: true,
    }).returning('*');
    const { estimate_data: data, ...totals } = estimateFor(options);
    await trx('estimates').insert({ ...totals, estimate_data: JSON.stringify(data), customer_id: customer.id, status: 'accepted', token: 'synthetic-beetle-token', accepted_at: new Date() });

    const { route } = require('../routes/admin-customers').stack.find((layer) => layer.route?.path === '/:id/schedule-estimates');
    const body = await new Promise((resolve, reject) => {
      Promise.resolve(route.stack.at(-1).handle({ params: { id: customer.id } }, { json: resolve }, reject)).catch(reject);
    });
    const row = await trx('services').where({ service_key: serviceKey }).first('id');
    expect(body.estimates[0].lines).toEqual([expect.objectContaining({ serviceId: row.id, serviceKey, ...(minutes && { duration: minutes }) })]);
  });

  test('one active row still answers to the beetle engine key', async () => {
    const rows = await trx('services').where({ is_active: true }).whereRaw("engine_keys @> '[\"powderpost_beetle\"]'::jsonb").pluck('service_key');
    expect(rows).toEqual(['powderpost_beetle']);
  });

  test('no percentage discount on either row', async () => {
    const schedule = require('../routes/admin-schedule');
    const { lineExcludedFromPercentDiscount } = schedule;
    await schedule.primePercentDiscountExclusions();
    expect(['powderpost_beetle', 'powderpost_beetle_furniture'].map((key) => lineExcludedFromPercentDiscount(key))).toEqual([true, true]);
  });
});
