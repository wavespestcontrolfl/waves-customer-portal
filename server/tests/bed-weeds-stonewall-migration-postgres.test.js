// 20270101130000 on real PostgreSQL: bed weed control moves to Stonewall, and what the office edited stays. All fixtures roll back.
jest.setTimeout(60000);
const url = process.env.REPAIR_TEST_DATABASE_URL;
const local = url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname) && /^\/waves_(test|qa_\w+)$/.test(new URL(url).pathname);
if (url && !local) throw new Error('This suite writes: it needs a local test database.');
const suite = local ? describe : describe.skip;
const migration = require('../models/migrations/20270101130000_bed_weeds_stonewall');
const sizes = require('../models/migrations/20270101141500_bed_weed_sizes_with_prices');
const plan = require('../models/migrations/20270101150000_bed_weed_plan_prices');
const { normalizeAreaAddOnPricingConfig } = require('../services/pricing-engine/area-addon-config');
const SERVICE_KEY = 'area_addon_bed_pre_emergent';
const OLD_NOTE = 'Snapshot 2.5TG, label 600 lb/acre per 12 months: 4 applications of 3.4 lb/1,000 sq ft, at least 60 days apart.';

suite('bed weed control moves to Stonewall', () => {
  let db;
  beforeAll(() => { db = require('knex')({ client: 'pg', connection: url, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await db?.destroy(); await require('../models/db').destroy(); });

  const rowsOf = (trx) => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': SERVICE_KEY }).select('p.*');
  const configOf = async (trx) => (await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).first('data')).data;
  const setBed = async (trx, item) => {
    const data = await configOf(trx);
    data.items.bed_pre_emergent = item;
    await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).update({ data: JSON.stringify(data) });
  };
  // The rows as they stood the day before.
  async function before(trx, { material = 10.32, tiers = [1000, 2000, 3500], note = OLD_NOTE } = {}) {
    await trx('products_catalog').where({ name: migration.PRODUCT_NAME }).del();
    const [product] = await trx('products_catalog').insert({ name: migration.PRODUCT_NAME, category: 'herbicide', active: true }).returning('id');
    const ids = (await rowsOf(trx)).map((row) => row.id);
    await trx('lawn_protocol_products').whereIn('id', ids).update({ product_id: null, product_name: 'Snapshot 2.5TG', rate_per_1000: 3.4, annual_counter: JSON.stringify({ maxApplications: 4, windowMonths: 12, minDaysApart: 60 }) });
    await trx('lawn_protocol_windows').where({ window_key: SERVICE_KEY }).update({ title: 'Bed pre-emergent (one-time add-on)' });
    await setBed(trx, { materialPer1000: material, setupMin: 6, minPer1000: 8, tiers });
    await trx('services').where({ service_key: SERVICE_KEY }).update({ name: 'Bed Pre-Emergent Weed Control', internal_notes: note, base_price: 99, price_range_min: 69, price_range_max: 199 });
    await trx('service_taxability').where({ service_key: SERVICE_KEY }).update({ service_label: 'Bed Pre-Emergent Weed Control' });
    return product.id;
  }
  async function rolledBack(run) {
    const trx = await db.transaction();
    try { await run(trx); } finally { await trx.rollback(); }
  }

  test('the prices, the protocol and the service move, and a second run changes nothing', () => rolledBack(async (trx) => {
    const productId = await before(trx);
    const audits = () => trx('pricing_config_audit').where({ changed_by: 'migration:20270101130000', config_key: 'area_addon_pricing' }).pluck('id');
    const already = (await audits()).length;
    const other = (await configOf(trx)).items.hardscape_weed;
    await migration.up(trx);
    await migration.up(trx);
    const { items } = await configOf(trx);
    expect(items.bed_pre_emergent).toEqual({ materialPer1000: 1.96, setupMin: 6, minPer1000: 8, tiers: [1000, 2000, 3500], ownVisitPrices: [149, 179, 219], addedPrices: [99, 129, 169] });
    expect(items.hardscape_weed).toEqual(other);
    const [row] = await rowsOf(trx);
    expect(row).toMatchObject({ product_id: productId, product_name: migration.PRODUCT_NAME, annual_counter: { maxApplications: 2, windowMonths: 12, minDaysApart: 112 } });
    expect(Number(row.rate_per_1000)).toBe(4);
    expect(await trx('lawn_protocol_windows').where({ window_key: SERVICE_KEY }).first('title', 'goal')).toEqual(migration.WINDOW);
    const service = await trx('services').where({ service_key: SERVICE_KEY }).first();
    expect([service.name, Number(service.base_price), Number(service.price_range_min), Number(service.price_range_max)]).toEqual(['One-Time Bed Weed Control', 149, 99, 219]);
    expect(await trx('service_taxability').where({ service_key: SERVICE_KEY }).pluck('service_label')).toEqual(['One-Time Bed Weed Control']);
    expect(await audits()).toHaveLength(already + 1);
  }));

  test('a cost or a note the office changed is left alone', () => rolledBack(async (trx) => {
    await before(trx, { material: 12, note: 'Ask Adam first.' });
    await migration.up(trx);
    expect((await configOf(trx)).items.bed_pre_emergent.materialPer1000).toBe(12);
    expect(await trx('services').where({ service_key: SERVICE_KEY }).first('internal_notes', 'price_range_max')).toMatchObject({ internal_notes: 'Ask Adam first.' });
  }));

  test.each([[10.32, 1.96], [12, 12]])('a changed size list (material %s) still ends with a price for each size', (material, after) => rolledBack(async (trx) => {
    await before(trx, { material, tiers: [1000, 2000, 3500, 5000] });
    await migration.up(trx);
    expect(normalizeAreaAddOnPricingConfig(await configOf(trx), { strict: false })).toMatchObject({ ok: false });
    await sizes.up(trx);
    const config = await configOf(trx);
    expect(normalizeAreaAddOnPricingConfig(config, { strict: false })).toMatchObject({ ok: true });
    expect(config.items.bed_pre_emergent).toEqual({ ...sizes.SIZES, materialPer1000: after, setupMin: 6, minPer1000: 8 });
  }));

  test.each([[[1000, 2000, 3500], [79, 89, 119]], [[1500, 3000, 3500], [89, 119, 119]]])('the plan price joins sizes %s, once', (tiers, planPrices) => rolledBack(async (trx) => {
    await before(trx, { tiers });
    for (const { up } of [migration, sizes, plan, plan]) await up(trx);
    const config = await configOf(trx);
    expect(config.items.bed_pre_emergent).toMatchObject({ planPrices });
    expect(normalizeAreaAddOnPricingConfig(config, { strict: false })).toMatchObject({ ok: true });
    expect(await trx('pricing_config_audit').where({ changed_by: 'migration:20270101150000' }).pluck('new_value').then((rows) => rows.filter((row) => JSON.stringify(row).includes(JSON.stringify(planPrices).slice(1, -1))).length)).toBeGreaterThan(0);
  }));

  test('prices the office set later are left alone', () => rolledBack(async (trx) => {
    await before(trx);
    await migration.up(trx);
    const edited = { ...(await configOf(trx)).items.bed_pre_emergent, addedPrices: [105, 135, 175] };
    await setBed(trx, edited);
    await sizes.up(trx);
    expect((await configOf(trx)).items.bed_pre_emergent).toEqual(edited);
  }));
});
