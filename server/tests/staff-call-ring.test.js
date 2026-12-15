'use strict';

/**
 * Staff Call Ring toggle (separate `staff_call_ring` system_settings key).
 * Covers:
 * - Default-on behavior when `staff_call_ring` is absent (= exact env list)
 * - Pausing a staff phone filters it out of all 4 voice webhook ring paths AND
 *   weekday CALL text-reply rings (lead-call-reply-ring.js)
 * - Staff identity / CSR attribution stays on the full env list so a paused
 *   staff member calling in is never treated as a customer/lead
 * - Floor guard: cannot pause the last active phone (HTTP 400 + runtime fail-open)
 * - Resilience: 30s cache serves last known paused set on transient DB failure;
 *   cold-start DB failure defaults to full env list
 * - Admin routes: GET/PUT /api/admin/settings/call-routing/staff-ring + audit_log
 *   and isolation from PUT/POST /api/admin/settings/call-routing(/reset)
 */

const http = require('http');
const express = require('express');

const ADAM = '+19415550101';
const VIRGINIA = '+19415550102';
const CALLER = '+19415550199';
const MAIN_LINE = '+19412975749';

const store = new Map();
const auditEvents = [];
const lockCalls = [];
let dbFailNext = false;

function makeQuery(table) {
  const filters = {};
  const q = {
    where(arg) {
      if (arg && typeof arg === 'object') Object.assign(filters, arg);
      return q;
    },
    whereNull() { return q; },
    whereRaw() { return q; },
    orderBy() { return q; },
    limit() { return q; },
    select() { return q; },
    first() {
      if (table === 'system_settings') {
        if (dbFailNext) {
          dbFailNext = false;
          return Promise.reject(Object.assign(new Error('pg down'), { code: 'ECONNREFUSED' }));
        }
        return Promise.resolve(store.get(filters.key) || null);
      }
      return Promise.resolve(null);
    },
    insert(row) {
      return {
        onConflict() {
          return {
            merge(patch) {
              if (table === 'system_settings') {
                store.set(row.key, { ...row, ...patch });
              }
              return Promise.resolve(1);
            },
            ignore() { return Promise.resolve([]); },
          };
        },
      };
    },
    update() { return Promise.resolve(1); },
  };
  return q;
}

const mockDb = jest.fn((table) => makeQuery(table));
mockDb.raw = jest.fn((sql, bindings) => {
  if (String(sql).includes('pg_advisory_xact_lock')) lockCalls.push(bindings);
  return { __raw: sql, bindings };
});
mockDb.transaction = jest.fn(async (fn) => {
  const trx = (table) => makeQuery(table);
  trx.raw = mockDb.raw;
  return fn(trx);
});

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'tech-admin-1';
    req.techRole = 'admin';
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async (evt) => { auditEvents.push(evt); }),
}));
jest.mock('../services/messaging/inbound-dedupe', () => ({
  tryClaimInboundWebhook: jest.fn(async () => ({ firstDelivery: true, owned: true })),
  releaseInboundWebhook: jest.fn(async () => {}),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(async () => {}),
  syncVoiceMessageForCall: jest.fn(async () => {}),
}));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(async () => {}),
  isFailureStatus: jest.fn(() => false),
}));
jest.mock('../services/twilio-call-status-alerts', () => ({
  maybeNotifyCallStatusFailure: jest.fn(async () => {}),
}));
jest.mock('../services/call-screen-pop', () => ({
  notifyInboundCallScreenPop: jest.fn(async () => {}),
}));
jest.mock('../services/call-conference-path', () => ({
  admitsConferencePath: jest.fn(() => false),
  stashCallToken: jest.fn(),
  takeCallToken: jest.fn(() => null),
  claimStart: jest.fn(async () => ({ claim: 'claimed', state: {} })),
  placeStaffLegs: jest.fn(async () => ['CA111']),
  scheduleNoAnswerBackstop: jest.fn(),
  roomFor: jest.fn((sid) => `waves-${sid}`),
  errorCode: jest.fn((e) => e?.code || 'err'),
  conferenceDialOutcome: jest.fn(async () => ({ status: 'no-answer', duration: 0, accepted: false })),
  updateState: jest.fn(async () => 1),
}));

