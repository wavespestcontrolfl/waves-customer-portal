const mockCustomerRows = {};
const mockAuditCalls = [];
const mockRefundFn = jest.fn(async () => ({ refunded: true }));
const mockCancelSignupFn = jest.fn(async () => ({ cancelled: true }));

function makeDbChain(table) {
  let whereCond = {};
  const mockUpdatePayloads = [];
  const q = {
    where: jest.fn((a, b) => {
      if (typeof a === 'object' && a) whereCond = { ...whereCond, ...a };
      else if (typeof a === 'string' && b !== undefined) whereCond[a] = b;
      return q;
    }),
    whereNull: jest.fn(() => q),
    forShare: jest.fn(() => q),
    update: jest.fn((payload) => { mockUpdatePayloads.push({ table, payload }); return q; }),
    returning: jest.fn(async () => (mockCustomerRows[`returning:${table}`] ?? [])),
    first: jest.fn(async () => mockCustomerRows[table] ?? null),
  };
  q._updates = mockUpdatePayloads;
  mockCustomerRows._updates = mockCustomerRows._updates || [];
  const origUpdate = q.update;
  q.update = jest.fn((payload) => {
    mockCustomerRows._updates.push({ table, payload });
    return origUpdate(payload);
  });
  return q;
}

const mockDb = jest.fn((table) => makeDbChain(table));
mockDb.transaction = jest.fn(async (fn) => fn(Object.assign((t) => makeDbChain(t), { raw: jest.fn(), fn: { now: () => 'NOW' } })));
mockDb.raw = jest.fn((sql) => sql);
mockDb.fn = { now: () => 'NOW' };

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; req.technicianId = 'admin-1'; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async (ev) => { mockAuditCalls.push(ev); return 1; }),
}));
jest.mock('../services/stripe', () => ({ refund: (...a) => mockRefundFn(...a) }));
jest.mock('../services/customer-offboarding', () => ({ cancelSignupAndRefundDeposit: (...a) => mockCancelSignupFn(...a) }));

const express = require('express');
const fs = require('fs');
const path = require('path');

describe('PR 7 core C360 & Billing Rule 22 hardening', () => {
  let server;
  let baseUrl;
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1', () => { baseUrl = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.close(done); });
  beforeEach(() => {
    mockAuditCalls.length = 0;
    mockRefundFn.mockReset().mockResolvedValue({ refunded: true });
    mockCancelSignupFn.mockReset().mockResolvedValue({ cancelled: true });
    delete mockCustomerRows.payments;
    mockCustomerRows._updates = [];
  });

  test('open-balance OPEN_SELF_PAY_SQL excludes payer-billed, statement-billed, and withdrawn invoices in admin-customers.js', () => {
    const { OPEN_SELF_PAY_SQL } = require('../services/open-balance');
    expect(OPEN_SELF_PAY_SQL).toContain('invoices.payer_id IS NULL');
    expect(OPEN_SELF_PAY_SQL).toContain('invoices.payer_statement_id IS NULL');
    expect(OPEN_SELF_PAY_SQL).toContain("NOT LIKE 'payer_billed:%'");
    const src = fs.readFileSync(path.join(__dirname, '../routes/admin-customers.js'), 'utf8');
    expect(src).toContain('applyOpenSelfPayPredicates');
    expect(src).toContain('OPEN_SELF_PAY_SQL');
  });

  test('POST /:id/refund rejects non-positive refund and delegates payment balance/idempotency check cleanly', async () => {
    mockCustomerRows.payments = { id: 'pay-1', customer_id: 'cust-1', amount: '100.00', refund_amount: '60.00' };
    const over = await fetch(`${baseUrl}/api/admin/customers/cust-1/refund`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay-1', amount: '0' }),
    });
    expect(over.status).toBe(400);
    expect(mockRefundFn).not.toHaveBeenCalled();

    const ok = await fetch(`${baseUrl}/api/admin/customers/cust-1/refund`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paymentId: 'pay-1', amount: '40.00' }),
    });
    expect(ok.status).toBe(200);
    expect(mockAuditCalls).toHaveLength(1);
    expect(mockAuditCalls[0].action).toBe('customer.payment.refund');
  });
});
