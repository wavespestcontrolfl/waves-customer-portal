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
const { EventEmitter } = require('node:events');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../services/sms-reply-alert-delivery', () => ({
  ringSmsReplyBell: jest.fn(async () => ({ bellWritten: false })),
  ringUnknownOfficeText: jest.fn(async () => false),
  ringTrackingLineTextBell: jest.fn(async () => ({})),
}));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn(async () => ({})) }));
// Never waited for by the route, so it could still use the connection after this suite closed it.
jest.mock('../services/spoken-alerts', () => ({ noteText: jest.fn(async () => {}) }));
jest.mock('../middleware/spam-block', () => ({ checkInboundBlock: jest.fn(async () => ({ blocked: false })) }));

const db = require('../models/db');
const conversations = require('../services/conversations');
const { relinkUnattributedCalls } = require('../services/call-log-relink');
const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');
const { checkOnSiteSmsBodyPolicy } = require('../services/onsite-contact-comms');
const { buildRichSmsContext } = require('../services/sms-rich-context');
const { loadDecisionContext } = require('../routes/admin-agent-decisions')._test;
const twilioWebhookRouter = require('../routes/twilio-webhook');
const inboundSmsHandler = twilioWebhookRouter.stack.find((l) => l.route?.path === '/sms').route.stack[0].handle;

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
  const createdWebhookSids = [];

  beforeEach(async () => {
    createdConvIds.length = 0;
    createdSmsLogIds.length = 0;
    createdCallIds.length = 0;
    createdShortCodes.length = 0;
    createdWebhookSids.length = 0;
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
    if (createdWebhookSids.length) {
      await db('inbound_webhook_events').whereIn('twilio_sid', createdWebhookSids).del().catch(() => {});
      await db('sms_log').whereIn('twilio_sid', createdWebhookSids).del().catch(() => {});
      await db('messages').whereIn('twilio_sid', createdWebhookSids).del().catch(() => {});
    }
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

    // Scope both literal call_log and call_log as cl queries to only this test's fixture IDs.
    const scopedConn = Object.assign(
      (table) => {
        if (table === 'call_log') return db('call_log').whereIn('call_log.id', [call.id, controlCall.id]);
        if (table === 'call_log as cl') return db('call_log as cl').whereIn('cl.id', [call.id, controlCall.id]);
        return db(table);
      },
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

  test('inbound webhook reply to a standalone on-site text stays isolated from a matching customer account across both stores', async () => {
    const prevWebhooks = process.env.GATE_TWILIO_WEBHOOKS;
    process.env.GATE_TWILIO_WEBHOOKS = 'true';
    const visitId = crypto.randomUUID();
    const replySid = `SMonsitereply${runDigits}${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    createdWebhookSids.push(replySid);
    try {
      const [outSms] = await db('sms_log').insert({
        customer_id: null,
        direction: 'outbound',
        from_phone: ENDPOINT,
        to_phone: SHARED_PHONE,
        twilio_sid: `SMoutos${runDigits}${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        message_body: 'Waves Pest Control here — can our tech enter through the side gate?',
        status: 'sent',
        message_type: 'manual',
        metadata: JSON.stringify({ standalone_contact: true, onsite_contact: true, scheduled_service_id: visitId }),
        created_at: new Date(Date.now() - 48 * 3600 * 1000),
      }).returning('id');
      // A newer unsent scheduled or in-flight 'sending' customer row without twilio_sid must NOT override the sent standalone outbound text.
      const [scheduledRow] = await db('sms_log').insert({
        customer_id: sharedCustomerId,
        direction: 'outbound',
        from_phone: ENDPOINT,
        to_phone: SHARED_PHONE,
        twilio_sid: null,
        message_body: 'Queued future reminder',
        status: 'sending',
        message_type: 'reminder',
        metadata: JSON.stringify({}),
        created_at: new Date(Date.now() + 60_000),
      }).returning('id');
      createdSmsLogIds.push(outSms.id, scheduledRow.id);

      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        type() { return this; },
        send(body) { this.body = body; this.emit('finish'); return this; },
      });
      await inboundSmsHandler({
        body: {
          From: SHARED_PHONE,
          To: ENDPOINT,
          Body: 'Buyer property gate code 4821, lockbox on back porch.',
          MessageSid: replySid,
          NumMedia: '0',
        },
        headers: {},
      }, res);
      expect(res.statusCode).toBe(200);

      const smsRow = await db('sms_log').where({ twilio_sid: replySid }).first('customer_id', 'metadata');
      expect(smsRow).toBeTruthy();
      expect(smsRow.customer_id).toBeNull();
      const smsMeta = typeof smsRow.metadata === 'string' ? JSON.parse(smsRow.metadata) : smsRow.metadata;
      expect(smsMeta).toMatchObject({ standalone_contact: true, onsite_contact: true, scheduled_service_id: visitId });

      const msgRow = await db('messages')
        .join('conversations', 'messages.conversation_id', 'conversations.id')
        .where('messages.twilio_sid', replySid)
        .first('conversations.id as conv_id', 'conversations.customer_id', 'conversations.metadata as conv_metadata', 'messages.metadata');
      expect(msgRow).toBeTruthy();
      createdConvIds.push(msgRow.conv_id);
      expect(msgRow.customer_id).toBeNull();
      const msgMeta = typeof msgRow.metadata === 'string' ? JSON.parse(msgRow.metadata) : msgRow.metadata;
      expect(msgMeta).toMatchObject({ standalone_contact: true, onsite_contact: true });

      const customerConvs = await db('conversations').where({ customer_id: sharedCustomerId }).select('id');
      expect(customerConvs).toEqual([]);
    } finally {
      if (prevWebhooks === undefined) delete process.env.GATE_TWILIO_WEBHOOKS;
      else process.env.GATE_TWILIO_WEBHOOKS = prevWebhooks;
    }
  });

  test('inbound webhook returns 503 and releases dedupe claim when standalone lookup fails before persistence', async () => {
    const prevWebhooks = process.env.GATE_TWILIO_WEBHOOKS;
    process.env.GATE_TWILIO_WEBHOOKS = 'true';
    const retrySid = `SMonsite503${runDigits}${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    createdWebhookSids.push(retrySid);
    const onSiteComms = require('../services/onsite-contact-comms');
    const spy = jest.spyOn(onSiteComms, 'resolveInboundCustomerOrStandalone').mockRejectedValueOnce(new Error('transient db outage'));
    try {
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        type() { return this; },
        send(body) { this.body = body; this.emit('finish'); return this; },
      });
      await inboundSmsHandler({
        body: { From: SHARED_PHONE, To: ENDPOINT, Body: 'Gate code 9911', MessageSid: retrySid, NumMedia: '0' },
        headers: {},
      }, res);
      expect(res.statusCode).toBe(503);
      const claim = await db('inbound_webhook_events').where({ twilio_sid: retrySid }).first();
      expect(claim).toBeUndefined();
    } finally {
      spy.mockRestore();
      if (prevWebhooks === undefined) delete process.env.GATE_TWILIO_WEBHOOKS;
      else process.env.GATE_TWILIO_WEBHOOKS = prevWebhooks;
    }
  });

  test('sms-rich-context and admin-agent-decisions exclude standalone on-site texts and calls from customer context', async () => {
    const canary = `richctx${runDigits}`;
    const [standaloneSms] = await db('sms_log').insert({
      customer_id: null,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      message_body: `Standalone secret ${canary}`,
      status: 'sent',
      message_type: 'manual',
      metadata: JSON.stringify({ standalone_contact: true, onsite_contact: true }),
    }).returning('id');
    const [ownSms] = await db('sms_log').insert({
      customer_id: sharedCustomerId,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      message_body: `Customer own note ${canary}`,
      status: 'sent',
      message_type: 'manual',
      metadata: JSON.stringify({}),
    }).returning('id');
    const [standaloneCall] = await db('call_log').insert({
      twilio_call_sid: `CActxos${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      status: 'completed',
      customer_id: null,
      source: 'admin-onsite',
      call_summary: `Standalone call summary ${canary}`,
      metadata: JSON.stringify({ onsiteContact: true }),
    }).returning('id');
    const [ownCall] = await db('call_log').insert({
      twilio_call_sid: `CActxown${crypto.randomUUID().replace(/-/g, '').slice(0, 23)}`,
      direction: 'outbound',
      from_phone: ENDPOINT,
      to_phone: SHARED_PHONE,
      status: 'completed',
      customer_id: sharedCustomerId,
      source: 'admin-click',
      call_summary: `Own customer call ${canary}`,
      metadata: JSON.stringify({}),
    }).returning('id');
    createdSmsLogIds.push(standaloneSms.id, ownSms.id);
    createdCallIds.push(standaloneCall.id, ownCall.id);

    const decisionCtx = await loadDecisionContext({
      customerId: sharedCustomerId,
      customerPhone: SHARED_PHONE,
      inputSnapshot: {},
    });
    const decisionSmsBodies = (decisionCtx.smsThread || []).map((m) => m.body);
    expect(decisionSmsBodies).toContain(`Customer own note ${canary}`);
    expect(decisionSmsBodies).not.toContain(`Standalone secret ${canary}`);
    const decisionCallIds = (decisionCtx.recentCalls || decisionCtx.calls || []).map((c) => c.id);
    expect(decisionCallIds).toContain(ownCall.id);
    expect(decisionCallIds).not.toContain(standaloneCall.id);

    const richCtx = await buildRichSmsContext({
      phone: SHARED_PHONE,
      activeLineNumber: ENDPOINT,
      customer: { id: sharedCustomerId, first_name: 'Chris', last_name: `Realtor${runDigits}`, phone: SHARED_PHONE },
      db,
    });
    const serialized = JSON.stringify(richCtx);
    expect(serialized).toContain(`Customer own note ${canary}`);
    expect(serialized).not.toContain(`Standalone secret ${canary}`);
    expect(serialized).not.toContain(`Standalone call summary ${canary}`);

    const anchored = await buildRichSmsContext({
      phone: SHARED_PHONE,
      messageId: standaloneSms.id,
      db,
    });
    expect(anchored.blocked).toBe(true);
    expect(anchored.code).toBe('MESSAGE_NOT_FOUND');
  });

  test('standalone inbox triage cleanup unpins and marks read only the standalone thread, leaving a matching customer thread pinned and unread', async () => {
    const { clearThreadAfterHumanReply } = require('../services/sms-inbox-triage');
    const past = new Date(Date.now() - 10 * 60_000);
    const standaloneRec = await conversations.recordTouchpoint({
      customerId: null,
      channel: 'sms',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
      direction: 'inbound',
      body: 'Gate code 4821 for buyer inspection',
      authorType: 'customer',
      isRead: false,
      standaloneContact: true,
      metadata: { standalone_contact: true, onsite_contact: true },
    });
    const customerRec = await conversations.recordTouchpoint({
      customerId: sharedCustomerId,
      channel: 'sms',
      ourEndpointId: ENDPOINT,
      contactPhone: SHARED_PHONE,
      direction: 'inbound',
      body: 'Can we move my own quarterly spray to Thursday?',
      authorType: 'customer',
      isRead: false,
    });
    createdConvIds.push(standaloneRec.thread.id, customerRec.thread.id);
    await db('conversations').whereIn('id', [standaloneRec.thread.id, customerRec.thread.id])
      .update({ inbox_pinned_at: past });

    const res = await clearThreadAfterHumanReply({
      source: 'admin_communications_manual_sms',
      phone: SHARED_PHONE,
      sendStartedAt: new Date(Date.now() + 60_000),
      standaloneOnly: true,
      adminUserId: null,
      role: 'admin',
      db,
    });
    expect(res.cleared).toBe(true);

    const [stConv, cuConv] = await Promise.all([
      db('conversations').where({ id: standaloneRec.thread.id }).first('inbox_pinned_at'),
      db('conversations').where({ id: customerRec.thread.id }).first('inbox_pinned_at'),
    ]);
    const [stMsg, cuMsg] = await Promise.all([
      db('messages').where({ id: standaloneRec.message.id }).first('is_read'),
      db('messages').where({ id: customerRec.message.id }).first('is_read'),
    ]);
    expect(stConv.inbox_pinned_at).toBeNull();
    expect(stMsg.is_read).toBe(true);
    expect(cuConv.inbox_pinned_at).not.toBeNull();
    expect(cuMsg.is_read).toBe(false);
  });
});
