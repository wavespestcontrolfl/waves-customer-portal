// Migration 20261226234000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('lawn gauges, gun tip and soil tools (real PG)', () => {
  const migration = require('../models/migrations/20261226234000_lawn_sprinkler_gauges_not_soil_tools');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereRaw("name ~* 'gauge'").update({ name: 'Renamed for this test' });
      await trx('equipment').whereRaw("name ~* 'yellow.*(tip|nozzle)' or model = '009510'").update({ name: 'Renamed for this test', model: null });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };

  test('a first and a second run add each item once, with no made-up count or price, and make the soil tools optional', () => rolledBack(async (trx) => {
    const items = [{ item: 'Soil probe (thatch)', required: true, kit_key: 'soil_probe' }, { item: 'Soil thermometer', required: true, kit_key: 'soil_thermometer' }, { item: 'Spreader', required: true, kit_key: 'push_spreader' }];
    const [{ id }] = await trx('equipment_checklists').insert({ service_line: 'lawn', service_type: 'Sample lawn visit', checklist_items: JSON.stringify([{ category: 'Tools', items }]) }).returning('id');
    await migration.up(trx);
    await migration.up(trx);
    const { checklist_items: groups } = await trx('equipment_checklists').where({ id }).first();
    expect(groups[0].items.map((item) => item.required)).toEqual([false, false, true]);
    expect(await trx('products_catalog').whereRaw("name ~* 'gauge'").select('name', 'category', 'inventory_unit', 'inventory_on_hand', 'needs_pricing', 'customer_visibility'))
      .toEqual([{ name: 'NYKKOLA sprinkler gauge', category: 'supplies', inventory_unit: 'each', inventory_on_hand: null, needs_pricing: true, customer_visibility: 'internal_only' }]);
    expect(await trx('equipment').where({ model: '009510' }).select('name', 'current_hours')).toEqual([{ name: 'LESCO yellow 2 gpm lawn gun tip', current_hours: null }]);
  }));

  test('leaves gauges the office already lists alone', () => rolledBack(async (trx) => {
    await trx('products_catalog').insert({ name: 'Rain gauge', active: true, inventory_unit: 'each', inventory_on_hand: 7 });
    await migration.up(trx);
    expect(await trx('products_catalog').whereRaw("name ~* 'gauge'").pluck('name')).toEqual(['Rain gauge']);
  }));
});
