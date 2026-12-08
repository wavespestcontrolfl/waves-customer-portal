/**
 * Real PostgreSQL proof for POST /api/webhooks/twilio/call-status zero-duration
 * inbound no-answer burst detection and alert dedupe/retry recovery.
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
  triggerNotification: jest.fn(() => Promise.resolve({ id: 'notif-fixture' })),
}));

const { triggerNotification } = require('../services/notification-triggers');
const twilioFailureAlerts = require('../services/twilio-failure-alerts');
const alertSpy = jest.spyOn(twilioFailureAlerts, 'alertTwilioFailure');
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

async function flushAlerts() {
  const pending = alertSpy.mock.results.map((r) => r.value).filter(Boolean);
  await Promise.allSettled(pending);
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
    for (const table of ['call_log', 'twilio_alert_dedupe', 'customers', 'leads', 'notifications']) {
      await admin.raw(`CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)`, [schema, table, table]);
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
    triggerNotification.mockResolvedValue({ id: 'notif-fixture' });
    await mockConn('call_log').delete();
    await mockConn('twilio_alert_dedupe').delete();
  });

  async function seedInboundNoAnswer(sid, minutesAgo, overrides = {}) {
    const at = new Date(Date.now() - minutesAgo * 60 * 1000);
    await mockConn('call_log').insert({
      direction: 'inbound',
      from_phone: '+15555550101',
      to_phone: '+19414910407',
      twilio_call_sid: sid,
      status: 'no-answer',
      duration_seconds: 0,
      created_at: at,
      updated_at: at,
      ...overrides,
    });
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

  test('persists across restarts, dedupes ongoing burst, rearms for a second burst, and ignores sandbox/non-zero rows', async () => {
    // Noise rows that must NOT count toward the 3-in-30m burst canary.
    await seedInboundNoAnswer('CA_sandbox_001', 5, { source: 'voice_relay_sandbox' });
    await seedInboundNoAnswer('CA_tech_001', 4, { source: 'tech_voice' });
    await seedInboundNoAnswer('CA_nonzero_001', 3, { duration_seconds: 12 });

    // Two pre-existing rows (e.g. written before a restart) -> 2nd stays silent.
    await seedInboundNoAnswer('CA_b1_1', 10);
    await postStatus('CA_b1_2');
    await flushAlerts();
    expect(triggerNotification).not.toHaveBeenCalled();

    // Third call within 30m trips the burst canary once.
    await postStatus('CA_b1_3');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    const burstKey1 = triggerNotification.mock.calls[0][1].dedupeKey;

    // Fourth call 1 minute later shares the same burst anchor -> deduped in Postgres.
    await postStatus('CA_b1_4');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(1);

    // Backdate burst 1 to 43..45 min ago, then land a second burst now -> rearms and rings.
    const oldMs = Date.now() - 45 * 60 * 1000;
    for (const [idx, sid] of ['CA_b1_1', 'CA_b1_2', 'CA_b1_3', 'CA_b1_4'].entries()) {
      await mockConn('call_log').where('twilio_call_sid', sid)
        .update({ created_at: new Date(oldMs + idx * 60 * 1000) });
    }
    await seedInboundNoAnswer('CA_b2_1', 2);
    await seedInboundNoAnswer('CA_b2_2', 1);
    await postStatus('CA_b2_3');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls[1][1].dedupeKey).not.toBe(burstKey1);
  });

  test('recovers burst notification delivery when a webhook retry follows a failed dispatch', async () => {
    await seedInboundNoAnswer('CA_rec_1', 5);
    await seedInboundNoAnswer('CA_rec_2', 3);

    // First attempt fails during triggerNotification -> twilio_alert_dedupe releases its claim.
    triggerNotification.mockRejectedValueOnce(new Error('transient notification outage'));
    await postStatus('CA_rec_3');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(1);

    // Webhook retry of CA_rec_3 hits the same burst key and succeeds.
    triggerNotification.mockResolvedValueOnce({ id: 'notif-recovered' });
    await postStatus('CA_rec_3');
    await flushAlerts();
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls[0][1].dedupeKey).toBe(triggerNotification.mock.calls[1][1].dedupeKey);
  });
});
