const { randomUUID } = require('node:crypto');
const express = require('express');
const knex = require('knex');

let mockTransaction;
jest.mock('../models/db', () => {
  const database = (...args) => mockTransaction(...args);
  database.transaction = (...args) => mockTransaction.transaction(...args);
  database.raw = (...args) => mockTransaction.raw(...args);
  database.schema = {
    hasColumn: (...args) => mockTransaction.schema.hasColumn(...args),
    hasTable: (...args) => mockTransaction.schema.hasTable(...args),
  };
  return database;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/invoice', () => ({
  createFromService: jest.fn(),
  CANCELLED_SERVICE_RESOLVED_STATUSES: ['void', 'refunded', 'canceled', 'cancelled'],
}));
jest.mock('../services/job-costing', () => ({ calculateJobCost: jest.fn(async () => ({})) }));
jest.mock('../services/autopay-eligibility', () => ({ customerOnAutopay: jest.fn(), autopayActivePredicate: jest.fn() }));
jest.mock('../services/mrr-breakdown', () => ({ listAtRiskMrrAccounts: jest.fn() }));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({ executeDashboardTool: jest.fn(), INTERNAL_TEST_CUSTOMERS: [] }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(), invoiceShortCodePrefix: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = req.headers['x-fixture-actor']; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const router = require('../routes/admin-billing-recovery');
const { calculateJobCost } = require('../services/job-costing');
const { acquireScheduledInvoiceMintLock } = require('../services/scheduled-invoice-mint');
const connection = process.env.C360_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;

postgres('billing-recovery dismissal on migrated PostgreSQL', () => {
  let database;
  let server;
  let baseUrl;
  let ids;

  beforeAll(async () => {
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(new URL(connection).pathname)) throw new Error('Use a verified private QA database');
    database = knex({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    if (!await database.schema.hasTable('knex_migrations')) throw new Error('Run development migrations first');
    const app = express();
    app.use(express.json());
    app.use('/billing-recovery', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTransaction = await database.transaction();
    ids = { customer: randomUUID(), actor: randomUUID(), visit: randomUUID(), otherVisit: randomUUID(), record: randomUUID() };
    await mockTransaction('customers').insert({
      id: ids.customer, first_name: 'Billing fixture', last_name: 'Synthetic', phone: '+19415550100',
      email: `${ids.customer}@example.invalid`, address_line1: '100 Example Lane', city: 'Test City', zip: '00000',
    });
    await mockTransaction('technicians').insert({ id: ids.actor, name: 'Synthetic billing operator' });
    await mockTransaction('scheduled_services').insert([ids.visit, ids.otherVisit].map(id => ({
      id, customer_id: ids.customer, scheduled_date: '2025-01-01', service_type: 'Synthetic visit',
      status: 'completed', completed_at: new Date('2025-01-01T17:00:00Z'),
    })));
  });

  afterEach(async () => { await mockTransaction?.rollback(); mockTransaction = null; });
  afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await database?.destroy();
  });

  const dismiss = () => fetch(`${baseUrl}/billing-recovery/${ids.visit}/dismiss`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-fixture-actor': ids.actor },
    body: JSON.stringify({ reason: 'Synthetic no-cost visit' }),
  });

  test.each([
    { name: 'unlinked unrelated invoice', link: 'none', status: 'sent', expected: 200 },
    { name: 'invoice on another visit', link: 'other', status: 'sent', expected: 200 },
    { name: 'invoice linked to this visit', link: 'visit', status: 'sent', expected: 409 },
    { name: 'invoice linked through this service record', link: 'record', status: 'sent', expected: 409 },
    { name: 'void invoice on this visit', link: 'visit', status: 'void', expected: 200 },
  ])('$name returns $expected', async ({ link, status, expected }) => {
    if (link === 'record') await mockTransaction('service_records').insert({
      id: ids.record, customer_id: ids.customer, scheduled_service_id: ids.visit,
      service_date: '2025-01-01', service_type: 'Synthetic visit',
    });
    await mockTransaction('invoices').insert({
      id: randomUUID(), token: randomUUID(), invoice_number: `QA-${randomUUID().slice(0, 24)}`, customer_id: ids.customer, status,
      service_record_id: link === 'record' ? ids.record : null,
      scheduled_service_id: link === 'visit' ? ids.visit : link === 'other' ? ids.otherVisit : null,
    });
    const response = await dismiss();
    expect(response.status).toBe(expected);
    const rows = await mockTransaction('visit_billing_dispositions').where('scheduled_service_id', ids.visit);
    if (expected === 200) {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ disposition: 'intentionally_free', service_record_id: null, actor_user_id: ids.actor });
      expect(calculateJobCost).toHaveBeenCalledWith(ids.visit, undefined, { recomputeRevenue: true });
      expect((await dismiss()).status).toBe(409);
    } else {
      expect((await response.json()).error).toMatch(/already invoiced/);
      expect(rows).toHaveLength(0);
      expect(calculateJobCost).not.toHaveBeenCalled();
    }
  });

  // "Billed elsewhere" on real PostgreSQL: the case-insensitive number match,
  // the owner joins and the disposition row; a status-only visit (no service
  // record yet) still runs the completion flow, so it is refused.
  test('billed elsewhere records the covering invoice and refuses a status-only visit', async () => {
    const markElsewhere = (body) => fetch(`${baseUrl}/billing-recovery/${ids.visit}/billed-elsewhere`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-fixture-actor': ids.actor }, body: JSON.stringify(body),
    });
    const number = `QA-${randomUUID().slice(0, 24)}`;
    const coverId = randomUUID();
    await mockTransaction('invoices').insert({
      id: coverId, token: randomUUID(), invoice_number: number, customer_id: ids.customer, status: 'sent', total: 480,
    });
    const statusOnly = await markElsewhere({ invoiceNumber: number });
    expect(statusOnly.status).toBe(422);
    expect((await statusOnly.json()).error).toMatch(/Finish this visit's closeout first/);
    await mockTransaction('service_records').insert({
      id: ids.record, customer_id: ids.customer, scheduled_service_id: ids.visit,
      service_date: '2025-01-01', service_type: 'Synthetic visit', status: 'completed',
    });
    const res = await markElsewhere({ invoiceNumber: number.toLowerCase(), note: 'Synthetic plan prepay' });
    expect(res.status).toBe(200);
    expect((await res.json()).invoice).toEqual({ id: coverId, invoice_number: number, status: 'sent' });
    expect(await mockTransaction('visit_billing_dispositions').where('scheduled_service_id', ids.visit)).toEqual([
      expect.objectContaining({
        disposition: 'billed_elsewhere', invoice_id: coverId, service_record_id: ids.record, actor_user_id: ids.actor, reason: 'Synthetic plan prepay',
      }),
    ]);
    expect((await markElsewhere({ invoiceNumber: number })).status).toBe(409);
  });

  test('the invoice check waits for the canonical mint lock', async () => {
    const [{ pid }] = await mockTransaction.raw('SELECT pg_backend_pid() AS pid').then(result => result.rows);
    const blocker = await database.transaction();
    let pending;
    try {
      await acquireScheduledInvoiceMintLock(blocker, ids.visit);
      pending = dismiss();
      // Poll lock state instead of assuming a slow HTTP request proves contention.
      let waiting = false;
      for (let attempt = 0; attempt < 1000 && !waiting; attempt += 1) {
        const result = await blocker.raw("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = ? AND locktype = 'advisory' AND NOT granted) AS waiting", [pid]);
        waiting = result.rows[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally { await blocker.rollback(); }
    expect((await pending).status).toBe(200);
  });

  // Whether a payer takes a visit off this list follows payer.resolveForInvoice: an
  // inactive payer bills nobody, so its unbilled visit is the customer's and must list.
  test.each([
    ['no payer', null, {}, true],
    ['an active payer on the visit', true, { on: 'visit' }, false],
    ['an active payer on the customer', true, { on: 'customer' }, false],
    ['an inactive payer on the visit', false, { on: 'visit' }, true],
    ['an inactive payer on the customer', false, { on: 'customer' }, true],
    ['an active customer payer and a self-pay visit', true, { on: 'customer', selfPay: true }, true],
  ])('GET /leaks with %s', async (_name, active, { on, selfPay = false }, listed) => {
    require('../services/autopay-eligibility').autopayActivePredicate.mockReturnValue({ sql: '(? = 1)', binding: 0 });
    await mockTransaction('service_records').insert({
      id: ids.record, customer_id: ids.customer, scheduled_service_id: ids.visit,
      service_date: '2026-10-20', service_type: 'Synthetic visit', status: 'completed',
    });
    let payerId = null;
    if (active !== null) [{ id: payerId }] = await mockTransaction('payers').insert({ display_name: 'Synthetic payer', active }).returning('id');
    if (on === 'customer') await mockTransaction('customers').where({ id: ids.customer }).update({ payer_id: payerId });
    await mockTransaction('scheduled_services').where({ id: ids.visit }).update({
      completed_at: new Date(Date.now() - 86400000), estimated_price: 333, self_pay_override: selfPay, ...(on === 'visit' && { payer_id: payerId }),
    });
    const body = await (await fetch(`${baseUrl}/billing-recovery/leaks?days=30`)).json();
    const ours = [...body.leaks, ...body.needs_review].filter((row) => row.scheduled_service_id === ids.visit);
    expect(ours).toHaveLength(listed ? 1 : 0);
    const { payerId: owes } = await require('../services/payer').resolveForInvoice({
      database: mockTransaction, customerId: ids.customer, scheduledServiceId: ids.visit, throwOnError: true,
    });
    expect(!owes).toBe(listed);
  });

  // "Bill made, never sent": GET /unsent-drafts on real PostgreSQL. HAS_INVOICE_SQL
  // keeps drafts off the leak list, so this separate list is their only home.
  describe('GET /unsent-drafts', () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 3600000);
    const draft = (overrides = {}) => ({
      id: randomUUID(), token: randomUUID(), invoice_number: `QA-${randomUUID().slice(0, 24)}`,
      customer_id: ids.customer, scheduled_service_id: ids.visit, status: 'draft', total: 129,
      created_at: hoursAgo(48), ...overrides,
    });
    const listed = async (days = 90) => {
      const response = await fetch(`${baseUrl}/billing-recovery/unsent-drafts?days=${days}`);
      expect(response.status).toBe(200);
      return response.json();
    };
    beforeEach(async () => {
      await mockTransaction('scheduled_services').whereIn('id', [ids.visit, ids.otherVisit])
        .update({ completed_at: hoursAgo(24 * 5), scheduled_date: '2026-10-20' });
    });

    test('lists a never-sent draft for a completed visit with its totals', async () => {
      const row = draft();
      await mockTransaction('invoices').insert(row);
      const body = await listed();
      expect(body.summary).toEqual({ count: 1, total: 129 });
      expect(body.drafts[0]).toMatchObject({
        invoice_id: row.id, invoice_number: row.invoice_number, total: 129, customer_id: ids.customer,
        first_name: 'Billing fixture', last_name: 'Synthetic', scheduled_date: '2026-10-20',
        service_type: 'Synthetic visit', visit_marked_free: false,
      });
    });

    test('finds the visit through the service record when only service_record_id is set', async () => {
      await mockTransaction('service_records').insert({
        id: ids.record, customer_id: ids.customer, scheduled_service_id: ids.visit,
        service_date: '2026-10-20', service_type: 'Synthetic visit', status: 'completed',
      });
      await mockTransaction('invoices').insert(draft({ scheduled_service_id: null, service_record_id: ids.record }));
      expect((await listed()).drafts).toHaveLength(1);
    });

    test.each([
      ['a sent draft (sent_at)', { sent_at: hoursAgo(1) }],
      ['a texted draft (sms_sent_at)', { sms_sent_at: hoursAgo(1) }],
      ['an emailed draft (email_sent_at)', { email_sent_at: hoursAgo(1) }],
      ['a draft under 24 hours old', { created_at: hoursAgo(2) }],
      ['a draft with a send still scheduled', { scheduled_send_at: new Date(Date.now() + 3600000) }],
      ['a void invoice', { status: 'void' }],
      ['a paid invoice', { status: 'paid' }],
    ])('does not list %s', async (_name, overrides) => {
      await mockTransaction('invoices').insert(draft(overrides));
      expect((await listed()).drafts).toHaveLength(0);
    });

    test('does not list a payer-billed draft', async () => {
      const [{ id: payerId }] = await mockTransaction('payers').insert({ display_name: 'Synthetic payer' }).returning('id');
      await mockTransaction('invoices').insert(draft({ payer_id: payerId }));
      expect((await listed()).drafts).toHaveLength(0);
    });

    test('does not list a draft whose visit is not completed or completed outside the window', async () => {
      await mockTransaction('scheduled_services').where({ id: ids.visit }).update({ status: 'confirmed' });
      await mockTransaction('scheduled_services').where({ id: ids.otherVisit }).update({ completed_at: hoursAgo(24 * 200) });
      await mockTransaction('invoices').insert([draft(), draft({ scheduled_service_id: ids.otherVisit })]);
      expect((await listed()).drafts).toHaveLength(0);
      expect((await listed(365)).drafts).toHaveLength(1);
    });

    test('flags a draft whose visit was marked intentionally free and lists oldest visit first', async () => {
      await mockTransaction('scheduled_services').where({ id: ids.otherVisit }).update({ completed_at: hoursAgo(24 * 20) });
      await mockTransaction('visit_billing_dispositions').insert({
        scheduled_service_id: ids.visit, disposition: 'intentionally_free', reason: 'Synthetic', actor_user_id: ids.actor,
      });
      await mockTransaction('invoices').insert([draft(), draft({ scheduled_service_id: ids.otherVisit })]);
      const body = await listed();
      expect(body.drafts.map((d) => d.visit_marked_free)).toEqual([false, true]);
    });
  });
});
