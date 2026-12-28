// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

/**
 * PR 1c — Tech-line single-visit on-site contact routing & privacy guards.
 *
 * Pins:
 *  - target='onsite' on /sms, /set-text, /replies, /call derives recipient strictly from visit_onsite_contacts
 *  - replyToNoticeId strictly derives target from the notice card (ignores client `target`)
 *  - opt-out block, portal-link block, internal-phone reject, and locked handoff recheck
 *  - separate set-text claim key `tech-set-text:<visitId>:onsite:<kind>` & on-site first-name greeting
 *  - zero raw phone digits in /api/tech/notifications (non-admin), /api/tech/line/replies, /call, push title/tag
 *  - inbound tech-line matching + 12h outbound tie-breaking when phone matches both customer and on-site contact
 */
// The one-card-per-customer write is covered on real Postgres (visit-tech-relay-postgres.test.js).
jest.mock('../services/tech-text-card', () => ({
  ...jest.requireActual('../services/tech-text-card'),
  writeTextCard: async (conn, { technicianId, maxBody: _max, payload, ...row }) => conn('tech_notifications').insert({ ...row, technician_id: technicianId, type: 'tech_line_sms', payload: JSON.stringify(payload) }),
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/tech-line', () => ({
  ...jest.requireActual('../services/tech-line'),
  techLineContext: jest.fn(),
  TEXT_CARD_TYPE: 'tech_line_sms',
}));
jest.mock('../services/call-bridge', () => ({
  placeBridgeCall: jest.fn(async () => ({ callSid: 'CA-OS-1', callLogId: 'log-os-1' })),
  activeBridgeCall: jest.fn(async () => null),
}));
jest.mock('../services/lead-estimate-link', () => ({ stampFirstResponseByContact: jest.fn(async () => 1) }));
const mockAcceptedSid = `SM${'c'.repeat(32)}`;
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: mockAcceptedSid })),
}));
jest.mock('../services/sms-suggest-mode', () => ({
  reserveHumanReply: jest.fn(async () => ({ parkedDecisionIds: ['dec-1'], reservationId: 'res-1', autoSendInFlight: false })),
  settleHumanReply: jest.fn(async () => undefined),
}));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(async () => undefined) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));
// Use real feature-gates driven by env vars (no feature-gates mock).
jest.mock('../services/onsite-contact', () => ({
  ...jest.requireActual('../services/onsite-contact'),
  resolveVisitContact: jest.fn(),
  isOnSiteSmsBlocked: jest.fn(async () => false),
}));
jest.mock('../services/onsite-contact-comms', () => ({
  ...jest.requireActual('../services/onsite-contact-comms'),
  checkOnSiteSmsBodyPolicy: jest.fn(async () => null),
}));
jest.mock('../services/tech-set-texts', () => ({
  ...jest.requireActual('../services/tech-set-texts'),
  openSetTextVisit: jest.fn(async () => true),
}));
jest.mock('../services/tech-visit-notifications', () => ({
  VISIT_CARD_TYPES: ['visit_assigned'],
  hiddenVisitCardSql: () => ({ sql: 'false', bindings: [] }),
  staleVisitCardSql: () => ({ sql: 'false', bindings: [] }),
  rankedVisitCards: jest.fn(),
  refreshVisitCards: jest.fn(async (rows) => rows),
}));
jest.mock('../services/visit-prep-tech-alert', () => ({
  isEnabled: () => false,
  scopePhotoCardsToLiveVisits: (q) => q,
  refreshPhotoCardDates: async (rows) => rows,
}));

const db = require('../models/db');
const techLine = require('../services/tech-line');
const PushService = require('../services/push-notifications');
const { placeBridgeCall, activeBridgeCall } = require('../services/call-bridge');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { reserveHumanReply } = require('../services/sms-suggest-mode');
const { stampFirstResponseByContact } = require('../services/lead-estimate-link');
const { resolveVisitContact, isOnSiteSmsBlocked } = require('../services/onsite-contact');
const { checkOnSiteSmsBodyPolicy } = require('../services/onsite-contact-comms');
const { _internals: { sha256 } } = require('../services/messaging/audit');
const { etDateString } = require('../utils/datetime-et');
const techLineRouter = require('../routes/tech-line');
const techNotificationsRouter = require('../routes/tech-notifications');
const { withoutIds } = require('./helpers/without-ids');

