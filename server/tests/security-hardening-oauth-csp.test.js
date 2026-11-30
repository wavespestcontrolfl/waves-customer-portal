const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn() }));
jest.mock('../services/linkedin', () => ({ configured: false, getAuthUrl: jest.fn(), handleCallback: jest.fn(), getStatus: jest.fn() }));

const mockAdminAuthenticate = jest.fn((req, res, next) => {
  req.technician = { id: 'tech-1', role: 'admin', email: 'contact@wavespestcontrol.com' };
  req.technicianId = 'tech-1';
  req.techRole = 'admin';
  req.staffToken = { technicianId: 'tech-1', tokenVersion: 1 };
  next();
});
const mockRequireAdmin = jest.fn((req, res, next) => next());

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: mockAdminAuthenticate,
  requireAdmin: mockRequireAdmin,
}));

const mockGmailHandleCallback = jest.fn();
jest.mock('../services/email/gmail-client', () => ({
  getAuthUrl: jest.fn(() => 'https://accounts.google.com/o/oauth2/v2/auth'),
  handleCallback: mockGmailHandleCallback,
  isConnected: jest.fn(),
}));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn(async () => ({ newEmails: 0 })) }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({ unblockSender: jest.fn(), manualBlockSender: jest.fn() }));
jest.mock('../services/email/send-message', () => ({ sendEmailMessage: jest.fn() }));
jest.mock('../services/email/invoice-outcome', () => ({ countProcessedInvoices: jest.fn() }));

const mockWithClaimedStaffOAuthState = jest.fn();
const mockCreateStaffOAuthState = jest.fn();
jest.mock('../services/staff-oauth-state', () => ({
  createStaffOAuthState: mockCreateStaffOAuthState,
  withClaimedStaffOAuthState: mockWithClaimedStaffOAuthState,
}));

const mockGbpGetAuthUrl = jest.fn();
jest.mock('../services/google-business', () => ({
  getAuthUrl: mockGbpGetAuthUrl,
  handleCallback: jest.fn(),
  getStatus: jest.fn(),
}));

const adminEmailRouter = require('../routes/admin-email');
const adminSettingsRouter = require('../routes/admin-settings');

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Security hardening: OAuth callbacks and portal CSP', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('Gmail /oauth/callback redirects safely on error, missing params, and thrown XSS errors', async () => {
    const app = express();
    app.use('/api/admin/email', adminEmailRouter);

    await withServer(app, async (base) => {
      const denied = await fetch(`${base}/api/admin/email/oauth/callback?error=%3Cscript%3Ealert(1)%3C/script%3E`, { redirect: 'manual' });
      expect(denied.status).toBe(302);
      expect(denied.headers.get('location')).toMatch(/\/admin\/email\?gmailOAuth=error$/);
      expect(await denied.text()).not.toContain('<script>');

      const missing = await fetch(`${base}/api/admin/email/oauth/callback?code=abc`, { redirect: 'manual' });
      expect(missing.status).toBe(302);
      expect(missing.headers.get('location')).toMatch(/\/admin\/email\?gmailOAuth=error$/);

      mockWithClaimedStaffOAuthState.mockRejectedValueOnce(new Error('<img src=x onerror=alert(1)>'));
      const failed = await fetch(`${base}/api/admin/email/oauth/callback?code=abc&state=xyz`, { redirect: 'manual' });
      expect(failed.status).toBe(302);
      expect(failed.headers.get('location')).toMatch(/\/admin\/email\?gmailOAuth=error$/);
      expect(await failed.text()).not.toContain('<img');
    });
  });

  test('GBP /google/auth returns scrubbed JSON errors instead of raw text/html', async () => {
    const app = express();
    app.use('/api/admin/settings', adminSettingsRouter);

    await withServer(app, async (base) => {
      const missingLoc = await fetch(`${base}/api/admin/settings/google/auth`, { redirect: 'manual' });
      expect(missingLoc.status).toBe(400);
      expect(missingLoc.headers.get('content-type')).toMatch(/application\/json/);

      mockCreateStaffOAuthState.mockRejectedValueOnce(new Error('<script>alert(1)</script>'));
      const boom = await fetch(`${base}/api/admin/settings/google/auth?location=sarasota`, { redirect: 'manual' });
      expect(boom.status).toBe(500);
      expect(boom.headers.get('content-type')).toMatch(/application\/json/);
      const bodyText = await boom.text();
      expect(JSON.parse(bodyText)).toEqual({ error: 'Unable to start Google Business Profile sign-in.' });
      expect(bodyText).not.toContain('<script>');
    });
  });

  test('Portal CSP scriptSrc omits unsafe-eval', () => {
    const serverIndex = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const scriptSrcMatch = serverIndex.match(/scriptSrc:\s*\[([^\]]+)\]/);
    expect(scriptSrcMatch).not.toBeNull();
    expect(scriptSrcMatch[1]).not.toContain('unsafe-eval');
  });
});
