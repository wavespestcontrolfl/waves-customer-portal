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
const { checkOnSiteSmsBodyPolicy } = require('../services/onsite-contact-comms');

const runDigits = String(Math.floor(10000 + Math.random() * 89999));
const SHARED_PHONE = `+1941${runDigits}62`;
const ENDPOINT = '+19412975749';

const describePg = SKIP ? describe.skip : describe;

describePg('standalone on-site comms isolation on real PostgreSQL', () => {
  let sharedCustomerId = null;
  const createdConvIds = [];
  const createdSmsLogIds = [];
  const createdCallIds = [];
  const createdShortCodes = [];

  beforeEach(async () => {
    createdConvIds.length = 0;
    createdSmsLogIds.length = 0;
    createdCallIds.length = 0;
    createdShortCodes.length = 0;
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
    if (createdShortCodes.length) await db('short_codes').whereIn('code', createdShortCodes).del().catch(() => {});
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

  test('standalone on-site bridge calls stay unlinked through scoped call-log-relink, initial touchpoint, and voice sync', async () => {
    // 1. Initial bridge touchpoint (even with no recording callback) stays standalone and never promotes.
    const initialSid = `CAinit${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const initialVoice = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'voice',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
      direction: 'outbound',
      authorType: 'admin',
      twilioSid: initialSid,
      deliveryStatus: 'initiated',
      standaloneContact: true,
      metadata: { standalone_contact: true, onsite_contact: true },
    });
    expect(initialVoice?.thread?.customer_id).toBeNull();
    createdConvIds.push(initialVoice.thread.id);

    // 2. Scoped relinkUnattributedCalls links an ordinary unattributed call while leaving the on-site call unlinked.
    const callSid = `CAonsite${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const controlSid = `CActrl${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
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
    const [controlCall] = await db('call_log').insert({
      twilio_call_sid: controlSid,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      status: 'completed',
      customer_id: null,
      source: 'admin-click',
      metadata: JSON.stringify({}),
    }).returning('id');
    createdCallIds.push(call.id, controlCall.id);

    const synced = await conversations.syncVoiceMessageForCall(callSid);
    expect(synced).toBeTruthy();
    createdConvIds.push(synced.conversation_id);

    const voiceThread = await db('conversations').where({ id: synced.conversation_id }).first();
    expect(voiceThread.customer_id).toBeNull();
    const meta = typeof voiceThread.metadata === 'string' ? JSON.parse(voiceThread.metadata) : voiceThread.metadata;
    expect(meta?.standalone_contact).toBe(true);

    // Scope call_log queries to only this test's inserted rows so we never touch unrelated DB rows.
    const scopedConn = Object.assign(
      (table) => (table === 'call_log' ? db('call_log').whereIn('call_log.id', [call.id, controlCall.id]) : db(table)),
      { raw: (...a) => db.raw(...a) },
    );
    await relinkUnattributedCalls({ conn: scopedConn });
    const afterOnSite = await db('call_log').where({ id: call.id }).first('customer_id');
    const afterControl = await db('call_log').where({ id: controlCall.id }).first('customer_id');
    expect(afterOnSite.customer_id).toBeNull();
    expect(afterControl.customer_id).toBe(sharedCustomerId);

    const customerVoiceThread = await conversations.findOrCreateThread({
      customerId: sharedCustomerId,
      channel: 'voice',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
    });
    createdConvIds.push(customerVoiceThread.id);
    expect(customerVoiceThread.id).not.toBe(synced.conversation_id);
    expect(customerVoiceThread.id).not.toBe(initialVoice.thread.id);
    const customerVoiceMsgs = await db('messages').where({ conversation_id: customerVoiceThread.id }).select('twilio_sid');
    expect(customerVoiceMsgs.map((m) => m.twilio_sid)).not.toContain(callSid);
    expect(customerVoiceMsgs.map((m) => m.twilio_sid)).not.toContain(initialSid);
  });

  test('Intelligence Bar customer-scoped sms_log phone fallback excludes standalone on-site texts for customer_id and customer_name', async () => {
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

    const byNameRes = await executeCommsTool('get_conversation_thread', { customer_name: `Chris Realtor${runDigits}`, limit: 20 });
    const byNameBodies = (byNameRes.messages || []).map((m) => m.body);
    expect(byNameBodies).toContain(`Own account message ${uniqueToken}`);
    expect(byNameBodies).not.toContain(`On-site secret ${uniqueToken}`);

    const searchRes = await executeCommsTool('search_messages', { customer_id: sharedCustomerId, search: uniqueToken, days_back: 7 });
    const searchBodies = (searchRes.messages || []).map((m) => m.body);
    expect(searchBodies).toContain(`Own account message ${uniqueToken}`);
    expect(searchBodies).not.toContain(`On-site secret ${uniqueToken}`);
  });

  test('checkOnSiteSmsBodyPolicy blocks populated short_codes pointing to /visit and /price-change on real Postgres', async () => {
    const visitCode = `vs${runDigits}a`;
    const priceCode = `pc${runDigits}b`;
    createdShortCodes.push(visitCode, priceCode);
    await db('short_codes').insert([
      { code: visitCode, kind: 'other', target_url: 'https://portal.wavespestcontrol.com/visit/tok_visit_1234567890abcdef' },
      { code: priceCode, kind: 'other', target_url: 'https://portal.wavespestcontrol.com/price-change/tok_price_1234567890abcdef' },
    ]);

    const visitErr = await checkOnSiteSmsBodyPolicy(`Details: https://portal.wavespestcontrol.com/l/${visitCode}`, SHARED_PHONE, db);
    const priceErr = await checkOnSiteSmsBodyPolicy(`Rate note: https://portal.wavespestcontrol.com/l/${priceCode}`, SHARED_PHONE, db);
    expect(visitErr?.status).toBe(409);
    expect(priceErr?.status).toBe(409);
  });
});
