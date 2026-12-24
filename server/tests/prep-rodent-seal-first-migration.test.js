/** 20261224220000: prep.rodent says seal first, traps the same day, a final check about a week later (owner 2026-12-24). */
const migration = require('../models/migrations/20261224220000_prep_rodent_seal_first');
const followUp = require('../models/migrations/20261224230000_prep_rodent_seal_first_when_both');
const { TEMPLATES } = require('../models/migrations/20260924000007_prep_guide_content_v3_codex_r6');

const { REPLACEMENTS, PREVIEW, MIGRATION_MARKER } = migration;
const oldBlocks = () => REPLACEMENTS.map(([from]) => ({ type: 'paragraph', content: `Before. ${from} After "quotes".` }));

function fakeKnex(db) {
  const knex = (table) => {
    const filters = [];
    let latestFirst = false;
    const hits = () => db[table].filter((row) => filters.every((cond) => Object.entries(cond).every(([k, v]) => row[k] === v)));
    const q = {
      where(cond) { filters.push(cond); return q; },
      forUpdate: () => q,
      orderBy() { latestFirst = true; return q; },
      first: async () => (latestFirst ? hits().sort((a, b) => b.version_number - a.version_number) : hits())[0],
      update: async (patch) => hits().forEach((row) => Object.assign(row, patch)),
      insert: (row) => { const made = { id: 'v-new', ...row }; db[table].push(made); return { returning: async () => [made] }; },
    };
    return q;
  };
  knex.schema = { hasTable: async (table) => table in db };
  return knex;
}

// Version 3 is a later draft: a new version must be numbered after it, and an undo must return to 2, not to 3.
const seed = (blocks = oldBlocks()) => ({
  email_templates: [{ id: 't', template_key: 'prep.rodent', active_version_id: 'v2' }],
  email_template_versions: [
    { id: 'v2', template_id: 't', version_number: 2, status: 'active', subject: 'S', preview_text: 'Trap-first, then seal.', blocks },
    { id: 'v3', template_id: 't', version_number: 3, status: 'draft', subject: 'S', preview_text: 'D', blocks: [] },
  ],
});

describe('prep.rodent seal-first copy', () => {
  test('up() publishes the new order and down() restores the exact prior version', async () => {
    const db = seed();
    await migration.up(fakeKnex(db));
    const made = db.email_template_versions.find((v) => v.id === 'v-new');
    expect(db.email_templates[0].active_version_id).toBe('v-new');
    expect(made).toMatchObject({ version_number: 4, status: 'active', subject: 'S', preview_text: PREVIEW });
    expect(JSON.parse(made.blocks)).toEqual(REPLACEMENTS.map(([, to]) => ({ type: 'paragraph', content: `Before. ${to} After "quotes".` })));
    expect(JSON.parse(made.validation_snapshot).source).toBe(MIGRATION_MARKER);
    expect(db.email_template_versions.map((v) => v.status)).toEqual(['archived', 'draft', 'active']);

    await migration.down(fakeKnex(db));
    expect(db.email_templates[0].active_version_id).toBe('v2');
    expect(db.email_template_versions.map((v) => v.status)).toEqual(['active', 'draft', 'archived']);
  });

  test('a guide missing any old line is left alone', async () => {
    const db = seed(oldBlocks().slice(1));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await migration.up(fakeKnex(db));
    expect(db.email_templates[0].active_version_id).toBe('v2');
    expect(db.email_template_versions).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test('the new copy never says traps come first, and keeps the guide rules', () => {
    const copy = [PREVIEW, ...REPLACEMENTS.map(([, to]) => to)].join('\n');
    expect(copy).toMatch(/seal the entry points first .* set traps the same day/);
    expect(copy).not.toMatch(/trap-first|comes first|too early|\$|per visit|\bsafe\b|unlimited/i);
  });

  // The guide the earlier migrations seed, and the one live before today: both must end with the promise tied to both services.
  test.each([
    ['the seeded guide', () => TEMPLATES.find((guide) => guide.key === 'prep.rodent').blocks],
    ['the guide live before today', oldBlocks],
  ])('%s ends seal first, and promises same-day traps only with both services', async (_name, blocks) => {
    const db = seed(blocks());
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await migration.up(fakeKnex(db));
    db.email_template_versions.filter((v) => v.id === 'v-new').forEach((v) => Object.assign(v, { id: 'v-first' }));
    if (db.email_templates[0].active_version_id === 'v-new') db.email_templates[0].active_version_id = 'v-first';
    const before = db.email_templates[0].active_version_id;
    await followUp.up(fakeKnex(db));
    const made = db.email_template_versions.find((v) => v.id === 'v-new');
    expect(db.email_templates[0].active_version_id).toBe('v-new');
    expect(made.preview_text).toBe(followUp.PREVIEW);
    expect(made.blocks).toMatch(/includes both sealing and trapping, we seal the entry points first .* set traps the same day/);
    expect(made.blocks).not.toMatch(/includes sealing, we|trap-first|comes first|too early|trapping phase|Once trapping is quiet/i);
    expect(db.email_template_versions.filter((v) => v.status === 'active')).toHaveLength(1);

    await followUp.down(fakeKnex(db));
    expect(db.email_templates[0].active_version_id).toBe(before);
    warn.mockRestore();
  });

  test('the follow-up leaves a guide with neither wording alone', () => {
    expect(followUp.rewrite([{ type: 'paragraph', content: 'Our own words.' }])).toBeNull();
  });
});
