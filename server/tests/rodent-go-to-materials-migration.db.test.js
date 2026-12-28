// 20261228140000_rodent_go_to_materials against PostgreSQL, rolled back (skips without DATABASE_URL; CI runs it).
const knexLib = require('knex');
const seedGuides = require('../models/migrations/20260415000017_seed_rodent_guarantee_docs');
const neverFoam = require('../models/migrations/20261227230000_rodent_exclusion_never_foam');
const migration = require('../models/migrations/20261228140000_rodent_go_to_materials');

const PATHS = ['protocols/rodent-guarantee-sop.md', 'protocols/rodent-service-phases.md'];
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('the go-to rodent materials (migration)', () => {
  let db; let trx; let warn;
  beforeAll(() => { db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await seedGuides.up(trx);
    await neverFoam.up(trx);
    warn.mockClear();
  });
  afterEach(async () => { warn.mockRestore(); await trx.rollback(); });

  const guides = async () => (await trx('knowledge_base').whereIn('path', PATHS).orderBy('path')).map((row) => row.content);

  test('every phrase is found, and both guides name Victor and never T-Rex', async () => {
    await migration.up(trx);
    expect(warn).not.toHaveBeenCalled();
    const [sop, phases] = await guides();
    for (const text of [sop, phases]) { expect(text).toContain('Victor M326'); expect(text).not.toMatch(/T-Rex/i); }
    expect(sop).toContain('DAP Concrete sealant on stucco, block and concrete, ASI 502 silicone on metal');
  });

  test('the truck checklist names the sealants, keeps the office\'s other items, and a second run changes nothing', async () => {
    const items = [{ category: 'Exclusion', items: [{ item: 'Copper mesh, steel wool & exterior sealant', required: false, note: 'Exclusion visits' }, { item: 'Office item' }] }];
    await trx('equipment_checklists').where({ service_line: 'rodent' }).update({ checklist_items: JSON.stringify(items) });
    const read = () => trx('equipment_checklists').where({ service_line: 'rodent' }).pluck('checklist_items');
    await migration.up(trx);
    const once = await read();
    expect(once).toEqual([[{ category: 'Exclusion', items: [{ item: 'Steel wool (copper mesh as the backup), DAP Concrete sealant & ASI 502 silicone', required: false, note: 'Exclusion visits' }, { item: 'Office item' }] }]]);
    const text = await guides();
    await migration.up(trx);
    expect([await read(), await guides()]).toEqual([once, text]);
  });
});
