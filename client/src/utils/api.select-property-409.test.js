// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from './api';

function makeJwt(payload) {
  const encode = (obj) => btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

describe('api.selectAuthProperty 409 REFRESH_TOKEN_ALREADY_ROTATED recovery', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
    api.clearTokens();
  });

  afterEach(() => {
    global.fetch = origFetch;
    localStorage.clear();
    api.clearTokens();
  });

  it('adopts published rotated credentials for the same session and retries select-property once', async () => {
    const startAccess = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    const rotatedAccess = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    api.setTokens(startAccess, 'refresh-old');

    const sentRefreshTokens = [];
    global.fetch = vi.fn(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      sentRefreshTokens.push(body.refreshToken);
      if (sentRefreshTokens.length === 1) {
        // Simulate another tab publishing the rotated tokens right as our 409 arrives.
        localStorage.setItem('waves_token', rotatedAccess);
        localStorage.setItem('waves_refresh_token', 'refresh-new');
        return {
          ok: false,
          status: 409,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'Refresh token was already rotated by this session', code: 'REFRESH_TOKEN_ALREADY_ROTATED' }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ token: 'next-tok', refreshToken: 'refresh-final', customer: { id: 'cust-2' } }),
      };
    });

    const data = await api.selectAuthProperty('cust-2', 'prop-2');
    expect(data.customer.id).toBe('cust-2');
    expect(sentRefreshTokens).toEqual(['refresh-old', 'refresh-new']);
  });

  it('does NOT retry select-property if the published rotation switched to a different property/session', async () => {
    const startAccess = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    const otherPropAccess = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-99' });
    api.setTokens(startAccess, 'refresh-old');

    global.fetch = vi.fn(async () => {
      localStorage.setItem('waves_token', otherPropAccess);
      localStorage.setItem('waves_refresh_token', 'refresh-other');
      return {
        ok: false,
        status: 409,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ error: 'Refresh token was already rotated by this session', code: 'REFRESH_TOKEN_ALREADY_ROTATED' }),
      };
    });

    await expect(api.selectAuthProperty('cust-2')).rejects.toMatchObject({ status: 409, code: 'REFRESH_TOKEN_ALREADY_ROTATED' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    // Must never overwrite in-memory credentials with the foreign property's tokens.
    expect(api.token).toBe(startAccess);
    expect(api.refreshToken).toBe('refresh-old');
  });

  it('tracks the exact refreshToken sent after a 401 refresh so a subsequent 409 waits for r3 instead of replaying r2', async () => {
    const startAccess = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    const access2 = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    const access3 = makeJwt({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'prop-1' });
    api.setTokens(startAccess, 'r1');

    const selectRefreshTokens = [];
    global.fetch = vi.fn(async (url, opts) => {
      if (String(url).includes('/auth/refresh')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ token: access2, refreshToken: 'r2' }),
        };
      }
      const body = JSON.parse(opts.body);
      selectRefreshTokens.push(body.refreshToken);
      if (selectRefreshTokens.length === 1) {
        return { ok: false, status: 401, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ error: 'expired' }) };
      }
      if (selectRefreshTokens.length === 2) {
        localStorage.setItem('waves_token', access3);
        localStorage.setItem('waves_refresh_token', 'r3');
        return {
          ok: false,
          status: 409,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'Refresh token was already rotated by this session', code: 'REFRESH_TOKEN_ALREADY_ROTATED' }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ token: 'final', refreshToken: 'r4', customer: { id: 'cust-2' } }),
      };
    });

    const data = await api.selectAuthProperty('cust-2');
    expect(data.customer.id).toBe('cust-2');
    expect(selectRefreshTokens).toEqual(['r1', 'r2', 'r3']);
  });
});
