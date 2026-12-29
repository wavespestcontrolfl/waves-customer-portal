/**
 * A reminder run killed around its send (a deploy), on real PostgreSQL: a reminder the customer may already have is
 * never sent again, and one that never left is sent by the next run. Invented data only; the email provider is mocked.
 */
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'n-1' })) }));
jest.mock('../services/sendgrid-mail', () => ({
  ...jest.requireActual('../services/sendgrid-mail'),
  isConfigured: () => true,
  sendOne: jest.fn(async () => ({ messageId: 'sg-test' })),
}));

const { randomUUID } = require('crypto');

const HOUR = 3600000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

(SKIP ? describe.skip : describe)('document reminder cut off by a restart (PostgreSQL)', () => {
  const sendgrid = require('../services/sendgrid-mail');
  let db;
  let processDueDocumentReminders;
  let customer;
  let template;
  let contract;
  let to;

  beforeAll(() => {
    db = require('../models/db');
    ({ processDueDocumentReminders } = require('../services/document-contract-delivery'));
  });
  afterAll(() => db.destroy());

  beforeEach(async () => {
    jest.clearAllMocks();
    to = `reminder-${randomUUID().slice(0, 8)}@example.com`;
    [customer] = await db('customers').insert({ first_name: 'Pat', last_name: 'Sample', email: to, phone: '+19415550100' }).returning('*');
    [template] = await db('document_templates').insert({
      template_key: `test.reminder.${randomUUID()}`, name: 'Sample agreement', default_delivery_channel: 'email', reminder_schedule_days: JSON.stringify([3, 7]),
    }).returning('*');
    [contract] = await db('customer_contracts').insert({
      customer_id: customer.id, contract_type: 'document_template', document_template_id: template.id, title: 'Sample agreement',
      status: 'sent', recipient_email: to, shared_at: ago(4 * 24), share_token_expires_at: ago(-10 * 24), created_at: ago(4 * 24),
    }).returning('*');
    await db('customer_contract_events').insert({ contract_id: contract.id, customer_id: customer.id, event_type: 'email_sent', metadata: '{}', created_at: ago(4 * 24) });
  });
  afterEach(async () => {
    await db('email_messages').where({ recipient_email_snapshot: to }).del();
    await db('customer_contracts').where({ id: contract.id }).del();
    await db('document_templates').where({ id: template.id }).del();
    await db('customers').where({ id: customer.id }).del();
  });

  const events = (type) => db('customer_contract_events').where({ contract_id: contract.id, event_type: type });
  const emailsSent = () => sendgrid.sendOne.mock.calls.filter(([mail]) => mail.to === to).length;
  // Every event of the first run moves back a day, so the next run is tomorrow's.
  const nextDay = () => db('customer_contract_events').where({ contract_id: contract.id }).update({ created_at: db.raw("created_at - interval '1 day'") });

  test('killed after the email went out, before it was recorded: not sent again', async () => {
    await processDueDocumentReminders();
    expect(emailsSent()).toBe(1);
    // What the kill leaves behind: the claim and the link, but no record of the send.
    expect(await events('reminder_sent').del()).toBe(1);
    await events('email_sent').where('created_at', '>', ago(1)).del();
    await nextDay();
    await processDueDocumentReminders();
    expect(emailsSent()).toBe(1);
  });

  test('killed after the claim, before the link was made: the next run sends it', async () => {
    await events('share_link_created').insert({
      contract_id: contract.id, customer_id: customer.id, event_type: 'share_link_created', metadata: JSON.stringify({ action: 'reminder' }), created_at: ago(30),
    });
    await events('reminder_claimed').insert({
      contract_id: contract.id, customer_id: customer.id, event_type: 'reminder_claimed', metadata: JSON.stringify({ reminderOffsetDays: 3 }), created_at: ago(24),
    });
    await processDueDocumentReminders();
    expect(emailsSent()).toBe(1);
    expect(await events('reminder_sent')).toHaveLength(1);
  });

  test('a held reminder does not stop the next one on the schedule', async () => {
    await processDueDocumentReminders();
    await events('reminder_sent').del();
    await nextDay();
    await db('customer_contracts').where({ id: contract.id }).update({ shared_at: ago(8 * 24) });
    await processDueDocumentReminders();
    expect(emailsSent()).toBe(2);
    expect((await events('reminder_sent')).map((e) => e.metadata.reminderOffsetDays)).toEqual([7]);
  });
});
