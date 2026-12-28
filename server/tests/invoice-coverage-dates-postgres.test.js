/**
 * The coverage dates a customer sees for an annual plan paid late (#3131 items 1 and 2), on real PostgreSQL. The pay page
 * and the invoice PDF read InvoiceService.getByToken; the office form and the invoice text keep the stored window.
 * Every fixture rolls back. Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString } = require('../utils/datetime-et');
const InvoiceService = require('../services/invoice');
const renewals = require('../services/annual-prepay-renewals');
const { loadInvoiceAnnualPrepay } = require('../services/invoice-prepay');

const SERVICE = 'Quarterly Pest Control Service';
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const ymd = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('coverage dates on an annual plan paid late', () => {
  let database; let trx; let customerId;
  const today = etDateString();
  const start = addDays(today, -60); // two months late
  const storedEnd = addDays(start, 364);
  const movedEnd = addDays(storedEnd, 60);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Coverage', active: true, phone: '+19415550147', email: `${customerId}@example.invalid`,
    });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  const plan = async (fields = {}) => {
    const invoiceId = randomUUID(); const termId = randomUUID(); const token = randomUUID();
    await trx('invoices').insert({
      id: invoiceId, customer_id: customerId, invoice_number: `QA-${invoiceId.slice(0, 8)}`, token, status: 'sent', total: 400, subtotal: 400, line_items: '[]',
    });
    await trx('annual_prepay_terms').insert({
      id: termId, customer_id: customerId, prepay_invoice_id: invoiceId, status: 'payment_pending', prepay_amount: 400, term_start: start, term_end: storedEnd,
      coverage_service_type: SERVICE, coverage_visit_count: 4, coverage_cadence: 'quarterly', ...fields,
    });
    await trx('invoices').where({ id: invoiceId }).update({ annual_prepay_term_id: termId });
    const pay = async () => {
      await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: new Date() });
      await trx('annual_prepay_terms').where({ id: termId }).update({ status: 'active' });
      await renewals.refreshTermSnapshot(termId);
    };
    const shown = async () => {
      const { annual_prepay: p } = await InvoiceService.getByToken(token, { recordView: false });
      return { start: ymd(p.termStart), end: ymd(p.termEnd), months: p.coverageMonths, visits: p.coverageVisits.map((v) => ymd(v.date)) };
    };
    return { invoiceId, termId, pay, shown };
  };

  test('unpaid: the customer sees the dates paying today gives, and paying changes none of them', async () => {
    const p = await plan();
    const before = await p.shown();
    expect(before).toMatchObject({ start, end: movedEnd, months: 14 });
    expect(before.visits).toHaveLength(4);
    expect(before.visits[0]).toBe(today);
    await p.pay();
    expect(await p.shown()).toEqual(before);
  });

  test('unpaid, with the next plan year already sold: the end stops the day before it, as payment does', async () => {
    const p = await plan();
    const nextStart = addDays(storedEnd, 10);
    await plan({ term_start: nextStart, term_end: addDays(nextStart, 364) });
    const before = await p.shown();
    expect(before.end).toBe(addDays(nextStart, -1));
    await p.pay();
    expect(await p.shown()).toEqual(before);
  });

  test('the office form and the invoice text keep the stored window', async () => {
    const p = await plan();
    const invoice = await trx('invoices').where({ id: p.invoiceId }).first();
    const stored = await loadInvoiceAnnualPrepay(invoice);
    expect({ end: ymd(stored.termEnd), months: stored.coverageMonths }).toEqual({ end: storedEnd, months: 12 });
    expect(ymd((await InvoiceService.getById(p.invoiceId)).annual_prepay.termEnd)).toBe(storedEnd);
  });

  test('a renewal whose dates are fixed never shows a moved end', async () => {
    const parent = await plan({ status: 'cancelled', term_start: addDays(start, -365), term_end: addDays(start, -1) });
    const p = await plan({ renewed_from_term_id: parent.termId });
    expect((await p.shown()).end).toBe(storedEnd);
  });

  test.each([
    ['no visit coverage set up', { coverage_service_type: null, coverage_visit_count: null, coverage_cadence: null }],
    ['a termite plan still waiting for its installation', { annual_plan_version: 'v1' }],
  ])('%s: payment does not move the end, so it is not shown as moved', async (_name, fields) => {
    const p = await plan(fields);
    expect(await p.shown()).toMatchObject({ end: storedEnd, months: 12 });
    await p.pay();
    expect((await p.shown()).end).toBe(storedEnd);
  });

  test('unpaid again after a reversed payment, visits already linked: nothing shown as moved', async () => {
    const p = await plan();
    await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, scheduled_date: addDays(start, 5), service_type: SERVICE, status: 'completed', annual_prepay_term_id: p.termId,
    });
    const before = await p.shown();
    expect(before).toMatchObject({ end: storedEnd, months: 12 });
    expect(before.visits[0]).toBe(start);
    await p.pay();
    expect((await p.shown()).end).toBe(storedEnd);
  });

  test('paid late with every visit already booked: the list starts at the first booked visit', async () => {
    const p = await plan();
    const booked = [20, 111, 202, 293].map((day) => addDays(start, day));
    for (const day of booked) {
      await trx('scheduled_services').insert({ id: randomUUID(), customer_id: customerId, scheduled_date: day, service_type: SERVICE, status: 'confirmed' });
    }
    await p.pay();
    const { visits, end } = await p.shown();
    expect(end).toBe(movedEnd);
    expect(visits).toHaveLength(4);
    expect(visits[0]).toBe(booked[0]);
    expect(await trx('scheduled_services').where({ customer_id: customerId })).toHaveLength(4);
  });
});
