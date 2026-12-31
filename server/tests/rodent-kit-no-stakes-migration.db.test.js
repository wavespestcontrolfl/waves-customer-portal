// 20261231220000_rodent_kit_no_stakes against PostgreSQL, rolled back (skips without DATABASE_URL; CI runs it).
const knexLib = require('knex');
const migration = require('../models/migrations/20261231220000_rodent_kit_no_stakes');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('no anchor stakes on the rodent kit (migration)', () => {
  let db; let trx;
  beforeAll(async () => { db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); trx = await db.transaction(); });
  afterAll(async () => { await trx.rollback(); await db.destroy(); });

  test('renames that one item, keeps its note and the office\'s others, and a second run changes nothing', async () => {
    const kit = (item) => [{ category: 'Exclusion & Stations', items: [{ item, required: false, note: 'Bait station visits' }, { item: 'Office item' }] }, { category: 'Office group' }];
    await trx('equipment_checklists').where({ service_line: 'rodent' }).update({ checklist_items: JSON.stringify(kit('EVO bait station key, anchor stakes & Tomcat Bromethalin (homes)')) });
    const read = () => trx('equipment_checklists').where({ service_line: 'rodent' }).pluck('checklist_items');
    await migration.up(trx);
    const once = await read();
    expect(once.length).toBeGreaterThan(0);
    expect(once[0][0]).toEqual(kit('EVO bait station key & Tomcat Bromethalin (homes)')[0]);
    expect(once[0][1].category).toBe('Office group');
    await migration.up(trx);
    expect(await read()).toEqual(once);
  });
});
