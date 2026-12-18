'use strict';

// POST /api/billing/autopay/pause: enforces the 60 ET-day cap on new pauses
// (grandfathering existing rows untouched) and raises a durable office bell
// through composeAdminAlert / raiseAdminAlert without leaking PII or failing
// the pause response when the bell write fails.

jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-pause-1';
    req.customer = global.__TEST_CUSTOMER__ || {
      id: 'cust-pause-1',
      first_name: 'Jordan',
      last_name: 'Rivera',
    };
    next();
  },
  isCancelledCustomerRow: () => false,
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/autopay-log', () => ({
  logAutopay: jest.fn(async () => {}),
  getRecent: jest.fn(async () => []),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1' })),
  safeErrorSummary: jest.fn((err) => err?.code || err?.name || 'error'),
}));

const express = require('express');
const db = require('../models/db');
const logger = require('../services/logger');
const { logAutopay } = require('../services/autopay-log');
const NotificationService = require('../services/notification-service');
const { etDateString, addETDays } = require('../utils/datetime-et');
const autopayRouter = require('../routes/customer-autopay');

async function postPause(body) {
  const app = express();
  app.use(express.json());
  app.use('/api/billing/autopay', autopayRouter);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/billing/autopay/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('POST /api/billing/autopay/pause', () => {
  let updates;

  beforeEach(() => {
    jest.clearAllMocks();
    delete global.__TEST_CUSTOMER__;
    updates = [];
    db.mockImplementation((table) => ({
      where: (criteria) => ({
        update: async (patch) => {
          updates.push({ table, criteria, patch });
          return 1;
        },
      }),
    }));
  });

  test('exports MAX_AUTOPAY_PAUSE_DAYS = 60', () => {
    expect(autopayRouter.MAX_AUTOPAY_PAUSE_DAYS).toBe(60);
  });

  test('allows pausing up to exact 60 ET days and raises a valid durable office bell', async () => {
    const day60 = etDateString(addETDays(new Date(), 60));
    const res = await postPause({ until: day60, reason: 'Snowbird trip for the spring' });

    expect(res).toEqual({ status: 200, body: { success: true, paused_until: day60 } });
    expect(updates).toEqual([{
      table: 'customers',
      criteria: { id: 'cust-pause-1' },
      patch: { autopay_paused_until: day60, autopay_pause_reason: 'Snowbird trip for the spring' },
    }]);
    expect(logAutopay).toHaveBeenCalledWith('cust-pause-1', 'autopay_paused', {
      details: { paused_until: day60, reason: 'Snowbird trip for the spring' },
    });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('billing');
    expect(headline).toBe("Billing — review Jordan Rivera's Auto Pay pause");
    expect(headline.length).toBeLessThanOrEqual(60);
    expect(why).toContain('Auto Pay paused through ');
    expect(why).toContain('Snowbird trip for the spring');
    expect(why).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(why.length).toBeLessThanOrEqual(110);
    expect(opts).toMatchObject({
      bell: true,
      link: '/admin/customers?customerId=cust-pause-1',
      dedupeKey: `autopay-paused:cust-pause-1:${day60}`,
      dedupeOpenOnly: true,
      metadata: expect.objectContaining({
        area: 'Billing',
        severity: 'needs-you',
        doneWhen: 'autopay_pause_reviewed',
        who: 'person',
        subject: { type: 'customer', id: 'cust-pause-1' },
        customer_id: 'cust-pause-1',
        paused_until: day60,
      }),
    });
    const routeWarns = logger.warn.mock.calls.filter(([msg]) => /\[customer-autopay\]|\[admin-alert\]/.test(String(msg)));
    expect(routeWarns).toEqual([]);
  });

  test('rejects pause beyond 60 ET days (day 61) with 400 and performs no writes or alerts', async () => {
    const day61 = etDateString(addETDays(new Date(), 61));
    const res = await postPause({ until: day61, reason: 'Away all year' });

    expect(res).toEqual({
      status: 400,
      body: { error: 'Auto Pay can be paused for up to 60 days.' },
    });
    expect(updates).toEqual([]);
    expect(logAutopay).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('rejects today or past dates with 400', async () => {
    const today = etDateString(new Date());
    const res = await postPause({ until: today });
    expect(res).toEqual({ status: 400, body: { error: 'date must be in the future' } });
    expect(updates).toEqual([]);
  });

  test('handles reasons with phone numbers, ISO dates, or exclamation marks without breaking composeAdminAlert', async () => {
    const day14 = etDateString(addETDays(new Date(), 14));
    const res = await postPause({
      until: day14,
      reason: 'Call me at 941-555-0199 before 2026-12-31! Thanks so much.',
    });

    expect(res.status).toBe(200);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [, , why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(why).not.toMatch(/941-555-0199|\d{4}-\d{2}-\d{2}|!/);
    expect(opts.detail).not.toContain('941-555-0199');
    const routeWarns = logger.warn.mock.calls.filter(([msg]) => /\[customer-autopay\]|\[admin-alert\]/.test(String(msg)));
    expect(routeWarns).toEqual([]);
  });

  test('bell write failure (reject or null) never blocks the pause response and never logs sensitive error text', async () => {
    const secretReason = 'Private medical leave at 123 Secret Ln';
    NotificationService.notifyAdmin.mockRejectedValueOnce(new Error(`db failed for Jordan Rivera: ${secretReason}`));
    const day10 = etDateString(addETDays(new Date(), 10));

    const res = await postPause({ until: day10, reason: secretReason });
    expect(res).toEqual({ status: 200, body: { success: true, paused_until: day10 } });
    await new Promise((resolve) => setImmediate(resolve));
    const routeWarns = logger.warn.mock.calls.filter(([msg]) => String(msg).includes('[customer-autopay]'));
    expect(routeWarns).toHaveLength(1);
    expect(routeWarns[0][0]).not.toContain(secretReason);
    expect(routeWarns[0][0]).not.toContain('Jordan Rivera');

    NotificationService.notifyAdmin.mockResolvedValueOnce(null);
    const res2 = await postPause({ until: day10, reason: 'Short trip' });
    expect(res2).toEqual({ status: 200, body: { success: true, paused_until: day10 } });
    await new Promise((resolve) => setImmediate(resolve));
    const allWarns = logger.warn.mock.calls.filter(([msg]) => String(msg).includes('[customer-autopay]'));
    expect(allWarns).toHaveLength(2);
  });

  test('rejects non-string or oversized (>300 char) pause reasons with 400 before writing or redacting', async () => {
    const day14 = etDateString(addETDays(new Date(), 14));
    const oversized = await postPause({ until: day14, reason: 'a'.repeat(301) });
    expect(oversized).toEqual({ status: 400, body: { error: 'Pause reason must be 300 characters or fewer.' } });

    const nonString = await postPause({ until: day14, reason: { text: 'bad' } });
    expect(nonString).toEqual({ status: 400, body: { error: 'invalid pause reason' } });
    expect(updates).toEqual([]);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});
