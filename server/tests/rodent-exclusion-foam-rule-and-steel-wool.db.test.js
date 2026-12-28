// 20261228150000 and 20261228160000 against PostgreSQL, one rolled-back transaction per test (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const migration = require('../models/migrations/20261228150000_rodent_exclusion_foam_rule_and_steel_wool');
const startRule = require('../models/migrations/20261228160000_rodent_guarantee_starts_at_sealing');

const SOP = 'protocols/rodent-guarantee-sop.md';
const LIVE_SOP = 'Coverage activates when trapping and exclusion are complete and the final trap check shows no activity.\n'
  + '- Re-sealing, including materials (copper mesh, pest-block foam, caulk, minor hardware cloth patches).\nOffice line.';

describeDb('rodent exclusion foam rule and steel wool count (migration)', () => {
  let db; let trx; let warn;
  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('products_catalog').whereRaw("name ILIKE '%steel wool%'").update({ name: trx.raw("'was ' || id::text") });
    await trx('knowledge_base').where({ path: SOP }).del();
  });
  afterEach(async () => { warn.mockRestore(); await trx.rollback(); });

  const guide = (content) => trx('knowledge_base').insert({ path: SOP, title: 'SOP', category: 'protocols', content });
  const content = async () => (await trx('knowledge_base').where({ path: SOP }).first()).content;
  const wool = async () => Object.fromEntries((await trx('products_catalog').whereRaw("name ILIKE '%steel wool%'"))
    .map((row) => [row.name, row.inventory_on_hand == null ? null : Number(row.inventory_on_hand)]));

  test('foam leaves the guarantee guide, the guarantee starts when the sealing is finished, and office lines stay', async () => {
    await guide(LIVE_SOP);
    await migration.up(trx);
    await startRule.up(trx);
    expect(await content()).toBe('Coverage starts when the sealing is finished. The guarantee comes only with exclusion and trapping together.\n'
      + '- Re-sealing, including materials (copper mesh, steel wool, sealant, minor hardware cloth patches).\nOffice line.');
  });

  test('a line that still names foam is left alone and logged', async () => {
    await guide(`${LIVE_SOP}\nFoam rule the office wrote.`);
    await migration.up(trx);
    expect(await content()).toContain('Foam rule the office wrote.');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still names foam: Foam rule the office wrote.'));
  });

  test('records every grade and the loose pads once, and leaves a row the office already counted', async () => {
    await trx('products_catalog').insert({ name: 'Rhodes American steel wool, grade #2', category: 'supplies', active: true, inventory_unit: 'each', inventory_on_hand: 3 });
    await migration.up(trx);
    await migration.up(trx);
    expect(await wool()).toEqual({
      'Rhodes American steel wool, grade #3': 6, 'Rhodes American steel wool, grade #2': 3, 'Rhodes American steel wool, grade #0000': 2, 'Steel wool pads, loose': 8,
    });
    const moves = await trx('product_inventory_movements as m').join('products_catalog as p', 'p.id', 'm.product_id').whereRaw("p.name ILIKE '%steel wool%'").select('m.stock_after');
    expect(moves.map((move) => Number(move.stock_after)).sort()).toEqual([2, 6, 8]);
  });
});
