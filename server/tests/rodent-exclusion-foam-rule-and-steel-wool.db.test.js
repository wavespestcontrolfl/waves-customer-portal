// 20261228150000, 160000 and 170000 against PostgreSQL, one rolled-back transaction per test (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const migration = require('../models/migrations/20261228150000_rodent_exclusion_foam_rule_and_steel_wool');
const startRule = require('../models/migrations/20261228160000_rodent_guarantee_starts_at_sealing');

const seedGuides = require('../models/migrations/20260415000017_seed_rodent_guarantee_docs');
const neverFoam = require('../models/migrations/20261227230000_rodent_exclusion_never_foam');
const noTrip = require('../models/migrations/20261228170000_rodent_no_planned_return_trip');
const { rewrite } = require('../models/migrations/20261224230000_prep_rodent_seal_first_when_both');
const { TEMPLATES } = require('../models/migrations/20260924000007_prep_guide_content_v3_codex_r6');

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

  test('the shipped guides allow foam behind mesh or flashing, and no longer rule it out', async () => {
    const paths = [SOP, 'protocols/rodent-service-phases.md'];
    await trx('knowledge_base').whereIn('path', paths).del();
    await seedGuides.up(trx);
    for (const step of [neverFoam, migration, startRule, noTrip]) await step.up(trx);
    const guides = await trx('knowledge_base').whereIn('path', paths);
    expect(guides).toHaveLength(2);
    for (const row of guides) {
      expect(row.content).toContain('Pest block foam only behind mesh or flashing, never alone.');
      expect(row.content).not.toMatch(/never use foam|foam\W* is never used/i);
    }
  });

  test('the live service guide plans no trip after sealing, and leaves the traps to the customer', async () => {
    const path = 'protocols/rodent-service-phases.md';
    await trx('knowledge_base').where({ path }).del();
    await trx('knowledge_base').insert({ path, title: 'Phases', category: 'protocols', content: 'Office line.\n'
      + '- Trapping came first: the traps stay in after sealing. Never pull them the day you seal; a rat still inside would have no trap.\n'
      + '- Final check about a week after sealing: no catches and no fresh signs, count out and remove every trap. Otherwise rebait and leave them in.' });
    for (const step of [migration, startRule, noTrip]) await step.up(trx);
    expect((await trx('knowledge_base').where({ path }).first()).content).toBe('Office line.\n'
      + '- Trapping came first: the customer chooses whether the traps stay in after sealing.\n'
      + '- No trip is planned after sealing. We pick up the traps only when the customer asks: count out and remove every trap.');
  });

  test('the prep email stops promising a visit, as a new version, and the sent version keeps its words', async () => {
    const template = await trx('email_templates').where({ template_key: 'prep.rodent' }).first();
    const { max } = await trx('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
    const [live] = await trx('email_template_versions').insert({
      template_id: template.id, version_number: Number(max) + 1, status: 'active', subject: 'S', preview_text: 'P',
      blocks: rewrite(TEMPLATES.find((guide) => guide.key === 'prep.rodent').blocks),
    }).returning('*');
    await trx('email_templates').where({ id: template.id }).update({ active_version_id: live.id });
    await noTrip.up(trx);
    const { active_version_id: id } = await trx('email_templates').where({ id: template.id }).first();
    const now = JSON.stringify((await trx('email_template_versions').where({ id }).first()).blocks);
    expect(id).not.toBe(live.id);
    expect(now).toContain('The traps stay in until you ask us to pick them up.');
    expect(now).toContain('you choose whether the traps stay in or come out that day.');
    expect(now).not.toMatch(/final check|a week (after|later)/i);
    expect((await trx('email_template_versions').where({ id: live.id }).first()).blocks).toEqual(live.blocks);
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
