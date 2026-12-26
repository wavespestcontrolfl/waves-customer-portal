// Migration 20261226110000: every saved copy of Arena's old dose becomes 6.2 g (0.2203 oz) per 1,000 sq ft, once a year.
// Runs inside one transaction that is rolled back.
const knexFactory = require('knex');
const migration = require('../models/migrations/20261226110000_arena_once_a_year');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const parsed = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

describeDb('Arena once a year, through PostgreSQL', () => {
  let knex;
  let trx;
  beforeAll(async () => { knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL }); trx = await knex.transaction(); });
  afterAll(async () => { await trx.rollback(); await knex.destroy(); });

  const rows = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id').where('p.product_name', 'Arena 50 WDG')
    .select('p.id', 'p.rate_per_1000', 'p.gates', 'p.annual_counter', 'w.window_key', 'l.version');
  const audits = () => trx('lawn_protocol_audit_log').where({ action: migration.ACTION });

  // Back to the state before the migration, whether or not this database already ran it.
  beforeAll(async () => {
    for (const row of await rows()) {
      if (row.version !== '2026.10-v13' && row.window_key !== migration.SERVICE_KEY) continue;
      await trx('lawn_protocol_products').where({ id: row.id }).update({
        rate_per_1000: 0.147, rate_unit: 'oz', gates: JSON.stringify({ ...parsed(row.gates), annualMaxApps: 2 }),
        annual_counter: JSON.stringify({ maxApplications: 2, windowMonths: 12, minDaysApart: 56 }),
      });
    }
    const grubs = { site: 'turf_grubs', defaultRate: 0.29 };
    await trx('products_catalog').where({ name: 'Arena 50 WDG' }).update({
      default_rate_per_1000: 0.29, use_site_rates: JSON.stringify([{ site: migration.OLD.site, defaultRate: 0.147 }, grubs]),
    });
    const config = await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).first();
    const data = parsed(config.data);
    data.items.lawn_insect_spot.materialPer1000 = 1.09;
    await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).update({ data: JSON.stringify(data) });
    await audits().del();
    await migration.up(trx);
  });

  test('the program and the spot treatment take the new dose, once a year', async () => {
    const all = await rows();
    const v13 = all.filter((row) => row.version === '2026.10-v13');
    const addOn = all.filter((row) => row.window_key === migration.SERVICE_KEY);
    expect(v13.length).toBeGreaterThan(0);
    expect(addOn).toHaveLength(1);
    for (const row of [...v13, ...addOn]) {
      expect(Number(row.rate_per_1000)).toBe(0.2203);
      expect(parsed(row.annual_counter).maxApplications).toBe(1);
    }
    expect(v13.every((row) => parsed(row.gates).annualMaxApps === 1)).toBe(true);
    expect(parsed(addOn[0].annual_counter)).toEqual({ maxApplications: 1, windowMonths: 12 });
  });

  test('the catalog moves its chinch bug use and keeps the grub one', async () => {
    const product = await trx('products_catalog').where({ name: 'Arena 50 WDG' }).first();
    expect(Number(product.default_rate_per_1000)).toBe(0.2203);
    expect(parsed(product.use_site_rates)).toEqual([migration.CHINCH_USE, { site: 'turf_grubs', defaultRate: 0.29 }]);
  });

  test('the material cost moves, and a second run writes nothing', async () => {
    const config = await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).first();
    expect(parsed(config.data).items.lawn_insect_spot.materialPer1000).toBe(1.63);
    const before = (await audits()).length;
    await migration.up(trx);
    expect((await audits()).length).toBe(before);
  });
});
