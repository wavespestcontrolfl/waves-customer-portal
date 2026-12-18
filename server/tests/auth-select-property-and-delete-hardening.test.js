'use strict';

// Hardening tests for POST /api/auth/select-property (refreshToken redaction
// before next(err), 409 REFRESH_TOKEN_ALREADY_ROTATED on grace-race for both
// holder and contact sessions) and DELETE /api/auth/account (ending active
// live_activity_sessions + APNs dismissal + durable admin bell even if push fails).

jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/customer-credit', () => ({}));
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  authenticate: jest.fn((req, _res, next) => {
    req.customerId = '11111111-1111-4111-8111-111111111111';
    req.accountId = 'acct-1';
    req.customer = {
      id: '11111111-1111-4111-8111-111111111111',
      account_id: 'acct-1',
      active: true,
      first_name: 'Jordan',
      last_name: 'Rivera',
      profile_label: 'Primary',
      is_primary_profile: true,
    };
    req.authSessionId = 'fam-1';
    req.contactSession = global.__TEST_CONTACT_SESSION__ || null;
    next();
  }),
  createRefreshSession: jest.fn(),
  generateToken: jest.fn(() => 'access-new'),
  reissueRefreshSessionForProperty: jest.fn(),
  revokeCustomerRefreshSessions: jest.fn(async () => {}),
  revokeRefreshSession: jest.fn(),
  rotateRefreshSession: jest.fn(),
}));
jest.mock('../services/account-properties', () => ({
  appPropertyScopeEnabled: jest.fn(() => false),
  accountSavedProperties: jest.fn(),
}));
jest.mock('../services/termite-annual-renewal-charge', () => ({
  withCustomerDeletionGate: jest.fn(async (_ids, fn) => fn(require('../models/db'))),
}));
jest.mock('../services/push-notifications', () => ({
  sendToAdmins: jest.fn(async () => {}),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'bell-del-1' })),
}));
jest.mock('../services/apns', () => ({
  status: jest.fn(() => ({ configured: false })),
}));
jest.mock('../services/apns-live-activity', () => ({
  buildPayload: jest.fn((args) => ({ aps: args })),
  broadcast: jest.fn(async () => ({ ok: true })),
}));

const express = require('express');
const db = require('../models/db');
const {
  generateToken,
  reissueRefreshSessionForProperty,
  rotateRefreshSession,
  revokeCustomerRefreshSessions,
} = require('../middleware/auth');
const PushService = require('../services/push-notifications');
const NotificationService = require('../services/notification-service');
const apns = require('../services/apns');
const apnsLiveActivity = require('../services/apns-live-activity');
const authRouter = require('../routes/auth');

const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const TARGET = {
  id: TARGET_ID,
  account_id: 'acct-1',
  active: true,
  deleted_at: null,
  first_name: 'Jordan',
  last_name: 'Rivera',
  contact1_phone: '+19415550100',
  contact1_can_login: true,
};

function makeTableDb(tables) {
  return (table) => {
    const filters = [];
    const matched = () => (tables[table] || []).filter((row) => filters.every((f) => f(row)));
    const q = {
      where(arg) {
        if (typeof arg === 'function') {
          arg.call(q, q);
        } else if (arg && typeof arg === 'object') {
          filters.push((r) => Object.entries(arg).every(([k, v]) => String(r[k]) === String(v)));
        }
        return q;
      },
      orWhere() { return q; },
      whereNull(col) { filters.push((r) => r[col] == null); return q; },
      whereNotNull(col) { filters.push((r) => r[col] != null); return q; },
      whereIn(col, vals) { filters.push((r) => vals.map(String).includes(String(r[col]))); return q; },
      select() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      first: async () => (matched()[0] ? { ...matched()[0] } : null),
      pluck: async (col) => matched().map((r) => r[col]),
      update(patch) {
        const hit = matched();
        hit.forEach((r) => {
          const applied = { ...patch };
          if (applied.seq && applied.seq.__raw === 'seq + 1') applied.seq = (r.seq || 0) + 1;
          if (applied.push_ts && applied.push_ts.__raw) {
            applied.push_ts = Math.max((r.push_ts || 0) + 1, Number(applied.push_ts.bindings?.[0] || 0));
          }
          if (applied.end_reason?.__raw === 'COALESCE(end_reason, ?)') {
            applied.end_reason = r.end_reason || applied.end_reason.bindings[0];
          }
          if (applied.ended_at?.__raw === 'COALESCE(ended_at, ?)') {
            applied.ended_at = r.ended_at || applied.ended_at.bindings[0];
          }
          Object.assign(r, applied);
        });
        const res = Promise.resolve(hit.length);
        res.returning = async (cols) => hit.map((r) => (Array.isArray(cols)
          ? Object.fromEntries(cols.map((c) => [c, r[c]]))
          : (typeof cols === 'string' ? { [cols]: r[cols] } : r)));
        return res;
      },
      then(resolve, reject) { return Promise.resolve(matched()).then(resolve, reject); },
    };
    return q;
  };
}

