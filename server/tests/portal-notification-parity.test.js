'use strict';

/**
 * Guard tests for Portal admin notification parity with inbound SMS:
 *   1. POST /api/schedule/:id/reschedule rings the admin bell with bell:true +
 *      dedupeKey + metadata.requestId and pages admin phones via portal_ask.
 *   2. Cancellation-flow ownerTask actions (owner_call, owner_text,
 *      transfer_request, configure_services, book_reservice) page admin phones
 *      via portal_ask on fresh bells, never on deduped bells.
 *   3. deliverOpsDigest invokes onRing only when a row actually rang (never on
 *      quiet, activity-only, suppressed, non-ringing dedupe, or rolled-back trx).
 */
const express = require('express');
const http = require('http');

let mockNotifyAdmin;
let mockPushPortalAsk;
let mockCustomerShortName;
let mockServiceRow;
let mockInsertedRequest;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...args) => mockNotifyAdmin(...args),
}));
jest.mock('../services/portal-ask-push', () => {
  const actual = jest.requireActual('../services/portal-ask-push');
  return {
    ...actual,
    pushPortalAsk: (...args) => mockPushPortalAsk(...args),
    customerShortName: (...args) => mockCustomerShortName(...args),
  };
});
jest.mock('../services/request-app-notifications', () => ({ send: jest.fn(async () => ({})) }));
jest.mock('../services/estimate-card-holds', () => ({ handleCardHoldCancellation: jest.fn(async () => ({})) }));
jest.mock('../services/visit-groups', () => ({ handleChildStopChanged: jest.fn(async () => ({})) }));
jest.mock('../services/reservice-link', () => ({ reserviceStreamlineAccess: jest.fn(async () => null) }));
jest.mock('../services/reservice-scheduler', () => ({ reserviceSelfServeEnabled: jest.fn(() => true) }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-99';
    req.customer = { id: 'cust-99', first_name: 'Taylor', last_name: 'Morgan', phone: '+19415550199' };
    next();
  },
}));

jest.mock('../models/db', () => {
  const makeBuilder = (table) => {
    const b = {
      where: jest.fn(() => b),
      whereIn: jest.fn(() => b),
      whereNotIn: jest.fn(() => b),
      whereRaw: jest.fn(() => b),
      whereNull: jest.fn(() => b),
      forUpdate: jest.fn(() => b),
      orderBy: jest.fn(() => b),
      select: jest.fn(() => b),
      first: jest.fn(async () => (table === 'scheduled_services' ? mockServiceRow : null)),
      update: jest.fn(async () => 1),
      insert: jest.fn((payload) => {
        if (table === 'service_requests') mockInsertedRequest = { id: 'req-sched-1', ...payload };
        return {
          returning: jest.fn(async () => [mockInsertedRequest || { id: 'row-1', ...payload }]),
          then: (resolve, reject) => Promise.resolve([mockInsertedRequest || { id: 'row-1', ...payload }]).then(resolve, reject),
        };
      }),
    };
    return b;
  };
  const fn = jest.fn((table) => makeBuilder(table));
  fn.transaction = jest.fn(async (cb) => {
    const trx = jest.fn((table) => makeBuilder(table));
    trx.raw = jest.fn();
    trx.fn = { now: () => new Date('2026-12-20T12:00:00Z') };
    return cb(trx);
  });
  return fn;
});

const scheduleRouter = require('../routes/schedule');
const { executeAcceptedAction } = require('../services/cancellation-resolution/actions');
const { deliverOpsDigest } = require('../services/ops-digest');
const { etDateString, addETDays } = require('../utils/datetime-et');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const futureEtDate = (daysAhead) => etDateString(addETDays(new Date(), daysAhead));

