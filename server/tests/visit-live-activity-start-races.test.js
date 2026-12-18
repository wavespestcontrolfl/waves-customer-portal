'use strict';

// Race tests for visit-live-activity startCard:
// 1. A device reassigned to a different customer while APNs start is in flight
//    closes the session (`device_reassigned`) and broadcasts a strictly-later `end`.
// 2. A session ended concurrently (e.g. account deletion) while APNs start is in flight
//    triggers a compensating strictly-later `end` broadcast.

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/track-transitions', () => ({
  customerTrackState: (row) => row.track_state || null,
}));
jest.mock('../services/apns', () => ({
  status: jest.fn(() => ({ configured: true })),
}));
jest.mock('../services/apns-live-activity', () => ({
  createChannel: jest.fn(async () => ({ ok: true, channelId: 'chan-race-1' })),
  deleteChannel: jest.fn(async () => ({ ok: true })),
  buildPayload: jest.fn((args) => ({ aps: args })),
  start: jest.fn(),
  broadcast: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/push-notifications', () => ({
  customerPushContext: jest.fn(async (customerId) => ({ enabled: true, ids: [customerId] })),
}));
jest.mock('../services/property-notification-prefs', () => ({
  propertyTextsEnforced: jest.fn(() => false),
}));
jest.mock('../services/appointment-reminders', () => ({
  buildServiceLabel: jest.fn(async () => 'Pest Control'),
}));
jest.mock('../services/one-text-per-day', () => ({
  joinLabels: jest.fn((labels) => labels.join(', ')),
}));
jest.mock('../utils/technician-name', () => ({
  formatTechnicianForCustomer: jest.fn(() => 'Adam'),
}));

const db = require('../models/db');
const la = require('../services/apns-live-activity');
const card = require('../services/visit-live-activity');

const NOW = new Date('2026-12-15T15:00:00.000Z');
const EN_ROUTE_AT = new Date('2026-12-15T14:55:00.000Z');

function makeDb(tables) {
  let nextSessionNum = 1;
  const runTable = (table) => {
    const filters = [];
    const matched = () => (tables[table] || []).filter((row) => filters.every((f) => f(row)));
    const q = {
      where(a, b, c) {
        if (typeof a === 'function') {
          a.call(q, q);
        } else if (typeof a === 'string' && c !== undefined) {
          if (b === '>=') filters.push((r) => r[a] != null && r[a] >= c);
          else if (b === '>') filters.push((r) => r[a] != null && String(r[a]) > String(c));
          else filters.push((r) => String(r[a]) === String(c));
        } else if (typeof a === 'string') {
          filters.push((r) => String(r[a]) === String(b));
        } else if (a && typeof a === 'object') {
          filters.push((r) => Object.entries(a).every(([k, v]) => String(r[k]) === String(v)));
        }
        return q;
      },
      whereIn(col, vals) { filters.push((r) => vals.map(String).includes(String(r[col]))); return q; },
      whereNull(col) { filters.push((r) => r[col] == null); return q; },
      whereNotNull(col) { filters.push((r) => r[col] != null); return q; },
      whereBetween() { return q; },
      whereRaw() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      forUpdate() { return q; },
      select() { return q; },
      first: async () => (matched()[0] ? { ...matched()[0] } : null),
      update(patch) {
        const hit = matched();
        hit.forEach((r) => {
          const applied = { ...patch };
          if (applied.seq?.__raw === 'seq + 1') applied.seq = (r.seq || 0) + 1;
          if (applied.push_ts?.__raw) {
            applied.push_ts = Math.max((r.push_ts || 0) + 1, Number(applied.push_ts.bindings?.[0] || 0));
          }
          if (applied.ended_at?.__raw === 'COALESCE(ended_at, ?)') {
            applied.ended_at = r.ended_at || applied.ended_at.bindings[0];
          }
          if (applied.end_reason?.__raw === 'COALESCE(end_reason, ?)') {
            applied.end_reason = r.end_reason || applied.end_reason.bindings[0];
          }
          Object.assign(r, applied);
        });
        const res = Promise.resolve(hit.length);
        res.returning = async (cols) => hit.map((r) => (Array.isArray(cols)
          ? Object.fromEntries(cols.map((c) => [c, r[c]]))
          : { [cols]: r[cols] }));
        return res;
      },
      then(resolve, reject) { return Promise.resolve(matched().map((r) => ({ ...r }))).then(resolve, reject); },
    };
    return q;
  };
  runTable.raw = function raw(sql, bindings) {
    if (/INSERT INTO live_activity_sessions/i.test(sql)) {
      const id = `sess-${nextSessionNum++}`;
      tables.live_activity_sessions.push({
        id,
        stop_key: bindings[0],
        customer_id: bindings[1],
        property_id: bindings[2],
        technician_id: bindings[3],
        service_day: bindings[4],
        scheduled_service_id: bindings[5],
        member_ids: JSON.parse(bindings[6]),
        seq: 0,
        push_ts: null,
        channel_id: null,
        started_at: null,
        ended_at: null,
        end_reason: null,
        created_at: bindings[7],
        updated_at: bindings[8],
      });
      return Promise.resolve({ rows: [{ id }] });
    }
    return { __raw: sql, bindings };
  };
  runTable.transaction = async (fn) => fn(runTable);
  return runTable;
}

