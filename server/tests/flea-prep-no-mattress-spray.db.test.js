// 20261228181500 against PostgreSQL, one rolled-back transaction per test (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const migration = require('../models/migrations/20261228181500_flea_prep_no_mattress_spray');

const OLD = 'Strip beds and pet beds so we can treat mattress edges and bed frames if needed.';
const NEW = 'Wash all bedding and pet beds on hot. We do not spray mattresses.';

describeDb('flea prep email: no spray on mattresses (migration)', () => {
  let db; let trx; let warn; let template;
  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    template = await trx('email_templates').where({ template_key: 'prep.flea' }).first();
  });
  afterEach(async () => { warn.mockRestore(); await trx.rollback(); });

  const publish = async (item, textBody = null) => {
    const { max } = await trx('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
    const [row] = await trx('email_template_versions').insert({ template_id: template.id, version_number: Number(max) + 1, status: 'active', subject: 'S', preview_text: 'P',
      blocks: JSON.stringify([{ type: 'list', items: ['Office line.', item] }]), text_body: textBody }).returning('*');
    await trx('email_templates').where({ id: template.id }).update({ active_version_id: row.id });
    return row;
  };
  const active = async () => trx('email_template_versions').where({ id: (await trx('email_templates').where({ id: template.id }).first()).active_version_id }).first();

  test('the sentence changes in a new version, in both bodies; the version already sent keeps its words, and a second run changes nothing', async () => {
    const sent = await publish(OLD, `Office line.\n${OLD}`);
    await migration.up(trx);
    const now = await active();
    expect(now).toMatchObject({ status: 'active', subject: 'S', preview_text: 'P', blocks: [{ type: 'list', items: ['Office line.', NEW] }], text_body: `Office line.\n${NEW}` });
    expect(await trx('email_template_versions').where({ id: sent.id }).first()).toMatchObject({ status: 'archived', blocks: sent.blocks, text_body: sent.text_body });
    await migration.up(trx);
    expect((await active()).id).toBe(now.id);
    expect(warn).not.toHaveBeenCalled();
  });

  test('wording the office changed is left alone and logged', async () => {
    const office = await publish('Strip the beds: we treat mattress edges.');
    await migration.up(trx);
    expect((await active()).id).toBe(office.id);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('prep.flea still says we treat mattresses'));
  });
});