async function withServer(onError, cb) {
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  app.use((err, req, res, _next) => {
    if (onError) onError(err, req);
    res.status(500).json({ error: err.message });
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return await cb(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('POST /api/auth/select-property hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete global.__TEST_CONTACT_SESSION__;
  });

  test('redacts req.body.refreshToken before passing an unexpected error to next(err)', async () => {
    db.mockImplementation(() => { throw new Error('db connection lost'); });
    let capturedBody = null;

    await withServer((_err, req) => { capturedBody = req.body; }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/select-property`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: TARGET_ID,
          refreshToken: 'super-secret-30-day-refresh-token',
        }),
      });
      expect(res.status).toBe(500);
    });

    expect(capturedBody).toMatchObject({
      customerId: TARGET_ID,
      refreshToken: '[redacted]',
    });
  });

  test('returns 409 REFRESH_TOKEN_ALREADY_ROTATED on holder concurrent rotation grace race instead of 401', async () => {
    db.mockImplementation(makeTableDb({ customers: [TARGET] }));
    reissueRefreshSessionForProperty.mockResolvedValueOnce({
      ok: false,
      code: 'REFRESH_TOKEN_ALREADY_ROTATED',
      familyId: 'fam-1',
    });

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/select-property`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId: TARGET_ID, refreshToken: 'refresh-1' }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Refresh token was already rotated by this session',
        code: 'REFRESH_TOKEN_ALREADY_ROTATED',
      });
    });
    expect(generateToken).not.toHaveBeenCalled();
  });

  test('returns 401 TOKEN_REVOKED on holder genuine revocation', async () => {
    db.mockImplementation(makeTableDb({ customers: [TARGET] }));
    reissueRefreshSessionForProperty.mockResolvedValueOnce({
      ok: false,
      code: 'REFRESH_SESSION_REVOKED',
    });

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/select-property`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId: TARGET_ID, refreshToken: 'refresh-1' }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: 'Session has been revoked',
        code: 'TOKEN_REVOKED',
      });
    });
  });

  test('returns 409 REFRESH_TOKEN_ALREADY_ROTATED on contact-session concurrent rotation race', async () => {
    global.__TEST_CONTACT_SESSION__ = { phoneKey: '9415550100', slot: 1, name: 'Sam Contact' };
    const contactTarget = {
      ...TARGET,
      service_contact_1_phone: '+19415550100',
      service_contact_1_name: 'Sam Contact',
      service_contact_1_portal_login: true,
    };
    const customerContact = require('../services/customer-contact');
    const slotSpy = jest.spyOn(customerContact, 'findServiceContactSlotByPhoneKey').mockReturnValue({ slot: 1, name: 'Sam Contact' });
    const loginSpy = jest.spyOn(customerContact, 'contactSlotMayLogIn').mockReturnValue(true);
    db.mockImplementation(makeTableDb({ customers: [contactTarget] }));
    rotateRefreshSession.mockResolvedValueOnce({
      ok: false,
      code: 'REFRESH_TOKEN_ALREADY_ROTATED',
      familyId: 'fam-1',
    });

    try {
      await withServer(null, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/auth/select-property`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customerId: TARGET_ID, refreshToken: 'refresh-1' }),
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: 'Refresh token was already rotated by this session',
          code: 'REFRESH_TOKEN_ALREADY_ROTATED',
        });
      });
    } finally {
      slotSpy.mockRestore();
      loginSpy.mockRestore();
    }
  });
});