async function postReschedule(id, body) {
  const app = express();
  app.use(express.json());
  app.use('/api/schedule', scheduleRouter);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/schedule/${id}/reschedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const savedEnv = {
  GATE_OPS_DIGESTS_IN_APP: process.env.GATE_OPS_DIGESTS_IN_APP,
  GATE_AGENT_ACTIVITY: process.env.GATE_AGENT_ACTIVITY,
  GATE_RESERVICE_STREAMLINE: process.env.GATE_RESERVICE_STREAMLINE,
};
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
  process.env.GATE_AGENT_ACTIVITY = 'true';
  process.env.GATE_RESERVICE_STREAMLINE = 'true';
  mockNotifyAdmin = jest.fn(async () => ({ id: 'bell-1', deduped: false }));
  mockPushPortalAsk = jest.fn(async () => ({ sent: true }));
  mockCustomerShortName = jest.fn(async () => 'Taylor M.');
  mockInsertedRequest = null;
  mockServiceRow = {
    id: 'svc-42',
    customer_id: 'cust-99',
    service_type: 'pest_control',
    scheduled_date: futureEtDate(8),
    status: 'confirmed',
    notes: '',
  };
});

describe('POST /api/schedule/:id/reschedule notification parity', () => {
  test('rings with bell:true + dedupeKey + requestId and sends a lock-screen-safe portal_ask push', async () => {
    const scheduledDate = mockServiceRow.scheduled_date;
    const preferredDate = futureEtDate(10);
    const res = await postReschedule('svc-42', {
      preferredDate,
      notes: 'Gate code 4412 call 941-555-0199',
    });
    expect(res.status).toBe(200);
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, _body, opts] = mockNotifyAdmin.mock.calls[0];
    expect(category).toBe('schedule');
    expect(title).toContain('Taylor Morgan');
    expect(opts).toMatchObject({
      bell: true,
      dedupeKey: 'portal-reschedule:req-sched-1',
      metadata: {
        requestId: 'req-sched-1',
        scheduledServiceId: 'svc-42',
        customerId: 'cust-99',
        preferredDate: expect.any(Date),
      },
    });
    expect(mockPushPortalAsk).toHaveBeenCalledTimes(1);
    const pushPayload = mockPushPortalAsk.mock.calls[0][0];
    expect(pushPayload).toEqual({
      itemKey: 'request:req-sched-1',
      title: 'Answer a portal reschedule request',
      body: 'Taylor M. requested to reschedule a visit',
      link: `/admin/dispatch?tab=schedule&date=${scheduledDate}&appointment=svc-42`,
      customerId: 'cust-99',
    });
    expect(JSON.stringify(pushPayload)).not.toMatch(/Morgan|4412|941|555/);
  });

  test.each([
    ['suppressed bell', { id: null, suppressed: true }],
    ['deduped bell', { id: 'bell-1', deduped: true }],
    ['failed bell write', null],
  ])('does not push on %s', async (_label, bellResult) => {
    mockNotifyAdmin.mockResolvedValueOnce(bellResult);
    const res = await postReschedule('svc-42', { preferredDate: futureEtDate(10) });
    expect(res.status).toBe(200);
    expect(mockPushPortalAsk).not.toHaveBeenCalled();
  });
});

describe('cancellation-resolution ownerTask portal_ask push parity', () => {
  test('owner_call pushes portal_ask with lock-screen-safe copy and never leaks customer notes', async () => {
    await executeAcceptedAction({
      customerId: 'cust-99',
      caseRow: { id: 'case-7', reason_code: 'price' },
      action: { type: 'owner_call' },
      params: { note: 'Call me at 941-555-0199 before Friday' },
    });
    await flush();
    expect(mockPushPortalAsk).toHaveBeenCalledTimes(1);
    const payload = mockPushPortalAsk.mock.calls[0][0];
    expect(payload).toEqual({
      itemKey: 'cancel-resolution:owner_call:case-7',
      title: 'Call a customer from cancel flow',
      body: 'Taylor M. submitted a request in the portal',
      link: '/admin/customers?customerId=cust-99',
      customerId: 'cust-99',
    });
    expect(JSON.stringify(payload)).not.toMatch(/Morgan|941|555|Friday/);
  });

  test('deduped ownerTask bell does not double-push', async () => {
    mockNotifyAdmin.mockResolvedValueOnce({ id: 'bell-1', deduped: true });
    await executeAcceptedAction({
      customerId: 'cust-99',
      caseRow: { id: 'case-8', reason_code: 'moving' },
      action: { type: 'transfer_request' },
      params: { newAddress: '100 Main St, Sarasota FL' },
    });
    await flush();
    expect(mockPushPortalAsk).not.toHaveBeenCalled();
  });
});

