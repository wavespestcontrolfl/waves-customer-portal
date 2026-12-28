// Migration 20261228011500 on real Postgres, inside a transaction that is always rolled back. Stock values are synthetic.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('four FlowZone batteries and six Victor rat traps (real PG)', () => {
  const migration = require('../models/migrations/20261228011500_flowzone_batteries_victor_traps_owner_count');
  const { productThumb } = require('../services/product-thumbs');
  const TRAP = 'Victor Expanded Trigger Rat Snap Trap';
  const FOUR = [1, 2, 3, 4].map((n) => `FlowZone 18V battery #${n}`);
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('equipment').whereILike('name', '%batter%').update({ name: 'Renamed for this test' });
    await trx('products_catalog').where({ name: TRAP }).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const battery = (name, status = 'active') => trx('equipment').insert({ name, category: 'tool', status });
  const batteries = () => trx('equipment').whereILike('name', '%flowzone%batter%').where({ status: 'active' }).orderBy('name').pluck('name');
  const trap = async (onHand, unit = 'each') => (await trx('products_catalog').insert({
    name: TRAP, active: true, category: 'rodent_trap', inventory_on_hand: onHand, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => Number((await trx('products_catalog').where({ id: row.id }).first()).inventory_on_hand);

  test('none listed becomes four, once, with the battery picture; chargers do not count', async () => {
    await battery('FlowZone battery charger #1');
    await migration.up(trx);
    await migration.up(trx);
    expect(await batteries()).toEqual([...FOUR, 'FlowZone battery charger #1']);
    expect(productThumb(FOUR[3])).toBe(productThumb('FlowZone 18V battery'));
    expect(productThumb(FOUR[3])).toBeTruthy();
  });

  test('one already listed gets three more, and a retired number is not used again', async () => {
    await battery('FlowZone 18V battery');
    await battery(FOUR[1], 'retired');
    await migration.up(trx);
    expect(await batteries()).toEqual(['FlowZone 18V battery', FOUR[2], FOUR[3], 'FlowZone 18V battery #5']);
  });

  test('a row that may hold several batteries is left for the office', async () => {
    await battery('FlowZone batteries (set of 2)');
    await migration.up(trx);
    expect(await batteries()).toEqual(['FlowZone batteries (set of 2)']);
  });

  test.each([[null], [0], [20], [6]])('%s traps on file become six, with a ledger row', async (before) => {
    const row = await trap(before);
    await migration.up(trx);
    expect(await onHand(row)).toBe(6);
    const [move] = await trx('product_inventory_movements').where({ product_id: row.id });
    expect([Number(move.quantity), Number(move.stock_after), move.unit]).toEqual([6 - (before || 0), 6, 'each']);
  });

  test('traps that moved after the count, or are not stocked by the piece, stay', async () => {
    const row = await trap(9);
    await trx('product_inventory_movements').insert({
      product_id: row.id, movement_type: 'correction', quantity: 1, unit: 'each', created_at: new Date('2026-12-28T02:00:00Z'),
    });
    await migration.up(trx);
    expect(await onHand(row)).toBe(9);
    await trx('products_catalog').where({ id: row.id }).update({ active: false });
    const boxed = await trap(3, 'box');
    await migration.up(trx);
    expect(await onHand(boxed)).toBe(3);
  });
});
