// Migration 20261228120000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Strobe 50WG and Empero (real PG)', () => {
  const migration = require('../models/migrations/20261228120000_strobe_50wg_empero');
  const { validateRule } = require('../services/service-report/lawn-watering-rule');
  const { PRODUCTS } = migration;
  const NAMES = PRODUCTS.map((entry) => entry.row.name);
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('approved_product_generics').whereIn('generic_name', PRODUCTS.map((entry) => entry.pairName || entry.row.name)).del();
      await trx('products_catalog').whereIn('name', [...NAMES, ...PRODUCTS.map((entry) => entry.brand)]).orWhereIn('epa_reg_number', PRODUCTS.map((entry) => entry.row.epa_reg_number))
        .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('vendors').whereIn('name', ['DoMyOwn', 'DIY Pest Control']).orWhereIn('code', [4, 13]).update({ name: trx.raw("name || ' (set aside)'"), code: null });
      await trx('vendors').insert([['DoMyOwn', 4], ['DIY Pest Control', 13]].map(([name, code]) => ({ name, code, type: 'online', active: true })));
      await trx('products_catalog').insert(PRODUCTS.map((entry) => ({ name: entry.brand, category: 'test', active: true })));
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();

  test.each([['Strobe 50WG', 'Heritage WDG', 132.37], ['Empero Herbicide', 'Sedgehammer', 61], ['Savitri Cockroach Gel Bait', 'Advion Evolution Cockroach Gel Bait', 29.85]])('%s is its own product, with its price, and an approved pair that is not bought', (name, brand, price) => rolledBack(async (trx) => {
    await migration.up(trx);
    const row = await product(trx, name);
    expect(row).toMatchObject({ active: true, best_vendor: 'DoMyOwn', needs_pricing: false, approved_for_service_report: false, customer_visibility: 'internal_only', auto_reorder_enabled: false });
    expect([Number(row.best_price), Number(row.inventory_on_hand || 0)]).toEqual([price, 0]);
    const entry = PRODUCTS.find((one) => one.row.name === name);
    if (entry.row.post_application_watering) expect(validateRule(row.post_application_watering)).toMatchObject({ valid: true, errors: [] });
    expect(await trx('approved_product_generics').where({ generic_name: entry.pairName || name })).toMatchObject([
      { product_name: brand, active: true, buy_ok: false, generic_product_id: row.id, product_id: (await product(trx, entry.brand)).id },
    ]);
  }));

  test('the brand gets the price that was compared, and keeps one it already has', () => rolledBack(async (trx) => {
    const { id } = await product(trx, 'Heritage WDG');
    const prices = () => trx('vendor_pricing').where({ product_id: id }).pluck('price');
    await migration.up(trx);
    expect((await prices()).map(Number)).toEqual([445.2]);
    await trx('vendor_pricing').where({ product_id: id }).update({ price: 400 });
    await migration.up(trx);
    expect((await prices()).map(Number)).toEqual([400]);
  }));

  test('Savitri was approved by name only: that pair is linked, and its names leave the brand', () => rolledBack(async (trx) => {
    const { id: brand } = await product(trx, 'Advion Evolution Cockroach Gel Bait');
    await trx('product_aliases').where({ alias_name: 'Savitri Cockroach Gel Bait' }).del();
    await trx('product_aliases').insert({ product_id: brand, alias_name: 'Savitri Cockroach Gel Bait' });
    await trx('approved_product_generics').insert({ product_name: 'Advion Evolution Cockroach Gel Bait', product_id: brand, generic_name: 'Atticus Savitri Cockroach Gel Bait', approved_on: '2026-11-26' });
    await migration.up(trx);
    const { id } = await product(trx, 'Savitri Cockroach Gel Bait');
    expect(await trx('approved_product_generics').where({ generic_name: 'Atticus Savitri Cockroach Gel Bait' }).pluck('generic_product_id')).toEqual([id]);
    expect(await trx('product_aliases').where({ alias_name: 'Savitri Cockroach Gel Bait' }).pluck('product_id')).toEqual([id]);
  }));

  test('a product the office already added keeps its row and gets the pair', () => rolledBack(async (trx) => {
    const [{ id }] = await trx('products_catalog').insert({ name: 'Empero 75', epa_reg_number: '91234-31', category: 'herbicide', active: true }).returning('id');
    await migration.up(trx);
    expect(await product(trx, 'Empero Herbicide')).toBeUndefined();
    expect((await trx('approved_product_generics').where({ generic_name: 'Empero Herbicide' }).first()).generic_product_id).toBe(id);
  }));
});