const staffCallRing = require('../services/staff-call-ring');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const adminSettingsRouter = require('../routes/admin-settings');
const voiceRouter = require('../routes/twilio-voice-webhook');
const conferencePath = require('../services/call-conference-path');
const leadCallReplyRing = require('../services/lead-call-reply-ring');
const { pickInitialStaffTarget } = leadCallReplyRing._test;

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use('/api/admin/settings', adminSettingsRouter);
app.use('/api/webhooks/twilio', voiceRouter);

let server;
let baseUrl;

async function httpJson(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function httpForm(path, formObj) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(formObj).toString(),
  });
  return { status: res.status, text: await res.text() };
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const SAVED_ENV = {};
const ENV_KEYS = [
  'WAVES_FALLBACK_FORWARD_NUMBERS',
  'WAVES_CSR_NUMBER_MAP',
  'ADAM_PHONE',
  'VIRGINIA_PHONE',
  'GATE_TWILIO_VOICE',
  'GATE_LEAD_CALL_FALLBACK',
  'GATE_CALL_PRECONNECT_SCREEN',
  'GATE_VOICE_AI_AGENT',
  'GATE_STAFF_FORWARD_INTERNAL_CALLER_ID',
];

beforeEach(() => {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
  process.env.WAVES_FALLBACK_FORWARD_NUMBERS = `${ADAM},${VIRGINIA}`;
  process.env.WAVES_CSR_NUMBER_MAP = `${ADAM}:Adam,${VIRGINIA}:Virginia`;
  process.env.ADAM_PHONE = ADAM;
  delete process.env.VIRGINIA_PHONE;
  process.env.GATE_TWILIO_VOICE = 'true';
  process.env.GATE_LEAD_CALL_FALLBACK = 'true';
  process.env.GATE_CALL_PRECONNECT_SCREEN = 'false';
  process.env.GATE_VOICE_AI_AGENT = 'false';
  delete process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID;

  store.clear();
  auditEvents.length = 0;
  lockCalls.length = 0;
  dbFailNext = false;
  staffCallRing._test.resetCache();
  jest.clearAllMocks();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  staffCallRing._test.resetCache();
});

