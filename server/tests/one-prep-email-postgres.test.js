// Owner 2026-12-26: one prep email per pest (20261226100000 and prep-email.js). Runs against the migrated PostgreSQL
// database in a transaction that is rolled back (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

let mockTrx;
jest.mock('../models/db', () => Object.assign((...args) => mockTrx(...args), {
  raw: (...args) => mockTrx.raw(...args), transaction: (work) => mockTrx.transaction(work), fn: { now: () => mockTrx.fn.now() },
}));
jest.mock('../models/marker-db', () => () => (table) => mockTrx(table));
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'sg-1' })) }));

const { randomUUID } = require('node:crypto');
const knexLib = require('knex');
const { etDateString } = require('../utils/datetime-et');
const { sequencePrepUrl, shortPrepEmail } = require('../services/prep-email');
const { sendTemplate } = require('../services/email-template-library');
const sendgrid = require('../services/sendgrid-mail');
const migration = require('../models/migrations/20261226100000_one_prep_email_per_pest');
const liveCopy = require('../models/migrations/20261226193500_prep_email_button_on_live_copy');

(SKIP ? describe.skip : describe)('one prep email per pest', () => {
  const PREP_URL = 'https://portal.wavespestcontrol.com/prep/tok-1';
  let knex;
  let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(async () => { await knex.destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); mockTrx = trx; jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  const step = (key) => trx('automation_steps').where({ template_key: key, step_order: 0 }).first();

  test.each(['prep.bed_bug', 'prep.cockroach', 'prep.flea'])('%s: a staff send is the short checklist with the guide button', async (templateKey) => {
    const mail = await shortPrepEmail(templateKey, { first_name: 'Taylor', prep_url: PREP_URL });
    expect(mail.html).toContain(`href="${PREP_URL}"`);
    expect(mail.text).toContain(`Open the full guide: ${PREP_URL}`);
    expect(`${mail.html}${mail.text}`).not.toMatch(/\{\{|Reply to this email anytime/);
  });

  test('without a guide page the button is left out; other guides keep their own email', async () => {
    const mail = await shortPrepEmail('prep.flea', { first_name: 'Taylor', prep_url: null });
    expect(`${mail.html}${mail.text}`).not.toMatch(/\{\{|Open the full guide/);
    expect(await shortPrepEmail('prep.lawn', { first_name: 'Taylor', prep_url: PREP_URL })).toBeNull();
  });

  test('a name or address the office added to the subject or text is filled in on a staff send too', async () => {
    const { id, text_body } = await step('flea');
    await trx('automation_steps').where({ id }).update({ subject: '{{first_name}}, your flea visit', text_body: `{{last_name}} {{email}} ${text_body}` });
    const mail = await shortPrepEmail('prep.flea', { first_name: 'Taylor', last_name: 'Test', email: 'prep-test@example.com', prep_url: PREP_URL });
    expect(mail.subject).toBe('Taylor, your flea visit');
    expect(mail.text).toMatch(/^Test prep-test@example\.com /);
  });

  test('every instruction stays word for word, down() puts the old email back, and an edited step is left alone', async () => {
    for (const key of ['bed_bug', 'cockroach', 'flea']) {
      const now = await step(key);
      expect(now.html_body.split('{{prep_button}}')).toHaveLength(2);
      await migration.down(trx);
      const before = await step(key);
      expect(before.html_body).toContain('Reply to this email anytime');
      expect(before.html_body.startsWith(now.html_body.split('{{prep_button}}')[0])).toBe(true);
      await trx('automation_steps').where({ id: now.id }).update({ text_body: `${before.text_body} Ours.` });
      await migration.up(trx);
      expect((await step(key)).html_body).toBe(before.html_body);
      await trx('automation_steps').where({ id: now.id }).update({ text_body: before.text_body });
      await migration.up(trx);
      expect(await step(key)).toMatchObject({ html_body: now.html_body, text_body: now.text_body });
    }
  });

  test('the live copy, with its 14 px last line, gets the same text; one edited since is left alone', async () => {
    const KEYS = ['bed_bug', 'cockroach', 'flea'];
    const approved = {};
    for (const key of KEYS) approved[key] = await step(key);
    const setLive = async (extra) => {
      await migration.down(trx);
      for (const key of KEYS) {
        const { id, html_body } = await step(key);
        await trx('automation_steps').where({ id }).update({ html_body: `${html_body.replace('font-size:12px;', 'font-size:14px;')}${extra}` });
      }
    };
    await setLive('');
    await migration.up(trx);
    expect((await step('flea')).html_body).not.toContain('{{prep_button}}');
    await liveCopy.up(trx);
    for (const key of KEYS) expect(await step(key)).toMatchObject({ html_body: approved[key].html_body, text_body: approved[key].text_body });
    await setLive('<p>Ours.</p>');
    const edited = await step('flea');
    await liveCopy.up(trx);
    expect((await step('flea')).html_body).toBe(edited.html_body);
  });

  test('the automated email links the next open visit of that pest, never a past, cancelled or other one, or a page that will not open', async () => {
    const [customer] = await trx('customers').insert({ first_name: 'Prep', last_name: 'Test', phone: '+19415550123', address_line1: '1 Test St', city: 'Venice', zip: '34285' }).returning('id');
    const day = (n) => etDateString(new Date(Date.now() + n * 86400000));
    const visit = (days, status, key) => ({ customer_id: customer.id, scheduled_date: day(days), service_type: 'Flea', status, prep_template_key: key, prep_token: randomUUID().replace(/-/g, '') });
    const enrollment = { customer_id: customer.id, template_key: 'flea' };
    await trx('scheduled_services').insert([visit(-3, 'pending', 'prep.flea'), visit(1, 'cancelled', 'prep.flea'), visit(2, 'pending', 'prep.cockroach')]);
    expect(await sequencePrepUrl(enrollment)).toBeNull();
    const next = visit(5, 'pending', 'prep.flea');
    const expired = { ...visit(4, 'pending', 'prep.flea'), prep_expires_at: new Date(Date.now() - 1000) };
    await trx('scheduled_services').insert([visit(9, 'pending', 'prep.flea'), next, expired]);
    expect(await sequencePrepUrl(enrollment)).toMatch(new RegExp(`/prep/${next.prep_token}$`));
    expect(await sequencePrepUrl({ ...enrollment, template_key: 'review_thank_you' })).toBeNull();
    await trx('email_templates').where({ template_key: 'prep.flea' }).update({ active_version_id: null });
    expect(await sequencePrepUrl(enrollment)).toBeNull();
  });

  test('the staff send delivers the short email and keeps a record of what was sent', async () => {
    const content = await shortPrepEmail('prep.flea', { first_name: 'Taylor', prep_url: PREP_URL });
    const payload = { first_name: 'Taylor', project_type: 'Flea Treatment', service_date: 'Friday, January 8', prep_url: PREP_URL };
    await sendTemplate({ templateKey: 'prep.flea', to: 'prep-test@example.com', payload, content, idempotencyKey: `prep-test:${randomUUID()}` });
    const mail = sendgrid.sendOne.mock.calls.at(-1)[0];
    expect({ subject: mail.subject, text: mail.text }).toEqual({ subject: content.subject, text: content.text });
    expect(mail.html).toBe(content.html);
    const record = await trx('email_messages').where({ recipient_email_snapshot: 'prep-test@example.com' }).first();
    expect(record).toMatchObject({ template_key: 'prep.flea', subject_snapshot: content.subject });
  });
});
