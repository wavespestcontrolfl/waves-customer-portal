// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician who handles
// billing records cash on a route customer's invoice through the real route and the real settlement; the
// admins' bell row lands in notifications. A customer on somebody else's route is refused, unpaid.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockTech;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockTech, technicianId: mockTech.id, techRole: 'technician' }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res) => res.status(403).json({ error: 'Admin access required' }),
}));
// Side effects of a paid invoice that would outlive the rolled-back transaction.
jest.mock('../services/review-request', () => ({ enrollForPaidInvoice: jest.fn(async () => null) }));
jest.mock('../services/invoice-followups', () => ({ stopOnPayment: jest.fn(async () => null) }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString } = require('../utils/datetime-et');

jest.setTimeout(120000);

postgres('billing by a technician against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    require('../routes/admin-invoices');
    require('../routes/admin-schedule');
  });
  beforeEach(async () => {
    process.env.GATE_TECH_BILLING = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockTech = await technician(true);
  });
  afterEach(async () => { delete process.env.GATE_TECH_BILLING; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function technician(canManageBilling) {
    const id = randomUUID();
    const [row] = await trx('technicians').insert({
      id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', can_manage_billing: canManageBilling,
    }).returning('*');
    return row;
  }

  async function invoiceFor(technicianId, fields = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Payer', email: `${customerId}@example.invalid`, phone: `fixture-${customerId.slice(0, 8)}`,
    });
    await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: technicianId, scheduled_date: etDateString(), service_type: 'Quarterly Pest Control', status: 'confirmed',
    });
    const id = randomUUID();
    const [row] = await trx('invoices').insert({
      id, customer_id: customerId, token: randomUUID(), invoice_number: `TEST-${id.slice(0, 8)}`, subtotal: 120, total: 120, line_items: '[]', status: 'sent', ...fields,
    }).returning('*');
    return row;
  }

  async function request(method, path, body) {
    const app = express();
    app.use(express.json());
    app.use('/admin/invoices', require('../routes/admin-invoices'));
    app.use('/admin/schedule', require('../routes/admin-schedule'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/admin${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() };
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  }
  const recordCash = (invoiceId) => request('POST', `/invoices/${invoiceId}/record-payment`, { method: 'cash', sendReceipt: false });
  const statusOf = async (id) => (await trx('invoices').where({ id }).first('status')).status;
  const bells = () => trx('notifications').where('title', 'like', 'Billing — check%');

  test('cash on a route customer\'s invoice settles it and leaves the admins a bell', async () => {
    const invoice = await invoiceFor(mockTech.id);
    const before = (await bells()).length;
    const res = await recordCash(invoice.id);
    expect(res).toMatchObject({ status: 200, body: { ok: true } });
    expect(await statusOf(invoice.id)).toBe('paid');
    const rows = await bells();
    expect(rows).toHaveLength(before + 1);
    expect(rows.map((r) => r.title)).toContain('Billing — check Synthetic Payer\'s $120.00 cash payment');
  });

  test('another technician\'s customer is refused and stays unpaid', async () => {
    const other = await technician(true);
    const invoice = await invoiceFor(other.id);
    expect((await recordCash(invoice.id)).status).toBe(404);
    expect(await statusOf(invoice.id)).toBe('sent');
  });

  test('the switch off refuses a route customer too', async () => {
    mockTech = await technician(false);
    const invoice = await invoiceFor(mockTech.id);
    expect((await recordCash(invoice.id)).status).toBe(403);
    expect(await statusOf(invoice.id)).toBe('sent');
  });

  test('every prepay switch route refuses another route\'s visit, and the switch off refuses his own', async () => {
    const calls = (visitId) => [
      ['GET', `/schedule/annual-prepay-preview?scheduledServiceId=${visitId}`],
      ['POST', `/schedule/${visitId}/prepay-switch`, {}],
      ['GET', `/schedule/${visitId}/prepay-switch/status?invoiceId=${randomUUID()}`],
      ['POST', `/schedule/${visitId}/prepay-switch/undo`, { voidedInvoiceIds: [] }],
    ];
    const visitOf = async (invoice) => (await trx('scheduled_services').where({ customer_id: invoice.customer_id }).first('id')).id;
    const other = await technician(true);
    const theirs = await visitOf(await invoiceFor(other.id));
    for (const call of calls(theirs)) expect(await request(...call)).toEqual({ status: 404, body: { error: 'Not found' } });

    const own = await visitOf(await invoiceFor(mockTech.id));
    // Past the guard, the route itself answers: this invoice id is not the customer's.
    expect(await request(...calls(own)[2])).toEqual({ status: 404, body: { error: 'Invoice not found for this customer' } });
    // No visit named: a technician has no company-wide preview.
    expect((await request('GET', '/schedule/annual-prepay-preview')).status).toBe(404);
    expect(await request('GET', '/schedule/annual-prepay-availability')).toMatchObject({ status: 200, body: { enabled: false } });

    mockTech = { ...mockTech, can_manage_billing: false };
    for (const call of [...calls(own), ['GET', '/schedule/annual-prepay-availability']]) expect((await request(...call)).status).toBe(403);
  });

  test('Tap to Pay reaches a route customer\'s prepay invoice, not an ordinary unlinked one', async () => {
    const { techMayCollectPrepay } = require('../services/tech-billing');
    const req = { techRole: 'technician', technicianId: mockTech.id, technician: mockTech };
    const invoice = await invoiceFor(mockTech.id);
    await expect(techMayCollectPrepay(req, invoice, trx)).resolves.toBe(false);
    await trx('annual_prepay_terms').insert({
      id: randomUUID(), customer_id: invoice.customer_id, prepay_invoice_id: invoice.id, term_start: '2026-12-22', term_end: '2027-12-22', status: 'payment_pending',
    });
    await expect(techMayCollectPrepay(req, invoice, trx)).resolves.toBe(true);
  });
});
