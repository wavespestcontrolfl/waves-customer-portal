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
// Gmail, reduced to the ids in its Trash.
const mockTrash = new Set();
jest.mock('../services/email/gmail-client', () => ({
  getAuthClient: jest.fn(async () => null),
  getMessageLabels: jest.fn(async (id) => { if (id === 'down') throw new Error('Gmail is down'); return mockTrash.has(id) ? ['TRASH'] : ['INBOX']; }),
  modifyLabels: jest.fn(async (id) => { mockTrash.delete(id); }),
}));
const mockNotify = jest.fn(async () => ({ id: 'alert' }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: mockNotify }));
jest.mock('../services/email/vendor-sender', () => ({ ...jest.requireActual('../services/email/vendor-sender'), isVendorWeUse: jest.fn(async () => false) }));

const { blockSpamSender, isBlocked, unblockSender, reconcileStaleAutoBlocks } = require('../services/email/spam-blocker');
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
      t.increments('id'); t.string('gmail_id'); t.string('gmail_thread_id'); t.string('from_address'); t.string('from_name'); t.string('subject'); t.string('auto_action'); t.string('classification'); t.boolean('is_archived').defaultTo(false); t.timestamp('updated_at');
      t.text('authentication_results'); t.jsonb('extracted_data'); t.jsonb('label_ids'); t.string('to_address'); t.string('cc_address'); t.string('bcc_address'); t.timestamp('received_at', { useTz: true });
    });
  });
  afterEach(async () => { mockTrash.clear(); mockNotify.mockClear(); for (const table of ['customers', 'leads', 'blocked_email_senders', 'emails']) await mockConn(table).del(); });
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

  describe('unblocking', () => {
    const trashed = (gmail_id, from_address, days = 1) => {
      mockTrash.add(gmail_id);
      return { gmail_id, from_address, auto_action: 'blocked_sender_trashed', classification: 'spam', is_archived: true, received_at: new Date(Date.now() - days * 86400e3) };
    };
    const block = async (row) => (await mockConn('blocked_email_senders').insert(row).returning('id'))[0].id;

    test("the agent's own block gives back the last 30 days, to be sorted like new mail", async () => {
      await mockConn('emails').insert([trashed('g1', 'Pat@sender.example'), trashed('g2', 'sam@sender.example'), trashed('g3', 'pat@sender.example', 40)]);
      expect(await unblockSender(await block({ email_address: 'pat@sender.example', reason: 'spam_auto' }))).toMatchObject({ success: true });
      expect([...mockTrash].sort()).toEqual(['g2', 'g3']);
      expect(await mockConn('emails').where({ gmail_id: 'g1' }).first()).toMatchObject({ classification: null, auto_action: 'classify_cap_deferred', is_archived: false });
      expect(await unblockSender(await block({ domain: 'sender.example', reason: 'spam_auto' }))).toMatchObject({ success: true });
      expect([...mockTrash]).toEqual(['g3']);
    });

    test('mail too old to sort is brought back and left for a person, with an alert', async () => {
      await mockConn('emails').insert([trashed('new', 'pat@sender.example', 13), trashed('old', 'pat@sender.example', 20)]);
      const id = await block({ email_address: 'pat@sender.example', reason: 'spam_auto' });
      mockNotify.mockResolvedValueOnce(null);
      expect(await unblockSender(id)).toEqual({ error: expect.stringContaining('could not be brought back') });
      expect(await unblockSender(id)).toMatchObject({ success: true });
      expect(await mockConn('emails').orderBy('gmail_id').select('auto_action', 'classification', 'is_archived')).toEqual([
        { auto_action: 'classify_cap_deferred', classification: null, is_archived: false }, { auto_action: 'stale_email_skipped', classification: null, is_archived: false }]);
      expect(mockNotify).toHaveBeenCalledTimes(2);
      expect(mockNotify.mock.calls[1][3]).toMatchObject({ bell: true, dedupeKey: `email-restored-old:${id}` });
    });

    test('an email back in the inbox but still marked as spam is put right by the retry', async () => {
      await mockConn('emails').insert(trashed('g1', 'pat@sender.example'));
      mockTrash.clear();
      expect(await unblockSender(await block({ email_address: 'pat@sender.example', reason: 'spam_auto' }))).toMatchObject({ success: true });
      expect(await mockConn('emails').first()).toMatchObject({ classification: null, auto_action: 'classify_cap_deferred', is_archived: false });
    });

    test('a block a person set leaves its mail in Trash', async () => {
      await mockConn('emails').insert(trashed('g1', 'pat@sender.example'));
      expect(await unblockSender(await block({ email_address: 'pat@sender.example', reason: 'manual' }))).toMatchObject({ success: true });
      expect([...mockTrash]).toEqual(['g1']);
    });

    test('mail that cannot be brought back keeps the block, so the unblock can be tried again', async () => {
      await mockConn('emails').insert(trashed('down', 'pat@sender.example'));
      expect(await unblockSender(await block({ email_address: 'pat@sender.example', reason: 'spam_auto' }))).toEqual({ error: expect.stringContaining('could not be brought back') });
      expect(await blocks()).toEqual(['pat@sender.example']);
    });
  });

  test('the morning digest counts blocked mail of the last day and names its senders', async () => {
    const mail = (from_name, hours) => ({ from_name, from_address: 'x@y.example', auto_action: 'blocked_sender_trashed', classification: 'spam', received_at: new Date(Date.now() - hours * 3600e3) });
    await mockConn('emails').insert([mail('Pat', 1), mail('Pat', 2), mail('Sam', 3), mail('Old', 30)]);
    expect(await collectBlockedMailSummary()).toEqual({ total: 3, senders: ['Pat', 'Sam'] });
  });
});