describe('staff-call-ring service', () => {
  test('default ON when staff_call_ring key is absent returns exact env ring list', async () => {
    const active = await staffCallRing.getActiveForwardNumbers(mockDb);
    expect(active).toEqual([ADAM, VIRGINIA]);
  });

  test('pausing Virginia filters her out while keeping staff identity and CSR map intact', async () => {
    await staffCallRing.updateStaffRingToggle({ phone: VIRGINIA, enabled: false, conn: mockDb });

    expect(await staffCallRing.getActiveForwardNumbers(mockDb)).toEqual([ADAM]);
    expect(await staffCallRing.isForwardNumberPaused(VIRGINIA, mockDb)).toBe(true);
    expect(await staffCallRing.isForwardNumberPaused(ADAM, mockDb)).toBe(false);

    // Staff identity MUST keep paused numbers so a paused Virginia calling in is never treated as a customer/lead.
    expect(TWILIO_NUMBERS.isStaffForwardE164(VIRGINIA)).toBe(true);
    expect(staffCallRing.getConfiguredForwardNumbers()).toEqual([ADAM, VIRGINIA]);
    expect(staffCallRing.getCsrNumberMap().get(VIRGINIA)).toBe('Virginia');
  });

  test('warm last-known paused set is served on transient DB error (never re-adds phone on a plane)', async () => {
    await staffCallRing.updateStaffRingToggle({ phone: VIRGINIA, enabled: false, conn: mockDb });

    dbFailNext = true;
    const active = await staffCallRing.getActiveForwardNumbers(mockDb);
    expect(active).toEqual([ADAM]);
  });

  test('reads DB immediately on every lookup so toggles apply across processes with zero stale window', async () => {
    expect(await staffCallRing.getActiveForwardNumbers(mockDb)).toEqual([ADAM, VIRGINIA]);
    expect(await staffCallRing.isForwardNumberPaused(ADAM, mockDb)).toBe(false);

    // Another server process writes a pause directly to system_settings in DB.
    store.set(staffCallRing.STAFF_CALL_RING_KEY, {
      key: staffCallRing.STAFF_CALL_RING_KEY,
      value: JSON.stringify({ pausedNumbers: [ADAM] }),
      updated_at: new Date(),
    });

    // Immediate next read in this process sees the DB write without waiting for any TTL.
    expect(await staffCallRing.getActiveForwardNumbers(mockDb)).toEqual([VIRGINIA]);
    expect(await staffCallRing.isForwardNumberPaused(ADAM, mockDb)).toBe(true);
  });

  test('all-paused recovery is shared by getActiveForwardNumbers, getEffectivePausedForwardNumbers, and isForwardNumberPaused', async () => {
    store.set(staffCallRing.STAFF_CALL_RING_KEY, {
      key: staffCallRing.STAFF_CALL_RING_KEY,
      value: JSON.stringify({ pausedNumbers: [ADAM, VIRGINIA] }),
      updated_at: new Date(),
    });

    expect(await staffCallRing.getActiveForwardNumbers(mockDb)).toEqual([ADAM, VIRGINIA]);
    expect(await staffCallRing.getEffectivePausedForwardNumbers(mockDb)).toEqual([]);
    expect(await staffCallRing.isForwardNumberPaused(ADAM, mockDb)).toBe(false);
    expect(await staffCallRing.isForwardNumberPaused(VIRGINIA, mockDb)).toBe(false);

    // Stored numbers no longer in WAVES_FALLBACK_FORWARD_NUMBERS are ignored so removed phones never stay invisibly paused.
    const removedPhone = '+19415550177';
    store.set(staffCallRing.STAFF_CALL_RING_KEY, {
      key: staffCallRing.STAFF_CALL_RING_KEY,
      value: JSON.stringify({ pausedNumbers: [removedPhone] }),
      updated_at: new Date(),
    });
    expect(await staffCallRing.getEffectivePausedForwardNumbers(mockDb)).toEqual([]);
    expect(await staffCallRing.isForwardNumberPaused(removedPhone, mockDb)).toBe(false);
  });

  test('cold-start DB error falls back to full env ring list so incoming calls still ring', async () => {
    dbFailNext = true;
    const active = await staffCallRing.getActiveForwardNumbers(mockDb);
    expect(active).toEqual([ADAM, VIRGINIA]);
  });

  test('coalesces concurrent DB reads into one single-flight Knex thenable execution with cancellable timeout and prevents stale reads overwriting newer commits', async () => {
    let queryCount = 0;
    let thenCount = 0;
    const timeoutCalls = [];
    const resolvers = [];
    const stubConn = jest.fn(() => {
      queryCount += 1;
      const qb = {
        where: () => qb,
        first: () => {
          const thenable = {
            timeout: (ms, opts) => { timeoutCalls.push({ ms, opts }); return thenable; },
            then: (onFulfilled, onRejected) => {
              thenCount += 1;
              return new Promise((resolve, reject) => {
                resolvers.push({ resolve, reject });
              }).then(onFulfilled, onRejected);
            },
          };
          return thenable;
        },
      };
      return qb;
    });

    // Two concurrent lookups share one Knex query and invoke .then() exactly ONCE.
    const p1 = staffCallRing.getActiveForwardNumbers(stubConn);
    const p2 = staffCallRing.getActiveForwardNumbers(stubConn);
    await Promise.resolve();
    expect(queryCount).toBe(1);
    expect(thenCount).toBe(1);
    expect(timeoutCalls).toEqual([{ ms: staffCallRing.DB_READ_TIMEOUT_MS, opts: { cancel: true } }]);

    // Commit a newer pause state while the pre-update read is still in flight.
    staffCallRing._test.setCachedPausedNumbers([VIRGINIA], stubConn);

    // A lookup started AFTER the commit starts a fresh DB read instead of reusing the stale in-flight read.
    const pAfter = staffCallRing.getActiveForwardNumbers(stubConn);
    await Promise.resolve();
    expect(queryCount).toBe(2);
    expect(thenCount).toBe(2);

    // Resolve the stale pre-commit read (all-active) AFTER commit: it must NOT overwrite the newer [VIRGINIA] fallback cache.
    resolvers[0].resolve({ value: JSON.stringify({ pausedNumbers: [] }) });
    await Promise.all([p1, p2]);

    // Fail the post-commit read so it falls back to the cached last-known state — must still be [VIRGINIA], not stale [].
    resolvers[1].reject(new Error('pg down'));
    expect(await pAfter).toEqual([ADAM]);
  });

  test('runtime floor guard fails open if stored row pauses every configured number', () => {
    const active = staffCallRing.filterActiveForwardNumbers([ADAM, VIRGINIA], [ADAM, VIRGINIA]);
    expect(active).toEqual([ADAM, VIRGINIA]);
  });

  test('invalid forwarding entries are ignored by staffNumberE164 and cannot defeat last-active safeguard', async () => {
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = `${ADAM},not-a-phone,4419415550142,941-555-0142 x12`;
    expect(staffCallRing.getConfiguredForwardNumbers()).toEqual([ADAM]);

    const res = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: ADAM,
      enabled: false,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/at least one phone/i);
  });

  test('all-paused recovery normalizes stale all-paused row under lock so admin switches stay usable', async () => {
    // Simulate env removing a 3rd active phone, leaving every remaining configured number paused in DB.
    store.set(staffCallRing.STAFF_CALL_RING_KEY, {
      key: staffCallRing.STAFF_CALL_RING_KEY,
      value: JSON.stringify({ pausedNumbers: [ADAM, VIRGINIA] }),
      updated_at: new Date(),
    });

    const getRes = await httpJson('GET', '/api/admin/settings/call-routing/staff-ring');
    expect(getRes.status).toBe(200);
    expect(getRes.body.activeCount).toBe(2);
    expect(getRes.body.staff.every((m) => m.enabled && m.canToggleOff)).toBe(true);

    // Pausing Virginia should succeed against the normalized active state instead of rejecting with 400.
    const putRes = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: VIRGINIA,
      enabled: false,
    });
    expect(putRes.status).toBe(200);
    expect(putRes.body.activeCount).toBe(1);
    expect(putRes.body.pausedCount).toBe(1);
    expect(putRes.body.staff.find((m) => m.phone === ADAM).enabled).toBe(true);
    expect(putRes.body.staff.find((m) => m.phone === VIRGINIA).enabled).toBe(false);
  });

  test('lead-call-reply-ring honors Virginia and Adam pause states without bypassing gate, office hours, or booked callbacks', () => {
    const tuesdayNoonET = new Date('2026-12-15T17:00:00Z');
    const tuesday6pmET = new Date('2026-12-15T23:00:00Z');

    const activeTarget = pickInitialStaffTarget(tuesdayNoonET, process.env, {
      allowVirginiaFallback: true,
      virginiaPaused: false,
      adamPaused: false,
    });
    expect(activeTarget).toMatchObject({ unavailable: false, ringStage: 'virginia', bridgePhone: VIRGINIA, fallbackPhone: ADAM });

    const virginiaPausedTarget = pickInitialStaffTarget(tuesdayNoonET, process.env, {
      allowVirginiaFallback: true,
      virginiaPaused: true,
      adamPaused: false,
    });
    expect(virginiaPausedTarget).toMatchObject({ unavailable: false, ringStage: 'adam', bridgePhone: ADAM, fallbackPhone: null });

    const adamPausedWeekday = pickInitialStaffTarget(tuesdayNoonET, process.env, {
      allowVirginiaFallback: true,
      virginiaPaused: false,
      adamPaused: true,
    });
    expect(adamPausedWeekday).toMatchObject({ unavailable: false, ringStage: 'virginia', bridgePhone: VIRGINIA, fallbackPhone: null });

    // Pausing Adam NEVER bypasses Virginia's booked-callback boundary, office hours, or feature gate, and NEVER dials paused Adam.
    const adamPausedBooked = pickInitialStaffTarget(tuesdayNoonET, process.env, {
      allowVirginiaFallback: false,
      virginiaPaused: false,
      adamPaused: true,
    });
    expect(adamPausedBooked).toMatchObject({ unavailable: true, bridgePhone: null, fallbackPhone: null });

    const adamPausedAfterHours = pickInitialStaffTarget(tuesday6pmET, process.env, {
      allowVirginiaFallback: true,
      virginiaPaused: false,
      adamPaused: true,
    });
    expect(adamPausedAfterHours).toMatchObject({ unavailable: true, bridgePhone: null, fallbackPhone: null });

    process.env.GATE_LEAD_CALL_FALLBACK = 'false';
    const adamPausedGateOff = pickInitialStaffTarget(tuesdayNoonET, process.env, {
      allowVirginiaFallback: true,
      virginiaPaused: false,
      adamPaused: true,
    });
    expect(adamPausedGateOff).toMatchObject({ unavailable: true, bridgePhone: null, fallbackPhone: null });
  });
});

