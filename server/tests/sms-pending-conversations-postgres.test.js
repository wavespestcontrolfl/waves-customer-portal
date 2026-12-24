const mockRawCalls = [];
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  db.raw = (...args) => { mockRawCalls.push(args); return mockTrx.raw(...args); };
  return db;
});

const { randomUUID } = require('node:crypto');
const { createSmsResponseTables } = require('./fixtures/sms-response-postgres');
const { loadPendingSmsConversations, countPendingSmsConversations, waitsFor, NEEDS_REPLY_SINCE } = require('../services/sms-pending-conversations');

const connection = process.env.UNREAD_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
let database;
let mockTrx;
let tick;

postgres('pending SMS conversation query (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(connection);
    if (url.hostname !== '127.0.0.1' || !/^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname)) {
      throw new Error('Use a dedicated localhost waves_qa_<32hex> database');
    }
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    mockTrx = await database.transaction();
    await createSmsResponseTables(mockTrx);
    await mockTrx.raw('CREATE INDEX messages_conversation_created_idx ON messages (conversation_id, created_at DESC)');
    await mockTrx.raw('CREATE INDEX sms_log_twilio_sid_idx ON sms_log (twilio_sid) WHERE twilio_sid IS NOT NULL');
  });

  afterAll(async () => { await mockTrx?.rollback(); await database?.destroy(); });

  beforeEach(async () => {
    await mockTrx.raw('TRUNCATE messages, conversations, customers, sms_log, call_log, blocked_numbers, message_drafts, messaging_audit_log, inbound_sms_optout_receipts');
    tick = new Date('2026-09-23T12:00:00.000Z');
    mockRawCalls.length = 0;
  });

  async function seed({
    phone = '+19415550100', ours = '+19415550190', customerId = null,
    direction = 'inbound', body = 'Can you call me?',
    messageType = direction === 'inbound' ? 'inbound' : 'manual',
    status = direction === 'inbound' ? 'received' : 'delivered',
    metadata = {}, media = [], legacy = true, read = false, auditMetadata = null,
  } = {}) {
    const createdAt = tick;
    tick = new Date(tick.getTime() + 1000);
    let ownerId = customerId;
    if (customerId === 'new') {
      ownerId = randomUUID();
      await mockTrx('customers').insert({ id: ownerId, phone });
    }
    let conversation = await mockTrx('conversations')
      .where({ customer_id: ownerId, contact_phone: phone, our_endpoint_id: ours }).first();
    if (!conversation) {
      conversation = { id: randomUUID(), customer_id: ownerId, channel: 'sms', contact_phone: phone, our_endpoint_id: ours };
      await mockTrx('conversations').insert(conversation);
    }
    const messageId = randomUUID();
    const sid = `SM${randomUUID().replaceAll('-', '')}`;
    await mockTrx('messages').insert({
      id: messageId, conversation_id: conversation.id, channel: 'sms', direction, body,
      media: JSON.stringify(media), metadata: JSON.stringify(metadata), message_type: messageType,
      delivery_status: status, twilio_sid: sid, is_read: read, created_at: createdAt,
    });
    let smsLogId = null;
    if (legacy) {
      smsLogId = randomUUID();
      await mockTrx('sms_log').insert({
        id: smsLogId, customer_id: ownerId, direction,
        from_phone: direction === 'inbound' ? phone : ours,
        to_phone: direction === 'inbound' ? ours : phone,
        message_body: body, metadata: JSON.stringify(metadata), message_type: messageType,
        status, twilio_sid: sid, created_at: createdAt,
      });
    }
    if (auditMetadata) await mockTrx('messaging_audit_log').insert({
      id: randomUUID(), provider_message_id: sid, channel: 'sms',
      metadata: JSON.stringify(auditMetadata), created_at: createdAt,
    });
    return { customerId: ownerId, conversationId: conversation.id, messageId, smsLogId, sid, createdAt };
  }

  test('a wait begins at the oldest text nobody answered, by text, by phone or with Done', async () => {
    await mockTrx.raw("ALTER TABLE conversations ADD COLUMN IF NOT EXISTS inbox_handled_at timestamptz, ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}'");
    const began = async () => {
      const pending = await loadPendingSmsConversations({ includeInboxState: true });
      const waits = await waitsFor(pending, {});
      return Object.fromEntries(pending.map((row) => [`${row.peer}|${row.endpoint}`, new Date(waits[row.id].waitingSince).getTime()]));
    };
    await seed({ body: 'Are you coming today?' });
    await seed({ direction: 'outbound', body: 'Yes, at two' });
    const first = await seed({ body: 'Can you bring the wasp spray?' });
    await seed({ direction: 'outbound', messageType: 'reminder', body: 'See you tomorrow' });
    await seed({ body: 'Did you get my text?' });
    const otherLine = await seed({ ours: '+19415550191', body: 'The side gate is locked' });
    const other = await seed({ phone: '+19415550101', body: 'There are ants again' });
    const waits = await began();
    expect(Object.values(waits).sort()).toEqual([first, otherLine, other].map((text) => text.createdAt.getTime()).sort());
    // A person spoke with them, then they wrote again: the wait begins after the call.
    await mockTrx('call_log').insert({ id: randomUUID(), direction: 'inbound', from_phone: '+19415550101', to_phone: '+19415550190',
      status: 'completed', answered_by: 'human', duration_seconds: 0, created_at: tick, metadata: JSON.stringify({}) });
    tick = new Date(tick.getTime() + 1000);
    const afterCall = await seed({ phone: '+19415550101', body: 'One more thing' });
    expect(Object.values(await began())).toContain(afterCall.createdAt.getTime());
    expect(Object.values(await began())).not.toContain(other.createdAt.getTime());
    // Done covers what was there.
    await mockTrx('conversations').where({ id: first.conversationId }).update({ inbox_handled_at: first.createdAt });
    expect(Object.values(await began())).not.toContain(first.createdAt.getTime());
  });

  test('ignores read state and dedupes endpoint candidates by canonical peer', async () => {
    await seed({ read: true });
    await seed({ ours: '+19415550191', body: 'The side gate is locked' });
    await seed({ phone: '+19415550101', body: 'There are ants again', read: true });
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toMatchObject({
      conversations: 2, messages: 3, pendingMessageIds: expect.any(Array),
    });
  });

  test('a courtesy closer retires old state and a later question reopens it', async () => {
    await seed({ body: 'You missed the lanai' });
    await seed({ body: 'Thanks!', metadata: { courtesyOnly: true } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await seed({ body: 'Can you come back tomorrow?' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('unstamped courtesy needs recent accepted non-question context on the same line', async () => {
    await seed({ direction: 'outbound', body: 'The work is complete. Reply STOP to opt out.' });
    await seed({ body: 'Thanks!' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await seed({ direction: 'outbound', body: 'Does 9am work?' });
    await seed({ body: 'Okay' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
    tick = new Date(tick.getTime() + 25 * 60 * 60 * 1000);
    await seed({ direction: 'outbound', ours: '+19415550191', body: 'Complete' });
    await seed({ direction: 'outbound', status: 'failed', body: 'Complete' });
    await seed({ direction: 'outbound', messageType: 'internal_alert', body: 'Complete' });
    await seed({ body: 'Thanks!' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('uses provider handoff time for reply ordering and courtesy context', async () => {
    await seed({ body: 'Can you confirm the window?' });
    const reply = await seed({ direction: 'outbound', body: 'We will arrive at noon.' });
    await seed({ body: 'Could you make it one instead?' });
    await mockTrx('messages').where({ twilio_sid: reply.sid }).update({ created_at: new Date(tick.getTime() + 60_000) });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });

    await mockTrx.raw('TRUNCATE messages, conversations, sms_log, message_drafts, messaging_audit_log');
    tick = new Date('2026-09-23T12:00:00.000Z');
    const update = await seed({ direction: 'outbound', body: 'Your service is complete.' });
    await seed({ body: 'Thanks!' });
    await mockTrx('messages').where({ twilio_sid: update.sid }).update({ created_at: new Date(tick.getTime() + 60_000) });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
  });

  test('only accepted manual reply types close a candidate; follow_up never does', async () => {
    await seed({ body: 'Please call me' });
    await seed({ direction: 'outbound', messageType: 'reminder', body: 'Reminder' });
    await seed({ direction: 'outbound', messageType: 'manual', status: 'failed', body: 'Failed' });
    await seed({ direction: 'outbound', messageType: 'follow_up', body: 'Proactive follow-up' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
    await seed({ direction: 'outbound', messageType: 'manual', status: 'sent', body: 'Calling now' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
  });

  test.each(['canonical', 'legacy-only'])(
    'an unlinked %s reply on the same immutable peer and endpoint closes global and customer-scoped work',
    async (source) => {
      const candidate = await seed({ customerId: 'new', body: 'Please confirm this visit' });
      const reply = await seed({
        customerId: null,
        phone: '+19415550100',
        ours: '+19415550190',
        direction: 'outbound',
        messageType: 'manual',
        status: 'sent',
        body: 'Confirmed.',
        legacy: source === 'legacy-only',
      });
      if (source === 'legacy-only') await mockTrx('messages').where({ id: reply.messageId }).del();
      await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
      await expect(countPendingSmsConversations({ customerId: candidate.customerId }))
        .resolves.toEqual({ conversations: 0, messages: 0 });
    },
  );

  test.each([
    ['peer', { phone: '+19415550109', ours: '+19415550190' }],
    ['endpoint', { phone: '+19415550100', ours: '+19415550191' }],
  ])('an unlinked reply on a different %s does not close customer-scoped work', async (_difference, reply) => {
    const candidate = await seed({ customerId: 'new', body: 'Please confirm this visit' });
    await seed({
      customerId: null,
      ...reply,
      direction: 'outbound',
      messageType: 'manual',
      status: 'sent',
      body: 'Confirmed.',
    });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
    await expect(countPendingSmsConversations({ customerId: candidate.customerId }))
      .resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test.each(['manual', 'ai_approved'])('a legacy-only %s reply closes canonical work for badge and digest', async (messageType) => {
    const candidate = await seed({ body: 'Please answer this question' });
    const metadata = {};
    if (messageType === 'ai_approved') {
      const draftId = randomUUID();
      await mockTrx('message_drafts').insert({
        id: draftId, sms_log_id: candidate.smsLogId, intent: 'customer_reply',
      });
      metadata.draft_id = draftId;
    }
    const reply = await seed({ direction: 'outbound', messageType, metadata });
    await mockTrx('messages').where({ twilio_sid: reply.sid }).del();

    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([]);
  });

  // An outbound row defaults to a staff-placed call whose reviewed recording
  // heard a live conversation; an inbound row to one a person answered.
  async function seedCall({
    phone = '+19415550100', ours = '+19415550190', direction = 'inbound', status = 'completed',
    answeredBy = direction === 'inbound' ? 'human' : null, duration = 99,
    source = direction === 'outbound' ? 'admin-click' : null,
    extraction = 'valid', voicemail = false, customerLeg = null, metadata = null, startedSecondsAgo = 0,
  } = {}) {
    const createdAt = new Date(tick.getTime() - startedSecondsAgo * 1000);
    tick = new Date(tick.getTime() + 1000);
    await mockTrx('call_log').insert({
      id: randomUUID(), direction, status, answered_by: answeredBy, duration_seconds: duration, source,
      from_phone: direction === 'inbound' ? phone : ours,
      to_phone: direction === 'inbound' ? ours : phone,
      v2_extraction_status: direction === 'outbound' ? extraction : null,
      ai_extraction_enriched: direction === 'outbound' ? JSON.stringify({ meta: { is_voicemail: String(voicemail) } }) : null,
      metadata: customerLeg || metadata ? JSON.stringify({ ...(customerLeg ? { customer_leg: customerLeg } : {}), ...metadata }) : null,
      created_at: createdAt,
    });
  }
  const pendingCount = () => countPendingSmsConversations();
  const none = { conversations: 0, messages: 0 };
  const one = { conversations: 1, messages: 1 };

  test('a later call a person answered closes the text; a newer text reopens it', async () => {
    await seed({ body: 'Is it 1pm today or can you come later?' });
    await expect(pendingCount()).resolves.toEqual(one);
    // The customer calls in on a different Waves line, written without +1.
    await seedCall({ phone: '(941) 555-0100', ours: '+19415550191' });
    await expect(pendingCount()).resolves.toEqual(none);
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([]);
    // After that call has ended.
    tick = new Date(tick.getTime() + 5 * 60 * 1000);
    await seed({ body: 'Can you also check the nest over the door?' });
    await expect(pendingCount()).resolves.toEqual(one);
  });

  test('a text sent while the call was ringing or under way is answered by it', async () => {
    await seed({ body: 'Calling you now about today' });
    // Dialing began 40 s before the text; the conversation ran past it.
    await seedCall({ startedSecondsAgo: 40, duration: 300 });
    await expect(pendingCount()).resolves.toEqual(none);
  });

  test.each([
    ['inbound, stamped by /call-status', { }, (at) => ({ ended_at: at })],
    ['an office click, stamped by /call-status', { direction: 'outbound' }, (at) => ({ ended_at: at })],
    ['a callback card, stamped by /call-status', { direction: 'outbound', source: 'admin-callback' },
      (at) => ({ ended_at: at, customer_leg: { status: 'completed', duration_seconds: 95, ended_at: '2099-01-01T00:00:00.000Z' } })],
  ])('a call ends at its recorded end, not at insert time plus one leg\'s duration: %s', async (_label, call, metadata) => {
    const callStart = tick;
    // The phone rang for 30 s, then 100 s of talk: the call ended at +130 s.
    // A text at +115 s arrived during the conversation.
    tick = new Date(callStart.getTime() + 115 * 1000);
    await seed({ body: 'Here is the gate code' });
    tick = callStart;
    // An unreadable stamp falls back to the early estimate; a callback card's
    // customer_leg.ended_at (receipt time) is never read as the end.
    await seedCall({ ...call, duration: 100, metadata: metadata('not a time') });
    await expect(pendingCount()).resolves.toEqual(one);
    tick = callStart;
    await seedCall({ ...call, duration: 100, metadata: metadata(new Date(callStart.getTime() + 130 * 1000).toISOString()) });
    await expect(pendingCount()).resolves.toEqual(none);
  });

  test.each([
    ['the office', { source: 'admin-click' }],
    ['a callback card, customer leg 60 s or more', { source: 'admin-callback', customerLeg: { status: 'completed', duration_seconds: 107 } }],
    ['a technician line', { source: 'tech-click' }],
  ])('an outbound call from %s that reached the customer closes the text', async (_label, call) => {
    await seed({ body: 'Can you call me?' });
    await seedCall({ direction: 'outbound', ...call });
    await expect(pendingCount()).resolves.toEqual(none);
  });

  test('calls where nobody spoke leave the text pending', async () => {
    // Over before the text arrived: says nothing about it.
    await seedCall({ startedSecondsAgo: 600, duration: 120 });
    await seedCall({ direction: 'outbound', startedSecondsAgo: 600, duration: 120 });
    await seed({ body: 'Can you call me?' });
    await seedCall({ answeredBy: 'voicemail', duration: 26 });
    await seedCall({ answeredBy: 'ai_agent', duration: 41 });
    await seedCall({ status: 'no-answer', answeredBy: null, duration: 0 });
    await seedCall({ answeredBy: null, duration: 1 });
    // Staff waited on a ringing line: completed and long, but no recording
    // was reviewed as a live conversation.
    await seedCall({ direction: 'outbound', duration: 75, extraction: null });
    await seedCall({ direction: 'outbound', duration: 42, voicemail: true });
    await seedCall({ direction: 'outbound', status: 'initiated', duration: null });
    await seedCall({ direction: 'outbound', source: 'admin-callback', customerLeg: { status: 'completed', duration_seconds: 25 } });
    await seedCall({ direction: 'outbound', source: 'admin-callback', customerLeg: { status: 'no-answer', duration_seconds: 0 } });
    // Not staff-placed: an automated call, and a lead bridge whose to_phone
    // is the staff cell rather than the prospect.
    await seedCall({ direction: 'outbound', source: 'collections_voice' });
    await seedCall({ direction: 'outbound', source: 'lead-webhook-auto-bridge' });
    // A call that was over before the text, on a row inserted after it
    // (a status-callback fallback): its created_at is not the call's start.
    // Inserted long after a short call, too: no stamp, no answer.
    await seedCall({ duration: 600, metadata: { source: 'status_callback', inserted_on_status: 'completed' } });
    await seedCall({ duration: 60, metadata: { source: 'twilio_recording_status_recovered' } });
    await seedCall({ duration: 0, metadata: { source: 'twilio_studio_recording_status' } });
    // A sandbox test call is never customer contact.
    await seedCall({ source: 'voice_relay_sandbox' });
    // A real conversation with someone else.
    await seedCall({ phone: '+19415550101' });
    await expect(pendingCount()).resolves.toEqual(one);
  });

  test('legacy-only inbound work remains watcher-only', async () => {
    const inbound = await seed({ body: 'Canonical persistence failed' });
    await mockTrx('messages').where({ twilio_sid: inbound.sid }).del();
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 0, messages: 0, pendingMessageIds: [],
    });
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([
      expect.objectContaining({ id: inbound.smsLogId, source: 'legacy' }),
    ]);
  });

  test.each([
    ['courtesy', 'Thanks!', { courtesyOnly: true }],
    ['spam', 'Synthetic pitch', { spam_verdict: { enforced: true } }],
  ])('a legacy-only %s closer retires canonical work and a newer canonical question reopens it', async (_kind, body, metadata) => {
    await seed({ body: 'Can you confirm the appointment?' });
    const closer = await seed({ body, metadata });
    await mockTrx('messages').where({ twilio_sid: closer.sid }).del();
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([]);

    const reopened = await seed({ body: 'Can you come tomorrow?' });
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [reopened.messageId],
    });
  });

  test('approval replies require an exact canonical anchor to the candidate', async () => {
    const oldInbound = await seed({ body: 'An older ask' });
    const candidate = await seed({ body: 'The current ask' });
    const wrongDraft = randomUUID();
    await mockTrx('message_drafts').insert({ id: wrongDraft, sms_log_id: oldInbound.smsLogId, intent: 'customer_reply' });
    await seed({ direction: 'outbound', messageType: 'ai_approved', auditMetadata: { draft_id: wrongDraft } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });

    const exactDraft = randomUUID();
    await mockTrx('message_drafts').insert({ id: exactDraft, sms_log_id: candidate.smsLogId, intent: 'customer_reply' });
    await seed({ direction: 'outbound', messageType: 'ai_revised', auditMetadata: { draft_id: exactDraft } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
  });

  test('null legacy draft evidence falls through to canonical while malformed evidence fails closed', async () => {
    const candidate = await seed({ body: 'Please answer this question' });
    const draftId = randomUUID();
    await mockTrx('message_drafts').insert({
      id: draftId, sms_log_id: candidate.smsLogId, intent: 'customer_reply',
    });
    const reply = await seed({
      direction: 'outbound', messageType: 'ai_approved', metadata: { draft_id: draftId },
    });
    await mockTrx('sms_log').where({ twilio_sid: reply.sid }).update({ metadata: { draft_id: null } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });

    await mockTrx('sms_log').where({ twilio_sid: reply.sid }).update({ metadata: { draft_id: 'malformed' } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('missing, proactive, and ambiguous draft provenance fail closed', async () => {
    const candidate = await seed({ body: 'Please help' });
    await seed({ direction: 'outbound', messageType: 'ai_approved' });
    const proactiveDraft = randomUUID();
    await mockTrx('message_drafts').insert({ id: proactiveDraft, sms_log_id: candidate.smsLogId, intent: 'click_followup' });
    await seed({ direction: 'outbound', messageType: 'ai_approved', auditMetadata: { draft_id: proactiveDraft } });
    const ambiguousDraft = randomUUID();
    await mockTrx('messages').insert({
      ...(await mockTrx('messages').where({ id: candidate.messageId }).first()), id: randomUUID(),
    });
    await mockTrx('message_drafts').insert({ id: ambiguousDraft, sms_log_id: candidate.smsLogId, intent: 'customer_reply' });
    await seed({ direction: 'outbound', messageType: 'ai_revised', auditMetadata: { draft_id: ambiguousDraft } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('reaction preserves the ask; STOP closes every line and a later ask reopens', async () => {
    await seed({ body: 'Please call me' });
    await seed({ body: 'Liked “Please call me”', messageType: 'sms_reaction' });
    await seed({ ours: '+19415550191', body: 'Another line question?' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 2 });
    await seed({ body: 'STOP', messageType: 'opt_out' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await seed({ ours: '+19415550191', body: 'Actually, can you call?' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('legacy STOP and nullable legacy type preserve canonical STOP time', async () => {
    await seed({ body: 'Can you call me?' });
    const legacyOnly = await seed({ body: 'STOP', messageType: 'opt_out' });
    await mockTrx('messages').where({ twilio_sid: legacyOnly.sid }).del();
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });

    await seed({ body: 'A later question?' });
    const canonical = await seed({ body: 'STOP', messageType: 'opt_out' });
    await mockTrx('sms_log').where({ twilio_sid: canonical.sid }).update({ message_type: null, created_at: tick });
    await seed({ body: 'Question after STOP?' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('a durable STOP receipt covers a missing legacy log without shifting canonical chronology', async () => {
    await seed({ ours: '+19415550191', body: 'Can you call me?' });
    const stop = await seed({ body: 'Please stop texting me', messageType: null, legacy: false });
    await mockTrx('inbound_sms_optout_receipts').insert({
      message_sid: stop.sid, phone: '+19415550100', applied_at: stop.createdAt,
    });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });

    await seed({ ours: '+19415550191', body: 'Actually, can you call tomorrow?' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('a late untyped STOP retry uses the earlier receipt boundary', async () => {
    await seed({ body: 'An older question?' });
    const appliedAt = tick;
    tick = new Date(tick.getTime() + 1000);
    const current = await seed({ ours: '+19415550191', body: 'A newer question?' });
    const retriedStop = await seed({ body: 'STOP', messageType: null, legacy: false });
    await mockTrx('inbound_sms_optout_receipts').insert({
      message_sid: retriedStop.sid, phone: '+19415550100', applied_at: appliedAt,
    });
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [current.messageId],
    });
  });

  test('media overrides courtesy and spam; enforced text-only spam retires', async () => {
    await seed({ body: 'Thanks!', metadata: { courtesyOnly: true, spam_verdict: { enforced: true } }, media: [{ url: 'synthetic.jpg' }] });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
    await seed({ body: 'Pitch', metadata: { spam_verdict: { enforced: true } } });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
  });

  test('preserves customer, blocked, internal-phone, recruiting, and international scope', async () => {
    const owned = await seed({ customerId: 'new' });
    await seed({ phone: '+19415550101' });
    await seed({ phone: '+12079460958' });
    await seed({ phone: '+442079460958' });
    await seed({ phone: '+19415550102', messageType: 'job_applicant_reply' });
    await expect(countPendingSmsConversations({ customerId: owned.customerId })).resolves.toEqual({ conversations: 1, messages: 1 });
    await mockTrx('blocked_numbers').insert({ id: randomUUID(), number: '(941) 555-0100' });
    await expect(countPendingSmsConversations({ customerId: owned.customerId })).resolves.toEqual({ conversations: 0, messages: 0 });
    await mockTrx('blocked_numbers').insert({ id: randomUUID(), number: '+12079460958', block_type: 'hard_block' });
    await expect(countPendingSmsConversations({ excludePhones: ['+19415550101'] })).resolves.toEqual({ conversations: 1, messages: 1 });
    // Voice-only silent_voicemail entries must NEVER hide inbound SMS threads.
    await seed({ phone: '+19415550177' });
    await mockTrx('blocked_numbers').insert({ id: randomUUID(), number: '+19415550177', block_type: 'silent_voicemail' });
    await expect(countPendingSmsConversations({ excludePhones: ['+19415550101'] })).resolves.toEqual({ conversations: 2, messages: 2 });
  });

  test('names the one live customer on the number; a shared number names nobody', async () => {
    const named = await seed({ phone: '+19415550120', customerId: 'new' });
    await mockTrx('customers').where({ id: named.customerId }).update({ first_name: 'Pending', last_name: 'Texter' });
    await mockTrx('customers').insert({ id: randomUUID(), phone: '(941) 555-0120', first_name: 'Deleted', last_name: 'Record', deleted_at: tick });
    const shared = await seed({ phone: '+19415550121' });
    await mockTrx('customers').insert([
      { id: randomUUID(), phone: '+19415550121', first_name: 'Shared', last_name: 'One' },
      { id: randomUUID(), phone: '941-555-0121', first_name: 'Shared', last_name: 'Two' },
    ]);

    const rows = Object.fromEntries((await loadPendingSmsConversations()).map((row) => [row.id, row]));
    expect(rows[named.messageId]).toMatchObject({ customer_id: named.customerId, customer_name: 'Pending Texter' });
    expect(rows[shared.messageId]).toMatchObject({ customer_id: null, customer_name: null });
  });

  test.each(['receipt', 'legacy'])('a canonical STOP stays on its original phone after a customer phone change via %s', async (provenance) => {
    const oldQuestion = await seed({ customerId: 'new', body: 'Old phone question' });
    const newQuestion = await seed({ phone: '+19415550109', ours: '+19415550191', body: 'New phone question' });
    const stop = await seed({
      customerId: oldQuestion.customerId, ours: '+19415550192', body: 'STOP', messageType: 'opt_out',
    });
    await mockTrx('conversations').whereIn('id', [oldQuestion.conversationId, stop.conversationId])
      .update({ contact_phone: null });
    if (provenance === 'receipt') {
      await mockTrx('sms_log').where({ twilio_sid: stop.sid }).del();
      await mockTrx('inbound_sms_optout_receipts').insert({
        message_sid: stop.sid, phone: '+19415550100', applied_at: stop.createdAt,
      });
    }
    await mockTrx('customers').where({ id: oldQuestion.customerId }).update({ phone: '+19415550109' });

    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [newQuestion.messageId],
    });
  });

  test('canonical-only messages retain their phone identity after the customer phone changes', async () => {
    const originalPhone = '+19415550100';
    const changedPhone = '+19415550109';
    const ours = '+19415550190';
    const question = await seed({ customerId: 'new', legacy: false, metadata: {
      sms_contact_phone: originalPhone, sms_our_endpoint_id: ours,
    } });
    await mockTrx('conversations').where({ id: question.conversationId }).update({ contact_phone: null });
    await mockTrx('customers').where({ id: question.customerId }).update({ phone: changedPhone });
    await seed({ phone: changedPhone, direction: 'outbound' });
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [question.messageId],
    });
    const reply = await seed({ customerId: question.customerId, legacy: false, direction: 'outbound', metadata: {
      sms_contact_phone: originalPhone, sms_our_endpoint_id: ours,
    } });
    await mockTrx('conversations').where({ id: reply.conversationId }).update({ contact_phone: null });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([]);
  });

  test.each(['question', 'courtesy', 'approved_reply'])('null-SID backfill twins preserve canonical candidates and legacy evidence: %s', async (kind) => {
    const inbound = await seed({ customerId: 'new', body: kind === 'courtesy' ? 'Thanks!' : 'Can you confirm the window?' });
    const canonicalId = '00000000-0000-4000-8000-000000000001';
    const legacyId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await mockTrx('messages').where({ id: inbound.messageId }).update({ id: canonicalId, twilio_sid: null, metadata: '{}' });
    await mockTrx('sms_log').where({ id: inbound.smsLogId }).update({
      id: legacyId, twilio_sid: null,
      metadata: JSON.stringify(kind === 'courtesy' ? { courtesyOnly: true } : { synthetic_backfill: true }),
    });
    await mockTrx('conversations').where({ id: inbound.conversationId }).update({ contact_phone: null });
    if (kind === 'approved_reply') {
      const draftId = randomUUID();
      await mockTrx('message_drafts').insert({ id: draftId, sms_log_id: legacyId, intent: 'customer_reply' });
      const reply = await seed({ customerId: inbound.customerId, direction: 'outbound', messageType: 'ai_approved', metadata: { draft_id: draftId } });
      await mockTrx('messages').where({ id: reply.messageId }).update({ twilio_sid: null, metadata: '{}' });
      await mockTrx('sms_log').where({ id: reply.smsLogId }).update({ twilio_sid: null });
    }
    if (kind !== 'question') {
      await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 0, messages: 0 });
      await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([]);
      return;
    }
    // A repeat backfill produces another canonical UUID for the same event.
    const duplicateId = '00000000-0000-4000-8000-000000000002';
    const original = await mockTrx('messages').where({ id: canonicalId }).first();
    await mockTrx('messages').insert({ ...original, id: duplicateId });
    await expect(countPendingSmsConversations({ includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [duplicateId],
    });
    await expect(loadPendingSmsConversations({ includeLegacyOnly: true })).resolves.toEqual([
      expect.objectContaining({ id: duplicateId, source: 'canonical', metadata: { synthetic_backfill: true } }),
    ]);
  });

  test.each([false, true])('null-SID historical STOP stays on its original phone in global and customer-scoped reads (ambiguous=%s)', async (ambiguous) => {
    const oldQuestion = await seed({ customerId: 'new' });
    const newQuestion = await seed({ customerId: 'new', phone: '+19415550109' });
    const stop = await seed({ customerId: oldQuestion.customerId, body: 'STOP', messageType: 'opt_out' });
    await mockTrx('messages').where({ id: stop.messageId }).update({ twilio_sid: null, metadata: '{}' });
    await mockTrx('sms_log').where({ id: stop.smsLogId }).update({ twilio_sid: null });
    if (ambiguous) {
      const legacyStop = await mockTrx('sms_log').where({ id: stop.smsLogId }).first();
      await mockTrx('sms_log').insert({ ...legacyStop, id: randomUUID() });
    }
    await mockTrx('conversations').where({ customer_id: oldQuestion.customerId }).update({ contact_phone: null });
    await mockTrx('customers').where({ id: oldQuestion.customerId }).update({ phone: '+19415550109' });
    for (const customerId of [null, newQuestion.customerId]) {
      await expect(countPendingSmsConversations({ customerId, includePending: true })).resolves.toEqual({
        conversations: 1, messages: 1, pendingMessageIds: [newQuestion.messageId],
      });
    }
    await expect(countPendingSmsConversations({ customerId: oldQuestion.customerId })).resolves.toEqual({ conversations: 0, messages: 0 });
  });

  test.each(['timestamp', 'endpoint', 'body', 'customer', 'ambiguous'])('null-SID fallback does not link a different or ambiguous legacy event: %s', async (difference) => {
    const inbound = await seed({ customerId: 'new' });
    await mockTrx('messages').where({ id: inbound.messageId }).update({
      id: '00000000-0000-4000-8000-000000000001', twilio_sid: null, metadata: '{}',
    });
    const patch = { twilio_sid: null, metadata: JSON.stringify({ courtesyOnly: true }) };
    if (difference === 'timestamp') patch.created_at = new Date(inbound.createdAt.getTime() - 1000);
    if (difference === 'endpoint') patch.to_phone = '+19415550191';
    if (difference === 'body') patch.message_body = 'A different text';
    if (difference === 'customer') patch.customer_id = null;
    await mockTrx('sms_log').where({ id: inbound.smsLogId }).update(patch);
    if (difference === 'ambiguous') {
      const row = await mockTrx('sms_log').where({ id: inbound.smsLogId }).first();
      await mockTrx('sms_log').insert({ ...row, id: randomUUID() });
      // Both legacy rows are ambiguous; neither may stamp canonical metadata.
    }
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });

  test('exports the owner-ruling constant that production callers pass as since', () => {
    // Owner ruling 2026-09-28 (badge "needs a reply" starts at current day/time).
    expect(NEEDS_REPLY_SINCE).toBe('2026-09-28T09:25:00Z');
  });

  test('a since lower bound excludes a pending inbound before it and counts one at or after it', async () => {
    const early = await seed({ body: 'Older question, never answered' });
    const sinceAfterEarly = new Date(early.createdAt.getTime() + 500).toISOString();
    await expect(countPendingSmsConversations({ since: sinceAfterEarly }))
      .resolves.toEqual({ conversations: 0, messages: 0 });
    await expect(loadPendingSmsConversations({ since: sinceAfterEarly })).resolves.toEqual([]);

    // Exactly at the boundary still counts (a lower bound, not a strict one).
    await expect(countPendingSmsConversations({ since: early.createdAt.toISOString() }))
      .resolves.toEqual({ conversations: 1, messages: 1 });

    const later = await seed({ phone: '+19415550101', body: 'Newer question, never answered' });
    await expect(countPendingSmsConversations({ since: sinceAfterEarly, includePending: true }))
      .resolves.toEqual({ conversations: 1, messages: 1, pendingMessageIds: [later.messageId] });
  });

  test('since floors each conversation by its own latest pending inbound, not the whole thread', async () => {
    const oldPending = await seed({ body: 'Old unanswered question' });
    const since = new Date(oldPending.createdAt.getTime() + 500).toISOString();
    await expect(countPendingSmsConversations({ since })).resolves.toEqual({ conversations: 0, messages: 0 });

    // A newer inbound on the SAME conversation (still unanswered) becomes
    // that conversation's latest pending inbound, which lands after `since`.
    const newPending = await seed({ body: 'A newer, still-unanswered question' });
    await expect(countPendingSmsConversations({ since, includePending: true })).resolves.toEqual({
      conversations: 1, messages: 1, pendingMessageIds: [newPending.messageId],
    });
  });

  test('a since window over the raw scans matches full history filtered to since', async () => {
    const since = new Date('2026-09-25T12:00:00.000Z');
    const at = (offsetMs) => { tick = new Date(since.getTime() + offsetMs); };
    const hour = 60 * 60 * 1000;

    at(-30 * hour); // Old unanswered question: before since, never counts.
    await seed({ phone: '+19415550100', body: 'Old question?' });
    at(-48 * hour); // Old STOP cannot suppress a question after since.
    await seed({ phone: '+19415550105', body: 'STOP', messageType: 'opt_out' });
    at(-2 * hour); // Pre-since outbound still gives a post-since closer its context.
    await seed({ phone: '+19415550101', direction: 'outbound', body: 'The work is complete. Reply STOP to opt out.' });

    at(1000);
    await seed({ phone: '+19415550101', body: 'Thanks!' });
    await seed({ phone: '+19415550102', body: 'Can you come Tuesday?' });
    await seed({ phone: '+19415550102', direction: 'outbound', body: 'Yes, Tuesday works.' });
    await seed({ phone: '+19415550104', body: 'Can you call me?' });
    await seed({ phone: '+19415550104', body: 'STOP', messageType: 'opt_out' });
    const afterOldStop = await seed({ phone: '+19415550105', body: 'Actually, can you come out?' });
    const twin = await seed({ phone: '+19415550106', customerId: 'new', body: 'Thanks' });
    await mockTrx('messages').where({ id: twin.messageId }).update({ twilio_sid: null, metadata: '{}' });
    await mockTrx('sms_log').where({ id: twin.smsLogId })
      .update({ twilio_sid: null, metadata: JSON.stringify({ courtesyOnly: true }) });
    await seed({ phone: '+19415550107', body: 'Is the tech on the way?' });
    const legacyReply = await seed({ phone: '+19415550107', direction: 'outbound', body: 'Yes, ten minutes.' });
    await mockTrx('messages').where({ twilio_sid: legacyReply.sid }).del();
    const plain = await seed({ phone: '+19415550108', body: 'What time tomorrow?' });

    const ids = (rows) => rows.map((row) => row.id).sort();
    const full = await loadPendingSmsConversations();
    const bounded = await loadPendingSmsConversations({ since: since.toISOString() });
    expect(ids(bounded)).toEqual(ids(full.filter((row) => new Date(row.created_at) >= since)));
    expect(ids(bounded)).toEqual([afterOldStop.messageId, plain.messageId].sort());
    expect(full).toHaveLength(3);
  });

  test('planner reads outbound history, events and customers once', async () => {
    const conversations = [];
    const messages = [];
    const legacyRows = [];
    for (let i = 0; i < 100; i += 1) {
      const conversationId = randomUUID();
      const createdAt = new Date(2026, 8, 1, 12, 0, i);
      conversations.push({ id: conversationId, channel: 'sms', contact_phone: `+1941${String(5550000 + i).padStart(7, '0')}`, our_endpoint_id: '+19415550190' });
      messages.push({ id: randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'inbound', body: 'Question?', media: '[]', metadata: '{}', message_type: 'inbound', delivery_status: 'received', twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, created_at: createdAt });
      for (let h = 1; h <= 5; h += 1) messages.push({ ...messages.at(-1), id: randomUUID(), twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, direction: 'outbound', body: 'Prior', message_type: 'reminder', delivery_status: 'delivered', created_at: new Date(createdAt - h * 60_000) });
      for (const message of messages.slice(-6)) legacyRows.push({
        id: randomUUID(), direction: message.direction, message_body: message.body,
        from_phone: message.direction === 'inbound' ? conversations.at(-1).contact_phone : '+19415550190',
        to_phone: message.direction === 'inbound' ? '+19415550190' : conversations.at(-1).contact_phone,
        twilio_sid: message.twilio_sid, created_at: message.created_at, message_type: message.message_type, status: message.delivery_status,
      });
    }
    await mockTrx.batchInsert('conversations', conversations, 100);
    await mockTrx.batchInsert('messages', messages, 100);
    await mockTrx.batchInsert('sms_log', legacyRows, 100);
    await mockTrx.raw('ANALYZE messages; ANALYZE conversations; ANALYZE sms_log');
    mockRawCalls.length = 0;
    await countPendingSmsConversations();
    const [sql, bindings] = mockRawCalls.find(([statement]) => statement.includes('WITH canonical_inbound_raw AS'));
    const explained = await mockTrx.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, bindings);
    const nodes = [];
    const collect = node => { nodes.push(node); (node.Plans || []).forEach(collect); };
    collect(explained.rows[0]['QUERY PLAN'][0].Plan);
    const scans = nodes.filter(node => node['CTE Name'] === 'outbound_events' && node.Alias === 'prev');
    expect(scans).toHaveLength(1);
    expect(scans[0]['Actual Loops']).toBe(1);
    expect(nodes.reduce((sum, node) => sum + (node['Temp Written Blocks'] || 0), 0)).toBe(0);
    expect(nodes.filter(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'sms_log')
      .every(node => node['Actual Loops'] <= 1)).toBe(true);
    // Outbound events hash/merge-join to latest inbound once; no per-message rescan of raw events.
    expect(nodes.filter(node => ['canonical_inbound_linked', 'canonical_outbound_linked', 'prior_context'].includes(node['CTE Name']))
      .every(node => node['Actual Loops'] <= 1)).toBe(true);
    // Badge count skips customer phone lookup completely when includeCustomer is false.
    expect(nodes.filter(node => node['CTE Name'] === 'unique_customer_peer')).toHaveLength(0);
    expect(nodes.filter(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'customers')
      .every(node => node['Actual Loops'] <= 1)).toBe(true);
  });

  test('phoneIdentitySql fast path matches JS phoneIdentityKey on every phone format', async () => {
    const { phoneIdentitySql } = require('../services/sms-response-policy');
    const { phoneIdentityKey } = require('../utils/phone');
    const samples = [
      null, '', '   ', '+19415551234', '9415551234', '19415551234',
      '(941) 555-1234', ' +19415551234', '+442079460958', '+1234567890',
      '+1941555123x', '941-555-1234', '+1 (941) 555-1234', '5551234', '+941555123',
    ];
    for (const input of samples) {
      const { rows } = await mockTrx.raw(`SELECT ${phoneIdentitySql('CAST(:input AS text)')} AS key`, { input });
      expect(rows[0].key).toBe(phoneIdentityKey(input) || '');
    }
  });

  test('an excluded canonical null-SID twin still suppresses its legacy sms_log twin', async () => {
    const excludedPhone = '+19415550199';
    const customerId = randomUUID();
    await mockTrx('customers').insert({ id: customerId, phone: excludedPhone });
    const convId = randomUUID();
    const createdAt = tick;
    tick = new Date(tick.getTime() + 1000);
    await mockTrx('conversations').insert({
      id: convId, customer_id: customerId, channel: 'sms',
      contact_phone: '+19415550140', our_endpoint_id: '+19415550190',
    });
    await mockTrx('messages').insert({
      id: randomUUID(), conversation_id: convId, channel: 'sms', direction: 'inbound',
      body: 'Internal null-SID test?', media: '[]', metadata: '{}',
      message_type: 'inbound', delivery_status: 'received', twilio_sid: null,
      is_read: false, created_at: createdAt,
    });
    await mockTrx('sms_log').insert({
      id: randomUUID(), customer_id: customerId, direction: 'inbound',
      from_phone: '+19415550140', to_phone: '+19415550190',
      message_body: 'Internal null-SID test?', metadata: '{}',
      message_type: 'inbound', status: 'received', twilio_sid: null,
      created_at: createdAt,
    });
    // Even if the customer's phone later changes on sms_log lookup or excludePhones matches
    // the canonical conversation's excluded phone, the linked legacy null-SID twin must NOT leak.
    const rows = await loadPendingSmsConversations({
      includeLegacyOnly: true,
      excludePhones: [excludedPhone],
    });
    expect(rows).toEqual([]);
  });

  test('an untyped duplicate sms_log row sharing an opt_out SID without a receipt does not forge a later STOP', async () => {
    const phone = '+19415550155';
    const ours = '+19415550190';
    const dupSid = `SM${randomUUID().replaceAll('-', '')}`;
    const tStop = tick;
    const tAsk = new Date(tStop.getTime() + 5000);
    const tDupRetry = new Date(tStop.getTime() + 10000);
    tick = new Date(tStop.getTime() + 15000);

    // 1. Original legacy-only STOP at tStop (no optout receipt row).
    await mockTrx('sms_log').insert({
      id: randomUUID(), direction: 'inbound', from_phone: phone, to_phone: ours,
      message_body: 'STOP', metadata: '{}', message_type: 'opt_out',
      status: 'received', twilio_sid: dupSid, created_at: tStop,
    });
    // 2. Customer reopens with a real question at tAsk > tStop.
    const reopened = await seed({ phone, ours, body: 'Wait, can you still come Friday?' });
    await mockTrx('messages').where({ id: reopened.messageId }).update({ created_at: tAsk });
    await mockTrx('sms_log').where({ id: reopened.smsLogId }).update({ created_at: tAsk });
    // 3. A later non-opt-out duplicate sms_log row with the old opt_out SID arrives at tDupRetry > tAsk.
    await mockTrx('sms_log').insert({
      id: randomUUID(), direction: 'inbound', from_phone: phone, to_phone: ours,
      message_body: 'Liked', metadata: '{}', message_type: 'sms_reaction',
      status: 'received', twilio_sid: dupSid, created_at: tDupRetry,
    });

    const rows = await loadPendingSmsConversations();
    expect(rows.map((r) => r.id)).toEqual([reopened.messageId]);
  });

  test('a delivered cross-line manual reply closes same-customer and unlinked inbound work without letting automated, undelivered, or other-customer replies close it', async () => {
    const custA = await seed({ customerId: 'new', phone: '+19415550160', ours: '+19415550191', body: 'Can you spray the garage?' });
    const otherCust = randomUUID();
    await mockTrx('customers').insert({ id: otherCust, first_name: 'Other', last_name: 'Customer', phone: '+19415550160' });

    // Automated, ai_assistant, undelivered ('sent'), and different-customer cross-line replies must NOT clear custA
    await seed({ customerId: custA.customerId, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'appointment_reminder', status: 'delivered', body: 'Reminder' });
    await seed({ customerId: custA.customerId, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'ai_assistant_reply', status: 'delivered', body: 'Auto assistant reply' });
    await seed({ customerId: custA.customerId, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'manual', status: 'sent', body: 'Still sending' });
    await seed({ customerId: otherCust, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'manual', status: 'delivered', body: 'Reply to other customer' });
    await expect(countPendingSmsConversations({ customerId: custA.customerId })).resolves.toEqual({ conversations: 1, messages: 1 });

    // Delivered manual reply for the SAME customer on Main Line clears the Parrish-line inbound
    await seed({ customerId: custA.customerId, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'manual', status: 'delivered', body: 'Yes, we will cover the garage.' });
    await expect(countPendingSmsConversations({ customerId: custA.customerId })).resolves.toEqual({ conversations: 0, messages: 0 });

    // Unlinked tracking-line inbound on a SHARED phone (2 live customers) stays open even after a cross-line manual reply
    await seed({ customerId: null, phone: '+19415550160', ours: '+19415550192', body: 'Shared phone question?' });
    await seed({ customerId: null, phone: '+19415550160', ours: '+19415550190', direction: 'outbound', messageType: 'manual', status: 'delivered', body: 'Reply on main line' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });

    // Unlinked tracking-line inbound (single/unambiguous phone) cleared by a delivered manual reply from another Waves line
    await seed({ customerId: null, phone: '+19415550161', ours: '+19415550191', body: 'Do you treat ghost ants?' });
    await seed({ customerId: null, phone: '+19415550161', ours: '+19415550190', direction: 'outbound', messageType: 'estimate_sent', status: 'delivered', body: 'Auto estimate' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 2, messages: 2 });
    await seed({ customerId: null, phone: '+19415550161', ours: '+19415550190', direction: 'outbound', messageType: 'manual', status: 'delivered', body: 'Yes we do — sending a quote now.' });
    await expect(countPendingSmsConversations()).resolves.toEqual({ conversations: 1, messages: 1 });
  });
});
