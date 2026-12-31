const jwt = require('jsonwebtoken');

const SECRET = 'session-revocation-test-secret';
const revokedStore = new Set();
let mockTechRow = null;

function createBuilder(table) {
  const state = { where: {} };
  const qb = {
    where: jest.fn((arg1, arg2, arg3) => {
      if (typeof arg1 === 'object' && arg1 !== null) Object.assign(state.where, arg1);
      else if (typeof arg1 === 'string') state.where[arg1] = arg3 !== undefined ? arg3 : arg2;
      return qb;
    }),
    whereRaw: jest.fn(() => qb),
    whereIn: jest.fn(() => qb),
    select: jest.fn(async () => (table === 'technicians' && mockTechRow ? [mockTechRow] : [])),
    first: jest.fn(async () => {
      if (table === 'technicians') {
        if (!mockTechRow) return null;
        if (state.where.id && state.where.id !== mockTechRow.id) return null;
        return mockTechRow;
      }
      if (table === 'staff_revoked_tokens') {
        return revokedStore.has(state.where.jti) ? { jti: state.where.jti } : null;
      }
      return null;
    }),
    insert: jest.fn((row) => ({
      onConflict: jest.fn(() => ({
        ignore: jest.fn(async () => {
          if (table === 'staff_revoked_tokens' && row?.jti) revokedStore.add(row.jti);
          return [];
        }),
        merge: jest.fn(async () => {
          if (table === 'staff_revoked_tokens' && row?.jti) revokedStore.add(row.jti);
          return [];
        }),
      })),
    })),
    del: jest.fn(async () => 0),
    update: jest.fn(() => Promise.resolve(1)),
  };
  return qb;
}

const mockDb = jest.fn((table) => createBuilder(table));
mockDb.fn = { now: () => 'NOW()' };
mockDb.raw = jest.fn((sql) => sql);

jest.mock('../config', () => ({ jwt: { secret: SECRET } }));
jest.mock('../models/db', () => mockDb);
jest.mock('bcryptjs', () => ({ compare: jest.fn(async () => true), hash: jest.fn(async () => '$2a$12$hash') }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ deactivateStaffUser: jest.fn(async () => undefined) }));
jest.mock('../services/staff-password-reset-email', () => ({
  RESET_LINK_TTL_MINUTES: 60,
  sendStaffPasswordResetEmail: jest.fn(async () => undefined),
}));
jest.mock('../services/technician-capabilities', () => ({ seedNewHireCapabilities: jest.fn(async () => undefined) }));
jest.mock('../sockets', () => ({ disconnectStaffSockets: jest.fn() }));

const adminAuthRouter = require('../routes/admin-auth');
const { finishMissedLogout, login, logout, refreshSession } = adminAuthRouter._handlers;
const { REFRESH_COOKIE } = adminAuthRouter._refreshCookie;
const { adminAuthenticate, verifyStaffBearer } = require('../middleware/admin-auth');
const { socketAuth } = require('../sockets/auth');

