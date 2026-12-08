/**
 * Guard tests for POST /api/webhooks/twilio/call-status Twilio failure alerting
 * (owner ruling 2026-12-07: quiet clean zero-duration inbound no-answer hang-ups
 * on the urgent twilio_failure bell while keeping real errors, non-zero calls,
 * outbound failures, and a persisted 3-in-30m burst canary alerting).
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

function setupCallStatusDb({ rowOverrides = {}, recentNoAnswerDesc = null, burstQueryError = null } = {}) {
  const row = {
    id: '00000000-0000-4000-8000-000000000001',
    twilio_call_sid: 'CA11111111111111111111111111111111',
    status: 'ringing',
    duration_seconds: 0,
    source: 'google_business',
    created_at: new Date(),
    metadata: {},
    ...rowOverrides,
  };
  const first = jest.fn().mockResolvedValue(row);
  const update = jest.fn().mockResolvedValue(1);
  const trxWhere = jest.fn(() => ({ first, update }));
  const trx = jest.fn(() => ({ where: trxWhere }));
  trx.raw = jest.fn().mockResolvedValue(undefined);
  db.transaction = jest.fn(async (fn) => fn(trx));

  const queryRows = recentNoAnswerDesc ?? [{ twilio_call_sid: row.twilio_call_sid, created_at: new Date() }];
  const chain = {
    modify(fn) { fn(chain); return chain; },
    where: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    select: jest.fn(() => (burstQueryError ? Promise.reject(burstQueryError) : Promise.resolve([...queryRows]))),
  };
  db.mockImplementation(() => chain);
  return { update, first, trx, chain };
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

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2026-12-08T10:30:00.000Z'));
    process.env.VOICE_RELAY_SANDBOX_NUMBER = '+19415550199';
  });

  afterAll(() => {
    jest.useRealTimers();
    if (savedSandbox === undefined) delete process.env.VOICE_RELAY_SANDBOX_NUMBER;
    else process.env.VOICE_RELAY_SANDBOX_NUMBER = savedSandbox;
  });

  test('suppresses clean zero-duration inbound no-answer while still persisting call_log status', async () => {
    const { update } = setupCallStatusDb();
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
    setupCallStatusDb();
    const body = baseInboundNoAnswer(patch);
    for (const k of Object.keys(body)) {
      if (body[k] === undefined) delete body[k];
    }

    await callStatusHandler({ body }, mockRes());

    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('uses one stable burst anchor across hour boundaries and rolling continuations, and retries still invoke alertTwilioFailure with the same key', async () => {
    // Burst crosses 3 at 10:59 (CA3) and continues at 11:01 (CA4) across an hour boundary.
    const burstAt1059 = [
      { twilio_call_sid: 'CA3', created_at: new Date('2026-12-08T10:59:00.000Z') },
      { twilio_call_sid: 'CA2', created_at: new Date('2026-12-08T10:55:00.000Z') },
      { twilio_call_sid: 'CA1', created_at: new Date('2026-12-08T10:30:00.000Z') },
    ];
    jest.setSystemTime(Date.parse('2026-12-08T10:59:00.000Z'));
    setupCallStatusDb({ recentNoAnswerDesc: burstAt1059 });
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA3' }) }, mockRes());

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: '3 zero-duration inbound no-answer calls in 30m — check carrier or routing',
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA3',
    }));

    // Webhook retry of CA3 still hands the same burst key to alertTwilioFailure
    // so a released claim after a failed dispatch can recover.
    alertTwilioFailure.mockClear();
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA3' }) }, mockRes());
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA3',
    }));

    // CA4 arrives at 11:01 after CA1 (10:30) aged out of the 30m window: rolling count
    // never dropped below 3 (CA2, CA3, CA4), so anchor stays CA3 (zero double ring).
    alertTwilioFailure.mockClear();
    jest.setSystemTime(Date.parse('2026-12-08T11:01:00.000Z'));
    setupCallStatusDb({
      recentNoAnswerDesc: [
        { twilio_call_sid: 'CA4', created_at: new Date('2026-12-08T11:01:00.000Z') },
        ...burstAt1059,
      ],
    });
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA4' }) }, mockRes());
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: '3 zero-duration inbound no-answer calls in 30m — check carrier or routing',
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA3',
    }));
  });

  test('rearms with a fresh burst key for a second burst in the same hour after the rolling count drops below 3', async () => {
    const twoBurstsSameHour = [
      { twilio_call_sid: 'CA6', created_at: new Date('2026-12-08T10:45:00.000Z') },
      { twilio_call_sid: 'CA5', created_at: new Date('2026-12-08T10:44:00.000Z') },
      { twilio_call_sid: 'CA4', created_at: new Date('2026-12-08T10:43:00.000Z') },
      { twilio_call_sid: 'CA3', created_at: new Date('2026-12-08T10:02:00.000Z') },
      { twilio_call_sid: 'CA2', created_at: new Date('2026-12-08T10:01:00.000Z') },
      { twilio_call_sid: 'CA1', created_at: new Date('2026-12-08T10:00:00.000Z') },
    ];
    jest.setSystemTime(Date.parse('2026-12-08T10:45:00.000Z'));
    setupCallStatusDb({ recentNoAnswerDesc: twoBurstsSameHour });

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA6' }) }, mockRes());

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: '3 zero-duration inbound no-answer calls in 30m — check carrier or routing',
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA6',
    }));
  });

  test('fails open and alerts when the persisted burst-count DB query throws', async () => {
    setupCallStatusDb({ burstQueryError: new Error('db connection timeout') });

    await callStatusHandler({ body: baseInboundNoAnswer() }, mockRes());

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('inbound no-answer burst check failed'));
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
    setupCallStatusDb();
    const body = baseInboundNoAnswer(patch);
    for (const k of Object.keys(body)) {
      if (body[k] === undefined) delete body[k];
    }

    await callStatusHandler({ body }, mockRes());

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
  });

  test('still suppresses internal sandbox line and lead-call-reply-ring failures', async () => {
    setupCallStatusDb({ rowOverrides: { source: 'lead-call-reply-ring' } });
    await callStatusHandler({
      body: baseInboundNoAnswer({ Direction: 'outbound-api', CallStatus: 'no-answer', ErrorCode: '30001' }),
    }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    setupCallStatusDb();
    await callStatusHandler({
      body: baseInboundNoAnswer({ CallStatus: 'failed', To: '+19415550199' }),
    }, mockRes());
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });
});
