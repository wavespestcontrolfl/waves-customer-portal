// Owner 2026-12-26: 20261226080000 combines the emails that say the same thing. Runs against the migrated PostgreSQL
// database in a transaction that is rolled back (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

const knexLib = require('knex');
const migration = require('../models/migrations/20261226080000_combine_duplicate_emails');

const { LAYOUTS, RETIRED_EMAILS, REVIEW_KEY, TOWN_SEQUENCES, REVIEW_STEP } = migration._copy;

test('the review thank-you is one short email that names the town', () => {
  expect(REVIEW_STEP.text_body).toContain('neighbors in {{town}} say about us');
  expect(REVIEW_STEP.html_body).not.toMatch(/font-size:12px|Waves Pest Control team/);
});

(SKIP ? describe.skip : describe)('against PostgreSQL', () => {
  let knex;
  let trx;
  let library;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL }); library = require('../services/email-template-library'); });
  afterAll(async () => { await knex.destroy(); await require('../models/db').destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  const statuses = async (keys) => [...new Set(await trx('email_templates').whereIn('template_key', keys).pluck('status'))];
  const enabled = async (keys) => [...new Set(await trx('automation_templates').whereIn('key', keys).pluck('enabled'))];
  const activeId = async (key) => (await trx('email_templates').where({ template_key: key }).first()).active_version_id;
  const render = async (key, payload) => library.renderVersion(await activeId(key), payload);

  test('down() brings the old emails back and up() combines them again', async () => {
    expect([await statuses(RETIRED_EMAILS), await enabled(TOWN_SEQUENCES), await enabled([REVIEW_KEY])]).toEqual([['archived'], [false], [true]]);
    const combined = await activeId('autopay.enrollment_confirmation');
    await migration.down(trx);
    expect([await statuses(RETIRED_EMAILS), await enabled(TOWN_SEQUENCES)]).toEqual([['active'], [true]]);
    expect(await activeId('autopay.enrollment_confirmation')).not.toBe(combined);
    await migration.up(trx);
    expect([await statuses(RETIRED_EMAILS), await enabled(TOWN_SEQUENCES)]).toEqual([['archived'], [false]]);
    for (const [key, { subject, preview_text }] of Object.entries(LAYOUTS)) {
      expect(await trx('email_template_versions').where({ id: await activeId(key) }).first()).toMatchObject({ subject, preview_text });
    }
  });

  test('review thank-yous the office turned off stay off', async () => {
    await migration.down(trx);
    await trx('automation_templates').whereIn('key', TOWN_SEQUENCES).update({ enabled: false });
    await migration.up(trx);
    expect(await enabled([REVIEW_KEY])).toEqual([false]);
    await trx('email_templates').where({ template_key: 'estimate.extension_notice' }).update({ updated_at: new Date() });
    await migration.down(trx);
    expect([await enabled(TOWN_SEQUENCES), await statuses(['estimate.extension_notice'])]).toEqual([[false], ['archived']]);
  });

  test('a subject or preview line the office changed is kept, and so is its own plain text', async () => {
    await migration.down(trx);
    const [card, link] = ['autopay.enrollment_confirmation', 'autopay.setup_invitation'];
    await trx('email_template_versions').where({ id: await activeId(card) }).update({ subject: 'Our subject', preview_text: 'Our preview' });
    const linkId = await activeId(link);
    await trx('email_template_versions').where({ id: linkId }).update({ text_body: 'Our own plain text' });
    await migration.up(trx);
    expect(await trx('email_template_versions').where({ id: await activeId(card) }).first()).toMatchObject({ subject: 'Our subject', preview_text: 'Our preview' });
    expect(await activeId(link)).toBe(linkId);
  });

  test('an email the office edited keeps its text and still accepts what the senders pass', async () => {
    await migration.down(trx);
    const key = 'autopay.setup_invitation';
    const id = await activeId(key);
    await trx('email_template_versions').where({ id }).update({ blocks: JSON.stringify([{ type: 'paragraph', content: 'Our own words {{secure_link}}' }]) });
    await migration.up(trx);
    expect(await activeId(key)).toBe(id);
    expect((await trx('email_templates').where({ template_key: key }).first()).optional_variables).toContain('service_type');
  });

  test.each([
    ['autopay.enrollment_confirmation', { charge_timing_line: 'Your card is charged after each visit.' }],
    ['autopay.enrollment_confirmation_ach', { debit_timing_line: 'Your bank account is debited after each visit.' }],
  ])('%s prints the authorization word for word, and nothing about it when none was signed', async (key, timing) => {
    const base = { first_name: 'Taylor', payment_method_label: 'Visa ending 4242', autopay_enabled_date: 'June 3, 2026', customer_portal_url: 'https://portal.wavespestcontrol.com/login', company_phone: '(941) 297-5749', ...timing };
    const plain = await render(key, base);
    expect(plain.validation.ok).toBe(true);
    expect(plain.text).not.toMatch(/authorization|\{\{/i);
    const signed = await render(key, { ...base, authorization_heading: 'Your authorization', authorization_text: 'I authorize Waves Pest Control, LLC to save this card.' });
    expect(signed.text).toContain('I authorize Waves Pest Control, LLC to save this card.');
  });

  test('the setup link prints the visit and the cancellation fee only when the sender has them', async () => {
    const base = { first_name: 'Taylor', secure_link: 'https://portal.wavespestcontrol.com/secure/x', charge_timing_line: 'Charged after each visit.' };
    const office = await render('autopay.setup_invitation', { ...base, expires_on: 'October 4, 2026' });
    expect(office.validation.ok).toBe(true);
    expect(office.text).toContain('October 4, 2026');
    expect(office.text).not.toMatch(/Visit|Service:|\{\{/);
    const visit = await render('autopay.setup_invitation', { ...base, service_type: 'Pest Control', visit_date: 'Sat, Jul 25', cancel_fee_line: 'A $49 fee applies only to no-shows.' });
    expect(visit.text).toContain('Sat, Jul 25');
    expect(visit.text).toContain('A $49 fee applies only to no-shows.');
  });

  test('every layout ends with the one sign-off', () => {
    for (const { blocks } of Object.values(LAYOUTS)) expect(blocks.at(-1)).toEqual({ type: 'signature', content: 'Thank you,\nThe Waves Team' });
  });
});