describe('Admin API /api/admin/settings/call-routing/staff-ring', () => {
  test('GET returns configured staff with server-computed enabled and canToggleOff flags', async () => {
    const res = await httpJson('GET', '/api/admin/settings/call-routing/staff-ring');
    expect(res.status).toBe(200);
    expect(res.body.activeCount).toBe(2);
    expect(res.body.pausedCount).toBe(0);
    expect(res.body.staff).toEqual([
      { phone: ADAM, label: 'Adam', phoneLast4: '0101', enabled: true, canToggleOff: true },
      { phone: VIRGINIA, label: 'Virginia', phoneLast4: '0102', enabled: true, canToggleOff: true },
    ]);
  });

  test('PUT pauses Virginia under advisory lock, logs masked audit event, and locks Adam as last active phone', async () => {
    const res = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: VIRGINIA,
      enabled: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.activeCount).toBe(1);
    expect(res.body.pausedCount).toBe(1);
    expect(res.body.staff).toEqual([
      { phone: ADAM, label: 'Adam', phoneLast4: '0101', enabled: true, canToggleOff: false },
      { phone: VIRGINIA, label: 'Virginia', phoneLast4: '0102', enabled: false, canToggleOff: false },
    ]);
    expect(lockCalls).toContainEqual([staffCallRing.STAFF_CALL_RING_KEY]);
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0].action).toBe('communications.staff_call_ring.update');
    expect(auditEvents[0].action.length).toBeLessThanOrEqual(96);
    expect(auditEvents[0].metadata.targetPhone).toBe('***0102');

    // Refuses pausing the last remaining active phone.
    const refuseLast = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: ADAM,
      enabled: false,
    });
    expect(refuseLast.status).toBe(400);
    expect(refuseLast.body.error).toMatch(/at least one phone/i);
  });

  test('PUT rejects unconfigured numbers and non-boolean enabled', async () => {
    const badPhone = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: '+19415559999',
      enabled: false,
    });
    expect(badPhone.status).toBe(400);

    const badBool = await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', {
      phone: VIRGINIA,
      enabled: 'false',
    });
    expect(badBool.status).toBe(400);
  });

  test('saving or resetting call_routing AI config never clobbers staff_call_ring', async () => {
    expect((await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', { phone: VIRGINIA, enabled: false })).status).toBe(200);
    expect((await httpJson('PUT', '/api/admin/settings/call-routing', { config: { ringTimeoutSec: 25 } })).status).toBe(200);
    expect((await httpJson('POST', '/api/admin/settings/call-routing/reset')).status).toBe(200);

    const after = await httpJson('GET', '/api/admin/settings/call-routing/staff-ring');
    expect(after.status).toBe(200);
    expect(after.body.pausedCount).toBe(1);
    expect(after.body.staff.find((m) => m.phone === VIRGINIA).enabled).toBe(false);
  });
});