const TODAY = etDateString();
const VISIT = '11111111-1111-4111-8111-111111111111';
const OTHER_VISIT = '22222222-2222-4222-8222-222222222222';
const NOTICE = '33333333-3333-4333-8333-333333333333';
const LINE = { number: '+19413529161', formatted: '(941) 352-9161', label: 'Tech line 1' };
const CTX = { line: LINE, cell: '+19415550101', technicianName: 'Jordan' };
const ONSITE_PHONE = '+19415558391';
const CUSTOMER_PHONE = '+19415550100';
const VISIT_ROW = { id: VISIT, customer_id: 'c1', technician_id: 'tech-1', status: 'confirmed', scheduled_date: TODAY };
const CUSTOMER_ROW = { id: 'c1', first_name: 'Pat', last_name: 'Buyer', phone: CUSTOMER_PHONE };
const ONSITE_RESOLVED = {
  target: 'onsite', visit: VISIT_ROW, customer: null, phone: ONSITE_PHONE, phoneKey: '9415558391',
  name: 'Sarah Agent', role: 'listing_agent', roleLabel: 'Listing agent', logCustomerId: null, consentSubject: ONSITE_PHONE,
};

function handlerFor(router, method, path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  return layer.route.stack[0].handle;
}
async function invoke(router, method, path, req = {}) {
  const r = { statusCode: 200, body: null };
  r.status = jest.fn((c) => { r.statusCode = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  const next = jest.fn();
  await handlerFor(router, method, path)({ technicianId: 'tech-1', techRole: 'technician', body: {}, query: {}, ...req }, r, next);
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return r;
}

const CLAIM_SQL = /INSERT INTO sms_send_claims/;

function mockDb(tables = {}) {
  db.mockImplementation((table) => {
    const key = String(table).split(/\s+as\s+/i)[0];
    const rows = tables[table] ?? tables[key] ?? [];
    const chain = {};
    for (const m of ['where', 'whereNull', 'whereNotNull', 'whereNot', 'whereNotIn', 'whereIn', 'whereRaw', 'join', 'orderBy', 'orderByRaw', 'limit', 'forUpdate']) {
      chain[m] = jest.fn(() => chain);
    }
    chain.first = jest.fn(async () => (Array.isArray(rows) ? rows[0] : rows));
    chain.select = jest.fn(async () => (Array.isArray(rows) ? rows : (rows ? [rows] : [])));
    chain.insert = jest.fn(async (row) => {
      if (Array.isArray(tables._inserted)) tables._inserted.push({ table: key, row });
      return [1];
    });
    chain.del = jest.fn(async () => 1);
    chain.catch = jest.fn(() => undefined);
    return chain;
  });
  db.raw = jest.fn((sql) => (CLAIM_SQL.test(String(sql)) ? Promise.resolve({ rows: [{ id: 1 }] }) : sql));
  db.transaction = jest.fn(async (fn) => fn(db));
}

const featureGates = require('../config/feature-gates');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TECH_SET_TEXTS = 'true';
  process.env.GATE_TECH_LOGIN_PRIVACY = 'true';
  process.env.GATE_TWILIO_VOICE = 'true';
  jest.spyOn(featureGates, 'isEnabled').mockReturnValue(true);
  techLine.techLineContext.mockResolvedValue(CTX);
  resolveVisitContact.mockResolvedValue(ONSITE_RESOLVED);
  isOnSiteSmsBlocked.mockResolvedValue(false);
  checkOnSiteSmsBodyPolicy.mockResolvedValue(null);
});
afterEach(() => {
  delete process.env.GATE_TECH_SET_TEXTS;
  delete process.env.GATE_TECH_LOGIN_PRIVACY;
  delete process.env.GATE_TWILIO_VOICE;
  jest.restoreAllMocks();
});

