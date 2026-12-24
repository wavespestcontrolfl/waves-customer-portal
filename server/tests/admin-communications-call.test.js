process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockCallCreate = jest.fn();

jest.mock('twilio', () => jest.fn(() => ({
  calls: { create: mockCallCreate },
})));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/twilio', () => ({}));
jest.mock('../config', () => ({
  twilio: {
    accountSid: 'AC_test',
    authToken: 'auth_test',
  },
}));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => true),
  homeLineLive: jest.fn(() => false),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token !== 'admin') return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = { id: 'admin-1', role: 'admin' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    return next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) =>
    (req.techRole !== 'admin'
      ? res.status(403).json({ error: 'Admin access required' })
      : next()),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/sms-media', () => ({
  mediaFromOutboundAttachments: jest.fn(() => []),
  signMediaForClient: jest.fn(async (media) => media),
}));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(() => Promise.resolve()),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(() => Promise.resolve()),
}));

const express = require('express');
const db = require('../models/db');
const communicationsRouter = require('../routes/admin-communications');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');
const { homeLineLive } = require('../config/feature-gates');

function query({ result = [], returning } = {}) {
  const q = {};
  [
    'where',
    'whereNull',
    'whereRaw',
    'whereIn',
    'modify',
    'orderBy',
    'limit',
    'insert',
    'update',
  ].forEach((method) => {
    q[method] = jest.fn(() => q);
  });
  q.returning = jest.fn(async () => returning || []);
  q.first = jest.fn(async () => (Array.isArray(result) ? result[0] : result));
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/communications', communicationsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('admin communications voice route', () => {
  const originalAdamPhone = process.env.ADAM_PHONE;

  beforeEach(() => {
    jest.clearAllMocks();
    homeLineLive.mockReturnValue(false);
    process.env.ADAM_PHONE = '+19415993489';
    mockCallCreate.mockRejectedValue(new Error('Twilio voice unavailable'));
    db.mockImplementation((table) => {
      if (table === 'technicians') return query({ result: null });
      if (table === 'customers') return query({ result: [] });
      if (table === 'call_log') return query({ returning: [{ id: 'call-log-1' }] });
      throw new Error(`Unexpected table ${table}`);
    });
  });

  afterEach(() => {
    if (originalAdamPhone === undefined) delete process.env.ADAM_PHONE;
    else process.env.ADAM_PHONE = originalAdamPhone;
  });

  test('failure alert uses actual default caller ID and admin leg recipient', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/call`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ to: '+15551234567' }),
      });
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(body.error).toBe('Twilio voice unavailable');
      expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({
        channel: 'voice',
        direction: 'outbound',
        phase: 'send_api',
        from: '+19412975749',
        to: '+19415993489',
        link: '/admin/communications',
      }));
    });
  });

  test('bridges regular click-to-call to the logged-in active staff member usable cell instead of ADAM_PHONE', async () => {
    mockCallCreate.mockResolvedValueOnce({ sid: 'CA_staff_cell' });
    db.mockImplementation((table) => {
      if (table === 'technicians') return query({ result: [{ id: 'admin-1', phone: '+19415550177' }] });
      if (table === 'customers') return query({ result: [] });
      if (table === 'call_log') return query({ returning: [{ id: 'call-log-staff' }] });
      throw new Error(`Unexpected table ${table}`);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/call`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ to: '+15551234567' }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ success: true, callSid: 'CA_staff_cell' });
      expect(mockCallCreate).toHaveBeenCalledWith(expect.objectContaining({
        to: '+19415550177',
      }));
    });
  });

  test('ownCell: an office login with no cell saved is refused, never rung on the owner phone', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', ownCell: true }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/needs a cell number/);
      expect(mockCallCreate).not.toHaveBeenCalled();
    });
  });

  test('rejects callback attempts that target the admin bridge phone', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/call`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+1 (941) 599-3489',
          fromNumber: '+19412972606',
          source: 'call-log-callback',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toBe('to must be a customer phone, not the admin bridge phone');
      expect(mockCallCreate).not.toHaveBeenCalled();
      expect(alertTwilioFailure).not.toHaveBeenCalled();
    });
  });

  describe('caller ID (GATE_HOME_LINE, home-line PR 2)', () => {
    const MAIN = '+19412975749';
    const PARRISH = '+19412972817';
    const parrishCustomer = { id: 'cust-1', first_name: 'Test', last_name: 'Customer', phone: '+15551234567', address_line1: '1 A St', city: '', zip: '34219' };

    async function callFor(customerRow) {
      db.mockImplementation((table) => {
        if (table === 'technicians') return query({ result: null });
        if (table === 'customers') return query({ result: customerRow ? [customerRow] : [] });
        if (table === 'call_log') return query({ returning: [{ id: 'call-log-1' }] });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', fromNumber: MAIN }),
        });
      });
      expect(mockCallCreate).toHaveBeenCalledTimes(1);
      return mockCallCreate.mock.calls[0][0];
    }

    // The customer leg presents the home line (callerIdNumber on the prompt
    // URL, which /outbound-connect turns into <Dial callerId>). The staff leg
    // — calls.create's `from`, the ring to the admin cell — stays on the main
    // line whatever the gate says: ringing the cell from a rotating office
    // line is what its unknown-caller screening silenced, so nobody could
    // press 1 and no outbound call connected.
    test('gate on: a linked customer is called from their home line; the staff cell still rings from main', async () => {
      homeLineLive.mockReturnValue(true);
      const call = await callFor(parrishCustomer);
      expect(call.from).toBe(MAIN);
      expect(call.url).toContain(`callerIdNumber=${encodeURIComponent(PARRISH)}`);
      expect(alertTwilioFailure).toHaveBeenCalledWith(expect.objectContaining({ from: PARRISH }));
    });

    test('gate on: a customer whose address names no office gets Bradenton (owner 2026-10-02)', async () => {
      homeLineLive.mockReturnValue(true);
      const call = await callFor({ ...parrishCustomer, zip: '', city: '' });
      expect(call.from).toBe(MAIN);
      expect(call.url).toContain(`callerIdNumber=${encodeURIComponent('+19413187612')}`);
    });

    test('gate on: a service-contact number sent with customerIdHint calls from that customer\'s home line', async () => {
      homeLineLive.mockReturnValue(true);
      db.mockImplementation((table) => {
        if (table === 'technicians') return query({ result: null });
        if (table === 'customers') return query({ result: { ...parrishCustomer, phone: '+15550000001', service_contact_phone: '+15551234567' } });
        if (table === 'call_log') return query({ returning: [{ id: 'call-log-1' }] });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', customerIdHint: '11111111-1111-4111-8111-111111111111' }),
        });
      });
      expect(mockCallCreate).toHaveBeenCalledWith(expect.objectContaining({
        from: MAIN, url: expect.stringContaining(`callerIdNumber=${encodeURIComponent(PARRISH)}`),
      }));
    });

    test('customerId with a number the customer is not known by is refused', async () => {
      db.mockImplementation((table) => {
        if (table === 'technicians') return query({ result: null });
        if (table === 'customers') return query({ result: { ...parrishCustomer, phone: '+15550000001' } });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', customerId: 'cust-1' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('to must match the selected customer phone');
      });
      expect(mockCallCreate).not.toHaveBeenCalled();
    });

    test('relatedCommitmentId with customerId accepts Realtime V2 alternate callback_phone and refuses unrelated numbers', async () => {
      const commitId = '22222222-2222-4222-8222-222222222222';
      const expectedAt = '2026-06-24T12:00:00.000Z';
      const origCall = { id: 'cl-orig', customer_id: 'cust-1', direction: 'inbound', from_phone: '+15550000001', to_phone: MAIN, metadata: { gpt_live: { callback_phone: '+15559876543' } } };
      const qx = (opts) => { const r = query(opts); ['select', 'forUpdate', 'del', 'whereNotIn', 'orWhere'].forEach((m) => { r[m] = jest.fn(() => r); }); return r; };
      db.raw = (sql, params) => ({ sql, params });
      db.transaction = async (fn) => fn(db);
      db.mockImplementation((table) => {
        if (table === 'technicians') return qx({ result: { id: 'admin-1', phone: '+19415993489' } });
        if (table === 'customers') return qx({ result: { ...parrishCustomer, id: 'cust-1', phone: '+15550000001' } });
        if (table === 'call_log as cl') return qx({ result: origCall });
        if (table === 'call_log') return qx({ result: null, returning: [{ id: 'call-log-cb' }] });
        if (table === 'call_commitments as cc') return qx({ result: { id: commitId, call_log_id: 'cl-orig', status: 'open', human_state: 'confirmed', updated_at: expectedAt } });
        if (table === 'call_commitments') return qx({ result: [] });
        if (table === 'sms_send_claims') return qx({ result: [] });
        if (table === 'audit_log') return qx({ result: [], returning: [{ id: 'audit-1' }] });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        const badRes = await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551112222', customerId: 'cust-1', relatedCommitmentId: commitId, expected_at: expectedAt }),
        });
        expect(badRes.status).toBe(400);
        expect((await badRes.json()).error).toBe('to must match the selected customer phone');

        mockCallCreate.mockResolvedValueOnce({ sid: 'CA_alt_cb' });
        const origRaw = db.raw;
        db.raw = jest.fn((sql) => (sql.includes('sms_send_claims') ? { rows: [{ id: 1 }] } : origRaw(sql)));
        const okRes = await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15559876543', customerId: 'cust-1', relatedCommitmentId: commitId, expected_at: expectedAt }),
        });
        expect(okRes.status).toBe(200);
      });
      expect(mockCallCreate).toHaveBeenCalledTimes(1);
    });

    test('customerIdHint (Leads): linked when the number is that customer\'s', async () => {
      homeLineLive.mockReturnValue(true);
      db.mockImplementation((table) => {
        if (table === 'technicians') return query({ result: null });
        if (table === 'customers') return query({ result: { ...parrishCustomer, phone: '+15550000001', secondary_phone: '+15551234567' } });
        if (table === 'call_log') return query({ returning: [{ id: 'call-log-1' }] });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', customerIdHint: '11111111-1111-4111-8111-111111111111' }),
        });
      });
      expect(mockCallCreate).toHaveBeenCalledWith(expect.objectContaining({
        from: MAIN, url: expect.stringContaining(`callerIdNumber=${encodeURIComponent(PARRISH)}`),
      }));
    });

    test('customerIdHint with a number that is not theirs: never refused, main line', async () => {
      homeLineLive.mockReturnValue(true);
      let customerReads = 0;
      db.mockImplementation((table) => {
        if (table === 'technicians') return query({ result: null });
        // 1st read: the hinted customer (other number); 2nd: the phone-only lookup (none).
        if (table === 'customers') return query({ result: customerReads++ === 0 ? { ...parrishCustomer, phone: '+15550000001' } : [] });
        if (table === 'call_log') return query({ returning: [{ id: 'call-log-1' }] });
        throw new Error(`Unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/call`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', customerIdHint: '11111111-1111-4111-8111-111111111111' }),
        });
        expect(res.status).not.toBe(400);
      });
      expect(mockCallCreate).toHaveBeenCalledWith(expect.objectContaining({
        from: MAIN, url: expect.stringContaining(`callerIdNumber=${encodeURIComponent(MAIN)}`),
      }));
    });

    test('gate off: the main line on both legs, as before', async () => {
      const call = await callFor(parrishCustomer);
      expect(call.from).toBe(MAIN);
      expect(call.url).toContain(`callerIdNumber=${encodeURIComponent(MAIN)}`);
    });
  });

  // The bell's Call button (services/alert-call-button.js) runs this same handler in-process, as the admin.
  describe('placeCallFromAlert (the bell\'s Call button)', () => {
    const { placeCallFromAlert } = communicationsRouter;

    test('places the call the page would, answering as the route answers', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CA_alert' });
      const answer = await placeCallFromAlert({ body: { to: '+15551234567', source: 'call-log-callback' }, technicianId: 'admin-1' });
      expect(answer).toEqual({ status: 200, json: { success: true, callSid: 'CA_alert', callLogId: 'call-log-1' } });
      expect(mockCallCreate).toHaveBeenCalledTimes(1);
      // The admin cell rings first, from the main line, exactly as for the page's button.
      expect(mockCallCreate.mock.calls[0][0]).toMatchObject({ to: '+19415993489', from: '+19412975749' });
    });

    test('a refusal answers its status and message; a failure the route passes on rejects', async () => {
      await expect(placeCallFromAlert({ body: { to: '+1 (941) 599-3489', source: 'call-log-callback' }, technicianId: 'admin-1' }))
        .resolves.toEqual({ status: 400, json: { error: 'to must be a customer phone, not the admin bridge phone' } });
      await expect(placeCallFromAlert({ body: { to: '+15551234567' }, technicianId: 'admin-1' })).rejects.toThrow('Twilio voice unavailable');
      expect(alertTwilioFailure).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /sender (staff texts, home-line PR 3)', () => {
    const get = (qs) => withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sender?${qs}`, { headers: { Authorization: 'Bearer admin' } });
      return { status: res.status, body: await res.json() };
    });

    test('gate off: null, so the composer keeps its thread line', async () => {
      expect(await get('phone=%2B15551234567')).toEqual({ status: 200, body: { fromNumber: null } });
    });

    test('gate on: the line they texted within 30 days', async () => {
      homeLineLive.mockReturnValue(true);
      db.mockImplementation((table) => {
        if (table === 'sms_log') return query({ result: { to_phone: '+19412973337' } });
        throw new Error(`Unexpected table ${table}`);
      });
      const { status, body } = await get('phone=%2B15551234567&customerId=11111111-1111-4111-8111-111111111111');
      expect(status).toBe(200);
      expect(body).toMatchObject({ fromNumber: '+19412973337', reason: 'conversation' });
      expect(body.replaceableLines).toEqual(expect.arrayContaining(['+19412975749', '+19412973337']));
    });

    test('gate on: a thread on a non-customer line (recruiting / tech) keeps it', async () => {
      homeLineLive.mockReturnValue(true);
      expect((await get('phone=%2B15551234567&currentLine=%2B15559990000')).body).toEqual({ fromNumber: null });
    });

    test('gate on: a missing phone is a 400', async () => {
      homeLineLive.mockReturnValue(true);
      expect((await get('phone=')).status).toBe(400);
    });
  });
});
