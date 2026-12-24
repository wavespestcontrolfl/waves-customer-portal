// The "Didn't come off stock" list on real Postgres. Runs inside a transaction that is always rolled back.
const { randomUUID } = require('crypto');
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('products that did not come off stock (real PG)', () => {
  const { listMissedStock } = require('../services/missed-stock');
  const NOW = new Date('2026-12-24T17:00:00Z');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const customerId = randomUUID();
      await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Stock', phone: '+19995550123', address_line1: '100 Fixture', city: 'Bradenton', zip: '34202' });
      const product = async (row = {}) => (await trx('products_catalog').insert({ name: `Fixture ${randomUUID()}`, active: true, inventory_unit: 'lb', ...row }).returning('id'))[0].id;
      const visit = (day, deductions) => trx('service_records').insert({
        customer_id: customerId, service_date: day, service_type: 'Fixture Service', status: 'completed', structured_notes: JSON.stringify({ inventoryDeductions: deductions }),
      });
      const list = async () => (await listMissedStock({ conn: trx, now: NOW })).products;
      await work({ trx, product, visit, list });
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const miss = (productId, extra = {}) => ({ productId, status: 'not_deducted', amount: 20, amountUnit: 'lb', ...extra });

  test('lists each miss with its reason, and nothing that came off', () => rolledBack(async ({ product, visit, list }) => {
    const [a, b, c, d, ok] = [await product(), await product(), await product(), await product(), await product()];
    await visit('2026-12-20', [
      miss(a), miss(b, { amount: null, amountUnit: null }), miss(c, { inventoryUnit: 'bags' }), miss(d, { status: 'not_deducted_implausible' }),
      miss(ok, { status: 'deducted' }), miss(ok, { status: 'not_deducted_counted' }), miss(ok, { status: 'deducted_insufficient_stock' }),
    ]);
    const products = await list();
    const reason = (id) => products.find((p) => p.productId === id)?.visits.map((v) => v.reason);
    expect([reason(a), reason(b), reason(c), reason(d), reason(ok)]).toEqual([['never_counted'], ['no_amount'], ['unit'], ['too_large'], undefined]);
    expect(products.find((p) => p.productId === a).visits[0]).toMatchObject({ date: '2026-12-20', customer: 'Synthetic Stock', amount: 20, unit: 'lb' });
  }));

  test('a count after the visit clears it, and a later miss comes back', () => rolledBack(async ({ trx, product, visit, list }) => {
    const id = await product({ inventory_on_hand: 50 });
    await visit('2026-12-18', [miss(id)]);
    expect((await list()).find((p) => p.productId === id).visits).toHaveLength(1);
    await trx('product_inventory_movements').insert({
      product_id: id, movement_type: 'correction', quantity: 50, unit: 'lb', metadata: { source: 'owner_count', countedAt: '2026-12-20T15:00:00Z' },
    });
    expect((await list()).find((p) => p.productId === id)).toBeUndefined();
    await visit('2026-12-22', [miss(id)]);
    expect((await list()).find((p) => p.productId === id).visits.map((v) => v.date)).toEqual(['2026-12-22']);
  }));

  test('visits a count already covers never use up the list', () => rolledBack(async ({ trx, product, visit, list }) => {
    const [counted, open] = [await product(), await product()];
    await trx('product_inventory_movements').insert({
      product_id: counted, movement_type: 'correction', quantity: 50, unit: 'lb', metadata: { source: 'owner_count', countedAt: '2026-12-23T15:00:00Z' },
    });
    await visit('2026-12-22', Array.from({ length: 501 }, () => miss(counted)));
    await visit('2026-12-10', [miss(open)]);
    expect((await list()).map((p) => p.productId)).toContain(open);
  }));

  test('leaves out visits over 30 days old and retired products', () => rolledBack(async ({ product, visit, list }) => {
    const [old, retired] = [await product(), await product({ active: false })];
    await visit('2026-11-01', [miss(old)]);
    await visit('2026-12-20', [miss(retired)]);
    const ids = (await list()).map((p) => p.productId);
    expect(ids).not.toContain(old);
    expect(ids).not.toContain(retired);
  }));
});
