// Migrations 20261224120000 and 20261224121000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('In2Mix sachets and the station counts (real PG)', () => {
  const sachets = require('../models/migrations/20261224120000_in2mix_refill_sachet');
  const counts = require('../models/migrations/20261224121000_owner_station_counts');
  const { isCountCorrection } = require('../services/inventory-count-guard');
  const { classifyItem } = require('../services/purchase-receipts/receipt-processor');
  const TITLE = 'In2Care Mosquito Station In2Mix Refill Sachet (contains 25 refills) (QGCY)';
  const TRELONA = 'Trelona ATBS Bait Station';
  const HEXPRO = 'HexPro Termite Monitoring Baiting System';
  const GEL = 'Advion Ant Bait Gel';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('product_aliases').where({ alias_name: TITLE }).del();
      await trx('products_catalog').whereRaw('name ILIKE ?', ['%in2mix%']).orWhereRaw('name ILIKE ?', ['%inspection cartridge%']).orWhereIn('name', [TRELONA, HEXPRO, GEL]).update({ name: 'Renamed for this test' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const add = async (trx, row) => (await trx('products_catalog').insert({ active: true, ...row }).returning('id'))[0].id;
  const sachet = (trx) => trx('products_catalog').whereRaw('name ILIKE ?', ['%in2mix%']);

  test('adds the sachet once, stocked by the packet at $5.95, with the station label facts and no count', () => rolledBack(async (trx) => {
    await sachets.up(trx);
    await sachets.up(trx);
    const rows = await sachet(trx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ active: true, inventory_unit: 'each', epa_reg_number: '91720-1', inventory_on_hand: null, cost_unit: 'each' });
    expect([Number(rows[0].cost_per_unit), Number(rows[0].best_price)]).toEqual([5.95, 148.75]);
    expect(await trx('vendor_pricing').where({ product_id: rows[0].id })).toHaveLength(1);
  }));

  test('keeps the row the office has, with its stock, and only fills blanks', () => rolledBack(async (trx) => {
    const id = await add(trx, { name: 'In2Care In2Mix Refill Sachets', active: false, inventory_unit: 'each', inventory_on_hand: 12, container_size: '1 box' });
    await sachets.up(trx);
    const rows = await sachet(trx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, active: true, container_size: '1 box', epa_reg_number: '91720-1' });
    expect(Number(rows[0].inventory_on_hand)).toBe(12);
  }));

  test("SiteOne's line for a box is the sachet, never the station, and goes to the reader for its count", () => rolledBack(async (trx) => {
    await sachets.up(trx);
    const [{ id }] = await sachet(trx);
    expect(await classifyItem({ title: TITLE, quantity: 2 }, trx)).toMatchObject({ status: 'needs_size', productId: id });
  }));

  test('sets 11 Trelona and 6 HexPro stations, once, as physical counts', () => rolledBack(async (trx) => {
    const trelona = await add(trx, { name: TRELONA });
    const hexpro = await add(trx, { name: HEXPRO, inventory_unit: 'each', inventory_on_hand: 10 });
    await counts.up(trx);
    await counts.up(trx);
    const stock = await trx('products_catalog').whereIn('id', [trelona, hexpro]).orderBy('name', 'desc').select('inventory_on_hand', 'inventory_unit');
    expect(stock.map((row) => [Number(row.inventory_on_hand), row.inventory_unit])).toEqual([[11, 'each'], [6, 'each']]);
    const movements = await trx('product_inventory_movements').whereIn('product_id', [trelona, hexpro]);
    expect(movements).toHaveLength(2);
    expect(movements.every(isCountCorrection)).toBe(true);
  }));

  test('leaves a station whose stock moved since the count, or that is stocked in another unit', () => rolledBack(async (trx) => {
    const trelona = await add(trx, { name: TRELONA, inventory_unit: 'each', inventory_on_hand: 9 });
    const hexpro = await add(trx, { name: HEXPRO, inventory_unit: 'lb', inventory_on_hand: 3 });
    await trx('product_inventory_movements').insert({ product_id: trelona, movement_type: 'usage', quantity: 1, unit: 'each' });
    await counts.up(trx);
    const stock = await trx('products_catalog').whereIn('id', [trelona, hexpro]).orderBy('name', 'desc').pluck('inventory_on_hand');
    expect(stock.map(Number)).toEqual([9, 3]);
  }));

  test('counts the ant gel tube as 30 g and adds the monitoring cartridge once, with a count of 1', () => rolledBack(async (trx) => {
    const gel = await add(trx, { name: GEL, container_size: '4 x 30g tubes' });
    await counts.up(trx);
    await counts.up(trx);
    const row = await trx('products_catalog').where({ id: gel }).first();
    expect([Number(row.inventory_on_hand), row.inventory_unit]).toEqual([30, 'g']);
    const cartridges = await trx('products_catalog').whereRaw('name ILIKE ?', ['%inspection cartridge%']);
    expect(cartridges.map((c) => [Number(c.inventory_on_hand), c.inventory_unit, c.epa_reg_number])).toEqual([[1, 'each', null]]);
  }));
});
