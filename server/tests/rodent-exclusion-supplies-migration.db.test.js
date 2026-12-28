// Migration 20261228010000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('rodent exclusion supplies (real PG)', () => {
  const migration = require('../models/migrations/20261228010000_rodent_exclusion_supplies');
  const MATCH = "name ~* 'steel wool|sealant|caulk|(sealing|bonded|rubber|neoprene|epdm).*washer'";
  const CLOTH = '1/4-in galvanized hardware cloth & tin snips';
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereRaw(MATCH).update({ name: trx.raw("'Renamed ' || id") });
    await trx('equipment_checklists').where({ service_line: 'rodent' }).update({ service_line: 'other' });
  });
  afterEach(async () => { await trx.rollback(); });
  const names = async () => (await trx('products_catalog').whereRaw(MATCH).orderBy('name').select('name')).map((row) => row.name);
  const checklist = async (items) => (await trx('equipment_checklists')
    .insert({ service_line: 'rodent', service_type: 'Sample visit', checklist_items: JSON.stringify([{ category: 'Exclusion & Stations', items }]) }).returning('id'))[0].id;
  const lines = async (id) => (await trx('equipment_checklists').where({ id }).first()).checklist_items[0].items;

  test('adds the three supplies once, with no made-up count', async () => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await names()).toEqual(['Exterior sealant for rodent exclusion', 'Rhodes American steel wool, grade #2', 'Rubber-backed sealing washers']);
    const rows = await trx('products_catalog').whereRaw(MATCH).select('*');
    expect(rows.every((row) => row.active && row.inventory_on_hand === null && row.customer_visibility === 'internal_only')).toBe(true);
  });

  test('leaves an item the office already lists', async () => {
    await trx('products_catalog').insert({ name: 'Our Exterior Caulk', category: 'supplies', active: false });
    await migration.up(trx);
    expect((await names()).filter((name) => /sealant|caulk/i.test(name))).toEqual(['Our Exterior Caulk']);
  });

  test('names steel wool, screws and washers on the truck checklist, and keeps a line the office reworded', async () => {
    const seeded = await checklist([{ item: CLOTH, required: false, note: 'Exclusion visits' }, { item: 'Copper mesh & exterior sealant', required: false }]);
    const own = await checklist([{ item: 'Our own words', required: true }]);
    await migration.up(trx);
    await migration.up(trx);
    expect(await lines(seeded)).toEqual([
      { item: '1/4-in galvanized hardware cloth, tin snips, screws & washers', required: false, note: 'Exclusion visits' },
      { item: 'Copper mesh, steel wool & exterior sealant', required: false },
    ]);
    expect(await lines(own)).toEqual([{ item: 'Our own words', required: true }]);
    expect(await trx('audit_log').where({ resource_type: 'equipment_checklists', resource_id: String(seeded) })).toHaveLength(1);
  });
});
