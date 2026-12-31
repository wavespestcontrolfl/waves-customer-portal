/**
 * Billing by a technician (GATE_TECH_BILLING, owner 2026-12-22): who passes billingAccess, what
 * a technician may do on the invoice routes, and the bell the admins get each time.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockState = { onRoute: true, tables: {} };
jest.mock('../models/db', () => {
  const fn = jest.fn((table) => {
    const qb = {};
    ['where', 'whereNull', 'whereNotIn', 'whereNot', 'whereNotNull', 'orderBy', 'select'].forEach((m) => { qb[m] = jest.fn(() => qb); });
    // No customer here was added by the technician (the read of customers with a created_at limit).
    const addedRead = () => table === 'customers' && qb.where.mock.calls.some(([column]) => column === 'customers.created_at');
    qb.first = jest.fn(async () => (table === 'scheduled_services' && mockState.onRoute ? { id: 'visit-1' } : (!addedRead() && mockState.tables[table]) || null));
    return qb;
  });
  fn.fn = { now: jest.fn() };
  fn.raw = jest.fn((sql) => sql);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockStaff); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
const mockRecord = jest.fn();
jest.mock('../services/invoice-manual-payment', () => ({
  ...jest.requireActual('../services/invoice-manual-payment'),
  recordManualPayment: (...a) => mockRecord(...a),
}));
// Who pays the invoice, and holds on it, are read from the real database in tech-invoices-postgres.test.js.
jest.mock('../services/tech-billing', () => ({ ...jest.requireActual('../services/tech-billing'), refuseTechPayment: async () => {} }));
const mockNotify = jest.fn(async () => ({ id: 'bell-1' }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...a) => mockNotify(...a) }));

const express = require('express');
const InvoiceService = require('../services/invoice');
const logger = require('../services/logger');
const router = require('../routes/admin-invoices');

const INVOICE_ID = '11111111-2222-4333-8444-555555555555';
const INVOICE = {
  id: INVOICE_ID, customer_id: 'cust-1', invoice_number: 'WPC-1042', status: 'paid', total: '120.00', token: 'pay-link-token', notes: 'office only',
};
const tech = (canManageBilling) => ({
  techRole: 'technician', technicianId: 'tech-1', technician: { id: 'tech-1', name: 'Jake Ross', can_manage_billing: canManageBilling },
});
const ADMIN = { techRole: 'admin', technicianId: 'admin-1', technician: { id: 'admin-1', name: 'Office' } };

async function post(path, body = {}) {
  const app = express();
  app.use(express.json());
  app.use('/admin/invoices', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/invoices/${INVOICE_ID}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => { server.close(r); });
  }
}
const recordCash = () => post('record-payment', { method: 'cash', sendReceipt: false, totalSeen: 120 });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TECH_BILLING = 'true';
  mockStaff = tech(true);
  mockState.onRoute = true;
  mockState.tables = { invoices: INVOICE, customers: { first_name: 'Diane', last_name: 'Dizon' } };
  mockRecord.mockImplementation(async (_id, { billingTech }) => {
    if (billingTech) billingTech.committed = { ...INVOICE, settledAmount: 120 };
    return { invoice: INVOICE, receipt: null, closeout: null, settledAmount: 120 };
  });
  mockNotify.mockResolvedValue({ id: 'bell-1' });
  jest.spyOn(InvoiceService, 'voidInvoice').mockImplementation(async (_id, { billingTech } = {}) => {
    const invoice = { ...INVOICE, status: 'void' };
    if (billingTech) billingTech.committed = invoice;
    return invoice;
  });
});
afterAll(() => { delete process.env.GATE_TECH_BILLING; });

describe('who may record a payment or void', () => {
  test.each([
    ['the gate off', () => { delete process.env.GATE_TECH_BILLING; }, 403],
    ['the technician\'s switch off', () => { mockStaff = tech(false); }, 403],
    ['a customer off their route', () => { mockState.onRoute = false; }, 404],
    ['an invoice that does not exist', () => { mockState.tables.invoices = null; }, 404],
  ])('%s refuses and writes nothing', async (_name, arrange, status) => {
    arrange();
    expect((await recordCash()).status).toBe(status);
    expect((await post('void')).status).toBe(status);
    expect(mockRecord).not.toHaveBeenCalled();
    expect(InvoiceService.voidInvoice).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('the other invoice actions stay with the office', async () => {
    for (const path of ['undo-payment', 'apply-credit', 'annual-prepay', 'reverse-prepaid']) {
      expect((await post(path)).status).toBe(403);
    }
  });
});

describe('what the technician\'s action does', () => {
  test('a cash payment is self-pay only, and the admins get a bell with who, whom and how much', async () => {
    const res = await recordCash();
    expect(res.status).toBe(200);
    expect(mockRecord).toHaveBeenCalledWith(INVOICE_ID, expect.objectContaining({ method: 'cash', requireSelfPay: true, expectedAmountCents: 12000, recordedByTechnicianId: 'tech-1' }));
    expect(mockNotify).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = mockNotify.mock.calls[0];
    expect(category).toBe('billing');
    expect(headline).toBe('Billing — check Diane Dizon\'s $120.00 cash payment');
    expect(why).toBe('Jake Ross recorded it on invoice WPC-1042.');
    expect(opts).toMatchObject({ link: `/admin/invoices?invoice=${INVOICE_ID}`, metadata: { severity: 'needs-you', technicianId: 'tech-1' } });
  });

  test('the technician\'s copy of the invoice has no pay link and no office notes', async () => {
    for (const body of [(await recordCash()).body.invoice, (await post('void')).body]) {
      expect(body.invoice_number).toBe('WPC-1042');
      expect(body).not.toHaveProperty('token');
      expect(body).not.toHaveProperty('notes');
    }
  });

  test('a void rings too', async () => {
    expect((await post('void')).status).toBe(200);
    expect(mockNotify.mock.calls[0][1]).toContain('voided $120.00 invoice');
  });

  test('a refused payment rings nothing', async () => {
    mockRecord.mockRejectedValue(Object.assign(new Error('already paid'), { statusCode: 409 }));
    expect((await recordCash()).status).toBe(409);
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('a failed bell is logged and the recorded payment still answers 200', async () => {
    mockNotify.mockRejectedValue(new Error('notifications down'));
    expect((await recordCash()).status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('admin bell failed'));
  });

  test('an admin\'s own action works as before and rings nothing', async () => {
    mockStaff = ADMIN;
    const res = await recordCash();
    expect(res.status).toBe(200);
    expect(res.body.invoice.token).toBe('pay-link-token');
    expect(mockRecord.mock.calls[0][1]).not.toHaveProperty('requireSelfPay');
    expect(mockNotify).not.toHaveBeenCalled();
  });
});
