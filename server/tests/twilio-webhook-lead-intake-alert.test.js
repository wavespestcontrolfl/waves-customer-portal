// Guards that inbound customer texts consumed by lead_intake still ring the
// admin inbound-SMS bell/push post-ack (regression from 2026-12-04: 17 real
// lead replies in 30 days were swallowed by the early return before
// ringSmsReplyBell).
const mockState = {};
function resetState() {
  Object.assign(mockState, {
    sms: [],
    smsRetypes: [],
    priorInbound: false,
    lastOutbound: null,
    sequence: 0,
    customer: null,
  });
}
resetState();

function mockDb(table) {
  const q = { rows: [], filters: {} };
  for (const method of ['whereNot', 'whereIn', 'whereRaw', 'orWhereRaw', 'orWhere', 'whereNull', 'orderBy', 'limit', 'select', 'leftJoin']) {
    q[method] = () => q;
  }
  q.where = (cond) => {
    if (cond && typeof cond === 'object') Object.assign(q.filters, cond);
    return q;
  };
  q.insert = (row) => {
    const stored = { id: `synthetic-${++mockState.sequence}`, created_at: new Date(Date.now() + mockState.sequence), ...row };
    if (table === 'sms_log') mockState.sms.push(stored);
    q.rows = [stored];
    return q;
  };
  q.update = async (patch) => {
    if (table === 'sms_log' && patch.message_type) mockState.smsRetypes.push(patch);
    return 1;
  };
  q.count = async () => [{ n: 0 }];
  q.first = async () => {
    if (table === 'messages') return { is_read: false };
    if (table === 'sms_log' && q.filters.direction === 'outbound') return mockState.lastOutbound;
    if (table === 'sms_log' && mockState.priorInbound) return { id: 'synthetic-prior' };
    return null;
  };
  q.returning = async () => q.rows;
  q.then = (resolve, reject) => Promise.resolve(table === 'customers' && mockState.customer ? [mockState.customer] : q.rows).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(q.rows).catch(reject);
  return q;
}
mockDb.raw = async (sql) => ({ sql, rows: [] });
mockDb.fn = { now: () => 'NOW' };
mockDb.transaction = async (fn) => fn(mockDb);

jest.mock('../models/db', () => mockDb);
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/validators/suppression', () => ({
  recordSuppression: jest.fn(),
  clearSuppression: jest.fn(),
  loadSuppressionState: async (_input, state) => Object.assign(state, { suppressionLoaded: true }),
  checkSuppression: async () => ({ ok: true }),
}));
jest.mock('../services/messaging/inbound-dedupe', () => ({
  tryClaimInboundWebhook: async () => ({ processable: true, owned: true }),
  releaseInboundWebhook: jest.fn(),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(async () => ({ message: { id: 'synthetic-message' } })),
  updateByTwilioSid: jest.fn(),
}));
jest.mock('../services/sms-media', () => ({
  uploadTwilioMedia: jest.fn(async () => []),
  isSignableStoredMediaKey: (key) => String(key || '').startsWith('sms-media/inbound/'),
}));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(async () => {}), isFailureStatus: () => false }));
jest.mock('../middleware/spam-block', () => ({ checkInboundBlock: async () => ({ blocked: false }) }));
jest.mock('../services/contact-correction', () => ({ detectContactCorrectionIntent: () => false }));
jest.mock('../services/contact-correction-queue', () => ({}));
jest.mock('../services/estimate-clarify-asks', () => ({
  handleClarifyReply: async () => ({ handled: false }),
  hasAwaitingClarifyAsk: async () => false,
}));
jest.mock('../services/estimator-engine/sms-thread', () => ({ smsThreadDraftsEnabled: () => false }));
jest.mock('../services/estimate-conversion-agent', () => ({ processInboundSms: async () => ({}) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } })) }));
jest.mock('../services/sms-reply-alert-delivery', () => ({
  ringSmsReplyBell: jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } })),
  ringUnknownOfficeText: jest.fn(async () => false),
}));
jest.mock('../services/reschedule-sms', () => ({ handleRescheduleReply: async () => ({ handled: false }) }));
jest.mock('../services/customer-intelligence/event-rescore', () => ({ rescoreOnInboundMessage: async () => ({}) }));
jest.mock('../services/recruiting-inbound', () => ({ matchApplicantReply: async () => null }));
jest.mock('../services/lead-call-text-followup', () => ({
  hasOpenTimeAsk: async () => false,
  handleLeadReply: jest.fn(async () => ({})),
}));
jest.mock('../services/mail/home-text-to-book', () => ({ handleHomeTextToBook: async () => ({ handled: false }) }));