describe('POST /api/tech/line/sms — on-site contact & replyToNoticeId isolation', () => {
  test('target="onsite" texts the visit on-site contact standalone without touching buyer account or human-reply parking', async () => {
    mockDb({ scheduled_services: [VISIT_ROW], customers: [CUSTOMER_ROW] });
    const r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Arriving in 10 minutes.', target: 'onsite' },
    });
    expect(r.statusCode).toBe(200);
    expect(reserveHumanReply).not.toHaveBeenCalled();
    expect(stampFirstResponseByContact).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: ONSITE_PHONE,
      audience: 'lead',
      customerId: undefined,
      standaloneContact: true,
      entryPoint: 'tech_line_text',
      logInHandoff: true,
      withSmsHandoff: expect.any(Function),
      metadata: expect.objectContaining({
        tech_line: true, onsite_contact: true, standalone_contact: true,
        contact_target: 'onsite', scheduled_service_id: VISIT, fromNumber: LINE.number,
      }),
    }));
    const [, claimBindings] = db.raw.mock.calls.find((c) => CLAIM_SQL.test(String(c[0])));
    expect(claimBindings[0]).toMatch(new RegExp(`^tech-line-text:onsite:${VISIT}:[0-9a-f]{64}$`));
    expect(JSON.stringify(r.body)).not.toContain('8391');
  });

  test('replyToNoticeId strictly derives target="onsite" from the notice card and ignores client target="customer"', async () => {
    mockDb({
      scheduled_services: [VISIT_ROW],
      customers: [CUSTOMER_ROW],
      tech_notifications: [{
        payload: JSON.stringify({ reply_visit_id: VISIT, reply_target: 'onsite', from: ONSITE_PHONE }),
      }],
    });
    const r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Got it, thanks!', replyToNoticeId: NOTICE, target: 'customer' },
    });
    expect(r.statusCode).toBe(200);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: ONSITE_PHONE,
      customerId: undefined,
      standaloneContact: true,
    }));
    expect(reserveHumanReply).not.toHaveBeenCalled();
  });

  test('replyToNoticeId on a customer notice card ignores client target="onsite" and texts the customer', async () => {
    mockDb({
      scheduled_services: [VISIT_ROW],
      customers: [CUSTOMER_ROW],
      tech_notifications: [{
        payload: JSON.stringify({ reply_visit_id: VISIT, from: CUSTOMER_PHONE }),
      }],
    });
    const r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'See you soon.', replyToNoticeId: NOTICE, target: 'onsite' },
    });
    expect(r.statusCode).toBe(200);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: CUSTOMER_PHONE,
      customerId: 'c1',
    }));
    expect(reserveHumanReply).toHaveBeenCalled();
  });

  test('blocks opted-out on-site contact (409 ONSITE_SMS_OPTED_OUT) and portal links (409 ONSITE_LINK_BLOCKED)', async () => {
    mockDb({ scheduled_services: [VISIT_ROW], customers: [CUSTOMER_ROW] });
    isOnSiteSmsBlocked.mockResolvedValueOnce(true);
    let r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Hi', target: 'onsite' },
    });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('ONSITE_SMS_OPTED_OUT');
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    checkOnSiteSmsBodyPolicy.mockResolvedValueOnce({ status: 409, error: 'Customer or portal links cannot be sent to a visit on-site contact.' });
    r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Check https://portal.wavespestcontrol.com/visit/abc', target: 'onsite' },
    });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('ONSITE_LINK_BLOCKED');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('refuses Waves internal phone or missing on-site contact cleanly without leaking phone digits', async () => {
    mockDb({ scheduled_services: [VISIT_ROW] });
    resolveVisitContact.mockResolvedValueOnce({
      error: 'On-site contact phone is a Waves number — fix it before contacting them', status: 409, code: 'INTERNAL_PHONE',
    });
    const r = await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Hello', target: 'onsite' },
    });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('INTERNAL_PHONE');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('POST /api/tech/line/set-text & GET /replies — on-site contact', () => {
  test('set-text uses separate onsite claim key and greets on-site first name', async () => {
    mockDb({ scheduled_services: [VISIT_ROW] });
    const r = await invoke(techLineRouter, 'post', '/set-text', {
      body: { scheduledServiceId: VISIT, kind: 'gate_locked', target: 'onsite' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.body.body).toMatch(/^Hi Sarah, your back gate is locked\./);
    const [, claimBindings] = db.raw.mock.calls.find((c) => CLAIM_SQL.test(String(c[0])));
    expect(claimBindings[0]).toBe(`tech-set-text:${VISIT}:onsite:gate_locked`);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: ONSITE_PHONE,
      customerId: undefined,
      standaloneContact: true,
      metadata: expect.objectContaining({ set_text_kind: 'gate_locked', contact_target: 'onsite' }),
    }));
  });

  test('GET /replies?target=onsite returns reply with zero raw phone digits and flags multi-visit ambiguity', async () => {
    const sentAt = new Date('2026-12-15T15:00:00Z');
    mockDb({
      scheduled_services: [VISIT_ROW],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT, phone_key: '9415558391' }],
      messaging_audit_log: [{
        sent_at: sentAt, provider_message_id: mockAcceptedSid, blocked_code: null,
        metadata: { set_text_kind: 'gate_locked', scheduled_service_id: VISIT, fromNumber: LINE.number, contact_target: 'onsite' },
      }],
      sms_log: [{ message_body: 'Gate is unlocked now', created_at: new Date('2026-12-15T15:03:00Z'), metadata: {} }],
    });
    const r = await invoke(techLineRouter, 'get', '/replies', {
      query: { scheduledServiceIds: VISIT, target: 'onsite' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({
      setText: { kind: 'gate_locked', label: 'Back gate locked' },
      reply: { body: 'Gate is unlocked now', mediaCount: 0 },
      ambiguous: false,
    });
    expect(JSON.stringify(r.body)).not.toContain('8391');

    // Second visit texted same on-site phone within 12h -> ambiguous: true
    mockDb({
      scheduled_services: [VISIT_ROW],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT, phone_key: '9415558391' }],
      messaging_audit_log: [
        { sent_at: sentAt, provider_message_id: mockAcceptedSid, blocked_code: null, metadata: { set_text_kind: 'dog_outside', scheduled_service_id: OTHER_VISIT, fromNumber: LINE.number, contact_target: 'onsite' } },
        { sent_at: sentAt, provider_message_id: mockAcceptedSid, blocked_code: null, metadata: { set_text_kind: 'gate_locked', scheduled_service_id: VISIT, fromNumber: LINE.number, contact_target: 'onsite' } },
      ],
    });
    const amb = await invoke(techLineRouter, 'get', '/replies', {
      query: { scheduledServiceIds: VISIT, target: 'onsite' },
    });
    expect(amb.statusCode).toBe(200);
    expect(amb.body).toMatchObject({ ambiguous: true, reply: null });
  });
});

