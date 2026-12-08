/**
 * Real PostgreSQL proof for POST /api/webhooks/twilio/call-status zero-duration
 * inbound no-answer canary persistence (system_settings), deduplication
 * (twilio_alert_dedupe), re-arming, delayed-timestamp exclusion, and periodic
 * pending-burst recovery without replaying callbacks.
 * Runs in CI's DATABASE_URL server-db lane against an isolated schema cloning
 * the real migrated tables via LIKE ... INCLUDING ALL.
 */
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  proxy.fn = { now: () => mockConn.fn.now() };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(() => Promise.resolve()),
  syncVoiceMessageForCall: jest.fn(),
}));
jest.mock('../services/lead-call-reply-ring', () => ({
  LEAD_CALL_REPLY_RING_SOURCE: 'lead-call-reply-ring',
  noteRingEnded: jest.fn(() => Promise.resolve()),
}));
jest.mock('../services/notification-triggers', () => ({
  triggerNotification: jest.fn(() => Promise.resolve({ bellWritten: true })),
}));

const { triggerNotification } = require('../services/notification-triggers');
const twilioFailureAlerts = require('../services/twilio-failure-alerts');
const alertSpy = jest.spyOn(twilioFailureAlerts, 'alertTwilioFailure');
const { flushPendingInboundNoAnswerBurst } = require('../services/twilio-call-status-alerts');
const voiceRouter = require('../routes/twilio-voice-webhook');

const CANARY_SETTINGS_KEY = 'twilio.inbound_no_answer_canary';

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

async function flushAlerts(waitForClear = false) {
  const pending = alertSpy.mock.results.map((r) => r.value).filter(Boolean);
  await Promise.allSettled(pending);
  if (!waitForClear) return;
  for (let i = 0; i < 20; i += 1) {
    const row = await mockConn('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
    const parsed = row?.value ? JSON.parse(row.value) : null;
    if (!parsed || !Array.isArray(parsed.pendingBursts) || parsed.pendingBursts.length === 0) break;
    await new Promise((r) => setTimeout(r, 15));
  }
}

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('POST /call-status zero-duration inbound no-answer canary (PostgreSQL)', () => {
  const callStatusHandler = handlerFor('/call-status');
  const schema = `call_status_canary_${randomUUID().replaceAll('-', '')}`;
  const savedSandbox = process.env.VOICE_RELAY_SANDBOX_NUMBER;
  let admin;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Use an isolated localhost PostgreSQL database');
    }
    admin = knex({ client: 'pg', connection: process.env.DATABASE_URL });
    await admin.schema.createSchema(schema);
    for (const table of ['call_log', 'system_settings', 'twilio_alert_dedupe', 'customers', 'leads', 'notifications']) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    mockConn = knex({
      client: 'pg',
      connection: { connectionString: process.env.DATABASE_URL, application_name: schema },
      searchPath: [schema, 'public'],
      pool: { min: 0, max: 3 },
    });
    process.env.VOICE_RELAY_SANDBOX_NUMBER = '+19415550199';
  });

  afterAll(async () => {
    if (savedSandbox === undefined) delete process.env.VOICE_RELAY_SANDBOX_NUMBER;
    else process.env.VOICE_RELAY_SANDBOX_NUMBER = savedSandbox;
    if (mockConn) await mockConn.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    triggerNotification.mockResolvedValue({ bellWritten: true });
    await mockConn('call_log').delete();
    await mockConn('system_settings').where({ key: CANARY_SETTINGS_KEY }).delete();
    await mockConn('twilio_alert_dedupe').delete();
  });

  async function seedCanaryState(state) {
    await mockConn('system_settings')
      .insert({
        key: CANARY_SETTINGS_KEY,
        value: JSON.stringify(state),
        category: 'notifications',
      })
      .onConflict('key')
      .merge(['value']);
  }

  function postStatus(sid, overrides = {}) {
    return callStatusHandler({
      body: {
        CallSid: sid,
        CallStatus: 'no-answer',
        Direction: 'inbound',
        CallDuration: '0',
        Duration: '0',
        From: '+15555550101',
        To: '+19414910407',
        ...overrides,
      },
    }, mockRes());
  }

  test('persists across restarts, sends aggregate caller-free alert once per burst, ignores errors/stale timestamps, and rearms below 3', async () => {
    // Error-bearing calls alert immediately and do NOT seed the clean canary.
    await postStatus('CA_err_1', { ErrorCode: '13224', From: '+15555550111' });
    await postStatus('CA_err_2', { ErrorCode: '13224', From: '+15555550112' });
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    triggerNotification.mockClear();

    // Delayed callback from 2 hours ago is excluded from the 30m window.
    await postStatus('CA_stale_1', { Timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toUTCString() });

    // Two clean calls stay silent; persisted row survives restarts.
    await postStatus('CA_b1_1');
    await postStatus('CA_b1_2');
    await flushAlerts();
    expect(triggerNotification).not.toHaveBeenCalled();

    // Third clean call trips one aggregate caller-free burst bell.
    await postStatus('CA_b1_3');
    await flushAlerts(true);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    const firstPayload = triggerNotification.mock.calls[0][1];
    expect(firstPayload.customerId).toBeNull();
    expect(firstPayload.fromPhone).toBeNull();
    expect(firstPayload.link).toBe('/admin/communications');

    // Fourth call in the same active burst emits no second bell.
    await postStatus('CA_b1_4');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(1);

    // Aging CA_b1_1 past 30m leaves only 2 surviving calls before CA_b2_1 lands -> rearms.
    const now = Date.now();
    await seedCanaryState({
      activeBurstKey: 'CA_b1_3',
      pendingBursts: [],
      recent: [
        { sid: 'CA_b1_1', atMs: now - 31 * 60 * 1000 },
        { sid: 'CA_b1_2', atMs: now - 10 * 60 * 1000 },
        { sid: 'CA_b1_3', atMs: now - 5 * 60 * 1000 },
      ],
    });
    await postStatus('CA_b2_1');
    await flushAlerts(true);
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls[1][1].dedupeKey).not.toBe(firstPayload.dedupeKey);
  });

  test('recovers failed threshold delivery via flushPendingInboundNoAnswerBurst without replaying the callback', async () => {
    const now = Date.now();
    await seedCanaryState({
      activeBurstKey: null,
      pendingBursts: [],
      recent: [
        { sid: 'CA_rec_1', atMs: now - 5 * 60 * 1000 },
        { sid: 'CA_rec_2', atMs: now - 3 * 60 * 1000 },
      ],
    });

    // Threshold dispatch fails -> twilio_alert_dedupe releases its claim and pendingBursts persists.
    triggerNotification.mockRejectedValueOnce(new Error('transient notification outage'));
    await postStatus('CA_rec_3');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(1);

    // Periodic flush recovers delivery with no fourth callback and clears pendingBursts.
    triggerNotification.mockResolvedValueOnce({ bellWritten: true });
    const flushed = await flushPendingInboundNoAnswerBurst();
    expect(flushed).toEqual({ flushed: 1 });
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls[0][1].dedupeKey).toBe(triggerNotification.mock.calls[1][1].dedupeKey);

    // Subsequent flush is a no-op.
    const second = await flushPendingInboundNoAnswerBurst();
    expect(second).toEqual({ flushed: 0 });
    expect(triggerNotification).toHaveBeenCalledTimes(2);
  });
});
