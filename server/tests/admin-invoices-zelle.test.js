/** GET /admin/invoices/:id/zelle: the visit's Zelle screen. Who may read it, and when it holds Zelle back. */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
const mockInvoice = { id: '0f5a2c1e-1111-4a6b-9c3d-000000000001', customer_id: 'c1', invoice_number: 'WPC-2026-1042', total: '120.00', credit_applied: '25.00', status: 'sent', token: 'secret' };
const mockVisit = { status: 'completed' };
const mockCaller = {};
jest.mock('../models/db', () => {
  const fn = jest.fn((table) => { const q = { where: jest.fn(() => q), select: jest.fn(() => q), first: jest.fn(async () => (table === 'scheduled_services' ? mockVisit : mockInvoice)) }; return q; });
  fn.raw = jest.fn((s) => s);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockCaller); next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/technician-visit-scope', () => ({
  ...jest.requireActual('../services/technician-visit-scope'), technicianServicesCustomer: jest.fn(async () => true),
}));
jest.mock('../services/sms-amount-recheck', () => ({ liveZelleFacts: jest.fn() }));
jest.mock('../services/open-balance', () => ({ ...jest.requireActual('../services/open-balance'), openSelfPayInvoicesByIds: jest.fn() }));
jest.mock('../services/autopay-eligibility', () => ({ ...jest.requireActual('../services/autopay-eligibility'), customerOnAutopay: jest.fn() }));

const express = require('express');
const { liveZelleFacts } = require('../services/sms-amount-recheck');
const { openSelfPayInvoicesByIds } = require('../services/open-balance');
const { customerOnAutopay } = require('../services/autopay-eligibility');
const { technicianServicesCustomer } = require('../services/technician-visit-scope');
const router = require('../routes/admin-invoices');

async function read() {
  const app = express();
  app.use('/i', router);
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/i/${mockInvoice.id}/zelle`);
    return { status: r.status, body: await r.json() };
  } finally { await new Promise((done) => { server.close(done); }); }
}
const as = (caller) => { Object.keys(mockCaller).forEach((k) => delete mockCaller[k]); Object.assign(mockCaller, caller); };
const billingTech = { techRole: 'technician', technicianId: 't1', technician: { can_manage_billing: true } };

describe('GET /admin/invoices/:id/zelle', () => {
  const saved = process.env.GATE_TECH_BILLING;
  beforeEach(() => {
    process.env.GATE_TECH_BILLING = 'true';
    as({ techRole: 'admin', technicianId: 'a1' });
    technicianServicesCustomer.mockResolvedValue(true);
    liveZelleFacts.mockReset().mockResolvedValue({ state: 'offer', invoiceNumber: 'WPC-2026-1042', recipient: '+19415550100' });
    openSelfPayInvoicesByIds.mockReset().mockResolvedValue([mockInvoice]);
    customerOnAutopay.mockReset().mockResolvedValue(false);
    mockInvoice.status = 'sent';
    mockInvoice.customer_id = 'c1';
    mockVisit.status = 'completed';
  });
  afterAll(() => { if (saved === undefined) delete process.env.GATE_TECH_BILLING; else process.env.GATE_TECH_BILLING = saved; });

  test('answers the amount still owed, the number and the memo, and nothing else of the invoice', async () => {
    expect(await read()).toEqual({ status: 200, body: { available: true, recipient: '+19415550100', invoiceNumber: 'WPC-2026-1042', amountDue: 95 } });
    expect(liveZelleFacts).toHaveBeenCalledWith({ customerId: 'c1', invoiceId: mockInvoice.id });
  });

  test('an invoice the pay page would not offer Zelle on gets no number; an unchecked one is an error', async () => {
    liveZelleFacts.mockResolvedValueOnce({ state: 'invoice_unavailable', recipient: '+19415550100' });
    expect((await read()).body).toEqual({ available: false, reason: 'unavailable' });
    liveZelleFacts.mockResolvedValueOnce({ state: null, unverifiable: true, recipient: '+19415550100' });
    expect((await read()).status).toBe(503);
  });

  test('a customer on Auto Pay is never offered Zelle: the card could be charged for the same invoice', async () => {
    customerOnAutopay.mockResolvedValue(true);
    expect((await read()).body).toEqual({ available: false, reason: 'auto_pay' });
    expect(customerOnAutopay).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ failClosed: true }));
    customerOnAutopay.mockRejectedValue(new Error('down'));
    expect((await read()).status).toBe(503);
  });

  test('Auto Pay turned on, or the visit cancelled, while Stripe was being asked: no Zelle', async () => {
    liveZelleFacts.mockImplementation(async () => { customerOnAutopay.mockResolvedValue(true); return { state: 'offer', recipient: '+19415550100' }; });
    expect((await read()).body).toEqual({ available: false, reason: 'auto_pay' });
    customerOnAutopay.mockResolvedValue(false);
    liveZelleFacts.mockImplementation(async () => { mockVisit.status = 'cancelled'; return { state: 'offer', recipient: '+19415550100' }; });
    expect((await read()).body).toEqual({ available: false, reason: 'unavailable' });
  });

  test('an invoice the bank match would not find is not offered, and an unsent one says so', async () => {
    openSelfPayInvoicesByIds.mockResolvedValue([]);
    expect((await read()).body).toEqual({ available: false, reason: 'unavailable' });
    mockInvoice.status = 'draft';
    expect((await read()).body).toEqual({ available: false, reason: 'not_sent' });
    openSelfPayInvoicesByIds.mockRejectedValue(new Error('payer lookup failed'));
    expect((await read()).status).toBe(503);
  });

  test('the amount is the open invoice read after the checks; one that moved to another customer is refused', async () => {
    openSelfPayInvoicesByIds.mockResolvedValue([{ ...mockInvoice, total: '80.00' }]);
    expect((await read()).body.amountDue).toBe(55);
    openSelfPayInvoicesByIds.mockResolvedValue([{ ...mockInvoice, customer_id: 'c2' }]);
    expect((await read()).body.available).toBe(false);
  });

  test('an invoice moved to another customer after the technician was checked is refused', async () => {
    as(billingTech);
    technicianServicesCustomer.mockImplementation(async () => { mockInvoice.customer_id = 'c2'; return true; });
    expect((await read()).body.available).toBe(false);
    expect(liveZelleFacts).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'c1' }));
  });

  test('a technician needs billing access and the customer on their route', async () => {
    as(billingTech);
    expect((await read()).status).toBe(200);
    technicianServicesCustomer.mockResolvedValue(false);
    expect((await read()).status).toBe(404);
    as({ ...billingTech, technician: {} });
    expect((await read()).status).toBe(403);
  });
});
