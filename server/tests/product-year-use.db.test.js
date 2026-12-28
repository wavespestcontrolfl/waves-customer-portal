// What Other products says about a product's year on a visit: this property's own history, the picked rate on top, and never a refusal.
const { randomUUID } = require('crypto');
const { createLawnHistoryDb, fixture } = require('./helpers/lawn-history-db');
const { yearUseForProduct } = require('../services/product-card-facts');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

describeDb('yearUseForProduct', () => {
  let db;
  let knex;
  let home;
  let visit;
  beforeAll(async () => {
    db = await createLawnHistoryDb();
    knex = db.knex;
    for (const table of ['products_catalog', 'product_limits', 'property_application_history']) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [db.schema, table, table]);
    home = await fixture(knex);
    visit = await home.visit(0, { scheduled_date: '2026-12-26' });
  });
  afterAll(async () => { await db.dispose(); });

  async function product(name, limits, changes = {}) {
    const [row] = await knex('products_catalog').insert({ id: randomUUID(), name, active: true, ...changes }).returning('*');
    for (const limit of limits) await knex('product_limits').insert({ product_id: row.id, match_type: 'product', severity: 'hard_block', ...limit });
    return row;
  }
  const spray = (row, date, changes = {}) => knex('property_application_history').insert({
    customer_id: home.customerId, property_id: home.property.id, product_id: row.id, application_date: date, ...changes,
  });

  test('counts what this property had this year, says when it is used up, and leaves out the visit itself', async () => {
    const sample = await product('Sample yearly product', [{ limit_type: 'annual_max_apps', limit_value: 2, limit_unit: 'applications' }]);
    expect(await yearUseForProduct(knex, visit, sample.id)).toMatchObject({ text: '0 of 2 used this year', alert: null });
    await spray(sample, '2025-12-20');
    await spray(sample, '2026-03-01');
    expect(await yearUseForProduct(knex, visit, sample.id)).toMatchObject({ text: '1 of 2 used this year', alert: null });
    const record = await home.record(visit);
    await spray(sample, '2026-12-26', { service_record_id: record.id });
    expect(await yearUseForProduct(knex, visit, sample.id)).toMatchObject({ text: '1 of 2 used this year', alert: null });
    await spray(sample, '2026-08-01');
    expect(await yearUseForProduct(knex, visit, sample.id)).toMatchObject({ text: '2 of 2 used', alert: 'Yearly limit reached.' });
  });

  test('bifenthrin counts across brands on a lawn, the picked rate decides whether it goes over, and a home is not a lawn', async () => {
    const talak = await product('Atticus Talak 7.9 F', [], { epa_reg_number: '91234-145' });
    const crosscheck = await product('LESCO Crosscheck Plus', [], { epa_reg_number: '10404-120' });
    await spray(talak, '2026-05-01', { application_rate: 0.8, rate_unit: 'fl oz' });
    const at = (serviceType, ratePer1000) => yearUseForProduct(knex, { ...visit, service_type: serviceType }, crosscheck.id, { ratePer1000, unit: 'fl oz' });
    expect(await at('Lawn Care Service', 0.18)).toMatchObject({ text: '80% of the yearly amount used', alert: null });
    expect(await at('Lawn Care Service', 0.5)).toMatchObject({ text: '80% of the yearly amount used', alert: 'One more goes over the yearly limit.' });
    expect(await at('Quarterly Pest Control Service', 0.5)).toBeNull();
  });

  test('a yearly amount warns before the application that goes over it, and only what is recorded reads as used', async () => {
    const limits = require('../services/application-limits');
    const cap = { limit_type: 'annual_max_rate', limit_value: 3.3, limit_unit: 'oz/1000sf/year' };
    const armada = await product('Sample fungicide', [{ ...cap, severity: 'warning' }]);
    const strict = await product('Sample blocked product', [cap]);
    for (const row of [armada, strict]) {
      const at = (ratePer1000, unit = 'oz') => yearUseForProduct(knex, visit, row.id, { ratePer1000, unit });
      expect(await at(1.35)).toBeNull();
      await spray(row, '2026-02-01', { application_rate: 1.35, rate_unit: 'oz' });
      expect(await at(1.35)).toMatchObject({ text: '41% of the yearly amount used', alert: null });
      await spray(row, '2026-10-01', { application_rate: 1.35, rate_unit: 'oz' });
      expect(await at(1.35)).toMatchObject({ text: '82% of the yearly amount used', alert: 'One more goes over the yearly limit.' });
      expect(await at(38.3, 'g')).toMatchObject({ alert: 'One more goes over the yearly limit.' });
      expect(await at(0.6)).toMatchObject({ alert: null });
    }
    // A plan or a completion: a limit that only warns says so, and one that blocks still judges the record alone.
    const planned = { proposed: { ratePer1000: 1.35, unit: 'oz' }, proposal: true };
    expect(await limits.checkLimits(home.customerId, armada.id, '2026-12-26', knex, planned)).toMatchObject({ allowed: true, warnings: [{ type: 'annual_max_rate' }] });
    expect(await limits.checkLimits(home.customerId, strict.id, '2026-12-26', knex, planned)).toMatchObject({ allowed: true, warnings: [] });
  });

  test('a product with no yearly limit on file says nothing', async () => {
    expect(await yearUseForProduct(knex, visit, (await product('Sample bait', [])).id)).toBeNull();
  });
});