describe('POST /api/tech/line/call — standalone on-site bridge', () => {
  test('bridges with customer=null, onSiteVisitId, onsiteContact, and customer_link_override; leaks zero phone digits', async () => {
    mockDb({ scheduled_services: [VISIT_ROW] });
    const r = await invoke(techLineRouter, 'post', '/call', {
      body: { scheduledServiceId: VISIT, target: 'onsite' },
    });
    expect(r.statusCode).toBe(200);
    expect(activeBridgeCall).toHaveBeenCalledWith({ source: 'tech-click', toPhone: ONSITE_PHONE, fromPhone: LINE.number });
    expect(placeBridgeCall).toHaveBeenCalledWith({
      to: ONSITE_PHONE,
      bridgePhone: CTX.cell,
      from: LINE.number,
      customer: null,
      source: 'tech-click',
      adminUserId: 'tech-1',
      leadName: 'Sarah Agent',
      metadata: {
        scheduledServiceId: VISIT,
        onSiteVisitId: VISIT,
        onsiteContact: true,
        initiatingTechnicianId: 'tech-1',
        initiatingTechRole: 'technician',
        customer_link_override: { customer_id: null, reason: 'visit_onsite_contact' },
      },
    });
    expect(JSON.stringify(r.body)).not.toContain('8391');
  });
});

