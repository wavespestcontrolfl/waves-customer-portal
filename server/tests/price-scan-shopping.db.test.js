const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

d('Google Shopping on the real tables', () => {
  const NOW = new Date('2026-12-30T12:00:00Z');
  const ROLLBACK = new Error('rollback');
  let db;
  beforeAll(() => { process.env.GATE_PRICE_SCAN_SHOPPING = 'true'; db = require('../models/db'); });
  afterAll(async () => { delete process.env.GATE_PRICE_SCAN_SHOPPING; await db.destroy(); });

  test('keeps a price with its seller and changes no cost; pays once a day', async () => {
    const { runShopping, STORE } = require('../services/price-scan/shopping');
    await expect(db.transaction(async (trx) => {
      await trx('system_settings').where({ key: 'price_scan.shopping_asked_on' }).del();
      const [{ id }] = await trx('products_catalog').insert({
        name: 'Zorvex Test SC', category: 'Insecticide', active_ingredient: 'x', epa_reg_number: '1234-56', formulation: 'SC', active: true, container_size: '78 oz', unit_size_oz: 78,
      }).returning('id');
      const product = { product_id: id, name: 'Zorvex Test SC', productName: 'Zorvex Test SC', epaReg: '1234-56', quantity: '78 oz' };
      const items = [{ title: 'Zorvex Test SC 78 oz', seller: 'Store A', price: 60, currency: 'USD' }];
      const request = jest.fn(async (path, body) => {
        if (path.endsWith('/tasks_ready')) return { tasks: [{ result: [{ id: 't1', tag: `price-scan:${id}` }] }] };
        return body ? { tasks: body.map(() => ({ status_code: 20100 })) } : { tasks: [{ result: [{ items }] }] };
      });
      const run = (now) => runShopping([product], { conn: trx, now, client: { configured: true, request } });

      expect(await run(NOW)).toEqual({ read: 1, kept: 1, asked: 1 });
      expect(await run(NOW)).toEqual({ read: 1, kept: 0, asked: 0 }); // the same offer, the same day
      expect((await run(new Date('2026-12-31T12:00:00Z'))).asked).toBe(1);

      const [row] = await trx('price_snapshots').join('vendors', 'vendors.id', 'price_snapshots.vendor_id').where({ product_id: id }).select('price_snapshots.*', 'vendors.name');
      expect([row.name, row.metadata.seller, Number(row.price), row.requires_approval]).toEqual([STORE, 'Store A', 60, true]);
      expect((await trx('products_catalog').where({ id }).first()).best_price).toBeNull();
      throw ROLLBACK;
    })).rejects.toBe(ROLLBACK);
  });
});