describe('DELETE /api/auth/account hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete global.__TEST_CONTACT_SESSION__;
    apns.status.mockReturnValue({ configured: false });
  });

  test('ends active live_activity_sessions, broadcasts APNs end when configured, and raises durable office bell even if admin push fails', async () => {
    const custId = '11111111-1111-4111-8111-111111111111';
    const tables = {
      customers: [{ id: custId, account_id: 'acct-1', deleted_at: null }],
      push_subscriptions: [
        { id: 'sub-1', customer_id: custId, active: true, live_activity_start_token: 'tok-1', live_activity_os_major: 18 },
      ],
      live_activity_sessions: [
        { id: 'la-active', customer_id: custId, channel_id: 'chan-1', ended_at: null, end_reason: null, seq: 2, push_ts: 100, started_at: new Date(), created_at: new Date(), state: { phase: 'en_route', title: 'Adam is on the way', detail: 'Pest Control', step: 1 } },
        { id: 'la-already-ended', customer_id: custId, channel_id: 'chan-old', ended_at: new Date('2026-01-01T00:00:00Z'), end_reason: 'complete', seq: 3, push_ts: 50 },
        { id: 'la-other-customer', customer_id: 'cust-other', channel_id: 'chan-other', ended_at: null, end_reason: null, seq: 1, push_ts: 100 },
      ],
    };
    db.mockImplementation(makeTableDb(tables));
    db.raw = function raw(sql, bindings) {
      if (this !== db) throw new TypeError('detached raw');
      return { __raw: sql, bindings };
    };
    apns.status.mockReturnValue({ configured: true });
    PushService.sendToAdmins.mockRejectedValueOnce(new Error('APNs admin push down'));

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/account`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, deletedProfiles: 1 });
    });

    // Active live_activity_session was atomically marked & ended with incremented seq & push_ts; prior ended & other customer untouched.
    expect(tables.live_activity_sessions[0].ended_at).toBeInstanceOf(Date);
    expect(tables.live_activity_sessions[0].end_reason).toBe('account_deleted');
    expect(tables.live_activity_sessions[0].seq).toBeGreaterThan(2);
    expect(tables.live_activity_sessions[0].push_ts).toBeGreaterThan(100);
    expect(tables.live_activity_sessions[1].end_reason).toBe('complete');
    expect(tables.live_activity_sessions[2].ended_at).toBeNull();

    // APNs end broadcast fired only for the active deleted session with a channel_id.
    expect(apnsLiveActivity.broadcast).toHaveBeenCalledTimes(1);
    expect(apnsLiveActivity.broadcast.mock.calls[0][0].channelId).toBe('chan-1');
    expect(apnsLiveActivity.buildPayload).toHaveBeenCalledWith(expect.objectContaining({ event: 'end' }));

    // Refresh sessions revoked.
    expect(revokeCustomerRefreshSessions).toHaveBeenCalledWith(custId, 'acct-1', 'account_deleted');

    // Durable office bell raised through real composeAdminAlert even though PushService.sendToAdmins threw.
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('billing');
    expect(headline).toBe("Customers — offboard Jordan Rivera's deleted account");
    expect(headline.length).toBeLessThanOrEqual(60);
    expect(why).toContain('1 profile');
    expect(why.length).toBeLessThanOrEqual(110);
    expect(opts).toMatchObject({
      bell: true,
      trx: expect.any(Function),
      link: '/admin/invoices',
      dedupeKey: `account-self-deleted:${custId}`,
      dedupeOpenOnly: true,
      metadata: expect.objectContaining({
        area: 'Customers',
        severity: 'needs-you',
        doneWhen: 'account_offboarding_reviewed',
        who: 'person',
        subject: { type: 'customer', id: custId },
        deleted_profiles: 1,
      }),
    });
  });

  test('skips office bell and admin push when duplicate deletion matches 0 profiles', async () => {
    const custId = '11111111-1111-4111-8111-111111111111';
    const tables = {
      customers: [{ id: custId, account_id: 'acct-1', deleted_at: new Date('2026-12-01T00:00:00Z') }],
      push_subscriptions: [],
      live_activity_sessions: [],
    };
    db.mockImplementation(makeTableDb(tables));
    db.raw = function raw(sql, bindings) { return { __raw: sql, bindings }; };

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/account`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, deletedProfiles: 0 });
    });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(PushService.sendToAdmins).not.toHaveBeenCalled();
  });

  test('still raises durable offboarding bell even if refresh-session revocation throws after deletion commits', async () => {
    const custId = '11111111-1111-4111-8111-111111111111';
    const tables = {
      customers: [{ id: custId, account_id: 'acct-1', deleted_at: null }],
      push_subscriptions: [],
      live_activity_sessions: [],
    };
    db.mockImplementation(makeTableDb(tables));
    db.raw = function raw(sql, bindings) { return { __raw: sql, bindings }; };
    revokeCustomerRefreshSessions.mockRejectedValueOnce(new Error('refresh store down'));

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/account`, { method: 'DELETE' });
      expect(res.status).toBe(500);
    });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdmins).toHaveBeenCalledTimes(1);
  });

  test('persists pending account_deleted dismissal for sweep retry when APNs end broadcast fails transiently', async () => {
    const custId = '11111111-1111-4111-8111-111111111111';
    const tables = {
      customers: [{ id: custId, account_id: 'acct-1', deleted_at: null }],
      push_subscriptions: [],
      live_activity_sessions: [
        { id: 'la-retry', stop_key: `stop:${custId}:p1:2026-12-15:t1`, customer_id: custId, channel_id: 'chan-retry', ended_at: null, end_reason: null, seq: 1, push_ts: 100, started_at: new Date(), created_at: new Date(), state: { phase: 'en_route', title: 'Adam is on the way', detail: 'Pest Control', step: 1 } },
      ],
    };
    db.mockImplementation(makeTableDb(tables));
    db.raw = function raw(sql, bindings) { return { __raw: sql, bindings }; };
    apns.status.mockReturnValue({ configured: true });
    apnsLiveActivity.broadcast.mockResolvedValueOnce({ ok: false, retryable: true, reason: 'apns_timeout' });

    await withServer(null, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/auth/account`, { method: 'DELETE' });
      expect(res.status).toBe(200);
    });

    // Transient APNs failure leaves ended_at NULL with end_reason='account_deleted' so sweep retries.
    expect(tables.live_activity_sessions[0].end_reason).toBe('account_deleted');
    expect(tables.live_activity_sessions[0].ended_at).toBeNull();
    expect(tables.live_activity_sessions[0].seq).toBe(3);
  });
});