describe('Inbound tech-line on-site routing & /api/tech/notifications phone-leak canary', () => {
  const HOLDER = { id: 'tech-1', name: 'Tech One', phone: '+19415550101', employment_status: 'active', field_dispatchable: true };

  test('routes inbound tech-line text from an on-site contact to tech card + push with zero raw phone digits in display/push fields', async () => {
    const inserted = [];
    mockDb({
      _inserted: inserted,
      technicians: [HOLDER],
      visit_onsite_contacts: [{ visit_id: VISIT, scheduled_date: TODAY, name: 'Sarah Agent', role: 'listing_agent' }],
      scheduled_services: [],
    });
    const ok = await techLine.notifyTechLineText({
      lineNumber: LINE.number, from: ONSITE_PHONE, body: 'Key is under the mat', customer: null, mediaCount: 0, messageSid: 'SM-1',
    });
    expect(ok).toBe(true);
    expect(inserted).toHaveLength(1);
    const stored = inserted[0].row;
    const payload = JSON.parse(stored.payload);
    expect(stored.message).toBe('Text from Sarah Agent · Listing agent: Key is under the mat');
    expect(stored.message).not.toContain('8391');
    expect(payload).toMatchObject({
      headline: 'On-site contact text',
      customer_id: null,
      customer_name: 'Sarah Agent · Listing agent',
      reply_visit_id: VISIT,
      reply_target: 'onsite',
      onsite_role_label: 'Listing agent',
      from: ONSITE_PHONE,
    });
    const pushArg = PushService.sendToAdminUser.mock.calls[0][1];
    expect(pushArg.title).toBe('Text from Sarah Agent · Listing agent');
    expect(pushArg.tag).toBe('waves-sms_reply-SM-1');
    expect(withoutIds(pushArg)).not.toContain('8391');
  });

  test('breaks tie between on-route customer and on-route on-site contact using most recent 12h outbound send', async () => {
    const inserted = [];
    mockDb({
      _inserted: inserted,
      technicians: [HOLDER],
      visit_onsite_contacts: [{ visit_id: VISIT, scheduled_date: TODAY, name: 'Sarah Agent', role: 'property_manager' }],
      scheduled_services: [{ id: OTHER_VISIT }],
      messaging_audit_log: [{
        provider_message_id: mockAcceptedSid, blocked_code: null,
        metadata: { fromNumber: LINE.number, scheduled_service_id: VISIT, contact_target: 'onsite' },
      }],
    });
    await techLine.notifyTechLineText({
      lineNumber: LINE.number, from: ONSITE_PHONE, body: 'Door is open',
      customer: { id: 'c-shared', first_name: 'Sarah', last_name: 'OwnHome', phone: ONSITE_PHONE },
    });
    const payload = JSON.parse(inserted[0].row.payload);
    expect(payload.reply_target).toBe('onsite');
    expect(payload.reply_visit_id).toBe(VISIT);
    expect(payload.customer_name).toBe('Sarah Agent · Property manager');
    expect(sha256(ONSITE_PHONE)).toHaveLength(64);
  });

  test('GET /api/tech/notifications strips payload.from for technicians while keeping it for admins', async () => {
    const dbRow = {
      id: NOTICE, technician_id: 'tech-1', type: 'tech_line_sms',
      message: 'Text from Sarah Agent · Listing agent: Gate open',
      payload: JSON.stringify({
        headline: 'On-site contact text', line: LINE.number, from: ONSITE_PHONE,
        customer_id: null, customer_name: 'Sarah Agent · Listing agent',
        body: 'Gate open', media_count: 0, reply_visit_id: VISIT, reply_target: 'onsite',
      }),
    };
    mockDb({ tech_notifications: [dbRow] });
    // Overwrite limit() to return rows directly (routes/tech-notifications awaits .limit(20))
    db.mockImplementation(() => {
      const chain = {};
      for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNot', 'whereRaw', 'leftJoin', 'orderByRaw', 'orderBy']) chain[m] = jest.fn(() => chain);
      chain.limit = jest.fn(async () => [dbRow]);
      chain.select = jest.fn(async () => [{ id: VISIT, status: 'confirmed', customer_id: 'c-1', first_name: 'Avery', phone: '+15555550100' }]);
      return chain;
    });

    const techRes = await invoke(techNotificationsRouter, 'get', '/', { techRole: 'technician' });
    expect(techRes.statusCode).toBe(200);
    expect(techRes.body.notifications[0].payload.from).toBeUndefined();
    expect(techRes.body.notifications[0].visits).toEqual([expect.objectContaining({ id: VISIT, customerPhone: '+15555550100' })]);
    expect(JSON.stringify(techRes.body)).not.toContain('8391');

    const adminRes = await invoke(techNotificationsRouter, 'get', '/', { techRole: 'admin' });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body.notifications[0].payload.from).toBe(ONSITE_PHONE);
  });

  test('a card that joined several texts hides only the one that is part of a card number, and never sends the parts', async () => {
    const dbRow = { id: NOTICE, technician_id: 'tech-1', type: 'tech_line_sms', message: 'Text from Sample: 4242', created_at: new Date().toISOString(),
      payload: { headline: 'Text on your line', from: ONSITE_PHONE, customer_name: 'Sample', body: 'Gate is open\n4242',
        texts: [{ body: 'Gate is open', at: new Date().toISOString() }, { body: '4242', at: new Date().toISOString() }] } };
    db.mockImplementation((table) => {
      // The text log cannot be read: every text with a number in it counts as a part.
      if (table === 'sms_log') throw new Error('db down');
      const chain = {};
      for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNot', 'whereRaw', 'leftJoin', 'orderByRaw', 'orderBy']) chain[m] = jest.fn(() => chain);
      chain.limit = jest.fn(async () => [dbRow]);
      chain.select = jest.fn(async () => []);
      return chain;
    });
    const res = await invoke(techNotificationsRouter, 'get', '/', { techRole: 'technician' });
    const { payload } = res.body.notifications[0];
    expect(payload.body).toBe('Gate is open\nA message with card or account details. The office has it.');
    expect(JSON.stringify(res.body)).not.toContain('4242');
  });

  test('send-customer-message invokes locked SMS handoff for standalone tech_line_text on-site sends and blocks dispatch on drift', async () => {
    const actualSender = jest.requireActual('../services/messaging/send-customer-message');
    const TwilioService = require('../services/twilio');
    const slh = require('../services/street-level-hold');
    const slhSpy = jest.spyOn(slh, 'isStreetLevelHoldVisit').mockResolvedValue(false);
    const smsSpy = jest.spyOn(TwilioService, 'sendSMS').mockImplementation(async (_to, _body, opts) => {
      const verdict = await opts.withSmsHandoff(async () => ({ success: true, sid: mockAcceptedSid }));
      if (verdict && verdict.ok === false) return { success: false, preSendBlocked: true, code: verdict.code, error: verdict.reason };
      return verdict;
    });
    const handoffRan = jest.fn(async () => ({ ok: false, code: 'ONSITE_SMS_OPTED_OUT', reason: 'Opted out of texts — call only', retryable: false }));
    mockDb({
      scheduled_services: [VISIT_ROW],
      messaging_suppression: [],
      messaging_audit_log: [],
      phone_line_types: [],
      customers: [],
      notification_prefs: [],
    });
    let out;
    try {
      out = await actualSender.sendCustomerMessage({
        to: ONSITE_PHONE,
        body: 'Hi Sarah, heading over for the inspection.',
        channel: 'sms',
        audience: 'lead',
        purpose: 'conversational',
        customerId: undefined,
        standaloneContact: true,
        identityTrustLevel: 'phone_provided_unverified',
        entryPoint: 'tech_line_text',
        logInHandoff: true,
        withSmsHandoff: handoffRan,
        metadata: {
          original_message_type: 'manual',
          tech_line: true,
          onsite_contact: true,
          standalone_contact: true,
          contact_target: 'onsite',
          scheduled_service_id: VISIT,
          fromNumber: LINE.number,
        },
      });
    } finally {
      slhSpy.mockRestore();
      smsSpy.mockRestore();
    }
    expect(out).toMatchObject({ sent: false, code: 'ONSITE_SMS_OPTED_OUT' });
    expect(handoffRan).toHaveBeenCalledTimes(1);

    // Exercise the actual buildTechOnSiteHandoff captured via POST /sms:
    // reassignment, changed phone, and opt-out under lock must all block dispatch.
    mockDb({ scheduled_services: [VISIT_ROW] });
    await invoke(techLineRouter, 'post', '/sms', {
      body: { scheduledServiceId: VISIT, body: 'Arriving soon', target: 'onsite' },
    });
    const capturedHandoff = sendCustomerMessage.mock.calls[0][0].withSmsHandoff;
    const dispatch = jest.fn(async () => ({ sent: true }));

    // 1) Visit reassigned to another technician under lock
    resolveVisitContact.mockResolvedValueOnce({ ...ONSITE_RESOLVED, visit: { ...VISIT_ROW, technician_id: 'other-tech' } });
    expect(await capturedHandoff(dispatch)).toMatchObject({ ok: false, code: 'NOT_ASSIGNED' });
    // 2) On-site phone changed under lock
    resolveVisitContact.mockResolvedValueOnce({ ...ONSITE_RESOLVED, phone: '+19415559999' });
    expect(await capturedHandoff(dispatch)).toMatchObject({ ok: false, code: 'ONSITE_TARGET_CHANGED' });
    // 3) Contact opted out under lock
    resolveVisitContact.mockResolvedValueOnce(ONSITE_RESOLVED);
    isOnSiteSmsBlocked.mockResolvedValueOnce(true);
    expect(await capturedHandoff(dispatch)).toMatchObject({ ok: false, code: 'ONSITE_SMS_OPTED_OUT' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  test('GET /api/tech/line/replies?target=onsite marks reply ambiguous when inbound row belongs to a customer or another visit', async () => {
    const prevGate = process.env.GATE_TECH_SET_TEXTS;
    process.env.GATE_TECH_SET_TEXTS = 'true';
    try {
      const sentAt = new Date(Date.now() - 60_000).toISOString();
      mockDb({
        scheduled_services: [VISIT_ROW],
        visit_onsite_contacts: [{ scheduled_service_id: VISIT, phone_key: '9415558391' }],
        messaging_audit_log: [{
          customer_id: null,
          sent_at: sentAt,
          provider_message_id: mockAcceptedSid,
          blocked_code: null,
          metadata: { fromNumber: LINE.number, scheduled_service_id: VISIT, set_text_kind: 'gate', contact_target: 'onsite' },
        }],
        sms_log: [{
          customer_id: 'c-other',
          message_body: 'Wrong thread customer reply',
          created_at: new Date().toISOString(),
          metadata: {},
        }],
      });
      const res = await invoke(techLineRouter, 'get', '/replies', { query: { scheduledServiceIds: VISIT, target: 'onsite' } });
      expect(res.statusCode).toBe(200);
      expect(res.body.ambiguous).toBe(true);
      expect(res.body.reply).toBeNull();
    } finally {
      if (prevGate === undefined) delete process.env.GATE_TECH_SET_TEXTS;
      else process.env.GATE_TECH_SET_TEXTS = prevGate;
    }
  });

  test('notifyTechLineText hides raw sender digits when standaloneReply is out of scope or on-site lookup throws', async () => {
    const inserted = [];
    mockDb({
      _inserted: inserted,
      technicians: [HOLDER],
      visit_onsite_contacts: [],
      scheduled_services: [],
    });
    await techLine.notifyTechLineText({
      lineNumber: LINE.number,
      from: ONSITE_PHONE,
      body: 'Leaving the key in the lockbox',
      customer: null,
      mediaCount: 0,
      standaloneReply: { visitId: OTHER_VISIT },
      messageSid: 'SM-1',
    });
    expect(inserted).toHaveLength(1);
    const stored = inserted[0].row;
    const payload = JSON.parse(stored.payload);
    expect(stored.message).not.toContain('8391');
    expect(payload.customer_name).toBe('On-site contact');
    expect(payload.headline).toBe('On-site contact text');
    const pushArg = PushService.sendToAdminUser.mock.calls[0][1];
    expect(pushArg.title).toBe('Text from On-site contact');
    expect(pushArg.tag).toBe('waves-sms_reply-SM-1');
    expect(withoutIds(pushArg)).not.toContain('8391');

    // Also test lookup error fallback (never leaks phone digits into message/title/tag)
    inserted.length = 0;
    PushService.sendToAdminUser.mockClear();
    db.mockImplementation((table) => {
      const name = String(table).split(/\s+/)[0];
      if (name === 'visit_onsite_contacts') {
        const fail = {};
        for (const m of ['join', 'where', 'whereNull', 'whereNotNull', 'orderBy', 'orderByRaw']) fail[m] = jest.fn(() => fail);
        fail.select = jest.fn(async () => { throw new Error('db down'); });
        return fail;
      }
      if (name === 'tech_notifications') {
        return { insert: jest.fn(async (row) => { inserted.push({ row }); return [1]; }) };
      }
      const chain = {};
      for (const m of ['where', 'whereNull', 'whereNotNull', 'whereIn', 'orderBy', 'orderByRaw', 'limit']) chain[m] = jest.fn(() => chain);
      chain.first = jest.fn(async () => (name === 'technicians' ? HOLDER : undefined));
      chain.select = jest.fn(async () => []);
      return chain;
    });
    await techLine.notifyTechLineText({
      lineNumber: LINE.number,
      from: ONSITE_PHONE,
      body: 'Gate code 1234',
      customer: null,
      mediaCount: 0,
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].row.message).not.toContain('8391');
    expect(JSON.parse(inserted[0].row.payload).customer_name).toBe('Unknown sender');
    expect(withoutIds(PushService.sendToAdminUser.mock.calls[0][1])).not.toContain('8391');
  });

  test('notifyTechLineText requires exact standaloneReply.scheduledServiceId match and ignores international suffix collisions', async () => {
    const inserted = [];
    mockDb({
      _inserted: inserted,
      technicians: [HOLDER],
      visit_onsite_contacts: [{ visit_id: VISIT, scheduled_date: TODAY, name: 'Sarah Agent', role: 'listing_agent', phone_e164: ONSITE_PHONE }],
      scheduled_services: [],
    });
    // standaloneReply points to OTHER_VISIT (out of scope), even though VISIT shares the same phone -> opaque card, not VISIT!
    await techLine.notifyTechLineText({
      lineNumber: LINE.number, from: ONSITE_PHONE, body: 'Wrong visit', customer: null, mediaCount: 0,
      standaloneReply: { scheduledServiceId: OTHER_VISIT },
    });
    const payload = JSON.parse(inserted[0].row.payload);
    expect(payload.reply_visit_id).toBeNull();
    expect(payload.customer_name).toBe('On-site contact');
    expect(inserted[0].row.message).not.toContain('Sarah');

    // International caller sharing last 10 digits does NOT match NANP on-site contact
    inserted.length = 0;
    await techLine.notifyTechLineText({
      lineNumber: LINE.number, from: '+449415558391', body: 'Hello from UK', customer: null, mediaCount: 0,
    });
    expect(JSON.parse(inserted[0].row.payload).reply_target).toBeUndefined();
    expect(inserted[0].row.message).not.toContain('Sarah');
  });

  test('customer setTextReply rejects standalone on-site inbound replies to prevent cross-visit leaks', async () => {
    const { setTextReply } = require('../services/tech-set-texts');
    const sentAt = new Date(Date.now() - 60_000);
    mockDb({
      messaging_audit_log: [{
        sent_at: sentAt, provider_message_id: mockAcceptedSid, blocked_code: null,
        metadata: { set_text_kind: 'gate_locked', scheduled_service_id: VISIT, fromNumber: LINE.number },
      }],
      sms_log: [{
        customer_id: null, message_body: 'Standalone gate code 9999', created_at: new Date(),
        metadata: { standalone_contact: true, onsite_contact: true, scheduled_service_id: OTHER_VISIT },
      }],
    });
    const out = await setTextReply(db, {
      customerId: 'c1', customerPhone: ONSITE_PHONE, lineNumber: LINE.number, visitIds: [VISIT],
    });
    expect(out.ambiguous).toBe(true);
    expect(out.reply).toBeNull();
  });
});
