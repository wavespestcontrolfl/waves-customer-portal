// Migration 20270101150000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('automatic reorder moves from Taurus to Navigator (real PG)', () => {
  const migration = require('../models/migrations/20270101150000_navigator_replaces_taurus_reorder');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  // The two rows as production held them on 2027-01-01.
  const rolledBack = async (work, { navigatorStock = null, taurusReorders = true } = {}) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', ['Taurus SC', 'Navigator SC']).update({ active: false });
      const [vendor] = await trx('vendors').insert({ name: 'Synthetic Supply' }).returning('id');
      const row = (name, more) => trx('products_catalog').insert({ name, category: 'termiticide', active: true, inventory_unit: 'fl_oz', ...more }).returning('id').then(([{ id }]) => id);
      const taurus = await row('Taurus SC', { inventory_on_hand: 0, low_stock_threshold: 82, reorder_quantity: 78, auto_reorder_enabled: taurusReorders, auto_reorder_vendor_id: vendor.id });
      const navigator = await row('Navigator SC', { inventory_on_hand: navigatorStock, auto_reorder_enabled: false });
      const request = (status) => trx('product_restock_requests').insert({ product_id: taurus, requested_quantity: 78, unit: 'fl_oz', status, source: 'auto_reorder' }).returning('id').then(([{ id }]) => id);
      const read = (id) => trx('products_catalog').where({ id }).first();
      await work({ trx, taurus, navigator, request, read, vendor: vendor.id });
      throw rollback;
    })).rejects.toBe(rollback);
  };

  test('Navigator takes the store, the limit and the amount, and starts counted at 0; Taurus keeps its stock and stops', () => rolledBack(async ({ trx, taurus, navigator, request, read, vendor }) => {
    const open = await request('open');
    await migration.up(trx);
    expect(await read(taurus)).toMatchObject({ active: true, auto_reorder_enabled: false, inventory_on_hand: '0.0000' });
    expect(await read(navigator)).toMatchObject({
      auto_reorder_enabled: true, auto_reorder_vendor_id: vendor, inventory_on_hand: '0.0000', inventory_unit: 'fl_oz', low_stock_threshold: '82.0000', reorder_quantity: '78.0000',
    });
    expect((await trx('product_restock_requests').where({ id: open }).first()).status).toBe('cancelled');
    const audits = () => trx('audit_log').where({ action: 'migration:20270101150000_navigator_replaces_taurus_reorder', resource_id: navigator });
    expect(await audits()).toHaveLength(1);
    await migration.up(trx); // a second run finds Taurus already off and changes nothing
    expect(await audits()).toHaveLength(1);
  }));

  test('a Navigator count on file stays, and a Taurus request the store already has is left alone', () => rolledBack(async ({ trx, navigator, request, read }) => {
    const ordered = await request('ordered');
    await migration.up(trx);
    expect((await read(navigator)).inventory_on_hand).toBe('40.0000');
    expect((await trx('product_restock_requests').where({ id: ordered }).first()).status).toBe('ordered');
  }, { navigatorStock: 40 }));

  test('changes nothing once the office has turned the Taurus reorder off itself', () => rolledBack(async ({ trx, navigator, read }) => {
    await migration.up(trx);
    expect(await read(navigator)).toMatchObject({ auto_reorder_enabled: false, inventory_on_hand: null });
  }, { taurusReorders: false }));
});
