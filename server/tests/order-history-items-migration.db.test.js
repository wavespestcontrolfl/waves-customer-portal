// Migration 20261227231000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('order history supplies and tools (real PG)', () => {
  const migration = require('../models/migrations/20261227231000_order_history_supplies_and_tools');
  const MATCH = "name ~* '4x.*indicator|mycorrhiz|hardware cloth|copper.*mesh|self.tapping|spider.*tool|trim removal'";
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    for (const table of ['products_catalog', 'equipment']) {
      await trx(table).whereRaw(MATCH).update({ name: trx.raw("'Renamed ' || id") });
    }
  });
  afterEach(async () => { await trx.rollback(); });
  const found = (table) => trx(table).whereRaw(MATCH).select('*');

  test('adds five products and two tools once, with no made-up count', async () => {
    await migration.up(trx);
    await migration.up(trx);
    const products = await found('products_catalog');
    const tools = await found('equipment');
    expect(products).toHaveLength(5);
    expect(tools).toHaveLength(2);
    expect(products.every((row) => row.active && row.inventory_on_hand === null && row.customer_visibility === 'internal_only')).toBe(true);
    expect(tools.every((row) => row.status === 'active' && row.current_hours === null)).toBe(true);
  });

  test('only the two with unread labels are hidden from technicians', async () => {
    await migration.up(trx);
    const hidden = (await found('products_catalog')).filter((row) => !row.tech_selectable).map((row) => row.name);
    expect(hidden.sort()).toEqual(['4X Surfactant + Spray Pattern Indicator', 'DYNOMYCO Mycorrhizae (granular)']);
  });

  test('leaves an item the office already lists', async () => {
    await trx('products_catalog').insert({ name: 'Stuf-Fit Copper Mesh', category: 'supplies', active: false });
    await trx('equipment').insert({ name: 'Spider access tool', category: 'tool', status: 'retired' });
    await migration.up(trx);
    expect((await found('products_catalog')).filter((row) => /copper/i.test(row.name)).map((row) => row.name)).toEqual(['Stuf-Fit Copper Mesh']);
    expect((await found('equipment')).filter((row) => /spider/i.test(row.name)).map((row) => row.name)).toEqual(['Spider access tool']);
  });
});