function baseTables() {
  return {
    scheduled_services: [{
      id: 'v1',
      customer_id: 'cust-A',
      property_id: 'prop-1',
      technician_id: 'tech-1',
      day: '2026-12-15',
      scheduled_date: '2026-12-15',
      status: 'en_route',
      track_state: 'en_route',
      en_route_at: EN_ROUTE_AT,
      arrived_at: null,
      completed_at: null,
      service_type: 'Pest Control',
    }],
    technicians: [{ id: 'tech-1', name: 'Adam' }],
    notification_prefs: [{ customer_id: 'cust-A', tech_en_route: true, appointment_notify_primary: true }],
    customers: [{ id: 'cust-A', deleted_at: null }],
    push_subscriptions: [{
      id: 'dev-1',
      customer_id: 'cust-A',
      platform: 'ios',
      role: 'customer',
      active: true,
      contact_phone_key: null,
      live_activity_start_token: 'tok-A',
      live_activity_os_major: 18,
    }],
    live_activity_sessions: [],
  };
}

describe('visit-live-activity startCard concurrent reassignment & deletion compensation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_VISIT_LIVE_ACTIVITY = 'true';
  });

  afterEach(() => {
    delete process.env.GATE_VISIT_LIVE_ACTIVITY;
  });

  test('ends session and broadcasts strictly-later APNs end if device switches customer during APNs start', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    la.start.mockImplementationOnce(async () => {
      // Simulate POST /api/push/native-subscribe reassigning the iPhone to cust-B mid-flight.
      tables.push_subscriptions[0].customer_id = 'cust-B';
      tables.push_subscriptions[0].live_activity_start_token = null;
      return { ok: true };
    });

    const outcome = await card.syncVisit('v1', { now: NOW });

    expect(outcome).toEqual({ action: 'none', reason: 'device_reassigned' });
    expect(tables.live_activity_sessions[0].end_reason).toBe('device_reassigned');
    expect(tables.live_activity_sessions[0].ended_at).toBeInstanceOf(Date);
    expect(tables.live_activity_sessions[0].seq).toBe(1);
    expect(tables.live_activity_sessions[0].push_ts).toBeGreaterThan(Math.floor(NOW.getTime() / 1000));
    expect(la.broadcast).toHaveBeenCalledTimes(1);
    const endBuildArgs = la.buildPayload.mock.calls.find(([arg]) => arg.event === 'end')?.[0];
    expect(endBuildArgs).toBeDefined();
    expect(endBuildArgs.now.getTime()).toBeGreaterThan(NOW.getTime());
  });

  test('broadcasts compensating strictly-later APNs end if account deletion ended session during APNs start', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    la.start.mockImplementationOnce(async () => {
      // Simulate DELETE /api/auth/account ending the claimed session mid-flight.
      tables.live_activity_sessions[0].ended_at = NOW;
      tables.live_activity_sessions[0].end_reason = 'account_deleted';
      tables.live_activity_sessions[0].seq = 1;
      tables.live_activity_sessions[0].push_ts = Math.floor(NOW.getTime() / 1000);
      return { ok: true };
    });

    const outcome = await card.syncVisit('v1', { now: NOW });

    expect(outcome).toEqual({ action: 'none', reason: 'ended_during_start' });
    expect(tables.live_activity_sessions[0].end_reason).toBe('account_deleted');
    expect(tables.live_activity_sessions[0].seq).toBe(2);
    expect(tables.live_activity_sessions[0].push_ts).toBeGreaterThan(Math.floor(NOW.getTime() / 1000));
    expect(la.broadcast).toHaveBeenCalledTimes(1);
    const endBuildArgs = la.buildPayload.mock.calls.find(([arg]) => arg.event === 'end')?.[0];
    expect(endBuildArgs.now.getTime()).toBeGreaterThan(NOW.getTime());
  });

  test('does NOT mistake normal ActivityKit start-token rotation for device reassignment', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    la.start.mockImplementationOnce(async () => {
      // Same active customer rotates start token to a new non-null value mid-flight.
      tables.push_subscriptions[0].live_activity_start_token = 'tok-A-rotated';
      return { ok: true };
    });

    const outcome = await card.syncVisit('v1', { now: NOW });

    expect(outcome).toEqual({ action: 'started', devices: 1 });
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();
    expect(tables.live_activity_sessions[0].end_reason).toBeNull();
    expect(la.broadcast).not.toHaveBeenCalled();
  });

  test('leaves ended_at NULL on transient compensating broadcast failure so sweep retries dismissal', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    la.start.mockImplementationOnce(async () => {
      tables.push_subscriptions[0].customer_id = 'cust-B';
      tables.push_subscriptions[0].live_activity_start_token = null;
      return { ok: true };
    });
    la.broadcast.mockResolvedValueOnce({ ok: false, retryable: true, reason: 'apns_timeout' });

    const outcome = await card.syncVisit('v1', { now: NOW });
    expect(outcome).toEqual({ action: 'none', reason: 'device_reassigned' });
    // Transient failure left ended_at NULL with end_reason persisted so the repair sweep picks it up.
    expect(tables.live_activity_sessions[0].end_reason).toBe('device_reassigned');
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();

    // Next repair sweep retries the end broadcast and stamps ended_at once Apple accepts.
    la.broadcast.mockResolvedValueOnce({ ok: true });
    process.env.GATE_VISIT_LIVE_ACTIVITY = 'false';
    const sweepLater = new Date(NOW.getTime() + 120 * 1000);
    await card.sweep({ now: sweepLater });
    expect(la.broadcast).toHaveBeenCalledTimes(2);
    expect(tables.live_activity_sessions[0].ended_at).toBeInstanceOf(Date);
    expect(tables.live_activity_sessions[0].end_reason).toBe('device_reassigned');
  });

  test('reopens ended_at for sweep retry if an already-ended session fails its compensating end broadcast', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    la.start.mockImplementationOnce(async () => {
      // Simulate DELETE /api/auth/account completing an earlier end broadcast while la.start was still in flight.
      tables.live_activity_sessions[0].ended_at = NOW;
      tables.live_activity_sessions[0].end_reason = 'account_deleted';
      tables.live_activity_sessions[0].seq = 1;
      tables.live_activity_sessions[0].push_ts = Math.floor(NOW.getTime() / 1000);
      return { ok: true };
    });
    la.broadcast.mockResolvedValueOnce({ ok: false, retryable: true, reason: 'apns_503' });

    const outcome = await card.syncVisit('v1', { now: NOW });
    expect(outcome).toEqual({ action: 'none', reason: 'ended_during_start' });
    // Clearing ended_at keeps the row eligible for the 2-minute repair sweep.
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();
    expect(tables.live_activity_sessions[0].end_reason).toBe('account_deleted');

    la.broadcast.mockResolvedValueOnce({ ok: true });
    process.env.GATE_VISIT_LIVE_ACTIVITY = 'false';
    await card.sweep({ now: new Date(NOW.getTime() + 120 * 1000) });
    expect(la.broadcast).toHaveBeenCalledTimes(2);
    expect(tables.live_activity_sessions[0].ended_at).toBeInstanceOf(Date);
  });

  test('dismissPendingSessions leaves channel-backed rows pending when APNs is unconfigured', async () => {
    const tables = baseTables();
    tables.live_activity_sessions.push({
      id: 'sess-unconf',
      stop_key: 'stop:cust-A:prop-1:2026-12-15:tech-1',
      customer_id: 'cust-A',
      channel_id: 'chan-unconf',
      ended_at: null,
      end_reason: 'account_deleted',
      seq: 1,
      push_ts: 100,
    });
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    require('../services/apns').status.mockReturnValueOnce({ configured: false });

    const result = await card.dismissPendingSessions(['sess-unconf'], { now: NOW });
    expect(result).toEqual({ ended: 0, deferred: 1 });
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();
    expect(la.broadcast).not.toHaveBeenCalled();
  });

  test('persists recipient device IDs in start_results before calling la.start and does NOT terminate a healthy sweep-recovered card', async () => {
    const tables = baseTables();
    const fakeDb = makeDb(tables);
    db.mockImplementation(fakeDb);
    db.raw = fakeDb.raw;
    db.transaction = fakeDb.transaction;

    let preStartRecipients = null;
    la.start.mockImplementationOnce(async () => {
      preStartRecipients = JSON.parse(tables.live_activity_sessions[0].start_results);
      // Simulate repair sweep advancing seq after grace period on a healthy card (ended_at & end_reason stay NULL).
      tables.live_activity_sessions[0].seq = 1;
      tables.live_activity_sessions[0].started_at = NOW;
      return { ok: true };
    });

    const outcome = await card.syncVisit('v1', { now: NOW });
    expect(preStartRecipients).toEqual([{ device: 'dev-1', ok: null, reason: 'pending' }]);
    expect(outcome).toEqual({ action: 'started', devices: 1 });
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();
    expect(la.broadcast.mock.calls.every(([call]) => call.payload.aps.event !== 'end')).toBe(true);
  });
});