const mockNotifyTechLineText = jest.fn(async () => true);
jest.mock('../services/tech-line', () => ({ notifyTechLineText: (...args) => mockNotifyTechLineText(...args) }));

const mockIntake = jest.fn();
const mockRecord = jest.fn();
jest.mock('../services/lead-intake', () => ({
  handleIntakeReply: (...args) => mockIntake(...args),
  recordCallTextReply: (...args) => mockRecord(...args),
}));

const mockRingCallReply = jest.fn(async () => ({ rang: true }));
jest.mock('../services/lead-call-reply-ring', () => ({ ringForCallReply: (...args) => mockRingCallReply(...args) }));

const mockOwnerAlert = jest.fn(async () => ({}));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: (...args) => mockOwnerAlert(...args) }));

const { EventEmitter } = require('node:events');
const numbers = require('../config/twilio-numbers');
const { ringSmsReplyBell } = require('../services/sms-reply-alert-delivery');
const handler = require('../routes/twilio-webhook').stack.find((l) => l.route?.path === '/sms').route.stack[0].handle;

const sender = '+19415550199';
const bradentonGbp = numbers.gbpTracking.bradenton.number;
const parrishOffice = numbers.locations.parrish.number;
const techLine = numbers.fieldTech[0].number;
const CUSTOMER = {
  id: 'fbb9794b-30ef-42ce-af7b-da9291a9915e',
  first_name: 'Jordan',
  last_name: 'Sample',
  phone: sender,
  lead_intake_status: 'awaiting_service',
};

async function receive(body, to = bradentonGbp) {
  const res = new EventEmitter();
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.send = (value) => { res.body = value; return res; };
  await handler({ body: { From: sender, To: to, Body: body, MessageSid: `SM-intake-${Date.now()}-${Math.random()}`, NumMedia: '0' } }, res);
  await new Promise((r) => setTimeout(r, 25));
  return res;
}

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  resetState();
  process.env = { ...savedEnv, GATE_WEBHOOKS: 'true' };
  delete process.env.ADAM_PHONE;
  mockState.customer = { ...CUSTOMER };
  mockIntake.mockResolvedValue({ handled: true, next: 'estimate_drafted' });
  mockRecord.mockResolvedValue(undefined);
});
afterAll(() => { process.env = savedEnv; });

test('lead_intake consumed reply on GBP tracking line still rings sms_reply bell and acks Twilio before slow push finishes', async () => {
  let finishBell;
  ringSmsReplyBell.mockImplementationOnce(() => new Promise((resolve) => { finishBell = () => resolve({ bellWritten: true, push: { sent: 1 } }); }));

  const res = new EventEmitter();
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.send = (value) => { res.body = value; return res; };
  const body = 'Found red fire ants coming out of the baseboards near the front door';
  const sid = `SM-gbp-${Date.now()}`;

  await handler({ body: { From: sender, To: bradentonGbp, Body: body, MessageSid: sid, NumMedia: '0' } }, res);

  // Twilio must be acked before the bell finishes.
  expect(res.body).toBe('<Response></Response>');
  expect(mockState.smsRetypes).toContainEqual({ message_type: 'lead_intake' });
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  expect(ringSmsReplyBell).toHaveBeenCalledWith(expect.objectContaining({
    customer: expect.objectContaining({ id: CUSTOMER.id }),
    From: sender,
    MessageSid: sid,
    message: body,
  }));

  finishBell();
  await new Promise((r) => setTimeout(r, 15));
  expect(mockOwnerAlert).not.toHaveBeenCalled();
  res.emit('finish');
  expect(mockRingCallReply).not.toHaveBeenCalled();
});