describe('deliverOpsDigest onRing hook', () => {
  test('invokes onRing for fresh ringing rows and refreshed rung rows, keeping return shape unchanged', async () => {
    const onRing = jest.fn();
    mockNotifyAdmin.mockResolvedValueOnce({ id: 'n-fresh', deduped: false, metadata: {} });
    const out = await deliverOpsDigest({
      key: 'owner-alert:promotion-interest',
      subject: 'ACT: Follow up',
      text: 'Details',
      audience: 'owner',
      onRing,
      sendEmail: jest.fn(),
    });
    expect(out).toEqual({ ok: true, channel: 'in_app', id: 'n-fresh' });
    expect(onRing).toHaveBeenCalledTimes(1);

    onRing.mockClear();
    mockNotifyAdmin.mockResolvedValueOnce({ id: 'n-refresh', deduped: true, refreshed: true, rung: true, metadata: {} });
    await deliverOpsDigest({
      key: 'owner-alert:promotion-interest',
      subject: 'ACT: Follow up',
      text: 'Details',
      audience: 'owner',
      onRing,
      sendEmail: jest.fn(),
    });
    expect(onRing).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['suppressed', { id: null, suppressed: true }],
    ['quiet metadata', { id: 'n-q', deduped: false, metadata: { quiet: true } }],
    ['activity feed', { id: 'n-a', deduped: false, metadata: { feed: 'activity' } }],
    ['plain dedupe', { id: 'n-d', deduped: true, metadata: {} }],
    ['quiet refresh', { id: 'n-qr', deduped: true, refreshed: true, rung: false, metadata: {} }],
  ])('skips onRing for %s', async (_label, row) => {
    const onRing = jest.fn();
    mockNotifyAdmin.mockResolvedValueOnce(row);
    await deliverOpsDigest({
      key: 'owner-alert:promotion-interest',
      subject: 'ACT: Follow up',
      text: 'Details',
      audience: 'owner',
      onRing,
      sendEmail: jest.fn(),
    });
    expect(onRing).not.toHaveBeenCalled();
  });

  test('defers onRing until trx.executionPromise commits and skips on rollback', async () => {
    const onRing = jest.fn();
    let resolveCommit;
    const trx = jest.fn();
    trx.executionPromise = new Promise((r) => { resolveCommit = r; });
    mockNotifyAdmin.mockResolvedValueOnce({ id: 'n-trx', deduped: false, metadata: {} });
    await deliverOpsDigest({
      key: 'owner-alert:promotion-interest',
      subject: 'ACT: Follow up',
      text: 'Details',
      audience: 'owner',
      trx,
      onRing,
      sendEmail: jest.fn(),
    });
    expect(onRing).not.toHaveBeenCalled();
    resolveCommit();
    await flush();
    expect(onRing).toHaveBeenCalledTimes(1);

    onRing.mockClear();
    let rejectRollback;
    const failedTrx = jest.fn();
    failedTrx.executionPromise = new Promise((_r, rej) => { rejectRollback = rej; });
    mockNotifyAdmin.mockResolvedValueOnce({ id: 'n-rb', deduped: false, metadata: {} });
    await deliverOpsDigest({
      key: 'owner-alert:promotion-interest',
      subject: 'ACT: Follow up',
      text: 'Details',
      audience: 'owner',
      trx: failedTrx,
      onRing,
      sendEmail: jest.fn(),
    });
    rejectRollback(new Error('rollback'));
    await flush();
    expect(onRing).not.toHaveBeenCalled();
  });
});
