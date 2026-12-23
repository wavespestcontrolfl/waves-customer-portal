// CI's DB-gated pass runs this against PostgreSQL, in a throwaway schema with the columns the spam agent reads.
// A real person must not be lost to one wrong spam verdict (owner 2026-12-23).
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ getAuthClient: jest.fn(async () => null) }));
jest.mock('../services/email/vendor-sender', () => ({ ...jest.requireActual('../services/email/vendor-sender'), isVendorWeUse: jest.fn(async () => false) }));

const { blockSpamSender, isBlocked, reconcileStaleAutoBlocks } = require('../services/email/spam-blocker');
const { isKnownSender, collectBlockedMailSummary } = require('../services/email/inbox-hygiene');

(SKIP ? describe.skip : describe)('spam agent on PostgreSQL', () => {
  const schema = `spam_safety_${randomUUID().replaceAll('-', '')}`;
  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    await mockConn.schema.createTable('customers', (t) => {
      t.increments('id'); t.string('email'); t.string('service_contact_email'); t.string('service_contact2_email'); t.string('service_contact3_email');
      t.jsonb('irrigation_email_contacts'); t.timestamp('deleted_at');
    });
    await mockConn.schema.createTable('leads', (t) => { t.increments('id'); t.string('email'); t.string('status'); t.timestamp('deleted_at'); });
    await mockConn.schema.createTable('vendor_email_domains', (t) => { t.increments('id'); t.string('domain'); });
    await mockConn.schema.createTable('blocked_email_senders', (t) => {
      t.increments('id'); t.string('domain'); t.string('email_address'); t.string('gmail_filter_id'); t.string('reason'); t.integer('blocked_count').defaultTo(0); t.timestamps(true, true);
    });
    await mockConn.schema.createTable('emails', (t) => {
      t.increments('id'); t.string('gmail_id'); t.string('gmail_thread_id'); t.string('from_address'); t.string('from_name'); t.string('subject'); t.string('auto_action');
      t.text('authentication_results'); t.jsonb('extracted_data'); t.jsonb('label_ids'); t.string('to_address'); t.string('cc_address'); t.string('bcc_address'); t.timestamp('received_at', { useTz: true });
    });
  });
  afterEach(async () => { for (const table of ['customers', 'leads', 'blocked_email_senders', 'emails']) await mockConn(table).del(); });
  afterAll(async () => { await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]); await mockConn.destroy(); });

  const passed = 'mx.google.com; dkim=pass header.i=@sender.example; spf=pass smtp.mailfrom=sender.example';
  // As the 8 PM sweep hands over an email it has just trashed.
  const trashSpam = async (extra = {}) => {
    const [row] = await mockConn('emails').insert({ from_address: 'pat@sender.example', auto_action: 'spam_trashed_blocking', authentication_results: passed, received_at: new Date(), ...extra }).returning('*');
    await blockSpamSender({ id: row.id, from_address: row.from_address, gmail_thread_id: row.gmail_thread_id, authentication_results: row.authentication_results, received_at: row.received_at });
    await mockConn('emails').where({ id: row.id }).update({ auto_action: 'spam_trashed_after_quarantine' });
  };
  const blocks = () => mockConn('blocked_email_senders').pluck('email_address');

  test('a first spam email blocks nobody; a second one blocks its sender', async () => {
    await trashSpam();
    expect(await blocks()).toEqual([]);
    await trashSpam({ from_address: 'someone@sender.example' });
    expect(await blocks()).toEqual([]);
    await trashSpam({ from_address: 'Pat@Sender.example' });
    expect(await blocks()).toEqual(['pat@sender.example']);
  });

  test('an email a person marked as spam blocks its sender at once', async () => {
    await trashSpam({ extracted_data: { staff_label: true } });
    expect(await blocks()).toEqual(['pat@sender.example']);
  });

  test('forged emails never block the person they pretend to be', async () => {
    const forged = 'mx.google.com; dkim=none; spf=fail smtp.mailfrom=evil.example';
    await trashSpam({ authentication_results: forged });
    await trashSpam({ authentication_results: forged, extracted_data: { staff_label: true } });
    await trashSpam();
    expect(await blocks()).toEqual([]);
  });

  test.each([
    ['their main address', { email: 'Pat@Sender.example' }],
    ['a second contact', { email: 'a@b.example', service_contact2_email: ' pat@sender.example ' }],
    ['one of two in a field', { service_contact_email: 'sam@b.example, pat@sender.example' }],
    ['a watering contact', { irrigation_email_contacts: JSON.stringify(['pat@sender.example']) }],
  ])('a customer is known by %s, never blocked, and an old block comes off', async (_, customer) => {
    await mockConn('customers').insert(customer);
    expect(await isKnownSender('Pat@sender.example')).toMatchObject({ known: true, kind: 'customer' });
    await trashSpam(); await trashSpam();
    expect(await blocks()).toEqual([]);
    await mockConn('blocked_email_senders').insert([{ email_address: 'pat@sender.example', reason: 'spam_auto' }, { email_address: 'at@sender.example', reason: 'spam_auto' }]);
    await reconcileStaleAutoBlocks();
    expect(await blocks()).toEqual(['at@sender.example']);
    await mockConn('blocked_email_senders').insert({ email_address: 'pat@sender.example', reason: 'spam_auto' });
    expect(await isBlocked('pat@sender.example')).toBe(false);
    expect(await isBlocked('at@sender.example')).toBe(true);
  });

  test('the morning digest counts blocked mail of the last day and names its senders', async () => {
    const mail = (from_name, hours) => ({ from_name, from_address: 'x@y.example', auto_action: 'blocked_sender_trashed', received_at: new Date(Date.now() - hours * 3600e3) });
    await mockConn('emails').insert([mail('Pat', 1), mail('Pat', 2), mail('Sam', 3), mail('Old', 30)]);
    expect(await collectBlockedMailSummary()).toEqual({ total: 3, senders: ['Pat', 'Sam'] });
  });
});
