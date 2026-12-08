/**
 * Guard tests for POST /api/webhooks/twilio/call-status Twilio failure alerting
 * (owner ruling 2026-12-07: quiet clean zero-duration inbound no-answer hang-ups
 * on the urgent twilio_failure bell while keeping real errors, non-zero calls,
 * outbound failures, and a 3-in-30m burst canary alerting).
 */
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(() => Promise.resolve()),
  isFailureStatus: jest.fn((status) => ['failed', 'undelivered', 'delivery_unknown', 'busy', 'no-answer', 'canceled'].includes(String(status || '').toLowerCase())),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(() => Promise.resolve()),
  syncVoiceMessageForCall: jest.fn(),
}));
jest.mock('../services/lead-call-reply-ring', () => ({
  LEAD_CALL_REPLY_RING_SOURCE: 'lead-call-reply-ring',
  noteRingEnded: jest.fn(() => Promise.resolve()),
}));
jest.mock('../models/db', () => jest.fn());

const db = require('../models/db');
const logger = require('../services/logger');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');
const voiceRouter = require('../routes/twilio-voice-webhook');

function handlerFor(routePath) {
  const layer = voiceRouter.stack.find((l) => l.route && l.route.path === routePath);
  if (!layer) throw new Error(`Missing route ${routePath}`);
  return layer.route.stack[0].handle;
}

function mockRes() {
  const res = { statusCode: 200 };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.sendStatus = jest.fn((code) => { res.statusCode = code; return res; });
  return res;
}

function setupExistingCallRow(rowOverrides = {}) {
  const row = {
    id: '00000000-0000-4000-8000-000000000001',
    twilio_call_sid: 'CA000000000000000000000000000001',
    status: 'ringing',
    duration_seconds: 0,
    source: 'google_business',
    created_at: new Date(),
    metadata: {},
    ...rowOverrides,
  };
  const first = jest.fn().mockResolvedValue(row);
  const update = jest.fn().mockResolvedValue(1);
  const where = jest.fn(() => ({ first, update }));
  const trx = jest.fn(() => ({ where }));
  trx.raw = jest.fn().mockResolvedValue(undefined);
  db.transaction = jest.fn(async (fn) => fn(trx));
  db.mockImplementation(() => ({ where }));
  return { update, first, where, trx };
}

function baseInboundNoAnswer(overrides = {}) {
  return {
    CallSid: 'CA11111111111111111111111111111111',
    CallStatus: 'no-answer',
    Direction: 'inbound',
    CallDuration: '0',
    Duration: '0',
    From: '+15555550101',
    To: '+19414910407',
    ...overrides,
  };
}

