// Owner-only rows (metadata.ownerOnly) on the bell routes: Done, Reopen and a row's own button answer any login that is
// not the owner exactly as an unknown row does, and the lists ask for such rows only for the owner (Codex security review
// round 4 on #7548).
const express = require('express');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  safeErrorSummary: () => 'error',
  getAdminNotifications: jest.fn(async () => []),
  getAdminDoneNotifications: jest.fn(async () => []),
  isAdminOwnerOnly: jest.fn(async () => false),
  markAdminDone: jest.fn(async () => 1),
  getAdminNotificationState: jest.fn(async () => null),
  reopenAdminDone: jest.fn(async () => 'reopened'),
}));
jest.mock('../services/sms-operational-actions', () => ({ withTextNoteSources: jest.fn(async (rows) => rows) }));
jest.mock('../services/push-notifications', () => ({ status: jest.fn(() => ({ available: true, configured: true })) }));
jest.mock('../services/dashboard-alerts', () => ({ computeDashboardAlerts: jest.fn(async () => ({ alerts: [] })) }));
jest.mock('../services/notification-bell-policy', () => ({ isBellPolicyEnabled: () => true }));
jest.mock('../services/admin-unread', () => ({
  liveAlertNotifications: jest.fn(async () => ({ live: [], liveKeys: new Set() })),
  isLiveDuplicate: () => false,
  getUnreadCountForAdmin: jest.fn(),
}));
jest.mock('../services/admin-alert-buttons', () => ({ withAlertButtons: jest.fn(async (rows) => rows), runAlertButton: jest.fn(async () => ({ status: 200, body: { success: true } })) }));
jest.mock('../services/admin-alert-customer', () => ({ customersForAlerts: jest.fn(async () => new Map()) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const users = {
      admin: { id: 'admin-1', role: 'admin', email: 'contact@wavespestcontrol.com' },
      office: { id: 'office-1', role: 'admin', email: 'office@example.test' },
      tech: { id: 'tech-1', role: 'technician' },
    };
    const user = users[String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technicianId = user.id;
    req.techRole = user.role;
    req.technician = { id: user.id, email: user.email || null };
    return next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const mockDecisionLines = jest.fn(async () => new Map());
jest.mock('../services/customer-decisions', () => ({ decisionLines: (...args) => mockDecisionLines(...args) }));

const NotificationService = require('../services/notification-service');
const { runAlertButton } = require('../services/admin-alert-buttons');
const router = require('../routes/admin-notifications');

const ID = '00000000-0000-4000-8000-0000000000f1';
const VERSION = 'A'.repeat(32);

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/notifications', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('owner-only rows', () => {
  const put = (base, path, { who, body }) => fetch(`${base}/admin/notifications/${ID}/${path}`, {
    method: 'PUT', headers: { Authorization: `Bearer ${who}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const done = (base, who) => put(base, 'done', { who, body: { version: VERSION } });
  const reopen = (base, who) => put(base, 'reopen', { who, body: { doneAt: '2026-11-03 20:00:00.123456+00' } });

  test('Done on an owner-only row answers the office admin 404 not_found, like an unknown row, and closes nothing', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(true);
    await withServer(async (base) => {
      const res = await done(base, 'office');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    });
    expect(NotificationService.isAdminOwnerOnly).toHaveBeenCalledWith(ID, { role: 'admin', technicianId: 'office-1' });
    expect(NotificationService.markAdminDone).not.toHaveBeenCalled();
  });

  test('Done on an owner-only row works for the owner, with no lookup', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(true);
    await withServer(async (base) => {
      expect(await (await done(base, 'admin')).json()).toEqual({ success: true, updated: true });
    });
    expect(NotificationService.markAdminDone).toHaveBeenCalledTimes(1);
    expect(NotificationService.isAdminOwnerOnly).not.toHaveBeenCalled();
  });

  test('Done on any other row still works for the office admin', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(false);
    await withServer(async (base) => {
      expect((await done(base, 'office')).status).toBe(200);
    });
    expect(NotificationService.markAdminDone).toHaveBeenCalledTimes(1);
  });

  test('Reopen on an owner-only row answers the office admin 404 not_found and reopens nothing; the owner reopens', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(true);
    await withServer(async (base) => {
      const res = await reopen(base, 'office');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(NotificationService.reopenAdminDone).not.toHaveBeenCalled();
      expect(await (await reopen(base, 'admin')).json()).toEqual({ success: true, updated: true });
    });
    expect(NotificationService.reopenAdminDone).toHaveBeenCalledTimes(1);
  });

  test('the Recently done list asks for owner-only rows only for the owner login', async () => {
    await withServer(async (base) => {
      for (const who of ['office', 'admin']) {
        await fetch(`${base}/admin/notifications/done`, { headers: { Authorization: `Bearer ${who}` } });
      }
    });
    expect(NotificationService.getAdminDoneNotifications.mock.calls.map(([o]) => o.fullAccess)).toEqual([false, true]);
  });

  const tap = (base, who) => fetch(`${base}/admin/notifications/${ID}/actions/dismiss`, {
    method: 'POST', headers: { Authorization: `Bearer ${who}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ version: VERSION }),
  });

  test('a row button on an owner-only row answers the office admin 404 not_found and never runs', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(true);
    await withServer(async (base) => {
      const res = await tap(base, 'office');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    });
    expect(runAlertButton).not.toHaveBeenCalled();
  });

  test('the owner\'s tap runs with no lookup; any other row\'s button still runs for the office admin', async () => {
    NotificationService.isAdminOwnerOnly.mockResolvedValue(false);
    await withServer(async (base) => {
      expect((await tap(base, 'admin')).status).toBe(200);
      expect((await tap(base, 'office')).status).toBe(200);
    });
    expect(runAlertButton).toHaveBeenCalledTimes(2);
    expect(NotificationService.isAdminOwnerOnly).toHaveBeenCalledTimes(1);
  });

  test('the bell list asks for owner-only rows only for the owner login', async () => {
    await withServer(async (base) => {
      for (const who of ['office', 'admin']) {
        await fetch(`${base}/admin/notifications`, { headers: { Authorization: `Bearer ${who}` } });
      }
    });
    expect(NotificationService.getAdminNotifications.mock.calls.map(([, , o]) => o.fullAccess)).toEqual([false, true]);
  });
});

test('the bell list shows an admin what the owner already decided about the customer, and still answers when that read fails', async () => {
  const { customersForAlerts } = require('../services/admin-alert-customer');
  const said = ['Dec 24, owner said about invoice A-1: "hold" (do not charge)'];
  const list = () => withServer(async (base) => (await (await fetch(`${base}/admin/notifications`, { headers: { Authorization: 'Bearer office' } })).json()).notifications);
  NotificationService.getAdminNotifications.mockResolvedValue([{ id: ID, title: 'Bill overdue', metadata: {}, created_at: '2026-12-26T12:00:00Z' }]);
  customersForAlerts.mockResolvedValue(new Map([[ID, { id: 'c-1', name: 'Jane Doe' }]]));
  mockDecisionLines.mockResolvedValueOnce(new Map([['c-1', said]]));
  expect((await list())[0]).toMatchObject({ customer: { id: 'c-1' }, ownerSaid: said });
  mockDecisionLines.mockRejectedValueOnce(new Error('down'));
  expect((await list())[0]).not.toHaveProperty('ownerSaid');
});
