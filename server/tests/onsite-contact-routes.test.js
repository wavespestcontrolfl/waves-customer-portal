'use strict';

/**
 * Route-level guard tests for PR 1a on-site contact admin Call/Text isolation
 * (POST /api/admin/communications/sms and POST /api/admin/communications/call).
 */
const http = require('node:http');
const express = require('express');

const VISIT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const ONSITE_PHONE = '+19415558391';
const ONSITE_KEY = '9415558391';

let mockRole = 'admin';
const mockSendCustomerMessage = jest.fn();
const mockPlaceBridgeCall = jest.fn();
const mockResolveVisitContact = jest.fn();
const mockIsOnSiteSmsBlocked = jest.fn();
const mockCustomersLookup = jest.fn();
const mockStampFirstResponse = jest.fn(async () => {});
const mockParkThreadSuggestions = jest.fn(async () => []);
const mockSweepStaleSuggestions = jest.fn(async () => {});
let mockRecruitingMessageRow = null;
let mockIsRecruitingMessageType = false;
let mockShortCodes = {};

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = ADMIN_ID;
    req.techRole = mockRole;
    req.technician = { id: ADMIN_ID, role: mockRole, name: 'Admin' };
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...args) => mockSendCustomerMessage(...args),
  classifyDeliveryCertainty: () => 'sent',
}));

jest.mock('../services/call-bridge', () => ({
  placeBridgeCall: (...args) => mockPlaceBridgeCall(...args),
  activeBridgeCall: jest.fn(async () => false),
}));

jest.mock('../services/onsite-contact', () => {
  const actual = jest.requireActual('../services/onsite-contact');
  return {
    ...actual,
    resolveVisitContact: (...args) => mockResolveVisitContact(...args),
    isOnSiteSmsBlocked: (...args) => mockIsOnSiteSmsBlocked(...args),
  };
});

jest.mock('../services/home-line', () => ({
  homeLineCallerId: () => '+19412975749',
  staffTextSender: jest.fn(async () => ({ fromNumber: '+19412975749' })),
}));

jest.mock('../services/sms-suggest-mode', () => ({
  lockSuggestThread: jest.fn(async () => {}),
  parkThreadSuggestions: (...args) => mockParkThreadSuggestions(...args),
  reopenParkedSuggestions: jest.fn(async () => {}),
  reopenScheduledSuggestions: jest.fn(async () => {}),
  resolveParkedSuggestions: jest.fn(async () => {}),
  createReplyHoldingReservation: jest.fn(async () => null),
  settleReplyHoldingReservation: jest.fn(async () => {}),
  markOutboundReplied: jest.fn(async () => {}),
  sweepStaleSuggestionsAfterReply: (...args) => mockSweepStaleSuggestions(...args),
  newestInboundIdForThread: jest.fn(async () => null),
}));

jest.mock('../services/sms-gratitude-context', () => ({
  gratitudeClaimsPossible: () => false,
}));

jest.mock('../services/sms-unanswered-reply', () => ({
  unansweredClaimsPossible: () => false,
}));

jest.mock('../services/lead-estimate-link', () => ({
  stampFirstResponseByContact: (...args) => mockStampFirstResponse(...args),
}));

jest.mock('../utils/recruiting-thread-scope', () => ({
  hideRecruitingThreadsFromNonAdmin: (q) => q,
  isRecruitingPhone: jest.fn(async () => false),
  isRecruitingMessageType: () => mockIsRecruitingMessageType,
}));

jest.mock('../utils/customer-comms-lock', () => ({
  lockSmsPhone: jest.fn(async () => {}),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async (_s3, cmd) => `https://s3.example.com/${cmd.input.Key}`) }));

jest.mock('../services/twilio', () => ({
  deriveOutboundNumber: () => '+19412975749',
}));

jest.mock('../models/db', () => {
  const fn = jest.fn((table) => {
    if (table === 'customers') mockCustomersLookup();
    let lastWhere = null;
    const chain = {
      leftJoin: () => chain,
      where: (arg) => { lastWhere = arg; return chain; },
      whereIn: () => chain,
      whereNull: () => chain,
      whereNotNull: () => chain,
      whereRaw: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      forUpdate: () => chain,
      first: () => {
        if (table === 'messages') return Promise.resolve(mockRecruitingMessageRow);
        if (table === 'short_codes' && lastWhere?.code) return Promise.resolve(mockShortCodes[lastWhere.code] || null);
        return Promise.resolve(null);
      },
      select: () => Promise.resolve([]),
      update: () => Promise.resolve(0),
      insert: () => ({ returning: () => Promise.resolve([]) }),
    };
    return chain;
  });
  fn.transaction = async (cb) => cb(fn);
  fn.raw = (sql) => sql;
  return fn;
});

