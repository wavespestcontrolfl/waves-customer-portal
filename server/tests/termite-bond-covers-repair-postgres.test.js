// Owner 2026-12-30: the termite bond includes repair, up to $1,000,000 (20261231150000). The text is checked on its own;
// the swap runs on the migrated PostgreSQL database in a transaction that is rolled back (skips without DATABASE_URL).
const knexLib = require('knex');
const migration = require('../models/migrations/20261231150000_termite_bond_covers_repair');
const outline = require('../models/migrations/20261231151000_termite_bond_repair_outline');
const script = require('../models/migrations/20261231152000_termite_bond_repair_script');
const otherPlans = require('../models/migrations/20261231153000_termite_script_other_plans');

const { FINAL_BODY, OUTLINE_KEY, OUTLINE_FROM, OUTLINE_TO } = outline._copy;
const { BOND_KEY, NAME, BODY: FIRST_BODY, REPLACES, fingerprint } = migration._copy;
const BODY = FINAL_BODY; // what a customer signs
const bold = BODY.split('\n').filter((line) => /^\*\*.+\*\*$/.test(line)).map((line) => line.slice(2, -2));

const SKIP = !process.env.DATABASE_URL;

describe('the bond says what Florida asks a termite contract to say', () => {
  test('in bold before the customer signs anything: repair and retreatment, its limits, and the species', () => {
    const first = BODY.slice(0, BODY.indexOf('Customer:'));
    expect(first).toContain('**THIS BOND IS FOR REPAIR AND RETREATMENT.**');
    expect(first).toContain('**REPAIRS ARE LIMITED TO $1,000,000 IN TOTAL FOR THE LIFE OF THIS BOND, RENEWALS INCLUDED.**');
    expect(first).toMatch(/\*\*THIS BOND HAS CONDITIONS, LIMITATIONS AND EXCLUSIONS\..*\*\*/);
    expect(first).toMatch(/\*\*COVERS: SUBTERRANEAN TERMITES, INCLUDING FORMOSAN.*DOES NOT COVER DRYWOOD/);
    expect(bold).toEqual(expect.arrayContaining(['LIMITATIONS', 'CONDITIONS', 'EXCLUSIONS']));
  });

  test('inspect in 30 days, treat in 90, and a condition refuses a claim only after 60 days to fix it', () => {
    expect(BODY).toContain('within 30 calendar days');
    expect(BODY).toContain('within 90 days of finding them');
    expect(BODY).toMatch(/only if it mainly caused.*within 60 days of finding it.*60 days to correct it/s);
  });

  test('a new owner pays no fee, and a higher renewal price comes with 30 days notice', () => {
    expect(BODY).toContain('There is no transfer or inspection fee.');
    expect(BODY).not.toContain('fee that applies');
    expect(BODY).toContain('in writing at least 30 days before the renewal date');
  });

  test('it never says full or unlimited, or that insurance stands behind it', () => {
    expect(BODY).not.toMatch(/\b(full|unlimited|lifetime)\b/i);
    expect(BODY).toContain('It is not an insurance policy');
    expect(BODY).not.toMatch(/retreatment only/i);
  });
});

(SKIP ? describe.skip : describe)('against PostgreSQL', () => {
  let knex; let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => { trx = await knex.transaction(); });
  afterEach(async () => { await trx.rollback(); });

  const live = async () => {
    const template = await trx('document_templates').where({ template_key: BOND_KEY }).first();
    return { template, version: await trx('document_template_versions').where({ id: template.active_version_id }).first() };
  };
  const asBefore = async () => {
    const { template } = await live();
    const versions = await trx('document_template_versions').where({ template_id: template.id });
    const old = versions.find((row) => fingerprint(row.body) === REPLACES);
    await trx('document_templates').where({ id: template.id }).update({ active_version_id: old.id });
    return old;
  };

  test('the retreatment-only text gets the repair wording once; the old one stays for signed copies', async () => {
    const old = await asBefore();
    await migration.up(trx);
    expect((await live()).version.body).toBe(FIRST_BODY);
    await outline.up(trx);
    const { template, version } = await live();
    expect(version).toMatchObject({ title: NAME, body: BODY, signer_disclosure: old.signer_disclosure, variables: old.variables });
    expect(template).toMatchObject({ name: NAME, status: 'active' });
    for (const [, name] of BODY.matchAll(/\{\{([^}]+)\}\}/g)) expect(version.variables).toContain(name);
    expect(await trx('document_template_versions').where({ id: old.id }).first()).toMatchObject({ body: old.body });
    await outline.up(trx);
    expect((await live()).version.id).toBe(version.id);
  });

  test('a bond the office edited stops the deploy: the estimate page would promise what the agreement does not', async () => {
    const old = await asBefore();
    await trx('document_template_versions').where({ id: old.id }).update({ body: `${old.body} Office line.` });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await migration.up(trx);
    console.warn.mockRestore();
    await expect(outline.up(trx)).rejects.toThrow(/does not say it covers repair/);
    expect((await live()).version.id).toBe(old.id);
  });

  test('the bait outline stops saying a bond never repairs, and its earlier version stays', async () => {
    const template = await trx('document_templates').where({ template_key: OUTLINE_KEY }).first();
    const old = await trx('document_template_versions').where({ template_id: template.id }).whereRaw('position(? in body) > 0', [OUTLINE_FROM]).first();
    await trx('document_templates').where({ id: template.id }).update({ active_version_id: old.id });
    await outline.up(trx);
    const { active_version_id: id } = await trx('document_templates').where({ id: template.id }).first();
    expect(await trx('document_template_versions').where({ id }).first()).toMatchObject({ body: old.body.replace(OUTLINE_FROM, () => OUTLINE_TO), title: old.title });
    expect(await trx('document_template_versions').where({ id: old.id }).first()).toMatchObject({ body: old.body });
  });

  test('a paused bond, or an outline that still denies repair, stops the deploy', async () => {
    await asBefore();
    await migration.up(trx);
    await outline.up(trx);
    await script.up(trx);
    await trx('document_templates').where({ template_key: BOND_KEY }).update({ status: 'archived' });
    await expect(script.up(trx)).rejects.toThrow(/not active/);
    await trx('document_templates').where({ template_key: BOND_KEY }).update({ status: 'active' });
    const template = await trx('document_templates').where({ template_key: OUTLINE_KEY }).first();
    await trx('document_template_versions').where({ id: template.active_version_id }).update({ body: 'Office edit: coverage is retreatment only, no repair.' });
    await expect(script.up(trx)).rejects.toThrow(/not repaired/);
  });

  test('the technicians\' script offers repair with the bond only, and an office edit stays', async () => {
    const { TONE, OLD_SCRIPT, OLD_TONE } = script._copy;
    const { SCRIPT } = otherPlans._copy;
    await asBefore();
    await migration.up(trx);
    await outline.up(trx);
    const row = trx('communication_scripts').where({ scenario: 'upsell_termite' });
    await row.clone().update({ script: OLD_SCRIPT, tone_notes: OLD_TONE });
    await script.up(trx);
    await otherPlans.up(trx);
    expect(await row.clone().first()).toMatchObject({ script: SCRIPT, tone_notes: TONE });
    expect(SCRIPT).toContain('Our other termite plans do not repair damage, and each signed agreement says whether it covers re-treatment.');
    expect(SCRIPT).not.toContain('We do not repair');
    await row.clone().update({ script: 'We never repair.' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await script.up(trx);
    await otherPlans.up(trx);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect((await row.clone().first()).script).toBe('We never repair.');
  });
});
