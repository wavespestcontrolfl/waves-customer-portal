/**
 * Admin click-to-call bridge (routes/twilio-voice-webhook.js): press 1, dial,
 * and what happens when the customer leg ends.
 *
 * Pins: /outbound-connect renders one plain <Dial> with recording, never asks
 * Twilio for machine detection, and adds a <Dial action> only for a callback
 * attempt; an on-site call checks its contact again before dialing;
 * /outbound-dial-complete records the customer leg and always hangs up
 * silently.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(() => Promise.resolve()),
  isFailureStatus: jest.fn(() => false),
}));
jest.mock('../services/conversations', () => ({ recordTouchpoint: jest.fn(), syncVoiceMessageForCall: jest.fn() }));
jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  return mockDb;
});
jest.mock('../services/callback-cards', () => ({ enabled: jest.fn(() => false) }));
const mockResolveVisitContact = jest.fn();
jest.mock('../services/onsite-contact', () => ({
  resolveVisitContact: (...args) => mockResolveVisitContact(...args),
}));
const db = require('../models/db');
const callbackCards = require('../services/callback-cards');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const voiceRouter = require('../routes/twilio-voice-webhook');

const CALL_LOG_ID = '0b4b7e6a-1111-4222-8333-abcdefabcdef';
const CUSTOMER = '+19415550101';
const MAIN_LINE = '+19412975749';

function handlerFor(path) {
  const layer = voiceRouter.stack.find((l) => l.route && l.route.path === path);
  if (!layer) throw new Error(`no route ${path}`);
  return layer.route.stack[0].handle;
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.type = jest.fn(() => res);
  res.send = jest.fn((body) => { res.body = body; return res; });
  res.sendStatus = jest.fn((code) => { res.statusCode = code; return res; });
  return res;
}

// call_log: update() records patches; first() answers from `rows`.
// customers: first() answers from `rows`.
let state;
function installDb(rows = {}) {
  state = { updates: [], rows };
  db.mockImplementation((table) => {
    const b = {};
    b.where = jest.fn(() => b);
    b.whereNull = jest.fn(() => b);
    b.whereRaw = jest.fn(() => b);
    b.first = jest.fn(async () => state.rows[table]);
    b.update = jest.fn(async (patch) => { state.updates.push({ table, patch }); return 1; });
    return b;
  });
}

function metadataPatches() {
  return state.updates
    .filter((u) => u.table === 'call_log' && u.patch.metadata)
    .map((u) => JSON.parse(u.patch.metadata.bindings[0]));
}

afterAll(() => { delete process.env.GATE_OUTBOUND_VOICEMAIL_SMS; });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_OUTBOUND_VOICEMAIL_SMS;
  callbackCards.enabled.mockReturnValue(false);
  mockResolveVisitContact.mockResolvedValue({ phone: CUSTOMER, name: 'Chris Carter' });
  installDb();
});

describe('POST /outbound-connect', () => {
  const connect = () => handlerFor('/outbound-connect');
  const req = () => ({
    query: { customerNumber: CUSTOMER, callerIdNumber: MAIN_LINE, callLogId: CALL_LOG_ID },
    body: { Digits: '1' },
  });

  test('a callback bridge dials with one relative completion action and no machine detection', async () => {
    callbackCards.enabled.mockReturnValue(true);
    installDb({ call_log: { metadata: { relatedCommitmentId: 'callback-1' } } });
    const res = mockRes();
    await connect()(req(), res);
    expect(res.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + `<Dial callerId="${MAIN_LINE}" record="record-from-answer-dual" recordingStatusCallback="/api/webhooks/twilio/recording-status" recordingStatusCallbackEvent="completed" action="/api/webhooks/twilio/outbound-dial-complete?callLogId=${CALL_LOG_ID}">`
      + `<Number>${CUSTOMER}</Number></Dial></Response>`
    );
  });

  test('an ordinary admin bridge gets no completion action even with the card gates on', async () => {
    callbackCards.enabled.mockReturnValue(true);
    installDb({ call_log: { metadata: { relatedCallId: 'call-1' } } });
    const res = mockRes();
    await connect()(req(), res);
    expect(res.body).not.toContain('outbound-dial-complete');
  });

  test('a persisted callback bridge keeps completion when both gates roll back before press 1', async () => {
    installDb({ call_log: { metadata: { relatedCommitmentId: 'callback-1' } } });
    const res = mockRes();
    await connect()(req(), res);
    expect(res.body.match(/ action=/g)).toHaveLength(1);
    expect(res.body).toContain(`/outbound-dial-complete?callLogId=${CALL_LOG_ID}`);
    expect(res.body).not.toContain('machineDetection');
  });

  test('a Call Log callback placed under the card policy keeps completion after rollback; a pre-policy one does not', async () => {
    installDb({ call_log: { metadata: { relatedCallId: 'call-1', callback_policy: 'card' } } });
    let res = mockRes();
    await connect()(req(), res);
    expect(res.body).toContain(`/outbound-dial-complete?callLogId=${CALL_LOG_ID}`);
    installDb({ call_log: { metadata: { relatedCallId: 'call-1' } } });
    res = mockRes();
    await connect()(req(), res);
    expect(res.body).not.toContain('outbound-dial-complete');
  });

  test('a failed linkage lookup still dials with completion evidence enabled', async () => {
    db.mockImplementation(() => {
      const query = { where: () => query, update: async () => 1,
        first: async () => { throw new Error('Synthetic database unavailable'); } };
      return query;
    });
    const res = mockRes();
    await connect()(req(), res);
    expect(res.body).toContain(`<Number>${CUSTOMER}</Number>`);
    expect(res.body).toContain(`/outbound-dial-complete?callLogId=${CALL_LOG_ID}`);
    expect(res.body).not.toContain('unable to connect');
  });

  test.each([
    ['office line', MAIN_LINE, undefined],
    ['office line, the removed voicemail switch still set', MAIN_LINE, 'true'],
    ['technician line, the removed voicemail switch still set', TWILIO_NUMBERS.fieldTech[0].number, 'true'],
  ])('an ordinary call is one plain recorded <Dial>: %s', async (_label, callerId, leftover) => {
    if (leftover) process.env.GATE_OUTBOUND_VOICEMAIL_SMS = leftover;
    const request = req();
    request.query.callerIdNumber = callerId;
    const res = mockRes();
    await connect()(request, res);
    expect(res.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + `<Dial callerId="${callerId}" record="record-from-answer-dual" recordingStatusCallback="/api/webhooks/twilio/recording-status" recordingStatusCallbackEvent="completed">`
      + `<Number>${CUSTOMER}</Number></Dial></Response>`
    );
  });

  test('a non-1 digit still hangs up without dialing (unchanged)', async () => {
    const res = mockRes();
    await connect()({ ...req(), body: { Digits: '2' } }, res);
    expect(res.body).not.toContain('<Dial');
    expect(res.body).toContain('<Hangup/>');
  });

  test('standalone on-site calls dial plainly via query flag or persisted call_log source', async () => {
    const VISIT_ID = '11111111-1111-4111-8111-111111111111';
    const promptRes = mockRes();
    await handlerFor('/outbound-admin-prompt')({
      query: { callLogId: CALL_LOG_ID, customerNumber: CUSTOMER, callerIdNumber: MAIN_LINE, noVoicemailSms: '1' },
      body: { CallSid: 'CA_parent' },
    }, promptRes);
    expect(promptRes.body).toContain('noVoicemailSms=1');

    installDb({ call_log: { source: 'admin-onsite', metadata: { onsiteContact: true, onSiteVisitId: VISIT_ID } } });
    const byFlag = mockRes();
    await connect()({ query: { ...req().query, noVoicemailSms: '1' }, body: { Digits: '1' } }, byFlag);
    expect(byFlag.body).toContain(`<Number>${CUSTOMER}</Number>`);
    expect(byFlag.body).not.toContain('machineDetection');
    expect(byFlag.body).not.toContain('outbound-dial-complete');

    const byRow = mockRes();
    await connect()(req(), byRow);
    expect(byRow.body).toContain(`<Number>${CUSTOMER}</Number>`);
    expect(byRow.body).not.toContain('machineDetection');
    expect(byRow.body).not.toContain('outbound-dial-complete');
  });

  test('standalone on-site call hangs up on press-1 if the visit contact changed or was removed while ringing', async () => {
    const VISIT_ID = '11111111-1111-4111-8111-111111111111';
    installDb({ call_log: { source: 'admin-onsite', metadata: { onsiteContact: true, onSiteVisitId: VISIT_ID } } });

    mockResolveVisitContact.mockResolvedValueOnce({ phone: '+19415559999', name: 'New Contact' });
    const changedRes = mockRes();
    await connect()({ query: { ...req().query, noVoicemailSms: '1' }, body: { Digits: '1' } }, changedRes);
    expect(changedRes.body).not.toContain('<Dial');
    expect(changedRes.body).toContain('<Hangup/>');
    expect(state.updates).toEqual([]);

    mockResolveVisitContact.mockResolvedValueOnce({ error: 'On-site contact not found', status: 404 });
    const removedRes = mockRes();
    await connect()(req(), removedRes);
    expect(removedRes.body).not.toContain('<Dial');
    expect(removedRes.body).toContain('<Hangup/>');
    expect(state.updates).toEqual([]);
  });
});

describe('POST /outbound-dial-complete', () => {
  const complete = () => handlerFor('/outbound-dial-complete');

  test('callback evidence is recorded, then a silent hangup', async () => {
    installDb({ call_log: { metadata: {} } });
    const res = mockRes();
    const body = { CallSid: `CA${'1'.repeat(32)}`, DialCallSid: `CA${'2'.repeat(32)}`, DialCallStatus: 'completed', DialCallDuration: '90' };
    await complete()({ query: { callLogId: CALL_LOG_ID }, body }, res);
    expect(metadataPatches()).toEqual([expect.objectContaining({ status: 'completed', sid: body.DialCallSid, duration_seconds: 90 })]);
    expect(state.updates.find((u) => u.patch.metadata).patch.twilio_call_sid).toBe(body.CallSid);
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });

  test('an evidence write failure asks Twilio to retry', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    const res = mockRes();
    await complete()({ query: { callLogId: CALL_LOG_ID }, body: {
      CallSid: `CA${'1'.repeat(32)}`, DialCallSid: `CA${'2'.repeat(32)}`, DialCallStatus: 'completed', DialCallDuration: '90',
    } }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain('<Hangup/>');
  });

  test.each([
    ['no callLogId', {}],
    ['a callLogId but no signed leg result', { callLogId: CALL_LOG_ID }],
  ])('%s → silent hangup without touching the DB', async (_label, query) => {
    const res = mockRes();
    await complete()({ query, body: { DialCallStatus: 'completed' } }, res);
    expect(db).not.toHaveBeenCalled();
    expect(res.type).toHaveBeenCalledWith('text/xml');
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });
});
