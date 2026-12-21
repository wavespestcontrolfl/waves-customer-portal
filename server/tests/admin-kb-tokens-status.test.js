/**
 * GET /api/admin/kb/tokens/status hardening (Settings audit #11):
 * - requires requireAdmin directly on the route (technician gets 403 even with
 *   GATE_STAFF_DEFAULT_DENY off)
 * - returns ONLY the 8 fields TokensTab.jsx renders, strips internal metadata
 *   keys, redacts secret patterns in last_error, and drops non-https or secret
 *   query parameters on authUrl / refreshUrl.
 */
const express = require('express');

const mockGetTokenStatus = jest.fn();
jest.mock('../services/knowledge-base', () => ({
  getTokenStatus: (...args) => mockGetTokenStatus(...args),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const role = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!role) return res.status(401).json({ error: 'Admin authentication required' });
    req.techRole = role;
    return next();
  },
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Forbidden' })),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/kb', require('../routes/admin-kb'));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => jest.clearAllMocks());

describe('GET /api/admin/kb/tokens/status', () => {
  test('refuses technician tokens with 403 directly via requireAdmin', async () => {
    const res = await fetch(`${base}/api/admin/kb/tokens/status`, {
      headers: { Authorization: 'Bearer technician' },
    });
    expect(res.status).toBe(403);
    expect(mockGetTokenStatus).not.toHaveBeenCalled();
  });

  test('returns only UI fields for admin, strips internal columns/metadata, and redacts secret strings', async () => {
    mockGetTokenStatus.mockResolvedValueOnce([
      {
        id: 'tok-1',
        platform: 'bouncie',
        env_var_name: 'BOUNCIE_REFRESH_TOKEN',
        status: 'error',
        token_type: 'oauth',
        credential_type: 'oauth',
        notes: 'internal secret note',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        expires_at: '2026-12-31T00:00:00Z',
        last_verified_at: '2026-12-20T12:00:00Z',
        last_error: 'HTTP 401 Authorization: Bearer sk_live_secret12345 failed at https://api.example.com?access_token=abc999&api_key=xyz',
        metadata: JSON.stringify({
          ttl: '60 days',
          authUrl: 'https://auth.example.com/oauth?client=waves&token=leaked123',
          refreshUrl: 'javascript:alert(1)',
          source: 'bouncie_oauth_tokens',
          access_token_present: true,
          refresh_token_present: true,
        }),
      },
    ]);

    const res = await fetch(`${base}/api/admin/kb/tokens/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tokens).toHaveLength(1);
    const [row] = body.tokens;
    expect(Object.keys(row).sort()).toEqual([
      'env_var_name',
      'expires_at',
      'id',
      'last_error',
      'last_verified_at',
      'metadata',
      'platform',
      'status',
    ]);
    expect(row.last_error).not.toContain('sk_live_secret12345');
    expect(row.last_error).not.toContain('abc999');
    expect(row.last_error).not.toContain('xyz');
    expect(row.last_error).toContain('[redacted]');
    expect(row.metadata).toEqual({
      ttl: '60 days',
      authUrl: 'https://auth.example.com/oauth?client=waves',
    });
  });
});
