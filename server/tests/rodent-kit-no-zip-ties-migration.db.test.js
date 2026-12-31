// 20261229070000_rodent_kit_no_zip_ties against PostgreSQL, rolled back (skips without DATABASE_URL; CI runs it).
const knexLib = require('knex');
const migration = require('../models/migrations/20261229070000_rodent_kit_no_zip_ties');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('no zip ties on the rodent kit (migration)', () => {
  let db; let trx;
  beforeAll(async () => { db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); trx = await db.transaction(); });
  afterAll(async () => { await trx.rollback(); await db.destroy(); });

  test('renames that one item, keeps the office\'s others, and a second run changes nothing', async () => {
    const kit = (item) => [{ category: 'Trapping & Map', items: [{ item, required: true }, { item: 'Office item' }] }, { category: 'Office group' }];
    await trx('equipment_checklists').where({ service_line: 'rodent' }).update({ checklist_items: JSON.stringify(kit('Zip ties / screws & cordless driver')) });
    const read = () => trx('equipment_checklists').where({ service_line: 'rodent' }).pluck('checklist_items');
    await migration.up(trx);
    const once = await read();
    expect(once[0][0]).toEqual(kit('Screws, washers & cordless driver')[0]);
    expect(once[0][1].category).toBe('Office group');
    await migration.up(trx);
    expect(await read()).toEqual(once);
  });
});
