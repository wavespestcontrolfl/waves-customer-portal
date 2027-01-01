// Opt-in SQL + route verification on a private local QA database (same
// harness as sms-spam-block-postgres.test.js). Temporary synthetic tables
// only; all writes roll back. No provider is callable.
//
// Covers the codex #4213 P2 finding: GET /log's unlinked-sender customer
// fallback (resolveSmsLogCustomerFallbacks / findSingleCustomerForPhone,
// admin-communications.js) keyed and resolved solely by the contact's last
// ten digits, so an unlinked international sender that happens to share its
// final ten digits with an unrelated US customer (e.g. +442079460958 vs
// +12079460958) was returned wearing that US customer's name and id. The
// fix applies the same NANP-vs-international identity rule the client's
// smsThreadKey and the inbound-sms-read blocked-numbers query already use
// (server/utils/phone.js:phoneIdentityKey / phoneMatchDigits).
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/twilio-failure-alerts', () => ({}));
jest.mock('../services/sms-media', () => ({
  mediaFromOutboundAttachments: jest.fn(() => []),
  signMediaForClient: jest.fn(async (media) => media),
}));
jest.mock('../services/sms-suggest-mode', () => ({ HUMAN_REPLY_TYPES: ['manual', 'ai_approved', 'ai_revised'] }));
jest.mock('../services/sms-auto-send', () => ({}));
jest.mock('../services/messaging/send-customer-message', () => ({}));
jest.mock('../services/sendgrid-mail', () => ({}));
jest.mock('../services/ops-digest', () => ({}));
jest.mock('../utils/known-caller-phone', () => ({
  ...jest.requireActual('../utils/known-caller-phone'), findKnownCallerCustomer: jest.fn(async () => null),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => req.headers.authorization === 'Bearer qa'
    ? next() : res.sendStatus(401),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const router = require('../routes/admin-communications');
const connection = process.env.UNREAD_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
let database;
let mockPg;
let server;
let baseUrl;
const app = express();
app.use(express.json());
app.use('/communications', router);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

async function insertThread({
  contactPhone,
  ourEndpoint = '+19415550199',
  body = 'Synthetic inbound',
  metadata = {},
  twilioSid = null,
  createdAt = new Date(),
  customerId = null,
}) {
  const conversationId = randomUUID();
  await mockPg('conversations').insert({
    id: conversationId, channel: 'sms', our_endpoint_id: ourEndpoint,
    unknown_contact: !customerId, contact_phone: contactPhone, customer_id: customerId,
  });
  await mockPg('messages').insert({
    id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'inbound',
    body, author_type: 'customer', metadata: JSON.stringify(metadata), twilio_sid: twilioSid,
    created_at: createdAt,
  });
  return conversationId;
}

async function getLog(query = '') {
  const response = await fetch(`${baseUrl}/communications/log${query}`, {
    headers: { Authorization: 'Bearer qa' },
  });
  return { status: response.status, body: await response.json() };
}

postgres('GET /log unlinked-sender customer fallback — NANP vs international identity', () => {
  beforeAll(async () => {
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(new URL(connection).pathname)) throw new Error('Use a private QA database');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    mockPg = await database.transaction();
    await mockPg.raw(`
      -- the unanswered-text read always checks staff actions (a visit a person booked or moved, a payment a person recorded)
      CREATE TEMP TABLE scheduled_services (
        id uuid PRIMARY KEY, customer_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
        recurring_parent_id uuid, source_action varchar(60), source varchar(60), service_type text, status varchar(30)
      );
      CREATE TEMP TABLE invoices (id uuid PRIMARY KEY, customer_id uuid, payment_recorded_at timestamptz, payment_recorded_by text);
      CREATE TEMP TABLE reschedule_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid, scheduled_service_id uuid, original_date date, new_date date, initiated_by text, reason_code text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TEMP TABLE customers (id uuid PRIMARY KEY, phone text, first_name text, last_name text, company_name text, pipeline_stage text, deleted_at timestamptz, updated_at timestamptz DEFAULT now(),
        secondary_phone text, secondary_contact_name text, service_contacts_consent_at timestamptz, service_preferences jsonb,
        service_contact_name text, service_contact_phone text, service_contact_email text, service_contact_role text,
        service_contact2_name text, service_contact2_phone text, service_contact2_email text, service_contact2_role text,
        service_contact3_name text, service_contact3_phone text, service_contact3_email text, service_contact3_role text,
        address_line1 text, address_line2 text, city text, zip text, email text);
      CREATE TEMP TABLE sms_spam_senders (phone varchar(20) PRIMARY KEY);
      CREATE TEMP TABLE leads (id uuid PRIMARY KEY, customer_id uuid, phone text, first_name text, last_name text, status text, converted_at timestamptz, deleted_at timestamptz);
      CREATE TEMP TABLE conversations (id uuid PRIMARY KEY, customer_id uuid, channel text, our_endpoint_id text, contact_phone text, unknown_contact boolean DEFAULT false,
        metadata jsonb, inbox_handled_at timestamptz, inbox_handled_by uuid, inbox_pinned_at timestamptz);
      CREATE TEMP TABLE messages (id uuid PRIMARY KEY, conversation_id uuid, channel text, direction text, body text,
        media jsonb DEFAULT '[]', author_type text, delivery_status text, message_type text, is_read boolean, read_at timestamptz,
        metadata jsonb DEFAULT '{}', twilio_sid text, created_at timestamptz DEFAULT now());
      CREATE TEMP TABLE sms_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), twilio_sid text, direction text,
        message_type text, status text, customer_id uuid, from_phone text, to_phone text, message_body text,
        metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now());
      CREATE TEMP TABLE messaging_audit_log (id bigserial PRIMARY KEY, provider_message_id text, channel text,
        metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now());
      CREATE TEMP TABLE message_drafts (id uuid PRIMARY KEY, intent text, sms_log_id uuid);
      CREATE TEMP TABLE blocked_numbers (id uuid PRIMARY KEY, number text, block_type text);
      CREATE TEMP TABLE inbound_sms_optout_receipts (
        message_sid text PRIMARY KEY, phone text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
      -- the pending search reads calls that answered an inbound text
      CREATE TEMP TABLE call_log (id uuid PRIMARY KEY, customer_id uuid, direction text, from_phone text,
        to_phone text, status text, answered_by text, duration_seconds integer, source text,
        v2_extraction_status text, ai_extraction_enriched jsonb, metadata jsonb,
        created_at timestamptz NOT NULL DEFAULT now());
    `);
  });
  afterAll(async () => {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    await mockPg?.rollback(); await database?.destroy();
  });
  beforeEach(async () => {
    await mockPg.raw('TRUNCATE customers, conversations, messages, sms_log, messaging_audit_log, message_drafts, blocked_numbers, inbound_sms_optout_receipts');
  });

  test('a search finds texts by kind and direction, as whole words only', async () => {
    const conversationId = await insertThread({ contactPhone: '+19415559880', body: 'Synthetic question' });
    const outbound = (messageType, body) => mockPg('messages').insert({
      id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'outbound', body, message_type: messageType, delivery_status: 'sent',
    });
    await outbound('appointment_reminder', 'See you at nine');
    await outbound('review_request', 'How did we do');
    await outbound('billing_notice', 'Synthetic balance');
    // A plural inside the kind ("series_") keeps its separator, so the words after it stay words.
    await outbound('reschedule_series_confirmation', 'Your plan moved');
    const found = async (search) => (await getLog(`?search=${encodeURIComponent(search)}`)).body.messages.map((row) => row.body).sort();
    expect(await found('Reminders')).toEqual(['See you at nine']);
    expect(await found('review request')).toEqual(['How did we do']);
    expect(await found('inbound')).toEqual(['Synthetic question']);
    expect(await found('confirmation')).toEqual(['Your plan moved']);
    expect(await found('series')).toEqual(['Your plan moved']);
    expect(await found('outbound')).toEqual(['How did we do', 'See you at nine', 'Synthetic balance', 'Your plan moved']);
    expect(await found('Bill')).toEqual([]);
  });

  test('a search reads days, and finds a customer by email and street', async () => {
    const customerId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Fixture', phone: '+19415559881', email: 'fixture@example.invalid', address_line1: '12 Sample Way' });
    const at = (body, createdAt) => insertThread({ contactPhone: '+19415559881', body, customerId, createdAt: new Date(createdAt) });
    // 9 PM on November 30 in Florida is already December 1 in UTC.
    await at('late november', '2025-12-01T02:00:00Z');
    await at('early december', '2025-12-01T15:00:00Z');
    const found = async (search) => (await getLog(`?search=${encodeURIComponent(search)}`)).body.messages.map((row) => row.body).sort();
    expect(await found('fixture in november 2025')).toEqual(['late november']);
    expect(await found('12/1/2025')).toEqual(['early december']);
    expect(await found('fixture@example.invalid')).toEqual(['early december', 'late november']);
    expect(await found('12 sample since 12/1/2025')).toEqual(['early december']);
  });

  test('pending search returns the matching peer history with the unanswered row first', async () => {
    const conversationId = await insertThread({ contactPhone: '+19415559870', body: 'Can you confirm the visit?' });
    const pending = await mockPg('messages').where({ conversation_id: conversationId }).first();
    await mockPg('messages').insert({
      id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'outbound',
      body: 'Earlier estimate details', message_type: 'reminder', delivery_status: 'sent',
      created_at: new Date(new Date(pending.created_at).getTime() - 1000),
    });
    await insertThread({ contactPhone: '+19415559871', body: 'A different pending question?' });
    const first = await getLog('?needsResponse=true&search=estimate&limit=1');
    expect(first.status).toBe(200);
    expect(first.body.messages.map(row => row.id)).toEqual([pending.id]);
    expect(first.body.hasMore).toBe(true);
    const second = await getLog('?needsResponse=true&search=estimate&limit=1&page=2');
    expect(second.status).toBe(200);
    expect(second.body.messages.map(row => row.body)).toEqual(['Earlier estimate details']);
    expect(second.body.hasMore).toBe(false);

    await mockPg('messages').where({ id: pending.id }).update({ is_read: true });
    expect((await getLog('?needsResponse=true&search=estimate')).body.messages).toHaveLength(2);
    await mockPg('messages').insert({
      id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'outbound',
      body: 'Confirmed.', message_type: 'manual', delivery_status: 'sent',
      created_at: new Date(new Date(pending.created_at).getTime() + 1000),
    });
    expect((await getLog('?needsResponse=true&search=estimate')).body.messages).toEqual([]);
  });

  test.each([
    ['an exact provider SID', 'SM-immutable-peer'],
    ['a unique null-SID backfill link', null],
  ])('needs-response history keeps the event peer after a customer phone change using %s', async (_label, sid) => {
    const customerId = randomUUID();
    const conversationId = randomUUID();
    const pendingId = randomUUID();
    const replyId = randomUUID();
    const originalPhone = '+19415559820';
    const changedPhone = '+19415559821';
    const ours = '+19415550199';
    await mockPg('customers').insert({
      id: customerId, phone: originalPhone, first_name: 'Ada', last_name: 'Changed',
    });
    await mockPg('conversations').insert({
      id: conversationId, customer_id: customerId, channel: 'sms',
      our_endpoint_id: ours, contact_phone: originalPhone,
    });
    await mockPg('messages').insert({
      id: pendingId, conversation_id: conversationId, channel: 'sms', direction: 'inbound',
      body: 'Can you confirm the original address?', author_type: 'customer',
      delivery_status: 'received', message_type: 'inbound', twilio_sid: sid,
      created_at: '2026-09-30T12:00:00Z',
    });
    await mockPg('sms_log').insert({
      customer_id: customerId, direction: 'inbound', from_phone: originalPhone, to_phone: ours,
      message_body: 'Can you confirm the original address?', message_type: 'inbound',
      status: 'received', twilio_sid: sid, created_at: '2026-09-30T12:00:00Z',
    });
    await mockPg('customers').where({ id: customerId }).update({ phone: changedPhone });
    await mockPg('conversations').where({ id: conversationId }).update({ contact_phone: changedPhone });
    await mockPg('messages').insert({
      id: replyId, conversation_id: conversationId, channel: 'sms', direction: 'outbound',
      body: 'Reply sent to the new number', author_type: 'admin', delivery_status: 'sent',
      message_type: 'manual', twilio_sid: 'SM-new-number-reply',
      created_at: '2026-09-30T12:01:00Z',
    });
    await mockPg('sms_log').insert({
      customer_id: customerId, direction: 'outbound', from_phone: ours, to_phone: changedPhone,
      message_body: 'Reply sent to the new number', message_type: 'manual', status: 'sent',
      twilio_sid: 'SM-new-number-reply', created_at: '2026-09-30T12:01:00Z',
    });

    const pending = await getLog('?needsResponse=true');
    expect(pending.status).toBe(200);
    expect(pending.body.messages).toEqual([
      expect.objectContaining({
        id: pendingId, from: originalPhone, to: ours, customerId: null,
        customerName: 'Ada Changed', responseNeedsResponse: true,
      }),
    ]);
    expect((await getLog(`?needsResponse=true&phone=${encodeURIComponent(originalPhone)}`))
      .body.messages.map((message) => message.id)).toEqual([pendingId]);
    expect((await getLog(`?needsResponse=true&search=${encodeURIComponent(originalPhone)}`))
      .body.messages.map((message) => message.id)).toEqual([pendingId]);

    const ordinary = await getLog();
    expect(ordinary.status).toBe(200);
    expect(ordinary.body.messages.find((message) => message.id === replyId)).toMatchObject({
      from: ours, to: changedPhone, customerId,
    });
    expect(ordinary.body.messages.find((message) => message.id === pendingId)).toMatchObject({
      from: originalPhone, to: ours, customerId: null, customerName: 'Ada Changed',
      // The reply recipient is cleared, but the linked row still rides as the
      // call hint (#5614) — /call re-validates it against the customer's numbers.
      linkedCustomerId: customerId,
    });
    expect(ordinary.body.messages.every((message) => !Object.hasOwn(message, 'responseNeedsResponse'))).toBe(true);
  });

  test('authoritative pending flag survives legacy-only prior question context', async () => {
    const conversationId = randomUUID();
    const statementId = randomUUID();
    const okayId = randomUUID();
    const contactPhone = '+19415559822';
    const ours = '+19415550199';
    await mockPg('conversations').insert({
      id: conversationId, channel: 'sms', our_endpoint_id: ours,
      unknown_contact: true, contact_phone: contactPhone,
    });
    await mockPg('messages').insert([
      {
        id: statementId, conversation_id: conversationId, channel: 'sms', direction: 'outbound',
        body: 'The work is complete.', author_type: 'admin', delivery_status: 'sent',
        message_type: 'manual', twilio_sid: 'SM-canonical-statement',
        created_at: '2026-09-30T12:00:00Z',
      },
      {
        id: okayId, conversation_id: conversationId, channel: 'sms', direction: 'inbound',
        body: 'Okay', author_type: 'customer', delivery_status: 'received',
        message_type: 'inbound', twilio_sid: 'SM-canonical-okay',
        created_at: '2026-09-30T12:02:00Z',
      },
    ]);
    await mockPg('sms_log').insert([
      {
        direction: 'outbound', from_phone: ours, to_phone: contactPhone,
        message_body: 'The work is complete.', message_type: 'manual', status: 'sent',
        twilio_sid: 'SM-canonical-statement', created_at: '2026-09-30T12:00:00Z',
      },
      {
        direction: 'outbound', from_phone: ours, to_phone: contactPhone,
        message_body: 'Does 9am work?', message_type: 'manual', status: 'sent',
        twilio_sid: 'SM-legacy-only-question', created_at: '2026-09-30T12:01:00Z',
      },
      {
        direction: 'inbound', from_phone: contactPhone, to_phone: ours,
        message_body: 'Okay', message_type: 'inbound', status: 'received',
        twilio_sid: 'SM-canonical-okay', created_at: '2026-09-30T12:02:00Z',
      },
    ]);

    const { status, body } = await getLog('?needsResponse=true');
    expect(status).toBe(200);
    expect(body.messages.find((message) => message.id === okayId)).toMatchObject({
      courtesyOnly: true,
      responseNeedsResponse: true,
      from: contactPhone,
      to: ours,
    });
    expect(body.messages.find((message) => message.id === statementId)).toMatchObject({
      responseNeedsResponse: false,
    });
    expect(body.messages.some((message) => message.body === 'Does 9am work?')).toBe(false);
  });

  test('pending search supports multiple matching rows across multiple peers', async () => {
    await insertThread({ contactPhone: '+19415559870', body: 'Can you confirm the estimate?' });
    await insertThread({ contactPhone: '+19415559871', body: 'Can you revise the estimate?' });
    const result = await getLog('?needsResponse=true&search=estimate');
    expect(result.status).toBe(200);
    expect(result.body.messages).toHaveLength(2);
  });

  test('pending search does not match recruiting-only history hidden from the reader', async () => {
    const conversationId = await insertThread({ contactPhone: '+19415559870', body: 'Can you confirm the visit?' });
    await mockPg('messages').insert({
      id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'outbound',
      body: 'Private interview link', message_type: 'job_invite', delivery_status: 'sent',
    });
    const result = await getLog('?needsResponse=true&search=interview');
    expect(result.status).toBe(200);
    expect(result.body.messages).toEqual([]);
  });

  // The unknown-sender bell links ?message=<MessageSid> (no phone in a link);
  // the inbox resolves that sid to the sender's whole conversation.
  test('twilioSid resolves one message to its contact thread only; an unknown sid returns nothing', async () => {
    await insertThread({ contactPhone: '+19415550142', body: 'Synthetic first', twilioSid: 'SMsyntheticsid0001' });
    await insertThread({ contactPhone: '+19415550142', ourEndpoint: '+19415550198', body: 'Synthetic same sender, other line' });
    await insertThread({ contactPhone: '+19415550143', body: 'Synthetic other sender' });

    const hit = await getLog('?twilioSid=SMsyntheticsid0001');
    expect(hit.status).toBe(200);
    expect(hit.body.messages.map((m) => m.body).sort()).toEqual(['Synthetic first', 'Synthetic same sender, other line']);

    const miss = await getLog('?twilioSid=SMdoesnotexist');
    expect(miss.status).toBe(200);
    expect(miss.body.messages).toEqual([]);
  });

  // The anchored message is always in the response, even when more than a page
  // of newer messages from the same contact push it out of the newest-first cap.
  test('twilioSid keeps the anchored row when newer messages fill the page, and hasMore stays truthful', async () => {
    const at = (minutes) => new Date(Date.UTC(2026, 8, 1, 12, minutes));
    await insertThread({ contactPhone: '+19415550150', body: 'Synthetic anchor', twilioSid: 'SMsyntheticanchor', createdAt: at(0) });
    for (let i = 1; i <= 3; i += 1) await insertThread({ contactPhone: '+19415550150', body: `Synthetic newer ${i}`, createdAt: at(i) });

    const { body } = await getLog('?twilioSid=SMsyntheticanchor&limit=2');
    expect(body.messages.map((m) => m.body)).toEqual(['Synthetic newer 3', 'Synthetic newer 2', 'Synthetic anchor']);
    expect(body.messages.at(-1).twilioSid).toBe('SMsyntheticanchor');
    expect(body.hasMore).toBe(true); // ordinary pages still continue past the page

    const inPage = await getLog('?twilioSid=SMsyntheticanchor&limit=10');
    expect(inPage.body.messages).toHaveLength(4); // no duplicate when the page already holds it
  });

  test('customerId + twilioSid scopes to that customer, keeps its anchor past the cap, and never returns a foreign sid\'s row', async () => {
    const mine = randomUUID();
    const theirs = randomUUID();
    await mockPg('customers').insert([
      { id: mine, phone: '+19415550160', first_name: 'Mina', last_name: 'Ortiz' },
      { id: theirs, phone: '+19415550161', first_name: 'Theo', last_name: 'Vance' },
    ]);
    const at = (minutes) => new Date(Date.UTC(2026, 8, 1, 12, minutes));
    await insertThread({ contactPhone: '+19415550160', customerId: mine, body: 'Synthetic mine anchor', twilioSid: 'SMmineanchor', createdAt: at(0) });
    for (let i = 1; i <= 3; i += 1) await insertThread({ contactPhone: '+19415550160', customerId: mine, body: `Synthetic mine newer ${i}`, createdAt: at(i) });
    await insertThread({ contactPhone: '+19415550161', customerId: theirs, body: 'Synthetic foreign', twilioSid: 'SMforeign', createdAt: at(2) });

    const own = await getLog(`?customerId=${mine}&twilioSid=SMmineanchor&limit=2`);
    expect(own.body.messages.map((m) => m.body)).toEqual(['Synthetic mine newer 3', 'Synthetic mine newer 2', 'Synthetic mine anchor']);

    const foreign = await getLog(`?customerId=${mine}&twilioSid=SMforeign&limit=2`);
    expect(foreign.status).toBe(200);
    expect(foreign.body.messages.map((m) => m.body)).toEqual(['Synthetic mine newer 3', 'Synthetic mine newer 2']);
    expect(JSON.stringify(foreign.body)).not.toContain('Synthetic foreign');
  });

  test('an unlinked +44 sender sharing a US customer\'s last 10 digits resolves to NO customer', async () => {
    await mockPg('customers').insert({
      id: randomUUID(), phone: '+12079460958', first_name: 'Dana', last_name: 'Ordway',
    });
    await insertThread({ contactPhone: '+442079460958', body: 'Synthetic UK inbound' });

    const { status, body } = await getLog();
    expect(status).toBe(200);
    const msg = body.messages.find((m) => m.body === 'Synthetic UK inbound');
    expect(msg).toBeDefined();
    expect(msg.customerId).toBeNull();
    expect(msg.customerName).toBeNull();
  });

  test.each([
    ['+19415551234', 'stored +1 E.164'],
    ['9415551234', 'stored bare 10-digit'],
    ['(941) 555-1234', 'stored formatted'],
  ])('the existing US customer still resolves from its own number (%s — %s)', async (storedPhone) => {
    const customerId = randomUUID();
    await mockPg('customers').insert({
      id: customerId, phone: storedPhone, first_name: 'Priya', last_name: 'Nassif',
    });
    await insertThread({ contactPhone: '+19415551234', body: 'Synthetic US inbound' });

    const { status, body } = await getLog();
    expect(status).toBe(200);
    const msg = body.messages.find((m) => m.body === 'Synthetic US inbound');
    expect(msg).toBeDefined();
    expect(msg.customerId).toBe(customerId);
    expect(msg.customerName).toBe('Priya Nassif');
  });

  test('both an international sender and its unrelated US last-10 match resolve independently in the same page', async () => {
    const usCustomerId = randomUUID();
    await mockPg('customers').insert({
      id: usCustomerId, phone: '+12079460958', first_name: 'Dana', last_name: 'Ordway',
    });
    await insertThread({ contactPhone: '+442079460958', body: 'Synthetic UK inbound', ourEndpoint: '+19415550199' });
    await insertThread({ contactPhone: '+12079460958', body: 'Synthetic matching US inbound', ourEndpoint: '+19415550299' });

    const { body } = await getLog();
    const uk = body.messages.find((m) => m.body === 'Synthetic UK inbound');
    const us = body.messages.find((m) => m.body === 'Synthetic matching US inbound');
    expect(uk.customerId).toBeNull();
    expect(us.customerId).toBe(usCustomerId);
    expect(us.customerName).toBe('Dana Ordway');
  });

  test('the customers behind a whole page of unlinked numbers are read together; a shared number names nobody', async () => {
    const [one, twinA, twinB] = [randomUUID(), randomUUID(), randomUUID()];
    await mockPg('customers').insert([
      { id: one, phone: '(941) 555-3301', first_name: 'Synthetic', last_name: 'One' },
      { id: twinA, phone: '+19415553302', first_name: 'Synthetic', last_name: 'TwinA' },
      { id: twinB, phone: '9415553302', first_name: 'Synthetic', last_name: 'TwinB' },
      { id: randomUUID(), phone: '+19415553303', first_name: 'Synthetic', last_name: 'Gone', deleted_at: new Date() },
    ]);
    const numbers = ['+19415553301', '+19415553302', '+19415553303', '+19415553304', '+19415553305', '+19415553306'];
    for (const contactPhone of numbers) await insertThread({ contactPhone });

    const reads = [];
    const note = (query) => { if (/from "customers" where "deleted_at" is null and regexp_replace/.test(query.sql)) reads.push(query.sql); };
    mockPg.on('query', note);
    const { status, body } = await getLog();
    mockPg.removeListener('query', note);

    expect(status).toBe(200);
    expect(Object.fromEntries(body.messages.map((m) => [m.from, m.customerId]))).toEqual({
      '+19415553301': one, '+19415553302': null, '+19415553303': null, '+19415553304': null, '+19415553305': null, '+19415553306': null,
    });
    expect(reads).toHaveLength(1);
  });

  test('malformed draft metadata stays a normal log row instead of raising an invalid UUID error', async () => {
    await insertThread({
      contactPhone: '+19415559876',
      body: 'Malformed draft metadata',
      metadata: { draft_id: 'not-a-uuid' },
      twilioSid: 'SM-malformed',
    });
    const { status, body } = await getLog();
    expect(status).toBe(200);
    expect(body.messages.find((message) => message.body === 'Malformed draft metadata')).toBeDefined();
  });

  test('projects the exact canonical inbound anchor and provider handoff time for an approved draft', async () => {
    const conversationId = randomUUID();
    const inboundMessageId = randomUUID();
    const inboundLogId = randomUUID();
    const draftId = randomUUID();
    const outboundMessageId = randomUUID();
    await mockPg('conversations').insert({
      id: conversationId, channel: 'sms', our_endpoint_id: '+19415550199',
      unknown_contact: true, contact_phone: '+19415559878',
    });
    await mockPg('messages').insert([
      {
        id: inboundMessageId, conversation_id: conversationId, channel: 'sms', direction: 'inbound',
        body: 'Can you check the gate?', author_type: 'customer', twilio_sid: 'SM-anchor-exact',
        created_at: '2026-09-30T12:00:00Z',
      },
      {
        id: outboundMessageId, conversation_id: conversationId, channel: 'sms', direction: 'outbound',
        body: 'Yes, we can.', author_type: 'admin', twilio_sid: 'SM-reply-exact',
        message_type: 'ai_approved', delivery_status: 'sent', created_at: '2026-09-30T12:00:10Z',
      },
    ]);
    await mockPg('sms_log').insert([
      {
        id: inboundLogId, twilio_sid: 'SM-anchor-exact', direction: 'inbound',
        message_type: 'inbound', status: 'received', created_at: '2026-09-30T12:00:00Z',
      },
      {
        twilio_sid: 'SM-reply-exact', direction: 'outbound', message_type: 'ai_approved',
        status: 'sent', metadata: { draft_id: draftId }, created_at: '2026-09-30T12:00:04Z',
      },
    ]);
    await mockPg('message_drafts').insert({ id: draftId, intent: 'reply', sms_log_id: inboundLogId });

    const { status, body } = await getLog();
    expect(status).toBe(200);
    const reply = body.messages.find((item) => item.id === outboundMessageId);
    expect(reply).toMatchObject({
      responseIsAnswer: true,
      responseReplyToMessageId: inboundMessageId,
      responseCreatedAt: '2026-09-30T12:00:04.000Z',
      createdAt: '2026-09-30T12:00:10.000Z',
    });
  });

  test('fails closed when a draft anchor has duplicate canonical inbound twins', async () => {
    const conversationId = randomUUID();
    const inboundLogId = randomUUID();
    const draftId = randomUUID();
    const outboundMessageId = randomUUID();
    await mockPg('conversations').insert({
      id: conversationId, channel: 'sms', our_endpoint_id: '+19415550199',
      unknown_contact: true, contact_phone: '+19415559879',
    });
    await mockPg('messages').insert([
      ...[randomUUID(), randomUUID()].map((id) => ({
        id, conversation_id: conversationId, channel: 'sms', direction: 'inbound',
        body: 'Duplicate canonical twin', author_type: 'customer', twilio_sid: 'SM-anchor-duplicate',
      })),
      {
        id: outboundMessageId, conversation_id: conversationId, channel: 'sms', direction: 'outbound',
        body: 'Draft reply', author_type: 'admin', twilio_sid: 'SM-reply-duplicate',
        message_type: 'ai_revised', delivery_status: 'sent',
      },
    ]);
    await mockPg('sms_log').insert([
      { id: inboundLogId, twilio_sid: 'SM-anchor-duplicate', direction: 'inbound', status: 'received' },
      {
        twilio_sid: 'SM-reply-duplicate', direction: 'outbound', message_type: 'ai_revised',
        status: 'sent', metadata: { draft_id: draftId },
      },
    ]);
    await mockPg('message_drafts').insert({ id: draftId, intent: 'reply', sms_log_id: inboundLogId });

    const { status, body } = await getLog();
    expect(status).toBe(200);
    expect(body.messages.find((item) => item.id === outboundMessageId)).toMatchObject({
      responseIsAnswer: false,
      responseReplyToMessageId: null,
    });
  });

  test('loads prior outbound context set-wise for courtesy classification', async () => {
    const conversationId = randomUUID();
    await mockPg('conversations').insert({
      id: conversationId, channel: 'sms', our_endpoint_id: '+19415550199',
      unknown_contact: true, contact_phone: '+19415559877',
    });
    const insertMessage = (createdAt, direction, body) => mockPg('messages').insert({
      id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction, body,
      author_type: direction === 'inbound' ? 'customer' : 'admin',
      delivery_status: direction === 'outbound' ? 'sent' : 'received',
      message_type: direction === 'outbound' ? 'manual' : 'inbound', created_at: createdAt,
    });
    await insertMessage('2026-09-30T12:00:00Z', 'outbound', 'Does 9am work?');
    await insertMessage('2026-09-30T12:01:00Z', 'inbound', 'Okay');
    await insertMessage('2026-09-30T12:02:00Z', 'outbound', 'Your service is complete. Reply STOP to opt out.');
    await insertMessage('2026-09-30T12:03:00Z', 'inbound', 'Thanks!');

    const { status, body } = await getLog();
    expect(status).toBe(200);
    expect(body.messages.find((message) => message.body === 'Okay').courtesyOnly).toBe(false);
    expect(body.messages.find((message) => message.body === 'Thanks!').courtesyOnly).toBe(true);
  });

  test.each([true, false])(
    'projects a delayed receipt-backed STOP before a later question (legacy row: %s)',
    async (withLegacyStop) => {
      const conversationId = randomUUID();
      const contactPhone = '+19415559880';
      await mockPg('conversations').insert({
        id: conversationId, channel: 'sms', our_endpoint_id: '+19415550199',
        unknown_contact: true, contact_phone: contactPhone,
      });
      await mockPg('inbound_sms_optout_receipts').insert({
        message_sid: 'SM-delayed-stop', phone: contactPhone, applied_at: '2026-09-30T12:01:00Z',
      });
      await mockPg('messages').insert([
        {
          id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'inbound',
          body: 'Can you still come Friday?', author_type: 'customer', message_type: 'inbound',
          twilio_sid: 'SM-real-question', created_at: '2026-09-30T12:02:00Z',
        },
        {
          id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'inbound',
          body: 'STOP', author_type: 'customer', message_type: 'inbound',
          twilio_sid: 'SM-delayed-stop', created_at: '2026-09-30T12:03:00Z',
        },
      ]);
      if (withLegacyStop) {
        await mockPg('sms_log').insert({
          twilio_sid: 'SM-delayed-stop', direction: 'inbound', message_type: 'opt_out',
          status: 'received', created_at: '2026-09-30T12:03:00Z',
        });
      }

      const { status, body } = await getLog();
      expect(status).toBe(200);
      expect(body.messages.find((message) => message.body === 'STOP')).toMatchObject({
        messageType: 'inbound',
        responseMessageType: 'opt_out',
        createdAt: '2026-09-30T12:01:00.000Z',
      });
      expect(body.messages.find((message) => message.body === 'Can you still come Friday?')).toMatchObject({
        responseMessageType: 'inbound',
        createdAt: '2026-09-30T12:02:00.000Z',
      });
    },
  );
});