function staffRow(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Field Admin',
    email: 'admin@waves.test',
    role: 'admin',
    active: true,
    employment_status: 'active',
    password_hash: '$2a$12$hash',
    auth_token_version: 2,
    must_change_password: false,
    mfa_enabled_at: null,
    ...overrides,
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    cookies: {},
    cleared: [],
    setHeader: jest.fn(),
    cookie: jest.fn(function setCookie(name, value, opts) {
      this.cookies[name] = { value, opts };
      return this;
    }),
    clearCookie: jest.fn(function clr(name, opts) {
      this.cleared.push({ name, opts });
      return this;
    }),
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

const savedEnv = {};

beforeEach(() => {
  jest.clearAllMocks();
  revokedStore.clear();
  mockTechRow = staffRow();
  for (const k of ['GATE_ADMIN_MFA', 'GATE_ADMIN_MFA_ENFORCE', 'STAFF_MAINTENANCE_MODE']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('staff session hardening (12h access TTL, jti revocation, HttpOnly refresh cookie)', () => {
  test('POST /login mints a 12h access token with jti and delivers 30d refresh token only via HttpOnly cookie', async () => {
    const res = makeRes();
    const next = jest.fn((err) => { throw err; });
    await login({ body: { email: 'admin@waves.test', password: 'correct-password' }, headers: {} }, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.body.refreshToken).toBeUndefined();
    const access = jwt.verify(res.body.token, SECRET);
    expect(access.exp - access.iat).toBe(12 * 60 * 60);
    expect(access.jti).toMatch(/^[A-Za-z0-9_-]{16,64}$/);

    const refreshEntry = res.cookies[REFRESH_COOKIE];
    expect(refreshEntry).toBeDefined();
    expect(refreshEntry.opts).toEqual(expect.objectContaining({
      httpOnly: true,
      sameSite: 'strict',
      path: '/api/admin/auth',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    }));
    const refresh = jwt.verify(refreshEntry.value, SECRET);
    expect(refresh).toMatchObject({
      technicianId: mockTechRow.id,
      type: 'refresh',
      tokenVersion: 2,
    });
    expect(refresh.jti).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(refresh.jti).not.toBe(access.jti);
    expect(refresh.exp - refresh.iat).toBe(30 * 24 * 60 * 60);
  });

  test('POST /logout revokes both access and refresh jtis, clears cookies, and blocks subsequent HTTP/bearer/socket/refresh reuse', async () => {
    const loginRes = makeRes();
    await login({ body: { email: 'admin@waves.test', password: 'correct-password' }, headers: {} }, loginRes, jest.fn((e) => { throw e; }));
    const accessToken = loginRes.body.token;
    const refreshToken = loginRes.cookies[REFRESH_COOKIE].value;
    const accessClaims = jwt.verify(accessToken, SECRET);
    const refreshClaims = jwt.verify(refreshToken, SECRET);

    const logoutRes = makeRes();
    await logout({
      technician: mockTechRow,
      technicianId: mockTechRow.id,
      staffToken: accessClaims,
      headers: { cookie: `${REFRESH_COOKIE}=${refreshToken}` },
    }, logoutRes, jest.fn((e) => { throw e; }));

    expect(logoutRes.statusCode).toBe(200);
    expect(revokedStore.has(accessClaims.jti)).toBe(true);
    expect(revokedStore.has(refreshClaims.jti)).toBe(true);
    expect(logoutRes.cleared.map((c) => c.name)).toEqual(expect.arrayContaining([
      REFRESH_COOKIE,
      'waves_staff_device',
      'waves_admin',
    ]));
    expect(require('../sockets').disconnectStaffSockets).toHaveBeenCalledWith(
      mockTechRow.id,
      'staff_logout',
      expect.objectContaining({ jti: accessClaims.jti }),
    );

    // Access token is now rejected by adminAuthenticate
    const httpRes = makeRes();
    const httpNext = jest.fn();
    await adminAuthenticate({
      headers: { authorization: `Bearer ${accessToken}` },
      baseUrl: '/api/admin/auth',
      path: '/me',
    }, httpRes, httpNext);
    expect(httpNext).not.toHaveBeenCalled();
    expect(httpRes.statusCode).toBe(401);
    expect(httpRes.body.code).toBe('TOKEN_REVOKED');

    // Access token is rejected by verifyStaffBearer
    expect(await verifyStaffBearer({ headers: { authorization: `Bearer ${accessToken}` } })).toBeNull();

    // Access token is rejected by Socket.io auth
    const socket = { handshake: { auth: { token: accessToken }, headers: {} } };
    const socketNext = jest.fn();
    await socketAuth(socket, socketNext);
    expect(socketNext).toHaveBeenCalledWith(expect.objectContaining({ data: { code: 'IDENTITY_REVOKED' } }));

    // Refresh cookie is rejected by POST /refresh
    const refreshRes = makeRes();
    await refreshSession({
      headers: {
        'x-waves-refresh': '1',
        cookie: `${REFRESH_COOKIE}=${refreshToken}`,
      },
    }, refreshRes, jest.fn((e) => { throw e; }));
    expect(refreshRes.statusCode).toBe(401);
    expect(refreshRes.body.code).toBe('TOKEN_REVOKED');
  });

  describe('a sign-out that never reached the server, finished from the cookie', () => {
    async function signIn() {
      const res = makeRes();
      await login({ body: { email: 'admin@waves.test', password: 'correct-password' }, headers: {} }, res, jest.fn((e) => { throw e; }));
      return { accessToken: res.body.token, refreshToken: res.cookies[REFRESH_COOKIE].value, sid: jwt.verify(res.body.token, SECRET).sid };
    }
    async function finish(refreshToken, sid, headers = {}) {
      const res = makeRes();
      const next = jest.fn();
      await finishMissedLogout({ body: { sid }, headers: { 'x-waves-refresh': '1', cookie: `${REFRESH_COOKIE}=${refreshToken}`, ...headers } }, res, next);
      return { res, next };
    }
    async function refreshStatus(refreshToken) {
      const res = makeRes();
      await refreshSession({ headers: { 'x-waves-refresh': '1', cookie: `${REFRESH_COOKIE}=${refreshToken}` } }, res, jest.fn((e) => { throw e; }));
      return res.statusCode;
    }

    test('ends the named login: its cookie and its access token stop working', async () => {
      const { accessToken, refreshToken, sid } = await signIn();
      expect(await refreshStatus(refreshToken)).toBe(200);
      const { res } = await finish(refreshToken, sid);
      expect(res.body).toEqual({ ok: true });
      expect(await refreshStatus(refreshToken)).toBe(401);
      expect(await verifyStaffBearer({ headers: { authorization: `Bearer ${accessToken}` } })).toBeNull();
      expect(res.cleared.map((c) => c.name).sort()).toEqual(['waves_admin', 'waves_staff_device']);
      expect(require('../sockets').disconnectStaffSockets).toHaveBeenCalledWith(mockTechRow.id, 'staff_logout', { sid });
    });

    test('a late retry never ends the login of whoever signed in after it', async () => {
      const first = await signIn();
      const second = await signIn();
      const { res } = await finish(second.refreshToken, first.sid);
      expect(res.body).toEqual({ ok: true });
      expect(res.cleared).toEqual([]);
      expect(revokedStore.size).toBe(0);
      expect(await refreshStatus(second.refreshToken)).toBe(200);
    });

    test('without the page header, or with a bearer, the ordinary staff check still decides', async () => {
      const { refreshToken, sid } = await signIn();
      for (const headers of [{ 'x-waves-refresh': undefined }, { authorization: 'Bearer x' }]) {
        const { next } = await finish(refreshToken, sid, headers);
        expect(next).toHaveBeenCalledWith();
      }
      expect(revokedStore.size).toBe(0);
    });

    test('a forged or missing cookie changes nothing', async () => {
      const { sid } = await signIn();
      const forged = jwt.sign({ technicianId: mockTechRow.id, type: 'refresh', jti: 'forged-refresh-jti-1234', sid, tokenVersion: 2 }, 'other-secret');
      expect((await finish(forged, sid)).res.body).toEqual({ ok: true });
      expect((await finish('', undefined)).res.body).toEqual({ ok: true });
      expect(revokedStore.size).toBe(0);
    });
  });

  test('POST /logout does not revoke a refresh cookie belonging to a different technician', async () => {
    const otherRefresh = jwt.sign({
      technicianId: '22222222-2222-4222-8222-222222222222',
      type: 'refresh',
      jti: 'other-tech-jti-12345678',
      tokenVersion: 1,
    }, SECRET, { expiresIn: '30d' });
    const accessClaims = {
      technicianId: mockTechRow.id,
      type: 'access',
      jti: 'self-access-jti-12345678',
      tokenVersion: 2,
      iat: 1000,
      exp: 5000,
    };

    const logoutRes = makeRes();
    await logout({
      technician: mockTechRow,
      technicianId: mockTechRow.id,
      staffToken: accessClaims,
      headers: { cookie: `${REFRESH_COOKIE}=${otherRefresh}` },
    }, logoutRes, jest.fn((e) => { throw e; }));

    expect(revokedStore.has('self-access-jti-12345678')).toBe(true);
    expect(revokedStore.has('other-tech-jti-12345678')).toBe(false);
    expect(logoutRes.cleared.some((c) => c.name === REFRESH_COOKIE)).toBe(true);
  });

  test('pre-deploy tokens without jti still authenticate cleanly until natural expiry', async () => {
    const legacyToken = jwt.sign({
      technicianId: mockTechRow.id,
      role: 'admin',
      name: 'Field Admin',
      type: 'access',
      tokenVersion: 2,
    }, SECRET, { expiresIn: '1h' });

    const res = makeRes();
    const next = jest.fn();
    await adminAuthenticate({
      headers: { authorization: `Bearer ${legacyToken}` },
      baseUrl: '/api/admin/auth',
      path: '/me',
    }, res, next);
    expect(next).toHaveBeenCalled();

    const verified = await verifyStaffBearer({ headers: { authorization: `Bearer ${legacyToken}` } });
    expect(verified?.id).toBe(mockTechRow.id);
  });

  test('POST /refresh requires X-Waves-Refresh header, enforces MFA/password gates, and mints a fresh 12h access token', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const validRefresh = jwt.sign({
      technicianId: mockTechRow.id,
      type: 'refresh',
      jti: 'valid-refresh-jti-12345678',
      tokenVersion: 2,
      mfa: true,
      googleAuthAt: nowSec - 60,
    }, SECRET, { expiresIn: '30d' });

    // Missing CSRF header -> 403
    const csrfRes = makeRes();
    await refreshSession({ headers: { cookie: `${REFRESH_COOKIE}=${validRefresh}` } }, csrfRes, jest.fn((e) => { throw e; }));
    expect(csrfRes.statusCode).toBe(403);
    expect(csrfRes.body.code).toBe('CSRF_REQUIRED');

    // Missing cookie -> 401
    const missingRes = makeRes();
    await refreshSession({ headers: { 'x-waves-refresh': '1' } }, missingRes, jest.fn((e) => { throw e; }));
    expect(missingRes.statusCode).toBe(401);
    expect(missingRes.body.code).toBe('REFRESH_REQUIRED');

    // Happy path with MFA enabled
    process.env.GATE_ADMIN_MFA = 'true';
    mockTechRow = staffRow({ mfa_enabled_at: new Date('2026-11-01T00:00:00Z') });
    const okRes = makeRes();
    await refreshSession({
      headers: { 'x-waves-refresh': '1', cookie: `${REFRESH_COOKIE}=${validRefresh}` },
    }, okRes, jest.fn((e) => { throw e; }));
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.refreshToken).toBeUndefined();
    const minted = jwt.verify(okRes.body.token, SECRET);
    expect(minted).toMatchObject({
      technicianId: mockTechRow.id,
      type: 'access',
      tokenVersion: 2,
      mfa: true,
      googleAuthAt: nowSec - 60,
    });
    expect(minted.jti).not.toBe('valid-refresh-jti-12345678');
    expect(minted.exp - minted.iat).toBe(12 * 60 * 60);

    // Enrolled MFA user with a refresh token lacking mfa: true -> 401 MFA_REQUIRED
    const bareRefresh = jwt.sign({
      technicianId: mockTechRow.id,
      type: 'refresh',
      jti: 'bare-refresh-jti-12345678',
      tokenVersion: 2,
    }, SECRET, { expiresIn: '30d' });
    const mfaRes = makeRes();
    await refreshSession({
      headers: { 'x-waves-refresh': '1', cookie: `${REFRESH_COOKIE}=${bareRefresh}` },
    }, mfaRes, jest.fn((e) => { throw e; }));
    expect(mfaRes.statusCode).toBe(401);
    expect(mfaRes.body.code).toBe('MFA_REQUIRED');
    expect(mfaRes.cleared.some((c) => c.name === REFRESH_COOKIE)).toBe(true);

    // Forced password change blocks refresh
    mockTechRow = staffRow({ must_change_password: true });
    const pwRes = makeRes();
    await refreshSession({
      headers: { 'x-waves-refresh': '1', cookie: `${REFRESH_COOKIE}=${validRefresh}` },
    }, pwRes, jest.fn((e) => { throw e; }));
    expect(pwRes.statusCode).toBe(403);
    expect(pwRes.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(pwRes.cleared.some((c) => c.name === REFRESH_COOKIE)).toBe(true);
  });

  test('independent staff authenticators (stripe-terminal & reports-public) reject revoked jtis', async () => {
    const { terminalAuthenticateAnyKind } = require('../routes/stripe-terminal')._test;
    const { staffCanViewSuppressed } = require('../routes/reports-public');

    const jti = 'independent-auth-jti-123456';
    const token = jwt.sign({
      technicianId: mockTechRow.id,
      role: 'admin',
      name: 'Field Admin',
      type: 'access',
      jti,
      tokenVersion: 2,
    }, SECRET, { expiresIn: '12h' });

    // Unrevoked token passes both boundaries
    const okTerminalRes = makeRes();
    const okTerminalNext = jest.fn();
    await terminalAuthenticateAnyKind({ headers: { authorization: `Bearer ${token}` } }, okTerminalRes, okTerminalNext);
    expect(okTerminalNext).toHaveBeenCalled();
    expect(await staffCanViewSuppressed({ headers: { authorization: `Bearer ${token}` } })).toBe(true);

    // Revoking jti blocks both independent authenticators immediately
    revokedStore.add(jti);

    const revokedTerminalRes = makeRes();
    const revokedTerminalNext = jest.fn();
    await terminalAuthenticateAnyKind({ headers: { authorization: `Bearer ${token}` } }, revokedTerminalRes, revokedTerminalNext);
    expect(revokedTerminalNext).not.toHaveBeenCalled();
    expect(revokedTerminalRes.statusCode).toBe(401);
    expect(revokedTerminalRes.body.code).toBe('TOKEN_REVOKED');

    expect(await staffCanViewSuppressed({ headers: { authorization: `Bearer ${token}` } })).toBe(false);
  });

  test('POST /logout accepts a validly signed expired access token and revokes + clears the 30-day refresh cookie', async () => {
    const expiredAccess = jwt.sign({
      technicianId: mockTechRow.id,
      role: 'admin',
      name: 'Field Admin',
      type: 'access',
      jti: 'expired-access-jti-123456',
      tokenVersion: 2,
      iat: Math.floor(Date.now() / 1000) - 15 * 3600,
      exp: Math.floor(Date.now() / 1000) - 3 * 3600,
    }, SECRET);
    const liveRefresh = jwt.sign({
      technicianId: mockTechRow.id,
      type: 'refresh',
      jti: 'live-refresh-jti-12345678',
      tokenVersion: 2,
    }, SECRET, { expiresIn: '30d' });

    // Expired access token is STILL rejected on normal admin endpoints
    const meRes = makeRes();
    const meNext = jest.fn();
    await adminAuthenticate({
      method: 'GET',
      headers: { authorization: `Bearer ${expiredAccess}` },
      baseUrl: '/api/admin/auth',
      path: '/me',
    }, meRes, meNext);
    expect(meNext).not.toHaveBeenCalled();
    expect(meRes.statusCode).toBe(401);
    expect(meRes.body.code).toBe('TOKEN_EXPIRED');

    // Forged expired token is STILL rejected on POST /logout
    const forgedAccess = jwt.sign({
      technicianId: mockTechRow.id,
      role: 'admin',
      type: 'access',
      jti: 'forged-access-jti-1234567',
      tokenVersion: 2,
    }, 'wrong-secret', { expiresIn: -60 });
    const forgedRes = makeRes();
    const forgedNext = jest.fn();
    await adminAuthenticate({
      method: 'POST',
      headers: { authorization: `Bearer ${forgedAccess}` },
      baseUrl: '/api/admin/auth',
      path: '/logout',
    }, forgedRes, forgedNext);
    expect(forgedNext).not.toHaveBeenCalled();
    expect(forgedRes.statusCode).toBe(401);

    // Validly signed expired access token passes adminAuthenticate on POST /logout and revokes the refresh cookie
    const logoutReq = {
      method: 'POST',
      headers: {
        authorization: `Bearer ${expiredAccess}`,
        cookie: `${REFRESH_COOKIE}=${liveRefresh}`,
      },
      baseUrl: '/api/admin/auth',
      path: '/logout',
    };
    const logoutRes = makeRes();
    const logoutNext = jest.fn();
    await adminAuthenticate(logoutReq, logoutRes, logoutNext);
    expect(logoutNext).toHaveBeenCalled();

    await logout(logoutReq, logoutRes, jest.fn((e) => { throw e; }));
    expect(logoutRes.statusCode).toBe(200);
    expect(revokedStore.has('live-refresh-jti-12345678')).toBe(true);
    expect(logoutRes.cleared.some((c) => c.name === REFRESH_COOKIE)).toBe(true);

    // Replaying that refresh cookie afterward is refused
    const replayRes = makeRes();
    await refreshSession({
      headers: {
        'x-waves-refresh': '1',
        cookie: `${REFRESH_COOKIE}=${liveRefresh}`,
      },
    }, replayRes, jest.fn((e) => { throw e; }));
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.body.code).toBe('TOKEN_REVOKED');
  });
});
