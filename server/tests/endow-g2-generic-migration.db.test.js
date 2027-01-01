// Migration 20270101050000 and the Generics list on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));

(SKIP ? describe.skip : describe)('Endow G2 and the Generics list (real PG)', () => {
  const migration = require('../models/migrations/20270101050000_endow_g2_generic');
  const { validateRule } = require('../services/service-report/lawn-watering-rule');
  let database;
  let router;
  let trx;
  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockConnection = database;
    router = require('../routes/admin-inventory');
  }, 60000);
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    await trx('approved_product_generics').whereIn('generic_name', ['Endow G2', 'Zqgeneric']).del();
    await trx('products_catalog').whereIn('name', ['Heritage G', 'Endow G2']).orWhereIn('epa_reg_number', ['100-1323', '60063-76'])
      .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
    await trx('products_catalog').insert({ name: 'Heritage G', epa_reg_number: '100-1323', category: 'fungicide', active: true });
  });
  afterEach(async () => { await trx.rollback(); });

  const product = (name) => trx('products_catalog').where({ name }).first();
  const pairs = () => trx('approved_product_generics').where({ generic_name: 'Endow G2' });
  async function call(path, query = {}, techRole = 'admin') {
    const res = { json: jest.fn((body) => { res.body = body; return res; }) };
    await router.stack.find((l) => l.route?.path === path && l.route.methods.get).route.stack.at(-1).handle({ params: {}, query, techRole, technicianId: null }, res, (err) => { throw err; });
    return res.body;
  }
  const generics = async (search, techRole) => (await call('/', { stock: 'generics', photos: '1', search }, techRole)).products.map((p) => [p.name, p.genericFor]);

  test('it is its own product with no stock or price, and its pair waits for a price', async () => {
    await migration.up(trx);
    const row = await product('Endow G2');
    expect(row).toMatchObject({ active: true, needs_pricing: true, best_price: null, approved_for_service_report: false, customer_visibility: 'internal_only', auto_reorder_enabled: false });
    expect(Number(row.inventory_on_hand || 0)).toBe(0);
    expect(validateRule(row.post_application_watering)).toMatchObject({ valid: true, errors: [] });
    expect(await pairs()).toMatchObject([{ product_name: 'Heritage G', product_id: (await product('Heritage G')).id, generic_product_id: row.id, active: false, off_for_price: true, buy_ok: false }]);
    expect(await trx('product_limits').where({ product_id: row.id }).orderBy('limit_type').pluck('limit_type')).toEqual(['annual_max_apps', 'min_interval_days']);
  });

  test('a second run adds nothing, and what the office changed stays', async () => {
    await migration.up(trx);
    await pairs().update({ active: true });
    await trx('products_catalog').where({ name: 'Endow G2' }).update({ name: 'Endow' });
    const count = async () => (await Promise.all(['products_catalog', 'product_limits', 'approved_product_generics', 'audit_log'].map((table) => trx(table).count('* as n').first()))).map((row) => Number(row.n));
    const before = await count();
    await migration.up(trx);
    expect(await count()).toEqual(before);
    expect(await pairs().pluck('active')).toEqual([true]);
  });

  test('Generics lists a linked and a name-matched generic with its brand, never one off for its label, and its count agrees', async () => {
    await migration.up(trx);
    const before = (await call('/stats')).products.generics;
    await trx('products_catalog').insert({ name: 'Zqgeneric', category: 'test', active: true, tech_selectable: true });
    const brand = await product('Heritage G');
    await trx('approved_product_generics').insert({ product_name: 'Heritage G', product_id: brand.id, generic_name: 'Zqgeneric', approved_on: '2027-01-01' });
    expect(await generics('Endow')).toEqual([['Endow G2', [{ brand: 'Heritage G', on: false }]]]);
    expect(await generics('Zqgeneric', 'technician')).toEqual([['Zqgeneric', [{ brand: 'Heritage G', on: true }]]]);
    expect((await call('/stats')).products.generics).toBe(before + 1);
    await trx('approved_product_generics').where({ generic_name: 'Zqgeneric' }).update({ product_id: null, product_name: 'Zqbrand' });
    expect(await generics('Zqgeneric')).toEqual([['Zqgeneric', [{ brand: 'Zqbrand', on: true }]]]);
    // Switched off for its price, with no stock: gone from All, still a generic to check.
    await trx('approved_product_generics').where({ generic_name: 'Zqgeneric' }).update({ active: false, off_for_price: true });
    await trx('products_catalog').where({ name: 'Zqgeneric' }).update({ active: false });
    const listed = (await call('/', { stock: 'generics', photos: '1', listed: '1', limit: 200 })).products;
    expect(listed.find((p) => p.name === 'Zqgeneric')).toMatchObject({ genericFor: [{ brand: 'Zqbrand', on: false }] });
    expect((await call('/stats')).products.generics).toBe(before + 1);
    await trx('approved_product_generics').where({ generic_name: 'Zqgeneric' }).update({ active: false, off_for_price: false });
    expect(await generics('Zqgeneric')).toEqual([]);
    expect((await call('/stats')).products.generics).toBe(before);
  });
});
