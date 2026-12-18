'use strict';

// Guards inbound SMS handling for referral partners:
// 1. A non-customer referral partner replying to Waves stays in the admin inbox
//    (message_type = 'partner_referral_reply') and NEVER triggers lead creation,
//    cold-text auto-reply, or the AI quote drafter.
// 2. STOP from a referral partner still runs compliance opt-out first.
// 3. A phone that belongs to a real customer keeps normal customer handling.

const mockState = { sms: [], sequence: 0, partners: [], customers: [], partnerLookupError: null, smsInsertError: null };

function mockDb(table) {
  const filters = [];
  const q = { rows: [] };
  q.where = (key, op, value) => {
    if (key && typeof key === 'object') filters.push((r) => Object.entries(key).every(([k, v]) => r[k] === v));
    else if (typeof key === 'string') filters.push((r) => value === undefined ? r[key] === op : r[key] === value);
    return q;
  };
  q.whereIn = (col, vals) => { filters.push((r) => vals.includes(r[col])); return q; };
  for (const method of ['whereNot', 'whereNull', 'whereRaw', 'orderBy', 'limit', 'select']) q[method] = () => q;
  const rowsFor = () => {
    if (table === 'referral_partners') return mockState.partners;
    if (table === 'customers') return mockState.customers;
    if (table === 'sms_log') return mockState.sms;
    return [];
  };
  q.insert = (row) => {
    if (table === 'sms_log' && mockState.smsInsertError) {
      return Promise.reject(mockState.smsInsertError);
    }
    const stored = { id: `syn-${++mockState.sequence}`, created_at: new Date(), ...row };
    if (table === 'leads' || table === 'customers') throw new Error(`Partner reply must not insert into ${table}`);
    if (table === 'sms_log') mockState.sms.push(stored);
    q.rows = [stored];
    return q;
  };
  q.update = async () => 1;
  q.first = async () => {
    if (table === 'referral_partners' && mockState.partnerLookupError) {
      throw mockState.partnerLookupError;
    }
    return rowsFor().find((r) => filters.every((f) => f(r))) || null;
  };
  q.returning = async () => q.rows;
  q.then = (resolve, reject) => Promise.resolve(q.rows).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(q.rows).catch(reject);
  return q;
}
mockDb.raw = (sql) => ({ sql });

jest.mock('../models/db', () => mockDb);
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/validators/suppression', () => ({ recordSuppression: jest.fn(async () => {}), clearSuppression: jest.fn() }));
jest.mock('../services/messaging/inbound-optout', () => ({
  applyInboundOptout: jest.fn(async () => ({ appliedAt: new Date().toISOString(), alreadyApplied: false })),
}));
jest.mock('../services/messaging/inbound-dedupe', () => ({ tryClaimInboundWebhook: async () => ({ processable: true, owned: true }), releaseInboundWebhook: jest.fn() }));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(async () => ({ message: { id: 'msg-1', message_type: 'inbound' } })),
  updateByTwilioSid: jest.fn(async () => ({ id: 'msg-1' })),
}));
jest.mock('../services/sms-media', () => ({ uploadTwilioMedia: jest.fn(async () => []) }));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(async () => {}), isFailureStatus: () => false }));
jest.mock('../middleware/spam-block', () => ({ checkInboundBlock: async () => ({ blocked: false }) }));
jest.mock('../services/contact-correction', () => ({ detectContactCorrectionIntent: () => false }));
jest.mock('../services/contact-correction-queue', () => ({}));
jest.mock('../services/recipient-optin', () => ({ markRecipientOptin: async () => true }));
jest.mock('../services/estimate-clarify-asks', () => ({ handleClarifyReply: async () => ({ handled: false }) }));
jest.mock('../services/estimator-engine/sms-thread', () => ({ smsThreadDraftsEnabled: () => true }));
jest.mock('../services/estimate-conversion-agent', () => ({ processInboundSms: jest.fn(async () => ({})) }));
jest.mock('../services/cold-text-auto-reply', () => ({ maybeSendColdTextAutoReply: jest.fn(async () => {}) }));
jest.mock('../services/sms-shadow-drafter', () => ({ draftShadowReply: jest.fn(async () => {}) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ bellWritten: true })) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: true })) }));

const { EventEmitter } = require('node:events');
const { updateByTwilioSid } = require('../services/conversations');
const { processInboundSms } = require('../services/estimate-conversion-agent');
const { maybeSendColdTextAutoReply } = require('../services/cold-text-auto-reply');
const { draftShadowReply } = require('../services/sms-shadow-drafter');
const { applyInboundOptout } = require('../services/messaging/inbound-optout');
const { releaseInboundWebhook } = require('../services/messaging/inbound-dedupe');
const handler = require('../routes/twilio-webhook').stack.find((l) => l.route?.path === '/sms').route.stack[0].handle;

