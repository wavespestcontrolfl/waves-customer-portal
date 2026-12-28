// 20261228210000 against PostgreSQL, on the lines production logged; one rolled-back transaction (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const migration = require('../models/migrations/20261228210000_rodent_guides_last_final_check_lines');

const LIVE = {
  'protocols/rodent-service-phases.md': [
    '- Show the customer photos of entry points on your phone and explain the plan: seal every entry so no new rats get in, trap the ones left inside, then a final check about a week later. Offer seal and trap as one job first.',
    '- Return when the customer reports a sound or smell. Sealing sold: remove and count every trap at the final check, about a week after sealing. Trapping only: remove and count them once a check is quiet.',
    'PHASE 2: EXCLUSION, TRAP CHECKS AND THE FINAL CHECK',
    'Trap Checks (on customer report, at the exclusion visit, and the final check about a week after sealing):',
    '- At the exclusion visit, rebait the traps and leave them in. Remove and count every trap at the final check.',
    '- Guarantee terms: a whole-home seal includes the first 12 months. The home qualifies after trapping and exclusion are complete and the final trap check shows no activity.',
    '- A/C line penetrations: pack tightly with copper mesh and pest-block foam.',
    '- Gaps 1/2 to 2 inches: copper mesh for structure, pest-block foam for fill, exterior caulk for weather finish.',
    '- Gaps under 1/2 inch: stuff copper mesh (Stuf-Fit) first, then seal over with pest-block expanding foam. Foam alone is not a seal.',
    'Office line.',
  ].join('\n'),
  'protocols/rodent-guarantee-sop.md': [
    '1. Re-seal the failed point with copper mesh and pest-block foam (or hardware cloth with screws for larger gaps).',
    '1. A/C line penetrations (foam degrades in UV and moisture)',
  ].join('\n'),
};

describeDb('rodent guides: the last final-check and foam-as-filler lines', () => {
  let db; let trx; let warn;
  beforeAll(async () => {
    db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('knowledge_base').whereIn('path', Object.keys(LIVE)).del();
    for (const [path, content] of Object.entries(LIVE)) await trx('knowledge_base').insert({ path, title: path, category: 'protocols', content });
  });
  afterAll(async () => { warn.mockRestore(); await trx.rollback(); await db.destroy(); });

  test('no guide plans a check after sealing or fills a gap with foam; office lines stay', async () => {
    await migration.up(trx);
    const read = async (path) => (await trx('knowledge_base').where({ path }).first()).content;
    const phases = await read('protocols/rodent-service-phases.md');
    const sop = await read('protocols/rodent-guarantee-sop.md');
    expect(warn).not.toHaveBeenCalled();
    expect(phases).not.toMatch(/final (trap )?check|a week (after|later)|foam for fill|expanding foam/i);
    expect(phases.match(/foam[^\n.]*/gi)).toEqual(['foam only behind the mesh']);
    expect(phases).toMatch(/we pick them up only when asked[\s\S]*Office line\.$/);
    expect(sop).toBe('1. Re-seal the failed point with copper mesh and exterior sealant (or hardware cloth with screws for larger gaps).\n'
      + '1. A/C line penetrations (foam degrades in UV and moisture)');
  });
});
