/**
 * Sweep #7765 B2 on real PostgreSQL: a document email leaves an email_messages row the SendGrid webhook can find, so
 * a bounce lands on that document. Runs the real webhook handler, bounce recovery and retry rail. Invented data only.
 */
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'n-1' })) }));
jest.mock('../services/email-bounce-rescue', () => ({ rescueBouncedAddress: jest.fn(async () => null) }));
jest.mock('../services/email-bounce-reverify', () => ({ reverifyBouncedEmailFromCall: jest.fn(async () => null) }));
jest.mock('../services/sendgrid-mail', () => ({
  ...jest.requireActual('../services/sendgrid-mail'),
  isConfigured: () => true,
  sendOne: jest.fn(),
}));

const { randomUUID } = require('crypto');

(SKIP ? describe.skip : describe)('document email send record (PostgreSQL)', () => {
  const logger = require('../services/logger');
  const sendgrid = require('../services/sendgrid-mail');
  const { DOCUMENT_REQUEST_EMAIL, DOCUMENT_SIGNED_COPY_EMAIL, CUSTOMER_DOCUMENT_EMAIL } = require('../services/document-email-suppression');
  const emails = [];
  let db;
  let recordDocumentEmail;
  let recordUploadedFileEmail;
  let handleEvent;

  beforeAll(() => {
    db = require('../models/db');
    ({ recordDocumentEmail, recordUploadedFileEmail } = require('../services/document-email-ledger'));
    ({ handleEvent } = require('../routes/webhooks-sendgrid'));
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(async () => {
    await db('email_messages').whereIn('recipient_email_snapshot', emails).del();
    await db('customers').whereIn('email', emails).del();
    await db('email_suppressions').whereIn('email', emails).del();
    await db('sendgrid_webhook_events').whereIn('email', emails).del();
    await db.destroy();
  });

  // A misspelled domain: the case bounce recovery would otherwise correct and re-send on its own.
  async function send(template, over = {}) {
    const to = `doc-${randomUUID().slice(0, 8)}@gmial.com`;
    emails.push(to);
    const [customer] = await db('customers').insert({ first_name: 'Pat', last_name: 'Sample', email: to, phone: '+19415550100' }).returning('id');
    const contract = { id: randomUUID(), customer_id: customer.id, recipient_type: 'customer', ...over };
    const messageId = `sg-${randomUUID()}`;
    await recordDocumentEmail({ template, contract, to, subject: 'Sample Agreement from Waves', messageId, hasAttachments: template === DOCUMENT_SIGNED_COPY_EMAIL });
    return { to, contract, messageId, row: () => db('email_messages').where({ provider_message_id: messageId }).first() };
  }
  const event = (sent, over) => ({ email: sent.to, sg_message_id: `${sent.messageId}.filter`, sg_event_id: randomUUID(), timestamp: Math.floor(Date.now() / 1000), ...over });

  async function until(read) {
    for (let i = 0; i < 100; i += 1) {
      const value = await read();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out');
  }

  test.each([
    ['request', DOCUMENT_REQUEST_EMAIL, 'stored_copy_not_replayed'],
    ['signed copy', DOCUMENT_SIGNED_COPY_EMAIL, 'has_attachments'],
  ])('a hard bounce of a %s lands on its own record and is not re-sent to a guessed address', async (_name, template, outcome) => {
    const sent = await send(template);
    await handleEvent(event(sent, { event: 'bounce', type: 'bounce', reason: '550 no such mailbox' }));
    const row = await sent.row();
    expect(row).toMatchObject({ status: 'bounced', trigger_event_id: `customer_contract:${sent.contract.id}`, html_snapshot: null, text_snapshot: null });
    expect(row.bounced_at).toBeInstanceOf(Date);
    const recovery = await until(() => db('email_bounce_recoveries').where({ original_message_id: row.id }).whereNot({ status: 'pending' }).first());
    expect(recovery.status).toBe(outcome);
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });

  test.each([DOCUMENT_REQUEST_EMAIL, DOCUMENT_SIGNED_COPY_EMAIL])('a provider block of $template_key is recorded and never queued for a retry', async (template) => {
    const sent = await send(template);
    await handleEvent(event(sent, { event: 'bounce', type: 'blocked', reason: '550 IP on a block list' }));
    expect(await sent.row()).toMatchObject({ status: 'failed', provider_retry_next_at: null });
  });

  test('a delivery is stamped on the record', async () => {
    const sent = await send(DOCUMENT_REQUEST_EMAIL);
    await handleEvent(event(sent, { event: 'delivered' }));
    expect(await sent.row()).toMatchObject({ status: 'delivered', recipient_type: 'customer', recipient_id: sent.contract.customer_id });
  });

  test.each(['third_party', 'legacy_unverified'])('a %s recipient\'s record belongs to the contract, not the customer', async (recipientType) => {
    const sent = await send(DOCUMENT_REQUEST_EMAIL, { recipient_type: recipientType });
    expect(await sent.row()).toMatchObject({ recipient_type: 'contract_recipient', recipient_id: sent.contract.id });
  });

  test('an uploaded file: a bounce names the file, is not re-sent to a guessed address, and a block is not retried', async () => {
    const upload = async () => {
      const to = `doc-${randomUUID().slice(0, 8)}@gmial.com`;
      emails.push(to);
      const [customer] = await db('customers').insert({ first_name: 'Pat', last_name: 'Sample', email: to, phone: '+19415550100' }).returning('id');
      const sent = { to, customerId: customer.id, documentId: randomUUID(), messageId: `sg-${randomUUID()}` };
      await recordUploadedFileEmail({ template: CUSTOMER_DOCUMENT_EMAIL, subject: 'Your Waves document: Sample', ...sent });
      return { ...sent, row: () => db('email_messages').where({ provider_message_id: sent.messageId }).first() };
    };
    const bounced = await upload();
    await handleEvent(event(bounced, { event: 'bounce', type: 'bounce', reason: '550 no such mailbox' }));
    const row = await bounced.row();
    expect(row).toMatchObject({
      status: 'bounced', trigger_event_id: `customer_document:${bounced.documentId}`, recipient_type: 'customer', recipient_id: bounced.customerId, html_snapshot: null,
    });
    const recovery = await until(() => db('email_bounce_recoveries').where({ original_message_id: row.id }).whereNot({ status: 'pending' }).first());
    expect(recovery.status).toBe('has_attachments');
    expect(sendgrid.sendOne).not.toHaveBeenCalled();

    const blocked = await upload();
    await handleEvent(event(blocked, { event: 'bounce', type: 'blocked', reason: '550 IP on a block list' }));
    expect(await blocked.row()).toMatchObject({ status: 'failed', provider_retry_next_at: null });
  });

  test('a record that cannot be saved does not fail the send, and the log names no address', async () => {
    const to = `doc-${randomUUID().slice(0, 8)}@example.com`;
    await expect(recordDocumentEmail({
      template: { ...DOCUMENT_REQUEST_EMAIL, template_key: 'x'.repeat(200) }, contract: { id: 'c-1', customer_id: 'k-1' }, to, subject: 's', messageId: 'm',
    })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(to);
  });
});