test('lead_intake consumed reply falls back to quiet Activity alert when sms_reply bell fails to land', async () => {
  ringSmsReplyBell.mockResolvedValueOnce({ bellWritten: false, push: { sent: 0 } });

  const res = await receive('Need fire ant treatment around the mulch', parrishOffice);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  expect(mockOwnerAlert).toHaveBeenCalledTimes(1);
  expect(mockOwnerAlert.mock.calls[0][0]).toBe('inbound-text');
});

test('lead_intake consumed reply does not fall back when thread was already read before the bell', async () => {
  ringSmsReplyBell.mockRejectedValueOnce(Object.assign(new Error('thread already read'), { alreadyRead: true }));

  const res = await receive('Need fire ant treatment around the mulch', parrishOffice);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  expect(mockOwnerAlert).not.toHaveBeenCalled();
});

test('lead_intake consumed reply swallows unexpected bell errors without breaking TwiML ack', async () => {
  ringSmsReplyBell.mockRejectedValueOnce(new Error('db down'));

  const res = await receive('Need fire ant treatment around the mulch', parrishOffice);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  // Failed bell falls through to the quiet Activity alert fallback.
  expect(mockOwnerAlert).toHaveBeenCalledTimes(1);
});

test('courtesyOnly reply stays silent even if lead_intake marks it consumed', async () => {
  mockState.lastOutbound = { message_body: 'Waves is on the way!', message_type: 'en_route', status: 'delivered' };
  const res = await receive('Thanks!', parrishOffice);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).not.toHaveBeenCalled();
  expect(mockOwnerAlert).not.toHaveBeenCalled();
});

test('lead_intake consumed reply still rings even when an automated outbound row already exists on the thread', async () => {
  mockState.lastOutbound = {
    message_body: 'Hello Jordan, Waves here. We got your quote request. Reply CALL or TEXT.',
    message_type: 'auto_reply',
    status: 'delivered',
  };
  const res = await receive('Fire ants coming out of the baseboards', bradentonGbp);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
});

test('lead_intake consumed reply on a tech line rings both the office bell and tech-line card', async () => {
  process.env.GATE_TECH_LINES = 'true';
  const res = await receive('Fire ants by the front door', techLine);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  expect(mockNotifyTechLineText).toHaveBeenCalledTimes(1);
  expect(mockNotifyTechLineText).toHaveBeenCalledWith(expect.objectContaining({
    lineNumber: techLine,
    from: sender,
    body: 'Fire ants by the front door',
  }));
});

test('scope-vetoed lead_intake reply (terminal: true) continues once through normal post-ack path without double ringing', async () => {
  mockIntake.mockResolvedValueOnce({ handled: true, terminal: true, next: 'awaiting_service' });

  const res = await receive('Can you power wash my driveway?', parrishOffice);

  expect(res.body).toBe('<Response></Response>');
  expect(mockState.smsRetypes).toHaveLength(0);
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
});

test('known-customer consumed intake reply on a domain tracking line falls back to Activity alert when sms_reply bell fails', async () => {
  const domainLine = numbers.domainTracking[0].number;
  ringSmsReplyBell.mockResolvedValueOnce({ bellWritten: false, push: { sent: 0 } });

  const res = await receive('Fire ants near our porch', domainLine);

  expect(res.body).toBe('<Response></Response>');
  expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
  expect(mockOwnerAlert).toHaveBeenCalledTimes(1);
  expect(mockOwnerAlert.mock.calls[0][0]).toBe('inbound-text');
});

test('consumed intake reply on the AI assistant line stays silent (no staff bell or Activity fallback)', async () => {
  const res = await receive('Fire ants near our porch', '+18559260203');

  expect(res.body).toBe('<Response></Response>');
  expect(mockState.smsRetypes).toContainEqual({ message_type: 'lead_intake' });
  expect(ringSmsReplyBell).not.toHaveBeenCalled();
  expect(mockOwnerAlert).not.toHaveBeenCalled();
});
