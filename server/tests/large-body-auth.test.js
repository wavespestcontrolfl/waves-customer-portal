/**
 * P1-10 (07-19 admin audit): the /api/admin and /api/tech 50 MB body parsers
 * ran before authentication, so an anonymous or forged-token caller could force
 * 50 MB of JSON parsing per request. requireStaffTokenForLargeBody challenges
 * anything not proven ≤1 MB and requires a valid STAFF access token for it;
 * bodiless / small requests (GET callbacks, login, webhooks) pass untouched.
 */

process.env.JWT_SECRET = 'test-secret';

jest.mock('../config', () => ({ jwt: { secret: 'test-secret' } }));
// admin-auth pulls in the db/model layer at require time; the middleware only
// needs isStaffAccessToken, so stub the module to its pure claim check.
jest.mock('../middleware/admin-auth', () => ({
  isStaffAccessToken: (decoded) => decoded?.type === 'access'
    && Number.isInteger(decoded.tokenVersion) && decoded.tokenVersion >= 1,
}));

const jwt = require('jsonwebtoken');
const {
  requireStaffTokenForLargeBody, requireCustomerTokenForLargeBody, STAFF_LARGE_BODY_AUTH_MIN,
} = require('../middleware/large-body-auth');

function run(headers = {}) {
  const req = { headers };
  let status = null;
  let body = null;
  let nexted = false;
  const res = {
    status(code) { status = code; return this; },
    json(payload) { body = payload; return this; },
  };
  requireStaffTokenForLargeBody(req, res, () => { nexted = true; });
  return { status, body, nexted };
}

function runCustomer(headers = {}) {
  const req = { headers };
  let status = null;
  let body = null;
  let nexted = false;
  const res = {
    status(code) { status = code; return this; },
    json(payload) { body = payload; return this; },
  };
  requireCustomerTokenForLargeBody(req, res, () => { nexted = true; });
  return { status, body, nexted };
}

const LARGE = String(STAFF_LARGE_BODY_AUTH_MIN + 1);
const staffToken = (extra = {}) => jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1, ...extra }, 'test-secret');

describe('requireStaffTokenForLargeBody', () => {
  test('bodiless and small requests pass with no auth', () => {
    expect(run({}).nexted).toBe(true); // no body (e.g. GET OAuth callback)
    expect(run({ 'content-length': String(500 * 1024) }).nexted).toBe(true);
    expect(run({ 'content-length': String(STAFF_LARGE_BODY_AUTH_MIN) }).nexted).toBe(true);
  });

  test('large body with no token is rejected before parsing', () => {
    const r = run({ 'content-length': LARGE });
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: 'Authentication required' });
  });

  test('chunked/unknown-length body without a token is rejected (no Content-Length bypass)', () => {
    expect(run({ 'transfer-encoding': 'chunked' }).status).toBe(401);
  });

  // codex GH r12 P1: express.json mounts with body-parser's default
  // `inflate: true` — Content-Length is the WIRE (compressed) size, so a
  // gzip body under 1 MB on the wire can inflate to the full 50 MB parser
  // limit. A small Content-Length alongside a non-identity Content-Encoding
  // must never be treated as "proven small".
  test('a small Content-Length with gzip Content-Encoding is not proven small (decompression bypass)', () => {
    const r = run({ 'content-length': String(500 * 1024), 'content-encoding': 'gzip' });
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(401);
  });

  test('an explicit identity Content-Encoding is unaffected — still proven small under the size check', () => {
    expect(run({ 'content-length': String(500 * 1024), 'content-encoding': 'identity' }).nexted).toBe(true);
  });

  test('a gzip body still passes with a valid staff token (parser challenge, not an outright block)', () => {
    const r = run({ 'content-length': String(500 * 1024), 'content-encoding': 'gzip', authorization: `Bearer ${staffToken()}` });
    expect(r.nexted).toBe(true);
  });

  test('large body with a valid staff token passes to the parser', () => {
    const r = run({ 'content-length': LARGE, authorization: `Bearer ${staffToken()}` });
    expect(r.nexted).toBe(true);
    expect(r.status).toBeNull();
  });

  test('a validly-signed but NON-staff token is rejected', () => {
    // customer-shaped (no type/tokenVersion), terminal-scoped, and missing-tech
    const customer = jwt.sign({ sub: 'cust-1' }, 'test-secret');
    const terminal = jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1, scope: 'terminal' }, 'test-secret');
    const noTech = jwt.sign({ type: 'access', tokenVersion: 1 }, 'test-secret');
    expect(run({ 'content-length': LARGE, authorization: `Bearer ${customer}` }).status).toBe(401);
    expect(run({ 'content-length': LARGE, authorization: `Bearer ${terminal}` }).status).toBe(401);
    expect(run({ 'content-length': LARGE, authorization: `Bearer ${noTech}` }).status).toBe(401);
  });

  test('forged, wrong-secret, and expired tokens are rejected (expired staff access tokens carry TOKEN_EXPIRED)', () => {
    const wrongSecret = jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1 }, 'other-secret');
    const expired = jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1 }, 'test-secret', { expiresIn: -10 });
    const expiredCustomer = jwt.sign({ customerId: 'c1' }, 'test-secret', { expiresIn: -10 });
    const expiredTerminal = jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1, scope: 'terminal' }, 'test-secret', { expiresIn: -10 });

    const garbageRes = run({ 'content-length': LARGE, authorization: 'Bearer garbage' });
    expect(garbageRes.status).toBe(401);
    expect(garbageRes.body).toEqual({ error: 'Authentication required' });

    const wrongRes = run({ 'content-length': LARGE, authorization: `Bearer ${wrongSecret}` });
    expect(wrongRes.status).toBe(401);
    expect(wrongRes.body).toEqual({ error: 'Authentication required' });

    const expiredRes = run({ 'content-length': LARGE, authorization: `Bearer ${expired}` });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body).toEqual({ error: 'Token expired', code: 'TOKEN_EXPIRED' });

    expect(run({ 'content-length': LARGE, authorization: `Bearer ${expiredCustomer}` }).body).toEqual({ error: 'Authentication required' });
    expect(run({ 'content-length': LARGE, authorization: `Bearer ${expiredTerminal}` }).body).toEqual({ error: 'Authentication required' });
  });
});