describe('Voice webhook ring paths honor staff_call_ring pauses', () => {
  test('POST /voice dials both Adam and Virginia when unpaused, and only Adam when Virginia is paused', async () => {
    const before = await httpForm('/api/webhooks/twilio/voice', {
      CallSid: 'CA000000000000000000000000000001',
      From: CALLER,
      To: MAIN_LINE,
      CallStatus: 'ringing',
      Direction: 'inbound',
    });
    expect(before.status).toBe(200);
    expect(before.text).toContain(ADAM);
    expect(before.text).toContain(VIRGINIA);

    expect((await httpJson('PUT', '/api/admin/settings/call-routing/staff-ring', { phone: VIRGINIA, enabled: false })).status).toBe(200);

    const after = await httpForm('/api/webhooks/twilio/voice', {
      CallSid: 'CA000000000000000000000000000002',
      From: CALLER,
      To: MAIN_LINE,
      CallStatus: 'ringing',
      Direction: 'inbound',
    });
    expect(after.status).toBe(200);
    expect(after.text).toContain(ADAM);
    expect(after.text).not.toContain(VIRGINIA);
  });

  test('POST /conference-enter passes only active numbers to placeStaffLegs', async () => {
    conferencePath.admitsConferencePath.mockReturnValue(true);
    await staffCallRing.updateStaffRingToggle({ phone: VIRGINIA, enabled: false, conn: mockDb });

    const res = await httpForm('/api/webhooks/twilio/conference-enter?ring=25', {
      CallSid: 'CA000000000000000000000000000003',
      From: CALLER,
      To: MAIN_LINE,
    });

    expect(res.status).toBe(200);
    expect(conferencePath.placeStaffLegs).toHaveBeenCalledWith(expect.objectContaining({
      numbers: [ADAM],
    }));
  });

  test('POST /call-complete?stage=tech_line rings only active office numbers on overflow', async () => {
    await staffCallRing.updateStaffRingToggle({ phone: VIRGINIA, enabled: false, conn: mockDb });

    const res = await httpForm('/api/webhooks/twilio/call-complete?stage=tech_line', {
      CallSid: 'CA000000000000000000000000000004',
      CallStatus: 'in-progress',
      DialCallStatus: 'no-answer',
      DialCallDuration: '0',
    });

    expect(res.status).toBe(200);
    expect(res.text).toContain(ADAM);
    expect(res.text).not.toContain(VIRGINIA);
  });

  test('POST /relay-complete transfer dials only active numbers', async () => {
    await staffCallRing.updateStaffRingToggle({ phone: VIRGINIA, enabled: false, conn: mockDb });

    const res = await httpForm('/api/webhooks/twilio/relay-complete', {
      CallSid: 'CA000000000000000000000000000005',
      HandoffData: JSON.stringify({ reason: 'transfer' }),
    });

    expect(res.status).toBe(200);
    expect(res.text).toContain(ADAM);
    expect(res.text).not.toContain(VIRGINIA);
  });
});
