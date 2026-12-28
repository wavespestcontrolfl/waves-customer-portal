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
  alertTwilioFailure: jest.fn(() => Promise.resolve({ bellWritten: true })),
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
jest.mock('../services/call-screen-pop', () => ({ notifyInboundCallEnded: jest.fn(() => Promise.resolve()) }));

const db = require('../models/db');
const logger = require('../services/logger');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');
const { flushPendingInboundNoAnswerBurst } = require('../services/twilio-call-status-alerts');
const { notifyInboundCallEnded } = require('../services/call-screen-pop');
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

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function setupCallStatusDb({ rowOverrides = {}, initialCanaryState = null, canaryError = null, dedupeDelivered = false } = {}) {
  const state = { value: initialCanaryState ? JSON.stringify(initialCanaryState) : null };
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
  const update = jest.fn().mockResolvedValue(1);
  const callLogFirst = jest.fn().mockResolvedValue(row);
  const trx = jest.fn((table) => {
    if (table === 'system_settings') {
      return {
        where: () => ({
          first: jest.fn(async () => {
            if (canaryError) throw canaryError;
            return state.value ? { value: state.value } : undefined;
          }),
        }),
        insert: (rec) => ({
          onConflict: () => ({
            merge: jest.fn(async () => { state.value = rec.value; }),
          }),
        }),
      };
    }
    if (table === 'twilio_alert_dedupe') {
      return {
        where: () => ({
          whereNotNull: () => ({
            first: jest.fn(async () => (dedupeDelivered ? { dedupe_key: 'twilio:confirmed' } : undefined)),
          }),
        }),
      };
    }
    return { where: () => ({ first: callLogFirst, update }) };
  });
  trx.raw = jest.fn().mockResolvedValue(undefined);
  db.transaction = jest.fn(async (fn) => fn(trx));
  db.mockImplementation((table) => trx(table));
  return { update, state };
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
    alertTwilioFailure.mockResolvedValue({ bellWritten: true });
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
    await flushMicrotasks();

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'no-answer',
      duration_seconds: 0,
    }));
    expect(alertTwilioFailure).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('[twilio-alerts] suppressed zero-duration inbound no-answer'));
  });

  test.each([
    ['answered call that finished', { CallStatus: 'completed', CallDuration: '95' }, true],
    ['missed call', {}, true],
    ['call still in progress', { CallStatus: 'in-progress' }, false],
    ['outbound leg', { CallStatus: 'completed', Direction: 'outbound-dial' }, false],
  ])('tells an open call card about the end only when the caller hung up: %s', async (_label, patch, told) => {
    setupCallStatusDb();
    const body = baseInboundNoAnswer(patch);
    await callStatusHandler({ body }, mockRes());
    expect(notifyInboundCallEnded.mock.calls).toEqual(told ? [[{ callSid: body.CallSid }]] : []);
  });

  test.each([
    ['a usable Twilio time', { Timestamp: 'Tue, 08 Dec 2026 10:29:59 +0000' }, 'ended_at', '2026-12-08T10:29:59.000Z'],
    ['no Twilio time', {}, 'hangup_seen_at', '2026-12-08T10:30:00.000Z'],
    ['a Twilio time before the row began (a row recovered after the call)', { Timestamp: 'Tue, 08 Dec 2026 10:20:00 +0000' }, 'hangup_seen_at', '2026-12-08T10:20:00.000Z'],
  ])('saves when the caller hung up with %s', async (_label, patch, key, at) => {
    setupCallStatusDb({ rowOverrides: { created_at: new Date('2026-12-08T10:29:00.000Z') } });
    let trx;
    const run = db.transaction;
    db.transaction = jest.fn((fn) => run((t) => { trx = t; return fn(t); }));
    await callStatusHandler({ body: baseInboundNoAnswer(patch) }, mockRes());
    expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining(`jsonb_build_object('${key}', ?::text)`), [at]);
  });

  test.each([
    ['the Twilio time when a late callback carries one', { Timestamp: 'Tue, 08 Dec 2026 09:00:00 +0000' }, '2026-12-08T09:00:00.000Z'],
    ['now when it carries none', {}, '2026-12-08T10:30:00.000Z'],
  ])('a row first created by the end of the call saves %s', async (_label, patch, at) => {
    const insert = jest.fn().mockResolvedValue([1]);
    const chain = new Proxy({}, { get: (_t, prop) => {
      if (prop === 'insert') return insert;
      if (prop === 'first') return async () => undefined;
      if (prop === 'then') return (resolve) => resolve([]);
      return () => chain;
    } });
    const trx = Object.assign(jest.fn(() => chain), { raw: jest.fn(async () => ({ rows: [] })) });
    db.mockImplementation(() => chain);
    db.transaction = jest.fn(async (fn) => fn(trx));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallStatus: 'completed', ...patch }) }, mockRes());
    const row = insert.mock.calls.map(([r]) => r).find((r) => r.twilio_call_sid);
    expect(JSON.parse(row.metadata)).toMatchObject({ source: 'status_callback', hangup_seen_at: at });
  });

  test('answers Twilio without waiting for the call card, and survives its failure', async () => {
    setupCallStatusDb();
    let fail;
    notifyInboundCallEnded.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const res = mockRes();
    await callStatusHandler({ body: baseInboundNoAnswer() }, res);
    expect(res.sendStatus.mock.calls).toEqual([[200]]);
    fail(new Error('socket down'));
    await flushMicrotasks();
    expect(logger.warn).toHaveBeenCalledWith('[call-screen-pop] end notify skipped: Error');
    expect(alertTwilioFailure).not.toHaveBeenCalled();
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
    await flushMicrotasks();

    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('acknowledges /call-status 200 without blocking on alertTwilioFailure and does not queue extra dispatches during a sustained burst', async () => {
    setupCallStatusDb();

    jest.setSystemTime(Date.parse('2026-12-08T10:55:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA1' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:57:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA2' }) }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    // Even if alertTwilioFailure is slow, /call-status responds 200 right away and subsequent calls
    // in the same ongoing burst do not pile up redundant dispatches.
    let releaseAlert;
    alertTwilioFailure.mockImplementationOnce(() => new Promise((resolve) => { releaseAlert = resolve; }));
    jest.setSystemTime(Date.parse('2026-12-08T10:59:00.000Z'));
    const res = mockRes();
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA3' }) }, res);
    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'voice',
      direction: 'inbound',
      phase: 'status',
      status: 'no-answer',
      sid: null,
      from: null,
      to: null,
      link: '/admin/communications',
      errorMessage: '3 zero-duration inbound no-answer calls in 30m — check carrier or routing',
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA3',
    }));

    // Call #4..#208 while CA3 is still in flight (plus a late callback near expiry) do NOT dispatch again.
    for (let i = 4; i <= 208; i += 1) {
      jest.setSystemTime(Date.parse('2026-12-08T11:00:00.000Z') + i * 1000);
      await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: `CA${i}` }) }, mockRes());
    }
    await callStatusHandler({
      body: baseInboundNoAnswer({ CallSid: 'CA_late_near_expiry', Timestamp: 'Tue, 08 Dec 2026 10:35:00 +0000' }),
    }, mockRes());
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);

    releaseAlert({ bellWritten: true });
    await flushMicrotasks();
  });

  test('collapses repeated undelivered bursts without eviction and delivers summary via periodic flush', async () => {
    setupCallStatusDb();

    // Burst 1 at 10:00..10:02 fails initial delivery.
    alertTwilioFailure.mockRejectedValue(new Error('transient notification outage'));
    jest.setSystemTime(Date.parse('2026-12-08T10:00:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA1' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:01:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA2' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:02:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA3' }) }, mockRes());
    await flushMicrotasks();

    // Burst 2 at 10:43..10:45 also fails initial delivery -> collapses into pendingBurst with bursts=2.
    jest.setSystemTime(Date.parse('2026-12-08T10:43:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA4' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:44:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA5' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:45:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA6' }) }, mockRes());
    await flushMicrotasks();

    // Periodic flush recovers with the combined burst count and clears pendingBurst.
    alertTwilioFailure.mockClear();
    alertTwilioFailure.mockResolvedValueOnce({ bellWritten: true });
    const flushed = await flushPendingInboundNoAnswerBurst(Date.parse('2026-12-08T10:52:00.000Z'));
    expect(flushed).toEqual({ flushed: true });
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: '3 zero-duration inbound no-answer calls in 30m (2 bursts) — check carrier or routing',
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA6',
    }));

    alertTwilioFailure.mockClear();
    const second = await flushPendingInboundNoAnswerBurst(Date.parse('2026-12-08T10:59:00.000Z'));
    expect(second).toEqual({ flushed: false });
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('does not clear pendingBurst on skipped duplicate unless twilio_alert_dedupe confirms delivered_at', async () => {
    const { state } = setupCallStatusDb({
      dedupeDelivered: false,
      initialCanaryState: {
        activeBurstKey: 'CA3',
        pendingBurst: { burstKey: 'CA3', count: 3, bursts: 1, createdAtMs: Date.parse('2026-12-08T10:02:00.000Z') },
        recent: [],
      },
    });
    alertTwilioFailure.mockResolvedValueOnce({ skipped: true, reason: 'duplicate' });

    const unconfirmed = await flushPendingInboundNoAnswerBurst(Date.parse('2026-12-08T10:09:00.000Z'));
    expect(unconfirmed).toEqual({ flushed: false });
    expect(JSON.parse(state.value).pendingBurst).not.toBeNull();

    // Once twilio_alert_dedupe confirms delivered_at, duplicate clears pendingBurst.
    const confirmedCtx = setupCallStatusDb({
      dedupeDelivered: true,
      initialCanaryState: JSON.parse(state.value),
    });
    alertTwilioFailure.mockResolvedValueOnce({ skipped: true, reason: 'duplicate' });
    const confirmed = await flushPendingInboundNoAnswerBurst(Date.parse('2026-12-08T10:16:00.000Z'));
    expect(confirmed).toEqual({ flushed: true });
    expect(JSON.parse(confirmedCtx.state.value).pendingBurst).toBeNull();
  });

  test('uses validated Twilio Timestamp so delayed callbacks from hours apart cannot create a false burst', async () => {
    setupCallStatusDb();
    jest.setSystemTime(Date.parse('2026-12-08T14:00:00.000Z'));

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_d1', Timestamp: 'Tue, 08 Dec 2026 10:00:00 +0000' }) }, mockRes());
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_d2', Timestamp: 'Tue, 08 Dec 2026 11:30:00 +0000' }) }, mockRes());
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_d3', Timestamp: 'Tue, 08 Dec 2026 13:00:00 +0000' }) }, mockRes());
    await flushMicrotasks();

    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('rearms with a fresh burst key when prior calls age below 3 before the next arrival (10:00, 10:20, 10:25 -> 10:31)', async () => {
    setupCallStatusDb();

    jest.setSystemTime(Date.parse('2026-12-08T10:00:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA1' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:20:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA2' }) }, mockRes());
    jest.setSystemTime(Date.parse('2026-12-08T10:25:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA3' }) }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA3',
    }));

    alertTwilioFailure.mockClear();
    jest.setSystemTime(Date.parse('2026-12-08T10:31:00.000Z'));
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA4' }) }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'twilio:voice:inbound:no-answer-burst:CA4',
    }));
  });

  test('does not count error-bearing no-answer callbacks toward the clean hang-up canary', async () => {
    setupCallStatusDb();

    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_err1', ErrorCode: '13224' }) }, mockRes());
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_err2', ErrorCode: '13224' }) }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).toHaveBeenCalledTimes(2);

    alertTwilioFailure.mockClear();
    await callStatusHandler({ body: baseInboundNoAnswer({ CallSid: 'CA_clean1' }) }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });

  test('fails open and alerts when the persisted canary DB transaction throws', async () => {
    setupCallStatusDb({ canaryError: new Error('db connection timeout') });

    await callStatusHandler({ body: baseInboundNoAnswer() }, mockRes());
    await flushMicrotasks();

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
    await flushMicrotasks();

    expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
  });

  test('still suppresses internal sandbox line and lead-call-reply-ring failures', async () => {
    setupCallStatusDb({ rowOverrides: { source: 'lead-call-reply-ring' } });
    await callStatusHandler({
      body: baseInboundNoAnswer({ Direction: 'outbound-api', CallStatus: 'no-answer', ErrorCode: '30001' }),
    }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).not.toHaveBeenCalled();

    setupCallStatusDb();
    await callStatusHandler({
      body: baseInboundNoAnswer({ CallStatus: 'failed', To: '+19415550199' }),
    }, mockRes());
    await flushMicrotasks();
    expect(alertTwilioFailure).not.toHaveBeenCalled();
  });
});
