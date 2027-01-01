// Owner 2026-11-04, "ring new": a text from a number with no customer record to a location or
// Google profile line rings the one-row-per-sender new_lead bell, and the quiet Activity row is skipped only when the
// ring landed. Real webhook control flow; synthetic persistence and inert delivery seams (as in
// twilio-webhook-tracking-no-shell.test.js).
const mockState = { sms: [], sequence: 0, read: false, pending: 0, customer: null };
function mockDb(table) {
  const filters = [];
  const q = { rows: [] };
  q.where = (key, op, value) => {
    if (key && typeof key === 'object') filters.push((r) => Object.entries(key).every(([k, v]) => r[k] === v));
    else if (typeof key === 'string') filters.push((r) => value === undefined ? r[key] === op : op === '<' ? r[key] < value : r[key] > value);
    return q;
  };
  q.whereNot = (key, value) => { filters.push((r) => r[key] !== value); return q; };
  q.whereIn = (key, values) => { filters.push((r) => values.includes(r[key])); return q; };
  q.whereRaw = (sql) => { if (sql.includes('sms_reply_alerted')) filters.push((r) => JSON.parse(r.metadata || '{}').sms_reply_alerted === true); return q; };
  for (const method of ['whereNull', 'orderBy', 'limit', 'select', 'andWhere']) q[method] = () => q;
  const matches = () => mockState.sms.filter((r) => filters.every((f) => f(r)));
  q.insert = (row) => {
    const stored = { id: `synthetic-${++mockState.sequence}`, created_at: new Date(Date.now() + mockState.sequence), ...row };
    if (table === 'customers' || table === 'customer_accounts') throw new Error('An unknown sender must not mint customer rows');
    if (table === 'sms_log') mockState.sms.push(stored);
    q.rows = [stored]; return q;
  };
  q.update = async (patch) => {
    if (table === 'sms_log') for (const row of matches()) {
      if (patch.metadata?.merge) row.metadata = JSON.stringify({ ...JSON.parse(row.metadata || '{}'), ...patch.metadata.merge });
    }
    return matches().length;
  };
  q.first = async () => table === 'messages' ? { is_read: mockState.read }
    : table === 'customers' ? mockState.customer
      : table === 'sms_log' ? matches()[0] || null : null;
  q.returning = async () => q.rows;
  q.then = (resolve, reject) => Promise.resolve(table === 'customers' && mockState.customer ? [mockState.customer] : q.rows).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(q.rows).catch(reject);
  return q;
}
mockDb.raw = (sql) => ({ sql });
jest.mock('../models/db', () => mockDb);
jest.mock('../config/feature-gates', () => ({
  isEnabled: (key) => key === 'webhooks', gateEnvValue: () => false,
}));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/validators/suppression', () => ({ recordSuppression: jest.fn(), clearSuppression: jest.fn() }));
jest.mock('../services/messaging/inbound-dedupe', () => ({ tryClaimInboundWebhook: async () => ({ processable: true, owned: true }), releaseInboundWebhook: jest.fn() }));
jest.mock('../services/conversations', () => ({ recordTouchpoint: jest.fn(async () => ({ message: { id: 'synthetic-message' } })), updateByTwilioSid: jest.fn() }));
jest.mock('../services/sms-media', () => ({ uploadTwilioMedia: jest.fn(async () => []) }));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(async () => {}), isFailureStatus: () => false }));
jest.mock('../middleware/spam-block', () => ({ checkInboundBlock: async () => ({ blocked: false }) }));
jest.mock('../services/contact-correction', () => ({ detectContactCorrectionIntent: () => false }));
jest.mock('../services/contact-correction-queue', () => ({}));
jest.mock('../services/recipient-optin', () => ({ markRecipientOptin: async () => true }));
jest.mock('../services/estimate-clarify-asks', () => ({ handleClarifyReply: async () => ({ handled: false }) }));
jest.mock('../services/estimator-engine/sms-thread', () => ({ smsThreadDraftsEnabled: () => false }));
jest.mock('../services/estimate-conversion-agent', () => ({ processInboundSms: async () => ({}) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ bellWritten: true, push: { sent: 1 } })) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: true })) }));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn(async () => ({})) }));
jest.mock('../services/admin-alert-names', () => ({ ...jest.requireActual('../services/admin-alert-names'), nameOnFileForPhone: jest.fn(async () => null) }));
jest.mock('../services/spoken-alerts', () => ({ noteText: jest.fn(async () => {}) }));
jest.mock('../services/customer-intelligence/event-rescore', () => ({ rescoreOnInboundMessage: jest.fn(async () => ({})) }));

const { EventEmitter } = require('node:events');
const { triggerNotification } = require('../services/notification-triggers');
const { recordOwnerAlert } = require('../services/owner-alerts');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { noteText } = require('../services/spoken-alerts');
const numbers = require('../config/twilio-numbers');
const handler = require('../routes/twilio-webhook').stack.find((l) => l.route?.path === '/sms').route.stack[0].handle;
const sender = '+12025550101';
const parrish = numbers.locations.parrish.number;
const sarasotaGbp = numbers.gbpTracking.sarasota.number;
const googleAdsPest = numbers.paidTracking.googleAdsPest.number;
const facebookAdsPest = numbers.paidTracking.facebookAdsPest.number;

