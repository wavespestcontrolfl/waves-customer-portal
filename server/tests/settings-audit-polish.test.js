const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  fn.fn = { now: jest.fn(() => 'NOW()') };
  return fn;
});

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'admin-1';
    req.adminRole = 'admin';
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async () => {}),
}));

jest.mock('../services/push-notifications', () => ({
  status: jest.fn(() => ({ available: true, configured: true })),
  sendToAdminUser: jest.fn(async () => ({ sent: 1, subscriptions: 1 })),
}));

jest.mock('../services/voice-agent/relay-server', () => ({
  isRelayAttached: jest.fn(() => false),
}));

jest.mock('../services/scheduling/blackout-dates', () => ({
  WEEKLY_DAYS_OFF_KEY: 'schedule_weekly_days_off',
  getWeeklyDaysOff: jest.fn(async () => [0]),
  getClosedHolidays: jest.fn(async () => ['christmas']),
  lockClosureState: jest.fn(async () => {}),
  getBlackoutLayers: jest.fn(async () => ({})),
  expandWeeklyDaysOff: jest.fn(() => []),
}));

jest.mock('../services/scheduling/departure-time', () => ({
  DEPARTURE_TIME_KEY: 'schedule_day_departure_time',
  EARLIEST_DEPARTURE_MINUTES: 360,
  LATEST_DEPARTURE_MINUTES: 480,
  DEPARTURE_STEP_MINUTES: 15,
  parseDepartureTime: jest.fn((raw) => (raw === '07:15' ? 435 : null)),
  formatDepartureTime: jest.fn((m) => (m === 435 ? '07:15' : '07:30')),
  readDepartureSetting: jest.fn(async () => ({ saved: true, minutes: 450 })),
  effectiveDepartureMinutes: jest.fn(() => 450),
}));

const prevVoiceGateAtLoad = process.env.GATE_VOICE_AI_AGENT;
process.env.GATE_VOICE_AI_AGENT = 'true';

const db = require('../models/db');
const { recordAuditEvent } = require('../services/audit-log');
const PushService = require('../services/push-notifications');
const { isRelayAttached } = require('../services/voice-agent/relay-server');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const adminPushRouter = require('../routes/admin-push');
const adminSettingsRouter = require('../routes/admin-settings');
const adminRevenueRouter = require('../routes/admin-revenue');
const adminScheduleRouter = require('../routes/admin-schedule');

