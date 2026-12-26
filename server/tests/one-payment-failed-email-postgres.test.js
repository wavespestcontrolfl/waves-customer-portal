// Owner 2026-12-26: 20261226090000 makes one payment-failed email. Runs against the migrated PostgreSQL database in a
// transaction that is rolled back (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

const knexLib = require('knex');
const migration = require('../models/migrations/20261226090000_one_payment_failed_email');

(SKIP ? describe.skip : describe)('one payment-failed email', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(async () => { await knex.destroy(); await require('../models/db').destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  const email = (key) => trx('email_templates').where({ template_key: key }).first();
  const automationOn = async () => (await trx('automation_templates').where({ key: 'payment_failed' }).first()).enabled;

  test('the live email says what happens next and has one button', async () => {
    const { renderVersion } = require('../services/email-template-library');
    const base = { first_name: 'Taylor', amount_due: '$129.00', payment_url: 'https://portal.wavespestcontrol.com/pay/x', next_step_summary: 'You can pay now or change your payment method.' };
    const { text, html, validation } = await renderVersion((await email('payment.failed')).active_version_id, base);
    expect(validation.ok).toBe(true);
    expect(text).toContain('You can pay now or change your payment method.');
    expect(text).not.toMatch(/\{\{|try again|Attempted/);
    expect(html).toContain('Pay or change method');
  });

  test('down() brings the old emails back and up() combines them again', async () => {
    expect([(await email('payment.retry_notice')).status, await automationOn()]).toEqual(['archived', false]);
    await migration.down(trx);
    expect([(await email('payment.retry_notice')).status, await automationOn()]).toEqual(['active', true]);
    await migration.up(trx);
    expect([(await email('payment.retry_notice')).status, await automationOn()]).toEqual(['archived', false]);
  });

  test('the automation stays on while a customer is still inside it', async () => {
    await migration.down(trx);
    await trx('automation_enrollments').insert({ template_key: 'payment_failed', email: 'taylor@example.com', status: 'active' });
    await migration.up(trx);
    expect(await automationOn()).toBe(true);
  });

  test('an email the office edited keeps its text', async () => {
    await migration.down(trx);
    const { active_version_id: id } = await email('payment.failed');
    await trx('email_template_versions').where({ id }).update({ blocks: JSON.stringify([{ type: 'paragraph', content: 'Our own words' }]) });
    await migration.up(trx);
    expect((await email('payment.failed')).active_version_id).toBe(id);
  });

  test('a subject the office edited stays; the published preview line becomes the new one; nothing already off comes back', async () => {
    await migration.down(trx);
    const { active_version_id: id } = await email('payment.failed');
    await trx('email_template_versions').where({ id }).update({ subject: 'Our subject' });
    await trx('automation_templates').where({ key: 'payment_failed' }).update({ enabled: false });
    await migration.up(trx);
    const live = await trx('email_template_versions').where({ id: (await email('payment.failed')).active_version_id }).first();
    expect(live).toMatchObject({ subject: 'Our subject', preview_text: 'You can pay now or change your payment method.' });
    await migration.down(trx);
    expect(await automationOn()).toBe(false);
  });
});