async function receive(body, to, from = sender) {
  const sid = `SM-synthetic-${mockState.sequence + 1}`;
  const res = new EventEmitter();
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.send = (value) => { res.body = value; return res; };
  await handler({ body: { From: from, To: to, Body: body, MessageSid: sid } }, res);
  // The route acknowledges before its notification work: let the detached part finish.
  let stable = 0;
  const deadline = Date.now() + 3000;
  while (stable < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    stable = mockState.pending ? 0 : stable + 1;
  }
  expect(res.body).toBe('<Response></Response>');
  expect(require('../services/logger').error.mock.calls).toEqual([]);
  return sid;
}
const leadRings = () => triggerNotification.mock.calls.filter(([key]) => key === 'new_lead');
const smsReplyRings = () => triggerNotification.mock.calls.filter(([key]) => key === 'sms_reply');
const quietRows = () => recordOwnerAlert.mock.calls.filter(([kind]) => kind === 'inbound-text');

beforeEach(() => {
  jest.clearAllMocks();
  mockState.sms = []; mockState.sequence = 0; mockState.read = false; mockState.customer = null;
  sendCustomerMessage.mockResolvedValue({ sent: true });
  triggerNotification.mockResolvedValue({ bellWritten: true, push: { sent: 1 } });
});

test.each([
  ['a location line', parrish, 'the Parrish (Pest) line'],
  ['a Google profile line', sarasotaGbp, 'the Sarasota Google profile line'],
  ['a Google Ads tracking line', googleAdsPest, 'the Google Ads — Pest line'],
  ['a Facebook Ads tracking line', facebookAdsPest, 'the Facebook Ads — Pest line'],
])('an unknown sender on %s rings the one-row-per-sender bell and writes no quiet row', async (_name, to, source) => {
  const first = await receive('Do you treat for ants?', to);
  expect(mockState.sms[0].customer_id).toBeNull();
  expect(leadRings()).toHaveLength(1);
  expect(leadRings()[0][1]).toMatchObject({ twilioSid: first, source, message: 'Do you treat for ants?', textCount: 1 });
  expect(leadRings()[0][2]).toMatchObject({ dedupeKey: expect.stringMatching(/^sms-tracking-thread:[0-9a-f]{32}$/), refreshOnDedupe: true, bumpOnRefresh: true });
  expect(quietRows()).toHaveLength(0);
  expect(sendCustomerMessage).not.toHaveBeenCalled();
  // A second text from the same number keys the same row (refresh and push again), still no quiet row.
  await receive('Also spiders.', to);
  expect(leadRings()).toHaveLength(2);
  expect(leadRings()[1][2].dedupeKey).toBe(leadRings()[0][2].dedupeKey);
  expect(quietRows()).toHaveLength(0);
  expect(sendCustomerMessage).not.toHaveBeenCalled();
});

test('a ring that did not land, or threw, leaves the quiet row as the fallback', async () => {
  triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: { sent: 0 } });
  await receive('Do you treat for ants?', parrish);
  expect(leadRings()).toHaveLength(1);
  expect(quietRows()).toHaveLength(1);
  triggerNotification.mockRejectedValueOnce(new Error('bell down'));
  await receive('Hello?', parrish, '+12025550102');
  expect(quietRows()).toHaveLength(2);
});

test('a courtesy closer after our text neither rings nor writes a quiet row', async () => {
  mockState.sms.push({ direction: 'outbound', to_phone: sender, from_phone: parrish,
    status: 'sent', message_type: 'manual', message_body: 'We will take care of it.', created_at: new Date() });
  await receive('Thanks!', parrish);
  expect(leadRings()).toHaveLength(0);
  expect(quietRows()).toHaveLength(0);
});

test('a tech line is not rung (the tech-line text keeps its own path)', async () => {
  await receive('Running late?', numbers.fieldTech[0].number);
  expect(leadRings()).toHaveLength(0);
});

test.each([
  ['Google Ads tracking line', googleAdsPest],
  ['Facebook Ads tracking line', facebookAdsPest],
])('a known customer texting a %s rings sms_reply with no customer auto-reply', async (_name, to) => {
  mockState.customer = { id: 'cust-paid-1', first_name: 'Pat', last_name: 'Sample', phone: sender };
  await receive('Can we move Friday to Monday?', to);
  expect(smsReplyRings()).toHaveLength(1);
  expect(smsReplyRings()[0][1]).toMatchObject({
    threadId: 'cust-paid-1',
    fromName: 'Pat Sample',
    message: 'Can we move Friday to Monday?',
  });
  expect(quietRows()).toHaveLength(0);
  expect(sendCustomerMessage).not.toHaveBeenCalled();
});