const commsRouter = require('../routes/admin-communications');

let server;
let baseUrl;

async function postJson(path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/communications', commsRouter);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message, stack: err.stack }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('admin-communications standalone on-site contact Call & Text guards', () => {
  const prevVoice = process.env.GATE_TWILIO_VOICE;
  const prevHomeLine = process.env.GATE_HOME_LINE;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_TWILIO_VOICE = 'true';
    process.env.GATE_HOME_LINE = 'false';
    mockRole = 'admin';
    mockRecruitingMessageRow = null;
    mockIsRecruitingMessageType = false;
    mockShortCodes = {};
    mockIsOnSiteSmsBlocked.mockResolvedValue(false);
    mockResolveVisitContact.mockResolvedValue({
      target: 'onsite',
      visit: { id: VISIT_ID, customer_id: CUSTOMER_ID },
      customer: null,
      phone: ONSITE_PHONE,
      phoneKey: ONSITE_KEY,
      name: 'Chris Carter',
      role: 'listing_agent',
      roleLabel: 'Listing agent',
      logCustomerId: null,
      consentSubject: ONSITE_PHONE,
    });
    mockSendCustomerMessage.mockResolvedValue({
      sent: true,
      deliveryOutcome: 'accepted',
      providerMessageId: 'SM1234567890',
    });
    mockPlaceBridgeCall.mockResolvedValue({
      callSid: 'CA1234567890',
      callLogId: '55555555-5555-4555-8555-555555555555',
    });
  });

  afterAll(() => {
    if (prevVoice === undefined) delete process.env.GATE_TWILIO_VOICE;
    else process.env.GATE_TWILIO_VOICE = prevVoice;
    if (prevHomeLine === undefined) delete process.env.GATE_HOME_LINE;
    else process.env.GATE_HOME_LINE = prevHomeLine;
  });

  test('a photo goes to the on-site contact with no words; an unverified photo, or nothing at all, does not send', async () => {
    const config = require('../config');
    config.jwt = { ...config.jwt, secret: 'test-jwt-secret' };
    config.s3 = { ...config.s3, bucket: 'test-bucket', region: 'us-east-1', accessKeyId: 'test', secretAccessKey: 'test' };
    const { createAttachmentToken } = require('../services/sms-media');
    const file = { key: 'sms-attachments/gate.jpg', size: 10, mimeType: 'image/jpeg' };
    const post = (mediaAttachments) => postJson('/api/admin/communications/sms', { to: ONSITE_PHONE, body: '', onSiteVisitId: VISIT_ID, mediaAttachments });
    expect((await post([{ ...file, attachmentToken: createAttachmentToken(file) }])).status).toBe(200);
    expect(mockSendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      body: '', standaloneContact: true, customerId: undefined,
      metadata: expect.objectContaining({ onsite_contact: true, allowMediaUrls: true, mediaUrls: ['https://s3.example.com/sms-attachments/gate.jpg'], media: [expect.objectContaining({ key: file.key })] }),
    }));
    mockSendCustomerMessage.mockClear();
    expect((await post([{ ...file, attachmentToken: 'bad' }])).status).toBe(400);
    expect((await post([])).status).toBe(400);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /sms with onSiteVisitId sends standalone text with customerId=undefined and standaloneContact=true', async () => {
    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE, body: 'Tech is 10 minutes out.', onSiteVisitId: VISIT_ID,
    });

    expect(res.status).toBe(200);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    const sendArg = mockSendCustomerMessage.mock.calls[0][0];
    expect(sendArg.to).toBe(ONSITE_PHONE);
    expect(sendArg.audience).toBe('lead');
    expect(sendArg.customerId).toBeUndefined();
    expect(sendArg.standaloneContact).toBe(true);
    expect(sendArg.metadata).toMatchObject({
      scheduled_service_id: VISIT_ID,
      onsite_contact: true,
    });
    expect(mockCustomersLookup).not.toHaveBeenCalled();
    expect(mockStampFirstResponse).not.toHaveBeenCalled();
    expect(mockParkThreadSuggestions).not.toHaveBeenCalled();
    expect(mockSweepStaleSuggestions).not.toHaveBeenCalled();
  });

  test('POST /sms and /call reject overlong non-NANP phone input and canonicalize formatted NANP to E.164', async () => {
    const overlongSms = await postJson('/api/admin/communications/sms', {
      to: '9999415558391', body: 'On the way', onSiteVisitId: VISIT_ID,
    });
    expect(overlongSms.status).toBe(400);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    const overlongCall = await postJson('/api/admin/communications/call', {
      to: '9999415558391', onSiteVisitId: VISIT_ID,
    });
    expect(overlongCall.status).toBe(400);
    expect(mockPlaceBridgeCall).not.toHaveBeenCalled();

    const formattedSms = await postJson('/api/admin/communications/sms', {
      to: '(941) 555-8391', body: 'Tech is arriving now.', onSiteVisitId: VISIT_ID,
    });
    expect(formattedSms.status).toBe(200);
    expect(mockSendCustomerMessage.mock.calls[0][0].to).toBe(ONSITE_PHONE);

    const formattedCall = await postJson('/api/admin/communications/call', {
      to: '(941) 555-8391', onSiteVisitId: VISIT_ID,
    });
    expect(formattedCall.status).toBe(200);
    expect(mockPlaceBridgeCall.mock.calls[0][0].to).toBe(ONSITE_PHONE);
  });

  test('POST /sms rejects mixed recruiting replyToMessageId and onSiteVisitId before recruiting rail', async () => {
    mockIsRecruitingMessageType = true;
    mockRecruitingMessageRow = {
      message_type: 'job_applicant_inbound',
      metadata: JSON.stringify({ job_application_id: '77777777-7777-4777-8777-777777777777' }),
      contact_phone: ONSITE_PHONE,
      customer_phone: null,
      application_phone: ONSITE_PHONE,
      our_endpoint_id: '+19412975749',
    };
    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE,
      body: 'Arriving soon',
      onSiteVisitId: VISIT_ID,
      replyToMessageId: '88888888-8888-4888-8888-888888888888',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ONSITE_STANDALONE_CONFLICT');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /sms blocks ALL owned portal links including /visit, /price-change, populated /l/ short links, and nested portal URLs', async () => {
    const { ownedPortalHosts } = require('../services/composer-customer-links');
    const host = ownedPortalHosts()[0];
    mockShortCodes = {
      visitshort1: { code: 'visitshort1', kind: 'other', target_url: `https://${host}/visit/tok_visit_1234567890abcdef` },
      priceshort1: { code: 'priceshort1', kind: 'other', target_url: `https://${host}/price-change/tok_price_1234567890abcdef` },
    };
    const portalLinks = [
      `Visit summary: https://${host}/visit/tok_visit_1234567890abcdef`,
      `Rate update: https://${host}/price-change/tok_price_1234567890abcdef`,
      `Reschedule here: https://${host}/reschedule/tok_resched_1234567890abcdef`,
      `Track tech: https://${host}/track/tok_track_1234567890abcdef`,
      `Pay invoice: https://${host}/pay/tok_pay_1234567890abcdef12`,
      `View estimate: https://${host}/estimate/tok_est_1234567890abcdef`,
      `Unresolved short link: https://${host}/l/abc12345`,
      `Shortened visit link: https://${host}/l/visitshort1`,
      `Shortened price-change link: https://${host}/l/priceshort1`,
      `Wrapped portal link: https://evil.example/?next=https://${host}/l/visitshort1`,
    ];
    for (const body of portalLinks) {
      const res = await postJson('/api/admin/communications/sms', {
        to: ONSITE_PHONE, body, onSiteVisitId: VISIT_ID,
      });
      expect(res.status).toBe(409);
    }
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /sms refuses 409 ONSITE_SMS_OPTED_OUT when single opt-out authority blocks phone', async () => {
    mockIsOnSiteSmsBlocked.mockResolvedValue(true);
    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE, body: 'Tech is 10 minutes out.', onSiteVisitId: VISIT_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ONSITE_SMS_OPTED_OUT');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /sms refuses review-ask text to an on-site contact without customer phone auto-linking', async () => {
    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE,
      body: 'Please leave us a Google review here: https://g.page/r/test/review',
      onSiteVisitId: VISIT_ID,
    });

    expect(res.status).toBe(409);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockCustomersLookup).not.toHaveBeenCalled();
  });

  test('POST /sms refuses mismatched phone, customerId pairing, or non-admin role', async () => {
    const mismatch = await postJson('/api/admin/communications/sms', {
      to: '+19415559999', body: 'Hi', onSiteVisitId: VISIT_ID,
    });
    expect(mismatch.status).toBe(400);

    const paired = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE, body: 'Hi', customerId: CUSTOMER_ID, onSiteVisitId: VISIT_ID,
    });
    expect(paired.status).toBe(400);

    mockRole = 'technician';
    const tech = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE, body: 'Hi', onSiteVisitId: VISIT_ID,
    });
    expect(tech.status).toBe(403);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('POST /sms refuses pasted customer-bound or Auto Pay bearer links for on-site contacts before activating or adopting customerId', async () => {
    const ccl = require('../services/composer-customer-links');
    const autopaySpy = jest.spyOn(ccl, 'autopayLinkSendCheck')
      .mockResolvedValueOnce({ present: true, ok: true, tokens: ['tok-1'] })
      .mockResolvedValue({ present: false, ok: true });
    const bearerSpy = jest.spyOn(ccl, 'bearerLinkSendCheck')
      .mockResolvedValueOnce({ ok: true, customerId: CUSTOMER_ID, contracts: [{ id: 'k1' }] });
    try {
      const autopayRes = await postJson('/api/admin/communications/sms', {
        to: ONSITE_PHONE, body: 'Set up Auto Pay: https://portal.wavespestcontrol.com/autopay/tok-1', onSiteVisitId: VISIT_ID,
      });
      expect(autopayRes.status).toBe(409);
      expect(autopayRes.body.error).toMatch(/Auto Pay links cannot be sent to a visit on-site contact/);

      const bearerRes = await postJson('/api/admin/communications/sms', {
        to: ONSITE_PHONE, body: 'Sign your service agreement today.', onSiteVisitId: VISIT_ID,
      });
      expect(bearerRes.status).toBe(409);
      expect(bearerRes.body.error).toMatch(/Customer-bound links cannot be sent to a visit on-site contact/);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    } finally {
      autopaySpy.mockRestore();
      bearerSpy.mockRestore();
    }
  });

  test('POST /sms rechecks live on-site target and opt-out inside withSmsHandoff under phone lock', async () => {
    // First check (pre-lock) passes; second check (inside withSmsHandoff) sees mid-flight opt-out
    mockIsOnSiteSmsBlocked
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    let providerDispatched = false;
    mockSendCustomerMessage.mockImplementationOnce(async ({ withSmsHandoff }) => {
      expect(typeof withSmsHandoff).toBe('function');
      const handoffResult = await withSmsHandoff(async () => {
        providerDispatched = true;
        return { ok: true };
      });
      if (handoffResult?.ok === false) {
        return { sent: false, blocked: true, code: handoffResult.code, reason: handoffResult.reason, deliveryOutcome: 'not_sent' };
      }
      return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM999' };
    });

    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE, body: 'Tech is arriving soon.', onSiteVisitId: VISIT_ID,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ONSITE_SMS_OPTED_OUT');
    expect(providerDispatched).toBe(false);
    expect(mockIsOnSiteSmsBlocked).toHaveBeenCalledTimes(2);
    expect(mockResolveVisitContact.mock.calls[1][1]).toMatchObject({ target: 'onsite', lockRow: true });
  });

  test('POST /call with onSiteVisitId dials on-site contact with customer=null, server-owned source, and skips findSingleCustomerForPhone', async () => {
    const res = await postJson('/api/admin/communications/call', {
      to: ONSITE_PHONE, onSiteVisitId: VISIT_ID, source: 'voice_relay_sandbox',
    });

    expect(res.status).toBe(200);
    expect(mockPlaceBridgeCall).toHaveBeenCalledTimes(1);
    const callArg = mockPlaceBridgeCall.mock.calls[0][0];
    expect(callArg.to).toBe(ONSITE_PHONE);
    expect(callArg.customer).toBeNull();
    expect(callArg.source).toBe('admin-onsite');
    expect(callArg.leadName).toBe('Chris Carter');
    expect(callArg.metadata).toMatchObject({
      onSiteVisitId: VISIT_ID,
      onsiteContact: true,
      ui_source: 'voice_relay_sandbox',
      customer_link_override: { customer_id: null, reason: 'visit_onsite_contact' },
    });
    expect(mockCustomersLookup).not.toHaveBeenCalled();
  });

  test('consent.loadContactState skips customers phone fallback when standaloneContact=true', async () => {
    const consent = require('../services/messaging/validators/consent');
    const seenTables = [];
    const fakeConn = jest.fn((table) => {
      seenTables.push(table);
      return {
        where: () => ({
          first: () => Promise.resolve(table === 'customers' ? { id: CUSTOMER_ID, phone: ONSITE_PHONE } : { sms_enabled: false }),
        }),
      };
    });
    const isolated = await consent.loadContactState(
      { to: ONSITE_PHONE, audience: 'lead', purpose: 'conversational', standaloneContact: true },
      fakeConn,
    );
    expect(isolated.customer).toBeNull();
    expect(isolated.prefs).toBeNull();
    expect(seenTables).not.toContain('customers');

    const regular = await consent.loadContactState(
      { to: ONSITE_PHONE, audience: 'lead', purpose: 'conversational' },
      fakeConn,
    );
    expect(regular.customer?.id).toBe(CUSTOMER_ID);
    expect(regular.prefs?.sms_enabled).toBe(false);
  });

  test('resolveMessageHouseholdIdentity skips customer/household fallback attribution for standalone messages', () => {
    const { resolveMessageHouseholdIdentity } = require('../services/sms-household-link');
    const fallbackCustomers = new Map([
      [ONSITE_KEY, { id: CUSTOMER_ID, first_name: 'Chris', last_name: 'Carter', phone: ONSITE_PHONE }],
    ]);
    const displayName = (c) => (c ? `${c.first_name} ${c.last_name}`.trim() : null);

    const standalone = resolveMessageHouseholdIdentity(
      { customer_id: null, contact_phone: ONSITE_PHONE, metadata: { standalone_contact: true, onsite_contact: true } },
      fallbackCustomers,
      displayName,
    );
    expect(standalone.fallbackCustomer).toBeNull();
    expect(standalone.customerName).toBeNull();
    expect(standalone.recipientCustomerId).toBeNull();
    expect(standalone.householdContact).toBeNull();

    const byConvMeta = resolveMessageHouseholdIdentity(
      { customer_id: null, contact_phone: ONSITE_PHONE, metadata: {}, conv_metadata: { standalone_contact: true } },
      fallbackCustomers,
      displayName,
    );
    expect(byConvMeta.fallbackCustomer).toBeNull();
    expect(byConvMeta.recipientCustomerId).toBeNull();

    const ordinary = resolveMessageHouseholdIdentity(
      { customer_id: null, contact_phone: ONSITE_PHONE, metadata: {} },
      fallbackCustomers,
      displayName,
    );
    expect(ordinary.fallbackCustomer?.id).toBe(CUSTOMER_ID);
    expect(ordinary.recipientCustomerId).toBe(CUSTOMER_ID);
    expect(ordinary.customerName).toBe('Chris Carter');
  });

  test('twilio-sms provider forwards scheduled_service_id alongside standaloneContact/onsiteContact', async () => {
    const twilioSvc = require('../services/twilio');
    const sendSpy = jest.fn(async () => ({ sid: 'SM_prov_1', status: 'queued' }));
    twilioSvc.sendSMS = sendSpy;
    const provider = require('../services/messaging/providers/twilio-sms');
    await provider.sendViaTwilio({
      to: ONSITE_PHONE,
      body: 'Tech is 5 minutes out.',
      channel: 'sms',
      audience: 'lead',
      purpose: 'conversational',
      customerId: undefined,
      standaloneContact: true,
      metadata: { original_message_type: 'manual', onsite_contact: true, scheduled_service_id: VISIT_ID },
    });
    expect(sendSpy).toHaveBeenCalledWith(
      ONSITE_PHONE,
      'Tech is 5 minutes out.',
      expect.objectContaining({
        customerId: null,
        standaloneContact: true,
        onsiteContact: true,
        onSiteVisitId: VISIT_ID,
      }),
    );
  });

  test('ringUnknownOfficeText with skipHouseholdLink and allowTrackingLines rings tracking lines without running household auto-link', async () => {
    const hhSvc = require('../services/sms-household-link');
    const hhSpy = jest.spyOn(hhSvc, 'resolveOrAutoLinkHouseholdForInbound').mockResolvedValue({ displayLabel: 'Leaked Household' });
    const notifTriggers = require('../services/notification-triggers');
    const triggerSpy = jest.spyOn(notifTriggers, 'triggerNotification').mockResolvedValue({ bellWritten: true });
    try {
      const { ringUnknownOfficeText } = require('../services/sms-reply-alert-delivery');
      const delivered = await ringUnknownOfficeText({
        customer: null,
        staffSender: false,
        smsReaction: false,
        courtesyOnly: false,
        isAiNumber: false,
        numberConfig: { type: 'domain_tracking', label: 'Website', domain: 'example-pest.com' },
        To: '+19412975749',
        From: ONSITE_PHONE,
        MessageSid: 'SM_track_standalone_1',
        message: 'Gate code 4821 for buyer inspection',
        mediaCount: 0,
        skipHouseholdLink: true,
        allowTrackingLines: true,
      });
      expect(delivered).toBe(true);
      expect(hhSpy).not.toHaveBeenCalled();
      expect(triggerSpy).toHaveBeenCalledWith('new_lead', expect.objectContaining({ name: null, phone: ONSITE_PHONE }), expect.anything());
    } finally {
      hhSpy.mockRestore();
      triggerSpy.mockRestore();
    }
  });

  test('POST /sms intercepts inbox replyToMessageId to a standalone message without onSiteVisitId and enforces standalone safeguards', async () => {
    mockRecruitingMessageRow = {
      customer_id: null,
      metadata: JSON.stringify({ standalone_contact: true, onsite_contact: true, scheduled_service_id: VISIT_ID }),
      conv_metadata: JSON.stringify({ standalone_contact: true }),
    };
    const res = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE,
      body: 'Thanks, our tech will use the side gate.',
      replyToMessageId: '88888888-8888-4888-8888-888888888888',
    });
    expect(res.status).toBe(200);
    expect(mockSendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: ONSITE_PHONE,
      customerId: undefined,
      standaloneContact: true,
      metadata: expect.objectContaining({ scheduled_service_id: VISIT_ID, onsite_contact: true }),
    }));

    const linkRes = await postJson('/api/admin/communications/sms', {
      to: ONSITE_PHONE,
      body: 'Pay here: https://portal.wavespestcontrol.com/pay/tok_1234567890abcdef',
      replyToMessageId: '88888888-8888-4888-8888-888888888888',
    });
    expect(linkRes.status).toBe(409);
  });

  test('POST /sms clears standalone inbox triage after confirmed provider send', async () => {
    const triage = require('../services/sms-inbox-triage');
    const clearSpy = jest.spyOn(triage, 'maybeClearInboxAfterRouteSend').mockResolvedValue({ cleared: true });
    try {
      const res = await postJson('/api/admin/communications/sms', {
        to: ONSITE_PHONE,
        body: 'Tech is pulling up now.',
        onSiteVisitId: VISIT_ID,
        replyToCreatedAt: '2026-12-15T20:00:00.000Z',
      });
      expect(res.status).toBe(200);
      expect(clearSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          realProviderSend: true,
          to: ONSITE_PHONE,
          customerId: null,
          standaloneOnly: true,
        }),
      );
    } finally {
      clearSpy.mockRestore();
    }
  });

  test('POST /schedule-sms rejects standalone replyToMessageId anchors and onSiteVisitId with 409', async () => {
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    mockRecruitingMessageRow = {
      customer_id: null,
      metadata: JSON.stringify({ standalone_contact: true, onsite_contact: true, scheduled_service_id: VISIT_ID }),
      conv_metadata: JSON.stringify({ standalone_contact: true }),
    };
    const byAnchor = await postJson('/api/admin/communications/schedule-sms', {
      to: ONSITE_PHONE,
      body: 'Following up tomorrow.',
      scheduledFor: futureIso,
      replyToMessageId: '88888888-8888-4888-8888-888888888888',
    });
    expect(byAnchor.status).toBe(409);
    expect(byAnchor.body.code).toBe('ONSITE_SCHEDULE_UNSUPPORTED');
    expect(mockCustomersLookup).not.toHaveBeenCalled();

    mockRecruitingMessageRow = null;
    const byVisit = await postJson('/api/admin/communications/schedule-sms', {
      to: ONSITE_PHONE,
      body: 'Following up tomorrow.',
      scheduledFor: futureIso,
      onSiteVisitId: VISIT_ID,
    });
    expect(byVisit.status).toBe(409);
    expect(byVisit.body.code).toBe('ONSITE_SCHEDULE_UNSUPPORTED');
  });
});