const MAIN_LINE = '+19412975749';
const PARTNER_PHONE = '+19415550142';

async function sendInbound({ from = PARTNER_PHONE, to = MAIN_LINE, body = 'Thanks, I will watch for their call!', expectedStatus = undefined } = {}) {
  const sid = `SM-partner-${++mockState.sequence}`;
  const res = new EventEmitter();
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.send = (value) => { res.body = value; return res; };
  await handler({ body: { From: from, To: to, Body: body, MessageSid: sid } }, res);
  expect(res.body).toBe('<Response></Response>');
  if (expectedStatus !== undefined) expect(res.statusCode).toBe(expectedStatus);
  return { sid, statusCode: res.statusCode };
}

describe('twilio-webhook referral partner reply guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockState.sms = [];
    mockState.sequence = 0;
    mockState.customers = [];
    mockState.partnerLookupError = null;
    mockState.smsInsertError = null;
    mockState.partners = [{
      id: 9,
      business_name: 'Suncoast Mowing Test',
      contact_name: 'Alex',
      trade: 'Lawn Mowing',
      phone_e164: PARTNER_PHONE,
      active: true,
    }];
  });

  test('routes non-customer partner reply to inbox as partner_referral_reply without waking lead or AI drafter', async () => {
    await sendInbound({ body: 'Thanks! Where is the property located?' });
    expect(updateByTwilioSid).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ message_type: 'partner_referral_reply' }),
    );
    expect(mockState.sms).toHaveLength(1);
    expect(mockState.sms[0]).toMatchObject({
      direction: 'inbound',
      from_phone: PARTNER_PHONE,
      message_type: 'partner_referral_reply',
      customer_id: null,
    });
    expect(processInboundSms).not.toHaveBeenCalled();
    expect(maybeSendColdTextAutoReply).not.toHaveBeenCalled();
    expect(draftShadowReply).not.toHaveBeenCalled();
  });

  test('honors STOP from a referral partner before partner-reply short-circuit', async () => {
    await sendInbound({ body: 'STOP' });
    expect(applyInboundOptout).toHaveBeenCalledWith(
      expect.objectContaining({ phone: PARTNER_PHONE }),
    );
    expect(processInboundSms).not.toHaveBeenCalled();
  });

  test('fails closed with 503 and claim release when partner lookup errors on non-compliance text, while still honoring STOP', async () => {
    mockState.partnerLookupError = new Error('db connection reset');

    // Non-compliance message defers with 503 and never enters lead automation.
    const { sid } = await sendInbound({ body: 'Thanks!', expectedStatus: 503 });
    expect(releaseInboundWebhook).toHaveBeenCalledWith(sid);
    expect(processInboundSms).not.toHaveBeenCalled();
    expect(maybeSendColdTextAutoReply).not.toHaveBeenCalled();
    expect(draftShadowReply).not.toHaveBeenCalled();

    // STOP still runs compliance opt-out even when partner lookup fails.
    await sendInbound({ body: 'STOP' });
    expect(applyInboundOptout).toHaveBeenCalledWith(
      expect.objectContaining({ phone: PARTNER_PHONE }),
    );
  });

  test('propagates sms_log persistence failure as 503 with claim release and mirrors is_read for courtesy replies', async () => {
    mockState.smsInsertError = new Error('sms_log write timeout');
    const { sid } = await sendInbound({ body: 'Got their call, appreciate it!', expectedStatus: 503 });
    expect(releaseInboundWebhook).toHaveBeenCalledWith(sid);

    // Once DB recovers, a quiet reaction writes sms_log already read and retry with same MessageSid is idempotent.
    mockState.smsInsertError = null;
    const courtesySid = 'SM-courtesy-idemp-1';
    const res1 = new EventEmitter();
    res1.status = (c) => { res1.statusCode = c; return res1; };
    res1.type = () => res1;
    res1.send = (v) => { res1.body = v; return res1; };
    await handler({ body: { From: PARTNER_PHONE, To: MAIN_LINE, Body: 'Liked "Waves just shared your lawn mowing contact info."', MessageSid: courtesySid } }, res1);
    expect(mockState.sms).toHaveLength(1);
    expect(mockState.sms[0]).toMatchObject({ twilio_sid: courtesySid, is_read: true });

    await handler({ body: { From: PARTNER_PHONE, To: MAIN_LINE, Body: 'Liked "Waves just shared your lawn mowing contact info."', MessageSid: courtesySid } }, res1);
    expect(mockState.sms).toHaveLength(1);
  });
});
