// Migration 20270101150000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('bird box steel and fender washers (real PG)', () => {
  const migration = require('../models/migrations/20270101150000_bird_box_steel_and_fender_washers');
  const MATCH = "name ~* 'fender.*washer|galvanized.*(24|sheet)'";
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereRaw(MATCH).update({ name: trx.raw("'Renamed ' || id") });
  });
  afterEach(async () => { await trx.rollback(); });
  const found = () => trx('products_catalog').whereRaw(MATCH).orderBy('name').select('*');

  test('adds both once, with no made-up count, and the Complete sheet counts them', async () => {
    await migration.up(trx);
    await migration.up(trx);
    const rows = await found();
    expect(rows.map(({ name }) => name)).toEqual(['Fender washers, 1-1/4 in', 'Galvanized steel, 24 gauge, 12 x 16 in pieces']);
    expect(rows.every((row) => row.active && row.inventory_on_hand === null && row.customer_visibility === 'internal_only')).toBe(true);
    const { sheetMaterials } = require('../services/visit-stock-usage');
    const lines = await sheetMaterials(trx, { serviceKey: 'rodent_exclusion' });
    const line = (label) => lines.find((each) => each.label === label);
    expect(line('Steel, 12 × 16')).toMatchObject({ step: 1, productIds: [rows[1].id] });
    expect(line('Fender washers')).toMatchObject({ step: 10, productIds: [rows[0].id] });
  });

  test('keeps an item the office already lists, with its taps', async () => {
    await trx('products_catalog').insert({ name: 'Our fender washers', category: 'supplies', active: true });
    await migration.up(trx);
    expect((await found()).map(({ name }) => name)).toEqual(['Galvanized steel, 24 gauge, 12 x 16 in pieces', 'Our fender washers']);
    const { sheetMaterials } = require('../services/visit-stock-usage');
    const line = (await sheetMaterials(trx, { serviceKey: 'rodent_exclusion' })).find(({ label }) => label === 'Fender washers');
    expect(line?.productIds).toEqual([(await found())[1].id]);
  });

  test('names both on the rodent truck checklist, and leaves a line the office rewrote', async () => {
    const OLD = '1/4-in galvanized hardware cloth, tin snips, screws & washers';
    const line = async (item) => {
      await trx('equipment_checklists').where({ service_line: 'rodent' }).update({ checklist_items: JSON.stringify([{ group: 'Exclusion', items: [{ item, required: false }] }]) });
      await migration.up(trx);
      return (await trx('equipment_checklists').where({ service_line: 'rodent' }).first('checklist_items')).checklist_items[0].items[0];
    };
    expect(await line(OLD)).toEqual({ item: '1/4-in galvanized hardware cloth, 24-gauge steel, tin snips, screws, fender & rubber-backed washers', required: false });
    expect(await line('Our own line')).toEqual({ item: 'Our own line', required: false });
  });
});