async function withServer(mountPath, router, run) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    return await run(`http://127.0.0.1:${port}${mountPath}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeQuery(result) {
  const chain = {
    where: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    first: jest.fn(async () => result),
    update: jest.fn(async () => 1),
    del: jest.fn(async () => 1),
    insert: jest.fn(() => ({
      onConflict: jest.fn(() => ({
        merge: jest.fn(() => ({
          returning: jest.fn(async () => [result]),
        })),
      })),
    })),
  };
  return chain;
}

describe('Settings audit polish (PR C)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    isRelayAttached.mockReturnValue(false);
  });

  afterAll(() => {
    if (prevVoiceGateAtLoad === undefined) delete process.env.GATE_VOICE_AI_AGENT;
    else process.env.GATE_VOICE_AI_AGENT = prevVoiceGateAtLoad;
  });

  test('#12 test push uses /admin/today/more#notifications', async () => {
    await withServer('/api/admin/push', adminPushRouter, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      expect(PushService.sendToAdminUser).toHaveBeenCalledWith(
        'admin-1',
        expect.objectContaining({ url: '/admin/today/more#notifications' }),
      );
    });
  });

  test('#12 every key in OWNER_QUIET_MUTED_PUSH_KEYS exists in TRIGGER_REGISTRY', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../client/src/components/admin/PushSettingsV2.jsx'),
      'utf8',
    );
    const match = src.match(/OWNER_QUIET_MUTED_PUSH_KEYS = new Set\(\[([\s\S]*?)\]\)/);
    expect(match).not.toBeNull();
    const keys = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(0);
    const missing = keys.filter((k) => !TRIGGER_REGISTRY[k]);
    expect(missing).toEqual([]);
  });

  test('#13 call-routing/status uses voice webhook endpoint validation', async () => {
    const prevPortal = process.env.PUBLIC_PORTAL_URL;
    const prevVoiceGate = process.env.GATE_VOICE_AI_AGENT;
    process.env.PUBLIC_PORTAL_URL = 'https://portal.example.com';
    process.env.GATE_VOICE_AI_AGENT = 'true';
    try {
      await withServer('/api/admin/settings', adminSettingsRouter, async (baseUrl) => {
        // Arbitrary non-phone text is NOT configured
        db.mockImplementation(() => makeQuery({ value: JSON.stringify({ agentEndpoint: 'https://not-a-phone', aiAnswersFirst: true }) }));
        let res = await fetch(`${baseUrl}/call-routing/status`);
        let body = await res.json();
        expect(body.agentConfigured).toBe(false);
        expect(body.effectiveMode).toBe('no_endpoint');
        expect(body.answersFirstActiveNow).toBe(false);

        // Untrusted wss host is NOT configured even when relay is attached
        isRelayAttached.mockReturnValue(true);
        db.mockImplementation(() => makeQuery({ value: JSON.stringify({ agentEndpoint: 'wss://evil.example/ws/voice-agent' }) }));
        res = await fetch(`${baseUrl}/call-routing/status`);
        body = await res.json();
        expect(body.agentConfigured).toBe(false);
        expect(body.effectiveMode).toBe('no_endpoint');

        // Trusted wss endpoint when relay is NOT attached is NOT configured
        isRelayAttached.mockReturnValue(false);
        db.mockImplementation(() => makeQuery({ value: JSON.stringify({ agentEndpoint: 'wss://portal.example.com/ws/voice-agent' }) }));
        res = await fetch(`${baseUrl}/call-routing/status`);
        body = await res.json();
        expect(body.agentConfigured).toBe(false);

        // Trusted wss endpoint when relay IS attached IS configured
        isRelayAttached.mockReturnValue(true);
        res = await fetch(`${baseUrl}/call-routing/status`);
        body = await res.json();
        expect(body.agentConfigured).toBe(true);
        expect(body.effectiveMode).toBe('backstop_on_no_answer');

        // Valid PSTN number IS configured
        isRelayAttached.mockReturnValue(false);
        db.mockImplementation(() => makeQuery({ value: JSON.stringify({ agentEndpoint: '+19415551234' }) }));
        res = await fetch(`${baseUrl}/call-routing/status`);
        body = await res.json();
        expect(body.agentConfigured).toBe(true);
      });
    } finally {
      if (prevPortal === undefined) delete process.env.PUBLIC_PORTAL_URL;
      else process.env.PUBLIC_PORTAL_URL = prevPortal;
      if (prevVoiceGate === undefined) delete process.env.GATE_VOICE_AI_AGENT;
      else process.env.GATE_VOICE_AI_AGENT = prevVoiceGate;
    }
  });

  test('#13 call-routing/reset preserves daytimeOverflowSec and v2StagedPickup', async () => {
    let persistedValue = null;
    db.mockImplementation(() => ({
      where: jest.fn(() => ({
        first: jest.fn(async () => ({
          value: JSON.stringify({
            agentEndpoint: '+19415551234',
            ringTimeoutSec: 45,
            daytimeOverflowSec: 22,
            v2StagedPickup: true,
          }),
        })),
      })),
      insert: jest.fn((row) => {
        persistedValue = JSON.parse(row.value);
        return {
          onConflict: jest.fn(() => ({
            merge: jest.fn(async () => 1),
          })),
        };
      }),
    }));

    await withServer('/api/admin/settings', adminSettingsRouter, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/call-routing/reset`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.config.agentEndpoint).toBe('');
      expect(body.config.ringTimeoutSec).toBe(30);
      expect(body.config.daytimeOverflowSec).toBe(22);
      expect(body.config.v2StagedPickup).toBe(true);
      expect(persistedValue.daytimeOverflowSec).toBe(22);
      expect(persistedValue.v2StagedPickup).toBe(true);
    });
  });

  test('#10 records audit events for blackout add/remove (without reason text), weekly days off, holidays, day start, and operating costs', async () => {
    const trx = jest.fn(() => makeQuery({ id: '11111111-1111-1111-1111-111111111111', date: '2026-12-25', reason: 'Jane Doe 555-1234' }));
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction.mockImplementation(async (cb) => cb(trx));
    db.mockImplementation(() => makeQuery({ id: 'fin-1', effective_date: '2026-12-21', ovh_rent: 1000 }));

    await withServer('/api/admin/schedule', adminScheduleRouter, async (baseUrl) => {
      await fetch(`${baseUrl}/blackout-dates/weekly`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ daysOff: [0, 6] }),
      });
      await fetch(`${baseUrl}/blackout-dates/holidays`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ closed: ['christmas'] }),
      });
      await fetch(`${baseUrl}/departure-time`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ departureTime: '07:15' }),
      });
      await fetch(`${baseUrl}/blackout-dates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: '2026-12-25', reason: 'Jane Doe 555-1234' }),
      });
      await fetch(`${baseUrl}/blackout-dates/11111111-1111-1111-1111-111111111111`, {
        method: 'DELETE',
      });
    });

    await withServer('/api/admin/revenue', adminRevenueRouter, async (baseUrl) => {
      await fetch(`${baseUrl}/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ovhRent: 1200 }),
      });
    });

    const actions = recordAuditEvent.mock.calls.map(([arg]) => arg.action);
    expect(actions).toEqual(expect.arrayContaining([
      'scheduling.blackout_dates.weekly_update',
      'scheduling.blackout_dates.holidays_update',
      'scheduling.departure_time.update',
      'scheduling.blackout_dates.add',
      'scheduling.blackout_dates.remove',
      'finance.operating_costs.update',
    ]));

    // Privacy invariant: blackout reason text must NEVER be written to audit_log metadata.
    const serialized = JSON.stringify(recordAuditEvent.mock.calls);
    expect(serialized).not.toContain('Jane Doe');
    expect(serialized).not.toContain('555-1234');
    const addCall = recordAuditEvent.mock.calls.find(([arg]) => arg.action === 'scheduling.blackout_dates.add')[0];
    expect(addCall.metadata).toEqual({ date: '2026-12-25', hasReason: true });
  });
});
