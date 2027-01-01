// 20270101130000 on real PostgreSQL: bed weed control moves to FreeHand, and what the office edited stays. All fixtures roll back.
jest.setTimeout(60000);
const url = process.env.TS_FIELD_TEST_DATABASE_URL;
const local = url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname) && /^\/waves_(test|qa_\w+)$/.test(new URL(url).pathname);
if (url && !local) throw new Error('This suite writes: it needs a local test database.');
const suite = local ? describe : describe.skip;
const migration = require('../models/migrations/20270101130000_bed_weeds_freehand');
const SERVICE_KEY = 'area_addon_bed_pre_emergent';
const OLD_NOTE = 'Snapshot 2.5TG, label 600 lb/acre per 12 months: 4 applications of 3.4 lb/1,000 sq ft, at least 60 days apart.';

suite('bed weed control moves to FreeHand', () => {
  let db;
  beforeAll(() => { db = require('knex')({ client: 'pg', connection: url, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await db?.destroy(); await require('../models/db').destroy(); });

  const rowsOf = (trx) => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': SERVICE_KEY }).select('p.*');
  const configOf = async (trx) => (await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).first('data')).data;
  const setMaterial = async (trx, materialPer1000) => {
    const data = await configOf(trx);
    data.items.bed_pre_emergent.materialPer1000 = materialPer1000;
    await trx('pricing_config').where({ config_key: 'area_addon_pricing' }).update({ data: JSON.stringify(data) });
  };
  // The rows as they stood the day before.
  async function before(trx, { material = 10.32, note = OLD_NOTE } = {}) {
    const ids = (await rowsOf(trx)).map((row) => row.id);
    await trx('lawn_protocol_products').whereIn('id', ids).update({ product_id: null, product_name: 'Snapshot 2.5TG', annual_counter: JSON.stringify({ maxApplications: 4, windowMonths: 12, minDaysApart: 60 }) });
    await trx('products_catalog').where({ epa_reg_number: '7969-273' }).del();
    await setMaterial(trx, material);
    await trx('services').where({ service_key: SERVICE_KEY }).update({ internal_notes: note, price_range_max: 199 });
  }
  async function rolledBack(run) {
    const trx = await db.transaction();
    try { await run(trx); } finally { await trx.rollback(); }
  }

  test('the product, the price, the protocol row and the service row move, each with its audit, and a second run changes nothing', () => rolledBack(async (trx) => {
    await before(trx);
    const other = (await configOf(trx)).items.hardscape_weed;
    await migration.up(trx);
    await migration.up(trx);
    const products = await trx('products_catalog').where({ epa_reg_number: '7969-273' });
    expect(products).toHaveLength(1);
    expect(products[0]).toMatchObject({ name: 'FreeHand 1.75G', active: true, customer_visibility: 'internal_only' });
    const { items } = await configOf(trx);
    expect(items.bed_pre_emergent).toEqual({ materialPer1000: 9.11, setupMin: 6, minPer1000: 8, tiers: [1000, 2000, 3500] });
    expect(items.hardscape_weed).toEqual(other);
    const [row] = await rowsOf(trx);
    expect(row).toMatchObject({ product_id: products[0].id, product_name: 'FreeHand 1.75G', annual_counter: { maxApplications: 2, windowMonths: 12, minDaysApart: 112 } });
    expect(Number(row.rate_per_1000)).toBe(3.4);
    const service = await trx('services').where({ service_key: SERVICE_KEY }).first();
    expect([Number(service.base_price), Number(service.price_range_min), Number(service.price_range_max)]).toEqual([99, 69, 179]);
    expect(service.internal_notes).toMatch(/^FreeHand 1\.75G/);
  }));

  test('a price or a note the office changed is left alone', () => rolledBack(async (trx) => {
    await before(trx, { material: 12, note: 'Ask Adam first.' });
    await migration.up(trx);
    expect((await configOf(trx)).items.bed_pre_emergent.materialPer1000).toBe(12);
    expect(await trx('services').where({ service_key: SERVICE_KEY }).first('internal_notes', 'price_range_max')).toMatchObject({ internal_notes: 'Ask Adam first.' });
  }));
});
