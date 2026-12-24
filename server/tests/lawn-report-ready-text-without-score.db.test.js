// The "lawn report is ready" text carries no score (owner 2026-12-22). Runs the migration in a transaction that
// is rolled back. Nothing is sent.
const migration = require('../models/migrations/20261223143000_lawn_report_ready_text_without_score');
const placeholders = require('../models/migrations/20261223143100_lawn_report_ready_text_placeholders');
const { _SWAPS } = require('../models/migrations/20261006220000_sms_template_tighten');

const { TEMPLATE_KEY, PRIOR_BODY, NEXT_BODY, VARIABLES } = migration._copy;
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

test('starts from the wording in use, drops only the score part and names no score', () => {
  expect(PRIOR_BODY).toBe(_SWAPS.find(([key]) => key === TEMPLATE_KEY)[2]);
  expect(NEXT_BODY).not.toMatch(/score|\/100|delta/i);
  expect([...NEXT_BODY.matchAll(/\{(\w+)\}/g)].map((m) => m[1])).toEqual(VARIABLES);
  expect(NEXT_BODY).toMatch(/^[\n\x20-\x7E]+$/);
});

describeDb('the migration', () => {
  const db = require('../models/db');
  afterAll(() => db.destroy());

  async function after(body) {
    let row; let audits;
    await db.transaction(async (trx) => {
      await trx('sms_templates').where({ template_key: TEMPLATE_KEY }).del();
      await trx('sms_templates').insert({
        template_key: TEMPLATE_KEY, name: 'Lawn report ready', category: 'service', body,
        variables: JSON.stringify(['first_name', 'overall_score', 'delta_line', 'tip_line', 'portal_url']),
      });
      await migration.up(trx);
      await migration.up(trx);
      await placeholders.up(trx);
      row = await trx('sms_templates').where({ template_key: TEMPLATE_KEY }).first();
      audits = await trx('audit_log').where({ resource_id: String(row.id), action: 'sms_template.delivery_copy_updated' });
      throw new Error('ROLLBACK');
    }).catch((err) => { if (err.message !== 'ROLLBACK') throw err; });
    return { row, audits };
  }

  test('swaps the wording in use once and records it', async () => {
    const { row, audits } = await after(PRIOR_BODY);
    expect(row.body).toBe(NEXT_BODY);
    expect(row.variables).toEqual(VARIABLES);
    expect(audits).toHaveLength(1);
  });

  test('leaves wording an operator changed alone', async () => {
    const own = 'Hi {first_name}, your lawn report is in the portal: {portal_url}';
    const { row, audits } = await after(own);
    expect(row.body).toBe(own);
    expect(row.variables).toEqual(VARIABLES);
    expect(audits).toHaveLength(0);
  });
});
