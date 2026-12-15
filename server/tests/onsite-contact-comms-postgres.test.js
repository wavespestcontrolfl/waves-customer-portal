'use strict';

/**
 * Real-PostgreSQL isolation tests for PR 1a-comms:
 * - Standalone on-site SMS threads (and inbound replies on them) never promote into another customer's conversation.
 * - Standalone on-site bridge calls are excluded from hourly call-log-relink and voice thread promotion.
 * - Standalone sms_log rows are excluded from Intelligence Bar customer-scoped phone fallback reads.
 */
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000);

const crypto = require('node:crypto');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const db = require('../models/db');
const conversations = require('../services/conversations');
const { relinkUnattributedCalls } = require('../services/call-log-relink');
const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');

const runDigits = String(Math.floor(10000 + Math.random() * 89999));
const SHARED_PHONE = `+1941${runDigits}62`;
const ENDPOINT = '+19412975749';

const describePg = SKIP ? describe.skip : describe;

describePg('standalone on-site comms isolation on real PostgreSQL', () => {
  let sharedCustomerId = null;
  const createdConvIds = [];
  const createdSmsLogIds = [];
  const createdCallIds = [];

  beforeEach(async () => {
    createdConvIds.length = 0;
    createdSmsLogIds.length = 0;
    createdCallIds.length = 0;
    const [cust] = await db('customers').insert({
      first_name: 'Chris',
      last_name: `Realtor${runDigits}`,
      phone: SHARED_PHONE,
      email: `realtor-comms-${runDigits}-${crypto.randomUUID().slice(0, 6)}@test.invalid`,
      active: true,
    }).returning('id');
    sharedCustomerId = cust.id;
  });

  afterEach(async () => {
    if (createdConvIds.length) await db('conversations').whereIn('id', createdConvIds).del().catch(() => {});
    if (createdSmsLogIds.length) await db('sms_log').whereIn('id', createdSmsLogIds).del().catch(() => {});
    if (createdCallIds.length) await db('call_log').whereIn('id', createdCallIds).del().catch(() => {});
    if (sharedCustomerId) {
      await db('conversations').where({ customer_id: sharedCustomerId }).del().catch(() => {});
      await db('customers').where({ id: sharedCustomerId }).del().catch(() => {});
    }
  });

  afterAll(async () => {
    await db.destroy();
  });

  test('standalone SMS thread and unmarked replies on it never promote into another customer conversation', async () => {
    const outRec = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'sms',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
      direction: 'outbound',
      body: 'On-site gate update for another buyer appointment',
      authorType: 'admin',
      standaloneContact: true,
      metadata: { standalone_contact: true, onsite_contact: true },
    });
    expect(outRec?.thread?.customer_id).toBeNull();
    createdConvIds.push(outRec.thread.id);

    const replyRec = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'sms',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
      direction: 'inbound',
      body: 'Gate is open, come on in',
      authorType: 'customer',
    });
    expect(replyRec?.thread?.id).toBe(outRec.thread.id);

    const customerThread = await conversations.findOrCreateThread({
      customerId: sharedCustomerId,
      channel: 'sms',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
    });
    createdConvIds.push(customerThread.id);
    expect(customerThread.customer_id).toBe(sharedCustomerId);
    expect(customerThread.id).not.toBe(outRec.thread.id);

    const customerMsgs = await db('messages').where({ conversation_id: customerThread.id }).select('body');
    expect(customerMsgs).toEqual([]);

    const standaloneMsgs = await db('messages').where({ conversation_id: outRec.thread.id }).orderBy('created_at', 'asc').select('body');
    expect(standaloneMsgs.map((m) => m.body)).toEqual([
      'On-site gate update for another buyer appointment',
      'Gate is open, come on in',
    ]);
  });

  test('standalone on-site bridge calls stay unlinked through call-log-relink and voice message sync', async () => {
    const callSid = `CAonsite${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const [call] = await db('call_log').insert({
      twilio_call_sid: callSid,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      status: 'completed',
      customer_id: null,
      source: 'admin-onsite',
      transcription: 'Buyer house side gate code discussion',
      metadata: JSON.stringify({
        onsiteContact: true,
        onSiteVisitId: crypto.randomUUID(),
        customer_link_override: { customer_id: null, reason: 'visit_onsite_contact' },
      }),
    }).returning('id');
    createdCallIds.push(call.id);

    const synced = await conversations.syncVoiceMessageForCall(callSid);
    expect(synced).toBeTruthy();
    createdConvIds.push(synced.conversation_id);

    const voiceThread = await db('conversations').where({ id: synced.conversation_id }).first();
    expect(voiceThread.customer_id).toBeNull();
    const meta = typeof voiceThread.metadata === 'string' ? JSON.parse(voiceThread.metadata) : voiceThread.metadata;
    expect(meta?.standalone_contact).toBe(true);

    await relinkUnattributedCalls({ conn: db });
    const afterCall = await db('call_log').where({ id: call.id }).first('customer_id');
    expect(afterCall.customer_id).toBeNull();

    const customerVoiceThread = await conversations.findOrCreateThread({
      customerId: sharedCustomerId,
      channel: 'voice',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
    });
    createdConvIds.push(customerVoiceThread.id);
    expect(customerVoiceThread.id).not.toBe(synced.conversation_id);
    const leakedVoice = await db('messages').where({ conversation_id: customerVoiceThread.id }).select('id');
    expect(leakedVoice).toEqual([]);
  });

  test('Intelligence Bar customer-scoped sms_log phone fallback excludes standalone on-site texts', async () => {
    const uniqueToken = `onsitecanary${runDigits}`;
    const [standaloneRow] = await db('sms_log').insert({
      customer_id: null,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      message_body: `On-site secret ${uniqueToken}`,
      status: 'sent',
      message_type: 'manual',
      metadata: JSON.stringify({ standalone_contact: true, onsite_contact: true }),
    }).returning('id');
    const [ownRow] = await db('sms_log').insert({
      customer_id: sharedCustomerId,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      message_body: `Own account message ${uniqueToken}`,
      status: 'sent',
      message_type: 'manual',
      metadata: JSON.stringify({}),
    }).returning('id');
    createdSmsLogIds.push(standaloneRow.id, ownRow.id);

    const threadRes = await executeCommsTool('get_conversation_thread', { customer_id: sharedCustomerId, limit: 20 });
    const threadBodies = (threadRes.messages || []).map((m) => m.body);
    expect(threadBodies).toContain(`Own account message ${uniqueToken}`);
    expect(threadBodies).not.toContain(`On-site secret ${uniqueToken}`);

    const searchRes = await executeCommsTool('search_messages', { customer_id: sharedCustomerId, search: uniqueToken, days_back: 7 });
    const searchBodies = (searchRes.messages || []).map((m) => m.body);
    expect(searchBodies).toContain(`Own account message ${uniqueToken}`);
    expect(searchBodies).not.toContain(`On-site secret ${uniqueToken}`);
  });
});
