// 20261227230000_rodent_exclusion_never_foam against PostgreSQL, rolled back (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

const knexLib = require('knex');
const seedGuides = require('../models/migrations/20260415000017_seed_rodent_guarantee_docs');
const migration = require('../models/migrations/20261227230000_rodent_exclusion_never_foam');

const KEY = 'service_agreement.rodent_exclusion_guarantee';
const PATHS = ['protocols/rodent-guarantee-sop.md', 'protocols/rodent-service-phases.md'];
const WITH_FOAM = 'Materials included for re-seal work (copper mesh, expanding foam, caulk, minor hardware cloth patches).\n\nOffice line.';
const describeDb = SKIP ? describe.skip : describe;

describeDb('rodent exclusion never uses foam (migration)', () => {
  let db; let trx; let warn;
  beforeAll(() => { db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await seedGuides.up(trx);
  });
  afterEach(async () => { warn.mockRestore(); await trx.rollback(); });

  const guides = () => trx('knowledge_base').whereIn('path', PATHS).orderBy('path');
  const template = () => trx('document_templates').where({ template_key: KEY }).first();
  const version = (id) => trx('document_template_versions').where({ id }).first();

  async function activate(body) {
    const { id } = await template();
    const { max } = await trx('document_template_versions').where({ template_id: id }).max('version_number as max').first();
    const [row] = await trx('document_template_versions').insert({
      template_id: id, version_number: Number(max) + 1, title: 'Guarantee', body,
      signer_disclosure: 'I agree.', variables: JSON.stringify(['customer.name']), required_fields: JSON.stringify(['signedName']),
    }).returning('*');
    await trx('document_templates').where({ id }).update({ active_version_id: row.id });
    return row;
  }

  test('every phrase in the shipped guides is found, and foam is left only as a rule or an old installation', async () => {
    await activate(WITH_FOAM);
    await migration.up(trx);
    expect(warn).not.toHaveBeenCalled();
    const lines = (await guides()).flatMap((row) => row.content.split('\n')).filter((line) => /foam/i.test(line));
    expect(lines.filter((line) => !/never use(d)?( foam)?|old foam/i.test(line))).toEqual([]);
  });

  test('the guarantee gets a new active version without foam, and the signed-from version keeps its words', async () => {
    const before = await activate(WITH_FOAM);
    await migration.up(trx);
    const active = await version((await template()).active_version_id);
    expect(active.body).toBe(WITH_FOAM.replace('expanding foam, ', ''));
    expect(active.version_number).toBe(before.version_number + 1);
    expect([active.title, active.signer_disclosure, active.variables, active.required_fields])
      .toEqual([before.title, before.signer_disclosure, before.variables, before.required_fields]);
    expect((await version(before.id)).body).toBe(WITH_FOAM);
  });

  test('office wording and a second run are left alone', async () => {
    const custom = await activate('Materials: whatever the office wrote.');
    await migration.up(trx);
    expect((await template()).active_version_id).toBe(custom.id);
    const once = await guides();
    await migration.up(trx);
    expect(await guides()).toEqual(once);
  });
});
