// Migrations 20261226020000 to 20261226060000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('shelf supplies, tools and levels (real PG)', () => {
  const items = require('../models/migrations/20261226020000_shelf_video_supplies_and_tools');
  const oilNote = require('../models/migrations/20261226030000_honda_gx160_oil_note');
  const oilCount = require('../models/migrations/20261226040000_motor_oil_owner_count');
  const levels = require('../models/migrations/20261226050000_shelf_supplies_owner_levels');
  const duster = require('../models/migrations/20261226060000_black_bulb_duster');
  const OIL = 'Kirkland Signature 5W-30 Full Synthetic Motor Oil';
  const VINEGAR = 'Great Value Distilled White Vinegar';
  const ALCOHOL = 'Swan 70% Isopropyl Alcohol';
  const BOTTLE = 'Trigger spray bottle';
  const BAC_OUT = 'Biokleen Bac-Out Carpet Stain + Odor Remover';
  const SUPPLIES = [OIL, VINEGAR, ALCOHOL, BOTTLE];
  const TASK_BEFORE = '10W-30 oil, 0.58 qt capacity. Check air filter.';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', [...SUPPLIES, BAC_OUT]).update({ name: 'Renamed for this test' });
      await trx('equipment').whereRaw("name ~* 'shoulder.*vac|stud finder|framing square|tape measure|bulb.*dust'").update({ name: 'Renamed for this test' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const runAll = async (trx) => { for (const migration of [items, oilNote, oilCount, levels, duster]) await migration.up(trx); };
  const stock = async (trx, name) => {
    const rows = await trx('products_catalog').where({ name }).select('inventory_on_hand', 'inventory_unit');
    return rows.map((row) => [row.inventory_on_hand == null ? null : Number(row.inventory_on_hand), row.inventory_unit]);
  };

  test('adds each item once, with the owner counts, on a first and a second run', () => rolledBack(async (trx) => {
    await trx('products_catalog').insert({ name: BAC_OUT, active: true, inventory_unit: 'fl_oz', inventory_on_hand: 128 });
    await runAll(trx);
    await runAll(trx);
    expect(await stock(trx, OIL)).toEqual([[6, 'each']]);
    expect(await stock(trx, VINEGAR)).toEqual([[85, 'fl_oz']]);
    expect(await stock(trx, ALCOHOL)).toEqual([[4, 'fl_oz']]);
    expect(await stock(trx, BOTTLE)).toEqual([[1, 'each']]);
    expect(await stock(trx, BAC_OUT)).toEqual([[85, 'fl_oz']]);
    // "Talak, empty" saves a zero only while no product's name holds the word.
    expect(await trx('products_catalog').where({ active: true }).whereRaw("name ~* '\\mempty\\M'")).toEqual([]);
    const tools = await trx('equipment').whereRaw("name ~* 'shoulder.*vac|stud finder|framing square|tape measure|bulb.*dust'").select('make', 'status', 'current_hours');
    expect(tools).toHaveLength(5);
    expect(tools.every((tool) => tool.status === 'active' && tool.current_hours === null)).toBe(true);
  }));

  test('leaves an item the office already lists, with its stock', () => rolledBack(async (trx) => {
    await trx('products_catalog').insert({ name: 'Isopropyl alcohol 70%', active: true, inventory_unit: 'fl_oz', inventory_on_hand: 20 });
    await runAll(trx);
    expect(await stock(trx, ALCOHOL)).toEqual([]);
    expect(await stock(trx, 'Isopropyl alcohol 70%')).toEqual([[20, 'fl_oz']]);
  }));

  test('sets no level over a stock movement made after the count, or in a unit it does not know', () => rolledBack(async (trx) => {
    await items.up(trx);
    const [{ id }] = await trx('products_catalog').where({ name: VINEGAR }).update({ inventory_on_hand: 50 }).returning('id');
    await trx('product_inventory_movements').insert({ product_id: id, movement_type: 'usage', quantity: -5, unit: 'fl_oz', stock_before: 55, stock_after: 50 });
    await trx('products_catalog').insert({ name: BAC_OUT, active: true, inventory_unit: 'lb', inventory_on_hand: 3 });
    await levels.up(trx);
    expect(await stock(trx, VINEGAR)).toEqual([[50, 'fl_oz']]);
    expect(await stock(trx, BAC_OUT)).toEqual([[3, 'lb']]);
  }));

  test('corrects only the untouched pump oil task', () => rolledBack(async (trx) => {
    const [{ id: pump }] = await trx('equipment').insert({ name: 'Pump for this test' }).returning('id');
    const task = async (description) => (await trx('maintenance_schedules').insert({ equipment_id: pump, task_name: 'Oil', description }).returning('id'))[0].id;
    const seeded = await task(TASK_BEFORE);
    const edited = await task('Office wording');
    await oilNote.up(trx);
    const text = async (id) => (await trx('maintenance_schedules').where({ id }).first('description')).description;
    expect(await text(seeded)).toContain('0.61 qt (0.58 L)');
    expect(await text(edited)).toBe('Office wording');
  }));
});