describe('POST /call-status Twilio failure alert filter', () => {
  const callStatusHandler = handlerFor('/call-status');
  const savedSandbox = process.env.VOICE_RELAY_SANDBOX_NUMBER;
  let fakeNowMs = Date.parse('2026-12-08T01:30:37.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    // Advance past the 30-minute canary window between tests so each test starts clean.
    fakeNowMs += 31 * 60 * 1000;
    jest.setSystemTime(fakeNowMs);
    process.env.VOICE_RELAY_SANDBOX_NUMBER = '+19415550199';
  });

  afterAll(() => {
    jest.useRealTimers();
    if (savedSandbox === undefined) delete process.env.VOICE_RELAY_SANDBOX_NUMBER;
    else process.env.VOICE_RELAY_SANDBOX_NUMBER = savedSandbox;
  });

  test('suppresses clean zero-duration inbound no-answer while still persisting call_log status', async () => {
    const { update } = setupExistingCallRow();
    const res = mockRes();

    await callStatusHandler({ body: baseInboundNoAnswer() }, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'no-answer',
      duration_seconds: 0,
    }));
    expect(alertTwilioFailure).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('[twilio-alerts] suppressed zero-duration inbound no-answer'));
  });

  test.each([
    ['only CallDuration="0"', { CallDuration: '0', Duration: undefined }],
    ['only Duration="0"', { CallDuration: undefined, Duration: '0' }],
    ['SIP 487 Request Terminated', { SipResponseCode: '487' }],
    ['padded zero strings', { CallDuration: ' 0 ', Duration: ' 0 ' }],
  ])('suppresses clean zero-duration inbound no-answer with %s', async (_label, patch) => {
    setupExistingCallRow();
    const body = baseInboundNoAnswer(patch);
    for (const k of Object.keys(body)) {
      if (body[k] === undefined) delete body[k];
    }

    await callStatusHandler({ body }, mockRes());

    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('does not double-count Twilio webhook retries of the same CallSid toward the burst canary', async () => {
    setupExistingCallRow();
    const body = baseInboundNoAnswer({ CallSid: 'CA_retry_same_sid_00000000000001' });

    await callStatusHandler({ body }, mockRes());
    await callStatusHandler({ body }, mockRes());
    await callStatusHandler({ body }, mockRes());

    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('trips burst canary when 3 distinct zero-duration inbound no-answer calls land within 30 minutes, then resets after 30 minutes', async () => {
    setupExistingCallRow();
    // Anchor at :59 so the retry 2 minutes later crosses an hour bucket boundary.
    fakeNowMs = Date.parse('2026-12-09T05:59:00.000Z');
    jest.setSystemTime(fakeNowMs);

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_burst_0000000000000000000001' }) }, mockRes());
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_burst_0000000000000000000002' }) }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_burst_0000000000000000000003' }) }, mockRes());
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'voice',
      direction: 'inbound',
      phase: 'status',
      status: 'no-answer',
      sid: 'CA_burst_0000000000000000000003',
      errorMessage: expect.stringContaining('3 zero-duration inbound no-answer calls in 30m'),
      dedupeKey: expect.stringMatching(/^twilio:voice:inbound:no-answer-burst:\d+$/),
    }));

    alertTwilioFailure.mockClear();
    // Retrying the 3rd CallSid across an hour boundary must not re-fire the burst bell.
    fakeNowMs += 2 * 60 * 1000;
    jest.setSystemTime(fakeNowMs);
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_burst_0000000000000000000003' }) }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    fakeNowMs += 31 * 60 * 1000;
    jest.setSystemTime(fakeNowMs);

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_burst_after_window_0000000004' }) }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test.each([
    ['Twilio ErrorCode 13224', { ErrorCode: '13224' }],
    ['non-empty ErrorMessage', { ErrorMessage: 'Invalid phone number' }],
    ['non-487 SipResponseCode', { SipResponseCode: '503' }],
    ['inbound failed at 0s', { CallStatus: 'failed' }],
    ['inbound busy at 0s', { CallStatus: 'busy' }],
    ['inbound canceled at 0s', { CallStatus: 'canceled' }],
    ['outbound-dial no-answer at 0s', { Direction: 'outbound-dial' }],
    ['outbound-api no-answer at 0s', { Direction: 'outbound-api' }],
    ['missing Direction', { Direction: undefined }],
    ['missing CallSid', { CallSid: '' }],
    ['positive CallDuration', { CallDuration: '1', Duration: '0' }],
    ['positive Duration', { CallDuration: '0', Duration: '1' }],
    ['both durations absent', { CallDuration: undefined, Duration: undefined }],
    ['both durations blank', { CallDuration: ' ', Duration: '' }],
    ['hex zero parse trap', { CallDuration: '0x0', Duration: '0' }],
    ['non-numeric duration', { CallDuration: 'abc', Duration: '0' }],
    ['signed zero parse trap', { CallDuration: '-0', Duration: '0' }],
  ])('still alerts on %s', async (_label, patch) => {
    setupExistingCallRow();
    const body = baseInboundNoAnswer(patch);
    for (const k of Object.keys(body)) {
      if (body[k] === undefined) delete body[k];
    }

    await callStatusHandler({ body }, mockRes());

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
  });

  test('still suppresses internal sandbox line and lead-call-reply-ring failures', async () => {
    setupExistingCallRow({ source: 'lead-call-reply-ring' });
    await callStatusHandler({
      body: baseInboundNoAnswer({ Direction: 'outbound-api', CallStatus: 'no-answer', ErrorCode: '30001' }),
    }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    setupExistingCallRow();
    await callStatusHandler({
      body: baseInboundNoAnswer({ CallStatus: 'failed', To: '+19415550199' }),
    }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });
});
