/** The 2026-12-24 clean-up migration against real tables: what it deletes, what it leaves, and that down() restores the texts. */
const knexLib = require('knex');
const migration = require('../models/migrations/20261224160000_retire_voicemail_text_and_bell_agent');
const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
const { isRegisteredCronJob } = require('../utils/registered-cron-jobs');

const KEYS = migration.TEMPLATES.map((t) => t.template_key);
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

test('nothing registered still uses the retired job or the retired templates', () => {
  for (const job of migration.RETIRED_JOBS) expect(isRegisteredCronJob(job)).toBe(false);
  for (const key of KEYS) expect(REQUIRED_TEMPLATE_PLACEHOLDERS[key]).toBeUndefined();
});

describeDb('on PostgreSQL', () => {
  let knex;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  afterAll(() => knex.destroy());

  test('up removes only the four templates and the job row; down restores the texts; both run twice safely', async () => {
    const rollback = new Error('rollback');
    await expect(knex.transaction(async (trx) => {
      const rows = () => trx('sms_templates').whereIn('template_key', KEYS).orderBy('sort_order');
      const others = async () => Number((await trx('sms_templates').whereNotIn('template_key', KEYS).count('* as n').first()).n);
      await trx('job_health').insert([{ job_name: 'alert-clear-agent' }, { job_name: 'zz-kept-job' }]).onConflict('job_name').ignore();
      await migration.down(trx);
      const kept = await others();
      expect(await rows()).toHaveLength(4);

      await migration.up(trx);
      await migration.up(trx);
      expect(await rows()).toHaveLength(0);
      expect(await others()).toBe(kept);
      expect((await trx('job_health').whereIn('job_name', ['alert-clear-agent', 'zz-kept-job'])).map((r) => r.job_name)).toEqual(['zz-kept-job']);
      expect(await trx.schema.hasTable('alert_clear_verdicts')).toBe(true);

      await migration.down(trx);
      await migration.down(trx);
      const restored = await rows();
      expect(restored.map((r) => r.template_key)).toEqual(KEYS);
      for (const [i, row] of restored.entries()) {
        const { name, body, variables, sort_order } = migration.TEMPLATES[i];
        expect(row).toMatchObject({ name, body, variables, sort_order, category: 'leads', is_active: true, is_internal: false });
      }
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
