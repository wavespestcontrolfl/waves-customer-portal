/**
 * The promised first visit of an annual prepay plan (#3131 items 5 and 7), on real PostgreSQL and through the real
 * admin routes. Every fixture rolls back. Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');
const express = require('express');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const { etDateString } = require('../utils/datetime-et');

const SERVICE = 'Quarterly Pest Control Service';
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const ymd = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : value);

jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('the promised first visit of an annual prepay plan', () => {
  let database; let trx; let customerId; let server;
  const today = etDateString();

  beforeAll((done) => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockConnection = database;
    const app = express();
    app.use(express.json());
    app.use('/customers', require('../routes/admin-customers'));
    app.use('/invoices', require('../routes/admin-invoices'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1', done);
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Firstvisit', active: true,
      phone: '+19415550145', email: `${customerId}@example.invalid`,
    });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await new Promise((done) => { server.close(done); }); await database.destroy(); });

  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // An unpaid plan with its first visit promised for day 100, at 9:00.
  const promised = addDays(today, 100);
  const unpaidPlan = async () => {
    const invoiceId = randomUUID(); const termId = randomUUID();
    await trx('invoices').insert({
      id: invoiceId, customer_id: customerId, invoice_number: `QA-${invoiceId.slice(0, 8)}`, token: randomUUID(), status: 'sent',
      total: 400, subtotal: 400, line_items: '[]',
    });
    await trx('annual_prepay_terms').insert({
      id: termId, customer_id: customerId, prepay_invoice_id: invoiceId, status: 'payment_pending', prepay_amount: 400,
      term_start: today, term_end: addDays(today, 364), first_visit_date: promised, first_visit_window_start: '09:00',
      coverage_service_type: SERVICE, coverage_visit_count: 1, coverage_cadence: 'quarterly',
    });
    return { termId, moveEnd: (termEnd) => post(`/invoices/${invoiceId}/annual-prepay`, { termStart: today, termEnd, prepayAmount: 400 }) };
  };
  const stored = async (id) => {
    const row = await trx('annual_prepay_terms').where({ id }).first();
    return { date: ymd(row.first_visit_date), time: row.first_visit_window_start && String(row.first_visit_window_start).slice(0, 5), end: ymd(row.term_end) };
  };
  const bells = (termId) => trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'annual_prepay_term_id' = ?", [termId]).pluck('body');

  test('an edit that ends the plan before the promised visit removes the promise and tells the office', async () => {
    const plan = await unpaidPlan();
    const end = addDays(today, 60);
    expect(await plan.moveEnd(end)).toMatchObject({ status: 200 });
    expect(await stored(plan.termId)).toEqual({ date: null, time: null, end });
    expect(await bells(plan.termId)).toEqual([expect.stringContaining(`The first visit on ${promised} is after the new end date`)]);
  });

  test('an edit that still has room for the promised visit keeps it, and says nothing', async () => {
    const plan = await unpaidPlan();
    const end = addDays(today, 100);
    expect(await plan.moveEnd(end)).toMatchObject({ status: 200 });
    expect(await stored(plan.termId)).toEqual({ date: promised, time: '09:00', end });
    expect(await bells(plan.termId)).toEqual([]);
  });

  test('a new plan with no cadence sent is checked on the cadence its service name books', async () => {
    const res = await post(`/customers/${customerId}/annual-prepay-invoice`, {
      amount: 600, visitCount: 6, serviceType: SERVICE, termStart: today, firstVisitDate: today,
    });
    expect(res).toEqual({ status: 400, body: { error: expect.stringContaining('pushes visit 6 to') } });
  });
});