test('a known customer sending a loud emoji reaction on a paid-ad line rings sms_reply with isReaction and readable preview', async () => {
  mockState.customer = { id: 'cust-paid-2', first_name: 'Casey', last_name: 'Sample', phone: sender };
  await receive('\u200b\u2753\u200b to \u201cDoes 9am work?\u201d', googleAdsPest);
  expect(smsReplyRings()).toHaveLength(1);
  expect(smsReplyRings()[0][1]).toMatchObject({
    threadId: 'cust-paid-2',
    isReaction: true,
    message: 'Questioned \u201cDoes 9am work?\u201d',
  });
  expect(quietRows()).toHaveLength(0);
  expect(sendCustomerMessage).not.toHaveBeenCalled();
});

test('a loud reaction on a technician line: that technician hears it once, from tech-line.js', async () => {
  mockState.customer = { id: 'cust-line-1', first_name: 'Casey', last_name: 'Sample', phone: sender };
  const ownBanner = jest.spyOn(require('../services/tech-line'), 'notifyTechLineText').mockResolvedValue(true);
  const lines = jest.spyOn(require('../config/feature-gates'), 'gateEnvValue').mockImplementation((key) => key === 'GATE_TECH_LINES');
  try {
    const sid = await receive('Questioned \u201cDoes 9am work?\u201d', numbers.fieldTech[0].number);
    expect(smsReplyRings()).toHaveLength(1);
    expect(smsReplyRings()[0][2]).toMatchObject({ techLine: numbers.fieldTech[0].number });
    expect(ownBanner).toHaveBeenCalledWith(expect.objectContaining({ messageSid: sid }));
  } finally {
    lines.mockRestore();
    ownBanner.mockRestore();
  }
});

test('the toll-free AI assistant line stays silent even for a known customer', async () => {
  mockState.customer = { id: 'cust-ai-1', first_name: 'Jordan', last_name: 'Sample', phone: sender };
  await receive('Checking on tomorrow', numbers.tollFree.number);
  expect(smsReplyRings()).toHaveLength(0);
  expect(leadRings()).toHaveLength(0);
});

test('the staff-only tech voice line does not ring inbound bells even for a known customer', async () => {
  const prevTechVoice = process.env.TECH_VOICE_NUMBER;
  process.env.TECH_VOICE_NUMBER = '+19415550199';
  mockState.customer = { id: 'cust-tv-1', first_name: 'Morgan', last_name: 'Sample', phone: sender };
  try {
    await receive('Hello?', '+19415550199');
    expect(smsReplyRings()).toHaveLength(0);
    expect(leadRings()).toHaveLength(0);
  } finally {
    if (prevTechVoice === undefined) delete process.env.TECH_VOICE_NUMBER;
    else process.env.TECH_VOICE_NUMBER = prevTechVoice;
  }
});

// Spoken alerts (owner 2026-12-21) get one call after the text's own alert, whichever bell that alert was. The alert
// and the rows must be the same with that code working, throwing or hanging.
describe('the spoken alert note', () => {
  const known = { id: 'cust-speak-1', first_name: 'Pat', last_name: 'Sample', phone: sender };
  const volatile = (key, value) => (['receivedAtMs', 'created_at'].includes(key) ? undefined : value);
  async function outcome({ customer, to, body = 'Is the gate open?' }, behavior) {
    jest.clearAllMocks();
    Object.assign(mockState, { sms: [], sequence: 0, customer });
    noteText.mockImplementation(behavior);
    const sid = await receive(body, to);
    return { sid, noted: noteText.mock.calls, alerts: JSON.stringify([triggerNotification.mock.calls, quietRows(), mockState.sms], volatile) };
  }

  test.each([
    ['a known customer (sms_reply)', { customer: known, to: parrish }, 'sms_reply'],
    ['a number with no customer, such as a second phone (new_lead)', { customer: null, to: parrish }, 'new_lead'],
    ['a website tracking line (new_lead)', { customer: null, to: Object.values(numbers.domainTracking)[0].number }, 'new_lead'],
  ])('%s: noted once by message id only, and the alert is the same when it throws, rejects or hangs', async (_name, text, bell) => {
    const working = await outcome(text, async () => {});
    expect(working.noted).toEqual([[{ messageSid: working.sid }]]);
    expect(working.alerts).toContain(`"${bell}"`);
    for (const broken of [() => { throw new Error('down'); }, async () => { throw new Error('down'); }, () => new Promise(() => {})]) {
      const result = await outcome(text, broken);
      expect(result.noted).toHaveLength(1);
      expect(result.alerts).toBe(working.alerts);
    }
  });

  test('it is called only after the alert was handed off', async () => {
    let handOff;
    triggerNotification.mockImplementationOnce(() => new Promise((resolve) => { handOff = () => resolve({ bellWritten: true, push: { sent: 1 } }); }));
    mockState.customer = known;
    await receive('Is the gate open?', parrish);
    expect(noteText).not.toHaveBeenCalled();
    handOff();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(noteText).toHaveBeenCalledTimes(1);
  });

  test('a loud reaction still rings and is never noted', async () => {
    const result = await outcome({ customer: known, to: parrish, body: 'Questioned \u201cDoes 9am work?\u201d' }, async () => {});
    expect(smsReplyRings()).toHaveLength(1);
    expect(result.noted).toEqual([]);
  });
});