/**
 * codex GH r1 P1 on PR #4752: server/routes/photo-id.js's 30 MB parser ran
 * before the router's own `authenticate`, so an anonymous caller could force
 * a 30 MB parse even while GATE_CUSTOMER_PHOTO_ID is off. Same guard
 * pattern as the staff one above, for a CUSTOMER access token instead
 * (customer tokens carry no `type`/`tokenVersion` claim at all — only a
 * `type: 'refresh'` token does).
 */
describe('requireCustomerTokenForLargeBody', () => {
  const customerToken = (extra = {}) => jwt.sign({ customerId: 'cust-1', ...extra }, 'test-secret');

  test('bodiless and small requests pass with no auth', () => {
    expect(runCustomer({}).nexted).toBe(true);
    expect(runCustomer({ 'content-length': String(500 * 1024) }).nexted).toBe(true);
  });

  test('large body with no token is rejected before parsing', () => {
    const r = runCustomer({ 'content-length': LARGE });
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: 'Authentication required' });
  });

  test('a small Content-Length with gzip Content-Encoding is not proven small (decompression bypass, codex GH r12 P1)', () => {
    const r = runCustomer({ 'content-length': String(500 * 1024), 'content-encoding': 'gzip' });
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(401);
  });

  test('a gzip body still passes with a valid customer token (parser challenge, not an outright block)', () => {
    const r = runCustomer({ 'content-length': String(500 * 1024), 'content-encoding': 'gzip', authorization: `Bearer ${customerToken()}` });
    expect(r.nexted).toBe(true);
  });

  test('chunked/unknown-length body without a token is rejected (no Content-Length bypass)', () => {
    expect(runCustomer({ 'transfer-encoding': 'chunked' }).status).toBe(401);
  });

  test('large body with a valid customer token passes to the parser', () => {
    const r = runCustomer({ 'content-length': LARGE, authorization: `Bearer ${customerToken()}` });
    expect(r.nexted).toBe(true);
    expect(r.status).toBeNull();
  });

  test('a refresh token is rejected — access only', () => {
    const refresh = jwt.sign({ customerId: 'cust-1', type: 'refresh' }, 'test-secret');
    expect(runCustomer({ 'content-length': LARGE, authorization: `Bearer ${refresh}` }).status).toBe(401);
  });

  test('a token with no customerId claim is rejected (e.g. a staff token)', () => {
    const staff = jwt.sign({ technicianId: 't1', type: 'access', tokenVersion: 1 }, 'test-secret');
    expect(runCustomer({ 'content-length': LARGE, authorization: `Bearer ${staff}` }).status).toBe(401);
  });

  test('forged, wrong-secret, and expired tokens are rejected', () => {
    const wrongSecret = jwt.sign({ customerId: 'cust-1' }, 'other-secret');
    const expired = jwt.sign({ customerId: 'cust-1' }, 'test-secret', { expiresIn: -10 });
    expect(runCustomer({ 'content-length': LARGE, authorization: 'Bearer garbage' }).status).toBe(401);
    expect(runCustomer({ 'content-length': LARGE, authorization: `Bearer ${wrongSecret}` }).status).toBe(401);
    expect(runCustomer({ 'content-length': LARGE, authorization: `Bearer ${expired}` }).status).toBe(401);
  });
});
