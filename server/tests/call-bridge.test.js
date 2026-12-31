/**
 * services/call-bridge.js — the shared press-1 click-to-call: call_log row
 * first, then the Twilio call to the STAFF phone with the customer number
 * riding the prompt URL, then the SID backfill + touchpoint.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/conversations', () => ({ recordTouchpoint: jest.fn(async () => null) }));
// The SMS provider's definitive-vs-ambiguous split, shared with the bridge.
jest.mock('../services/messaging/providers/twilio-sms', () => ({
  classifyProviderFailure: (err) => ({ retryable: /timeout|econnreset|etimedout|socket hang up/i.test(String(err?.message || '')) || Number(err?.status) >= 500 }),
}));
const mockCallsCreate = jest.fn(async () => ({ sid: 'CA-bridge' }));
jest.mock('twilio', () => jest.fn(() => ({ calls: { create: mockCallsCreate } })));
const mockPartner = jest.fn(async () => null);
jest.mock('../services/call-referral-partner', () => ({ partnerForPhone: (...a) => mockPartner(...a), partnerLabel: (p) => p.contact_name }));
jest.mock('../config', () => ({ twilio: { accountSid: 'AC-test', authToken: 'tok' } }));

const db = require('../models/db');
const { recordTouchpoint } = require('../services/conversations');
const { placeBridgeCall, activeBridgeCall, backfillCallSid } = require('../services/call-bridge');

function primeDb() {
  const inserted = [];
  const updates = [];
  const chain = {};
  chain.insert = jest.fn((row) => { inserted.push(row); return chain; });
  chain.returning = jest.fn(async () => [{ id: 'log-1' }]);
  chain.where = jest.fn(() => chain);
  chain.update = jest.fn(async (u) => { updates.push(u); return 1; });
  db.mockImplementation(() => chain);
  return { inserted, updates };
}

beforeEach(() => { jest.clearAllMocks(); process.env.SERVER_DOMAIN = 'portal.example.com'; });

test('rings the staff phone from the chosen line; the customer rides the prompt URL', async () => {
  const { inserted, updates } = primeDb();
  const out = await placeBridgeCall({
    to: '+19415550100', bridgePhone: '+19415550101', from: '+19413529161',
    customer: { id: 'c1' }, source: 'tech-click', adminUserId: 'tech-1', metadata: { scheduledServiceId: 'ss-1' }, leadName: 'Pat Sample',
  });
  expect(out).toEqual({ callSid: 'CA-bridge', callLogId: 'log-1' });
  expect(inserted[0]).toMatchObject({ customer_id: 'c1', direction: 'outbound', from_phone: '+19413529161', to_phone: '+19415550100', status: 'initiated', source: 'tech-click' });
  expect(JSON.parse(inserted[0].metadata)).toEqual({ scheduledServiceId: 'ss-1' });
  const args = mockCallsCreate.mock.calls[0][0];
  expect(args.to).toBe('+19415550101');
  expect(args.from).toBe('+19413529161');
  expect(args.url).toBe('https://portal.example.com/api/webhooks/twilio/outbound-admin-prompt?customerNumber=%2B19415550100&callerIdNumber=%2B19413529161&callLogId=log-1&leadName=Pat+Sample');
  // The row id rides the status callback too (codex #4072 r18 P2).
  expect(args.statusCallback).toBe('https://portal.example.com/api/webhooks/twilio/call-status?callLogId=log-1');
  expect(updates[0]).toMatchObject({ twilio_call_sid: 'CA-bridge' });
  expect(recordTouchpoint).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'c1', channel: 'voice', ourEndpointId: '+19413529161', direction: 'outbound', adminUserId: 'tech-1', twilioSid: 'CA-bridge' }));
});

test('a referral partner dialed from a customer\'s profile is not logged as that customer\'s call', async () => {
  const { inserted } = primeDb();
  mockPartner.mockResolvedValueOnce({ contact_name: 'Jordan' });
  await placeBridgeCall({ to: '+12395550141', bridgePhone: '+19415550101', from: '+19413529161', customer: { id: 'c1' }, source: 'admin-click', leadName: 'Morgan' });
  expect(mockCallsCreate.mock.calls[0][0].url).toMatch(/leadName=Jordan$/);
  expect(mockPartner).toHaveBeenCalledWith('+12395550141');
  expect(inserted[0]).toMatchObject({ customer_id: null, to_phone: '+12395550141' });
  expect(recordTouchpoint).toHaveBeenCalledWith(expect.objectContaining({ customerId: null, contactPhone: '+12395550141' }));
});

// bridgeFrom splits the two legs: the staff ring presents it while `from`
// stays the customer-facing caller ID (prompt URL, call_log.from_phone,
// touchpoint). The admin bridge rings the staff cell from the main line this
// way while the customer leg carries their home line.
test('bridgeFrom: the staff leg rings from it; the customer leg, the row and the touchpoint keep `from`', async () => {
  const { inserted } = primeDb();
  await placeBridgeCall({
    to: '+19415550100', bridgePhone: '+19415550101', from: '+19412972817', bridgeFrom: '+19412975749',
    customer: null, source: 'admin-click',
  });
  const args = mockCallsCreate.mock.calls[0][0];
  expect(args.from).toBe('+19412975749');
  expect(args.url).toContain(`callerIdNumber=${encodeURIComponent('+19412972817')}`);
  expect(inserted[0]).toEqual(expect.objectContaining({ from_phone: '+19412972817' }));
  expect(recordTouchpoint).toHaveBeenCalledWith(expect.objectContaining({ ourEndpointId: '+19412972817' }));
});

test('an unlinked number keeps the contact phone on the touchpoint', async () => {
  primeDb();
  await placeBridgeCall({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19412975749', customer: null, source: 'admin-click' });
  expect(recordTouchpoint).toHaveBeenCalledWith(expect.objectContaining({ customerId: null, contactPhone: '+19415550100' }));
});

test('standalone on-site bridge calls pass noVoicemailSms=1 and mark the initial voice touchpoint standalone', async () => {
  primeDb();
  await placeBridgeCall({
    to: '+19415550199', bridgePhone: '+19415550101', from: '+19412975749',
    customer: null, source: 'admin-onsite', metadata: { onsiteContact: true, onSiteVisitId: 'v-1' },
  });
  const args = mockCallsCreate.mock.calls[0][0];
  expect(args.url).toContain('noVoicemailSms=1');
  expect(recordTouchpoint).toHaveBeenCalledWith(expect.objectContaining({
    customerId: null,
    channel: 'voice',
    contactPhone: '+19415550199',
    standaloneContact: true,
    metadata: { standalone_contact: true, onsite_contact: true },
  }));
});

test('a rejected Twilio create closes the pre-inserted row as failed and rethrows', async () => {
  const { updates } = primeDb();
  mockCallsCreate.mockRejectedValueOnce(new Error('Unable to create record'));
  await expect(placeBridgeCall({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19412975749', source: 'admin-click' }))
    .rejects.toThrow('Unable to create record');
  expect(updates[0]).toMatchObject({ status: 'failed' });
  expect(recordTouchpoint).not.toHaveBeenCalled();
});

test('an ambiguous transport failure keeps the row initiated (flagged), never failed, and flags the error (codex #4072 r16 P2)', async () => {
  const { updates } = primeDb();
  db.raw = jest.fn((sql) => sql);
  mockCallsCreate.mockRejectedValueOnce(Object.assign(new Error('ETIMEDOUT: socket hang up'), { code: 'ETIMEDOUT' }));
  await expect(placeBridgeCall({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19412975749', source: 'tech-click' }))
    .rejects.toMatchObject({ bridgeAmbiguous: true });
  expect(updates[0].status).toBeUndefined();
  expect(String(updates[0].metadata)).toContain('create_ambiguous');
  // …while a definitive rejection is flagged as such.
  primeDb();
  mockCallsCreate.mockRejectedValueOnce(Object.assign(new Error('Unable to create record: unverified'), { status: 400, code: 21219 }));
  await expect(placeBridgeCall({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19412975749', source: 'tech-click' }))
    .rejects.toMatchObject({ bridgeAmbiguous: false });
});

test('an event label rides the prompt URL and a ring timeout caps the staff leg; both absent by default', async () => {
  primeDb();
  await placeBridgeCall({
    to: '+19415550100', bridgePhone: '+19415550101', from: '+19413529161',
    source: 'lead-call-reply-ring', leadName: 'Pat', eventLabel: 'Pat asked for a call back', ringTimeoutSeconds: 20,
  });
  const args = mockCallsCreate.mock.calls[0][0];
  expect(new URL(args.url).searchParams.get('eventLabel')).toBe('Pat asked for a call back');
  expect(args.timeout).toBe(20);

  mockCallsCreate.mockClear();
  primeDb();
  await placeBridgeCall({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19413529161', source: 'tech-click' });
  const plain = mockCallsCreate.mock.calls[0][0];
  expect(new URL(plain.url).searchParams.has('eventLabel')).toBe(false);
  expect(plain).not.toHaveProperty('timeout');
});


test('a reserved row is used as-is: no second insert, its id rides the prompt URL', async () => {
  const { inserted } = primeDb();
  const out = await placeBridgeCall({
    to: '+19415550100', bridgePhone: '+19415550101', from: '+19413529161', source: 'lead-call-reply-ring', reservedCallLogId: 'reserved-1',
  });
  expect(inserted).toHaveLength(0);
  expect(out.callLogId).toBe('reserved-1');
  expect(new URL(mockCallsCreate.mock.calls[0][0].url).searchParams.get('callLogId')).toBe('reserved-1');
});

// Last on purpose: resets the module registry with an empty config, which
// every later lazy require('../config') in the bridge would see.
test('missing Twilio credentials fail before any row is written', async () => {
  jest.resetModules();
  jest.doMock('../config', () => ({ twilio: {} }));
  const { placeBridgeCall: fresh } = require('../services/call-bridge');
  const { inserted } = primeDb();
  await expect(fresh({ to: '+19415550100', bridgePhone: '+19415550101', from: '+19412975749', source: 'admin-click' }))
    .rejects.toMatchObject({ code: 'TWILIO_NOT_CONFIGURED' });
  expect(inserted).toHaveLength(0);
});

describe('backfillCallSid (codex #4072 r13 P2)', () => {
  test('retries a transient failure and links the row', async () => {
    const updates = [];
    const chain = { where: jest.fn(() => chain), update: jest.fn(async (u) => { updates.push(u); if (updates.length < 3) throw new Error('connection reset'); return 1; }) };
    db.mockImplementation(() => chain);
    expect(await backfillCallSid('log-1', 'CA-1', [0, 0, 0, 0])).toBe(true);
    expect(updates).toHaveLength(3);
    expect(updates[2]).toMatchObject({ twilio_call_sid: 'CA-1' });
  });

  test('a row that still cannot be linked stays NON-terminal, flagged — the callbacks adopt the sid by row id (codex r20 P2)', async () => {
    const updates = [];
    const chain = { where: jest.fn(() => chain), update: jest.fn(async (u) => { updates.push(u); if (u.twilio_call_sid) throw new Error('connection reset'); return 1; }) };
    db.mockImplementation(() => chain);
    db.raw = jest.fn((sql) => sql);
    expect(await backfillCallSid('log-1', 'CA-1', [0, 0])).toBe(false);
    expect(updates).toHaveLength(3);
    expect(updates[2].status).toBeUndefined();
    expect(String(updates[2].metadata)).toContain('sid_backfill_failed');
  });
});

describe('activeBridgeCall', () => {
  test('finds the newest non-terminal outbound row from the source to the customer inside the window', async () => {
    const chain = {};
    chain.where = jest.fn(() => chain);
    chain.whereNotIn = jest.fn(() => chain);
    chain.orderBy = jest.fn(() => chain);
    chain.first = jest.fn(async () => ({ id: 'log-9', status: 'ringing' }));
    db.mockImplementation((table) => { expect(table).toBe('call_log'); return chain; });
    const before = Date.now();
    const row = await activeBridgeCall({ source: 'tech-click', customerId: 'c1', fromPhone: '+19413529161' });
    expect(row).toEqual({ id: 'log-9', status: 'ringing' });
    expect(chain.where).toHaveBeenCalledWith({ source: 'tech-click', direction: 'outbound' });
    // Customer OR line scope (codex r20 P2): the grouped where builds both.
    const scope = chain.where.mock.calls.find((c) => typeof c[0] === 'function')[0];
    const grouped = { orWhere: jest.fn() }; scope.call(grouped);
    expect(grouped.orWhere).toHaveBeenCalledWith({ customer_id: 'c1' });
    expect(grouped.orWhere).toHaveBeenCalledWith({ from_phone: '+19413529161' });
    // Twilio's terminal set: a completed / failed / unanswered bridge never blocks the next one.
    expect(chain.whereNotIn).toHaveBeenCalledWith('status', ['completed', 'busy', 'failed', 'no-answer', 'canceled']);
    const [col, op, since] = chain.where.mock.calls.find((c) => c[0] === 'created_at');
    expect([col, op]).toEqual(['created_at', '>']);
    // 15-minute window: a row Twilio never called back on ages out instead of locking the tech out.
    expect(before - since.getTime()).toBeGreaterThanOrEqual(15 * 60 * 1000 - 50);
    expect(before - since.getTime()).toBeLessThan(15 * 60 * 1000 + 5000);
  });

  test('no customer or source → null without a query', async () => {
    db.mockImplementation(() => { throw new Error('must not query'); });
    expect(await activeBridgeCall({ source: 'tech-click', customerId: null, fromPhone: null })).toBeNull();
    expect(await activeBridgeCall({ source: null, customerId: 'c1' })).toBeNull();
  });
});
