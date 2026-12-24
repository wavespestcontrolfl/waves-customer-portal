// The low-stock rule's reads on the migrated PostgreSQL (CI's DB-gated pass): the real 7-day demand, recorded use, what
// is on order and the verified pack size. Everything is written in one transaction that is rolled back.
const { randomUUID } = require('crypto');
const knex = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { buildStockOutlook, lowReason, stockChangeMark } = require('../services/procurement/stock-outlook');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(60000);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('stock outlook on PostgreSQL', () => {
  let conn;
  let trx;
  beforeAll(async () => {
    conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    trx = await conn.transaction();
  });
  afterAll(async () => {
    await trx?.rollback();
    await conn?.destroy();
  });

  test('booked pest visits, recorded use, the pack size and an order on its way each reach the answer', async () => {
    const add = async (fields) => (await trx('products_catalog').insert({ id: randomUUID(), active: true, category: 'Synthetic', ...fields }).returning('id'))[0].id;
    // The migrated catalog holds its own CrossCheck; only the first active row is the house mix's.
    expect(await trx('products_catalog').whereILike('name', 'lesco cross%check plus%').update({ active: false })).toBeGreaterThan(0);
    const cross = await add({ name: 'LESCO CrossCheck Plus', inventory_unit: 'gal', inventory_on_hand: 0.015, container_size: '1 gal' });
    const spot = await add({ name: 'Synthetic Spot Herbicide', inventory_unit: 'oz', inventory_on_hand: 0.1086, container_size: '10 oz' });
    const used = await add({ name: 'Synthetic Steady Liquid', inventory_unit: 'gal', inventory_on_hand: 3, container_size: '1 gal' });
    await trx('product_inventory_movements').insert([7, 14, 21, 28].map((days) => ({
      id: randomUUID(), product_id: used, movement_type: 'usage', quantity: -5, unit: 'gal', created_at: addETDays(new Date(), -days),
    })));
    const visit = (days) => ({ id: randomUUID(), service_type: 'Quarterly Pest Control', scheduled_date: etDateString(addETDays(new Date(), days)), status: 'confirmed', is_callback: false });
    // CI's database is shared: other suites hold booked pest visits of their own inside the window, and the outlook counts
    // every booked visit. So the need is measured as what this test's visits add to the need already there.
    const others = (await buildStockOutlook({ knex: trx })).get(cross).need;
    // Two visits inside the window (1.25 fl oz each) and one on day 8, outside it.
    await trx('scheduled_services').insert([visit(0), visit(6), visit(7)]);

    const before = await buildStockOutlook({ knex: trx });
    expect(before.get(cross)).toMatchObject({ onHand: 0.015, onOrder: 0, lowAt: 1 });
    expect(before.get(cross).need - others).toBeCloseTo(2.5 / 128, 4);
    expect(lowReason(before.get(cross), 0.015, 'gal')).toBe('upcoming');
    expect(before.get(spot)).toMatchObject({ need: 0, lowAt: 2.5 });
    expect(lowReason(before.get(spot), 0.1086, 'oz')).toBe('level');
    expect(before.get(used).lowAt).toBeGreaterThan(3);

    await trx('product_restock_requests').insert({ id: randomUUID(), product_id: cross, status: 'ordered', requested_quantity: 1, unit: 'gal' });
    const after = await buildStockOutlook({ knex: trx });
    expect(after.get(cross).onOrder).toBe(1);
    expect(lowReason(after.get(cross), 0.015, 'gal')).toBe('level');

    // Use on a visit (it can exceed the plan), a correction and an order change each move the mark; nothing else does.
    const move = (type) => trx('product_inventory_movements').insert({ id: randomUUID(), product_id: cross, movement_type: type, quantity: -1, unit: 'gal' });
    const start = await stockChangeMark(trx);
    expect(await stockChangeMark(trx)).toBe(start);
    await move('usage');
    const afterUse = await stockChangeMark(trx);
    expect(afterUse).not.toBe(start);
    await move('correction');
    const corrected = await stockChangeMark(trx);
    expect(corrected).not.toBe(afterUse);
    await trx('product_restock_requests').where({ product_id: cross }).update({ status: 'cancelled', updated_at: new Date(Date.now() + 1000) });
    expect(await stockChangeMark(trx)).not.toBe(corrected);
  });
});
