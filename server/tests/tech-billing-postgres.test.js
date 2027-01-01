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
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockTech, technicianId: mockTech.id, techRole: mockTech.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
// Side effects of a paid invoice that would outlive the rolled-back transaction.
jest.mock('../services/review-request', () => ({ enrollForPaidInvoice: jest.fn(async () => null) }));
const mockRefund = jest.fn();
// The Stripe client itself, for the tests that run the real refund.
const mockRefundsCreate = jest.fn();
jest.mock('stripe', () => jest.fn(() => ({ refunds: { create: (...a) => mockRefundsCreate(...a) } })));
jest.mock('../config/stripe-config', () => ({ ...jest.requireActual('../config/stripe-config'), secretKey: 'sk_test_synthetic' }));
jest.mock('../services/payment-lifecycle-email', () => ({ ...jest.requireActual('../services/payment-lifecycle-email'), sendRefundIssued: jest.fn(async () => undefined) }));
jest.mock('../services/stripe', () => ({ ...jest.requireActual('../services/stripe'), refund: (...a) => mockRefund(...a) }));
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
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    require('../models/db').connection = database;
    require('../routes/admin-invoices');
    require('../routes/admin-schedule');
    require('../routes/admin-customers');
  });
  beforeEach(async () => {
    process.env.GATE_TECH_BILLING = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockTech = await technician(true);
  });
  afterEach(async () => { delete process.env.GATE_TECH_BILLING; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const staff = [];
  async function technician(canManageBilling) {
    const id = randomUUID();
    staff.push(id);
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
    app.use('/admin/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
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
  const recordCash = (invoiceId) => request('POST', `/invoices/${invoiceId}/record-payment`, { method: 'cash', sendReceipt: false, totalSeen: 120 });
  const statusOf = async (id) => (await trx('invoices').where({ id }).first('status')).status;
  // Only this suite's: another suite's bells can be in the table at the same time.
  const bells = () => trx('notifications').where('title', 'like', 'Billing — check%').whereRaw("metadata->>'technicianId' = ANY(?)", [staff]);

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

  test('only cash or a check, and only at the amount the sheet showed', async () => {
    const invoice = await invoiceFor(mockTech.id);
    const record = (body) => request('POST', `/invoices/${invoice.id}/record-payment`, { sendReceipt: false, ...body });
    expect((await record({ method: 'venmo', totalSeen: 120 })).status).toBe(400);
    expect((await record({ method: 'cash' })).status).toBe(400);
    expect((await record({ method: 'cash', totalSeen: 100 })).status).toBe(409);
    expect(await statusOf(invoice.id)).toBe('sent');
    expect(await bells()).toEqual([]);
    expect((await record({ method: 'check', totalSeen: 120 })).status).toBe(200);
  });

  test('a payment rings once: still when a step after it fails, and not when repeated', async () => {
    const invoice = await invoiceFor(mockTech.id);
    const paid = () => trx('payments').where({ customer_id: invoice.customer_id }).then((rows) => rows.length);
    // The receipt after the commit: nothing is sent, and giving the claim back fails.
    const queue = require('../services/receipt-delivery-queue');
    const hooks = [
      jest.spyOn(queue, 'claimReceiptJobForOperatorSend').mockResolvedValue({}),
      jest.spyOn(queue, 'releaseOperatorReceiptClaim').mockRejectedValue(new Error('synthetic failure')),
      jest.spyOn(require('../services/invoice-email'), 'sendReceiptEmail').mockResolvedValue({ ok: false }),
    ];
    let first;
    try {
      first = await request('POST', `/invoices/${invoice.id}/record-payment`, { method: 'cash', via: 'email', totalSeen: 120 });
    } finally { hooks.forEach((hook) => hook.mockRestore()); }
    expect([first.status, await statusOf(invoice.id), await paid()]).toEqual([500, 'paid', 1]);
    expect((await bells()).map((row) => row.title)).toEqual(["Billing — check Synthetic Payer's $120.00 cash payment"]);
    expect((await recordCash(invoice.id)).status).toBe(400);
    expect(await bells()).toHaveLength(1);
  });

  test('a void rings once: not when repeated, and still when a step after it fails', async () => {
    const renewals = require('../services/annual-prepay-renewals');
    const invoice = await invoiceFor(mockTech.id);
    const voidIt = () => request('POST', `/invoices/${invoice.id}/void`);
    const sync = jest.spyOn(renewals, 'syncTermForInvoicePayment').mockRejectedValueOnce(new Error('synthetic failure'));
    try { expect((await voidIt()).status).toBe(500); } finally { sync.mockRestore(); }
    expect(await statusOf(invoice.id)).toBe('void');
    expect(await bells()).toHaveLength(1);
    expect((await voidIt()).status).toBe(200);
    expect(await bells()).toHaveLength(1);

    // Somebody else's void lands first: this request loses and must not take the credit.
    const raced = await invoiceFor(mockTech.id);
    const hold = jest.spyOn(renewals, 'acquireTermiteGateAtEntry').mockImplementationOnce(async (conn) => { await conn('invoices').where({ id: raced.id }).update({ status: 'void' }); });
    try { expect((await request('POST', `/invoices/${raced.id}/void`)).status).toBe(409); } finally { hold.mockRestore(); }
    expect(await bells()).toHaveLength(1);
  });

  test('an invoice billed to a third party is the office\'s to void', async () => {
    const [payer] = await trx('payers').insert({ display_name: 'Fixture Property Group' }).returning('*');
    const [statement] = await trx('payer_statements').insert({ payer_id: payer.id, period_start: '2026-12-01', period_end: '2026-12-31', total: 120, terms_snapshot: 'net_30', token: randomUUID() }).returning('*');
    const refused = { status: 409, body: { error: 'Cannot void an invoice billed to a third party. Ask the office.' } };
    const voidIt = (id) => request('POST', `/invoices/${id}/void`);
    const rowsOf = (id) => trx('invoices').where({ id }).first('status', 'updated_at');

    const billed = await invoiceFor(mockTech.id, { payer_id: payer.id, payer_statement_id: statement.id });
    // The payer now set for the customer owns their open invoice too.
    const byCustomer = await invoiceFor(mockTech.id);
    await trx('customers').where({ id: byCustomer.customer_id }).update({ payer_id: payer.id });
    // The visit its service record names has its own payer.
    const byRecord = await invoiceFor(mockTech.id);
    const visit = await trx('scheduled_services').where({ customer_id: byRecord.customer_id }).first();
    await trx('scheduled_services').where({ id: visit.id }).update({ payer_id: payer.id });
    const [record] = await trx('service_records').insert({ customer_id: byRecord.customer_id, technician_id: mockTech.id, scheduled_service_id: visit.id, service_date: etDateString(), service_type: 'Quarterly Pest Control' }).returning('*');
    await trx('invoices').where({ id: byRecord.id }).update({ service_record_id: record.id });
    const withdrawn = await invoiceFor(mockTech.id, { scheduled_send_error: `payer_billed:${payer.id}` });
    // Visits billed together: a payer on any one of them owns the invoice.
    const together = await invoiceFor(mockTech.id);
    const member = await trx('scheduled_services').where({ customer_id: together.customer_id }).first();
    await trx('scheduled_services').where({ id: member.id }).update({ payer_id: payer.id });
    const [stop] = await trx('service_visits').insert({ customer_id: together.customer_id, scheduled_date: etDateString(), stop_base_key: randomUUID(), created_by: 'test' }).returning('*');
    const [packet] = await trx('visit_completion_packets').insert({ visit_id: stop.id, idempotency_key: randomUUID(), request_hash: randomUUID(), payload: '{}' }).returning('*');
    await trx('visit_completion_packet_items').insert({ packet_id: packet.id, scheduled_service_id: member.id, derived_idempotency_key: randomUUID() });
    await trx('invoices').where({ id: together.id }).update({ visit_completion_packet_id: packet.id });
    for (const { id } of [billed, byCustomer, byRecord, withdrawn, together]) {
      const before = await rowsOf(id);
      expect(await voidIt(id)).toEqual(refused);
      expect(await rowsOf(id)).toEqual(before);
    }
    expect((await trx('payer_statements').where({ id: statement.id }).first()).total).toBe(statement.total);

    // Assigned after the first check: nothing is voided, and the customer's open payment session is left alone.
    const stripe = require('../services/stripe');
    const session = [
      jest.spyOn(stripe, 'retrievePaymentIntent').mockResolvedValue({ status: 'requires_payment_method' }),
      jest.spyOn(stripe, 'cancelPaymentIntent').mockResolvedValue({}),
    ];
    const raced = await invoiceFor(mockTech.id, { stripe_payment_intent_id: `pi_${randomUUID()}` });
    const hold = jest.spyOn(require('../services/annual-prepay-renewals'), 'acquireTermiteGateAtEntry').mockImplementationOnce(async (conn) => { await conn('invoices').where({ id: raced.id }).update({ payer_id: payer.id }); });
    try { expect(await voidIt(raced.id)).toEqual(refused); } finally { hold.mockRestore(); }
    expect(await statusOf(raced.id)).toBe('sent');
    expect(session[1]).not.toHaveBeenCalled();
    expect(await bells()).toEqual([]);

    // Moved to another technician, or a card charge not yet settled: refused before the payment session is touched.
    const paySession = () => ({ stripe_payment_intent_id: `pi_${randomUUID()}` });
    const moved = await invoiceFor(mockTech.id, paySession());
    const colleague = await technician(true);
    const move = jest.spyOn(require('../services/annual-prepay-renewals'), 'acquireTermiteGateAtEntry').mockImplementationOnce(async (conn) => { await conn('scheduled_services').where({ customer_id: moved.customer_id }).update({ technician_id: colleague.id }); });
    try { expect(await voidIt(moved.id)).toEqual({ status: 404, body: { error: 'This customer is no longer on your route.' } }); } finally { move.mockRestore(); }
    // Moved to another customer while the rows that say who pays were being held.
    const merged = await invoiceFor(mockTech.id, paySession());
    const winner = await invoiceFor(mockTech.id);
    const holding = jest.spyOn(require('../services/visit-linked-invoice-withdrawal'), 'lockLinkedOwnershipRows').mockImplementationOnce(async (conn) => { await conn('invoices').where({ id: merged.id }).update({ customer_id: winner.customer_id }); });
    try { expect(await voidIt(merged.id)).toEqual({ status: 409, body: { error: 'Invoice changed while voiding — re-check and retry' } }); } finally { holding.mockRestore(); }
    const charging = await invoiceFor(mockTech.id, paySession());
    await trx('stripe_invoice_charge_attempts').insert({ invoice_id: charging.id, stripe_payment_method_id: 'pm_fixture', idempotency_key: randomUUID(), status: 'ambiguous' });
    const unsettled = await voidIt(charging.id);
    expect([unsettled.status, unsettled.body.error]).toEqual([409, expect.stringMatching(/saved-card charge is in progress or unresolved/)]);
    expect([await statusOf(moved.id), await statusOf(charging.id)]).toEqual(['sent', 'sent']);
    expect(session[1]).not.toHaveBeenCalled();
    expect(await bells()).toEqual([]);

    // Refused after the session was canceled: the void rolls back, and both of its invoices are freed of it.
    for (const [service, step] of [['project-report-hold', 'reconcileWdoReportHoldOnInvoiceVoid'], ['pay-combined', 'clearPaymentIntentStamps']]) {
      const shared = paySession();
      const backedOut = await invoiceFor(mockTech.id, shared);
      const sibling = await invoiceFor(mockTech.id, shared);
      const late = jest.spyOn(require(`../services/${service}`), step).mockRejectedValueOnce(new Error('Cannot void this invoice yet'));
      try { expect((await voidIt(backedOut.id)).status).toBe(409); } finally { late.mockRestore(); }
      expect(await statusOf(backedOut.id)).toBe('sent');
      expect(session[1]).toHaveBeenCalledTimes(1);
      expect(await trx('invoices').whereIn('id', [backedOut.id, sibling.id]).pluck('stripe_payment_intent_id')).toEqual([null, null]);
      session[1].mockClear();
    }

    // The customer's own invoice still voids, and its open payment session is closed.
    const own = await invoiceFor(mockTech.id, { stripe_payment_intent_id: `pi_${randomUUID()}` });
    expect((await voidIt(own.id)).status).toBe(200);
    expect(session[1]).toHaveBeenCalledTimes(1);
    session.forEach((spy) => spy.mockRestore());

    // The office's own void is unchanged.
    expect((await require('../services/invoice').voidInvoice(billed.id)).status).toBe('void');
  });

  test('a tapped annual prepay rings with who took it; an ordinary visit tap and an admin\'s tap do not', async () => {
    const { alertTappedPrepay, alertTechPrepay } = require('../services/tech-billing');
    const tap = (techId) => ({ amount: 48000, amount_received: 48000, metadata: { source: 'tap_to_pay', tech_user_id: techId } });
    const invoice = await invoiceFor(mockTech.id);
    await alertTappedPrepay(tap(mockTech.id), invoice);
    await trx('annual_prepay_terms').insert({ id: randomUUID(), customer_id: invoice.customer_id, prepay_invoice_id: invoice.id, term_start: '2026-12-22', term_end: '2027-12-22', status: 'payment_pending' });
    const admin = await technician(true);
    await trx('technicians').where({ id: admin.id }).update({ role: 'admin' });
    await alertTappedPrepay(tap(admin.id), invoice);
    await alertTappedPrepay({ amount: 48000, metadata: {} }, invoice);
    expect(await bells()).toEqual([]);
    await alertTechPrepay({ techRole: 'technician', technicianId: mockTech.id, technician: mockTech }, invoice, { what: 'prepay paid by account credit', did: 'covered it with account credit' });
    expect(await bells()).toHaveLength(1);
    await bells().del();
    await alertTappedPrepay(tap(mockTech.id), invoice);
    expect((await bells()).map((row) => row.title)).toEqual(["Billing — check Synthetic Payer's $480.00 prepay tap"]);
  });

  test('a retried payment notice rings once, a second payment of the same amount rings too, and other actions ring again once closed', async () => {
    const { alertTechBilling } = require('../services/tech-billing');
    const req = { techRole: 'technician', technicianId: mockTech.id, technician: mockTech };
    const invoice = await invoiceFor(mockTech.id);
    const ring = (fields) => alertTechBilling(req, { invoice, what: '$480.00 prepay tap', did: 'took it by Tap to Pay', ...fields });
    await ring({ paymentId: 'pi_one' });
    await ring({ paymentId: 'pi_one' });
    expect(await bells()).toHaveLength(1);
    await ring({ paymentId: 'pi_two' });
    expect(await bells()).toHaveLength(2);
    await bells().update({ done_at: new Date() });
    await ring({ paymentId: 'pi_one' });
    expect(await bells()).toHaveLength(2);

    const unconfirmed = { what: 'unconfirmed card charge', did: 'charged the saved card and the result needs checking in Stripe' };
    await ring(unconfirmed);
    await ring(unconfirmed);
    expect(await bells()).toHaveLength(3);
    await bells().update({ done_at: new Date() });
    await ring(unconfirmed);
    expect(await bells()).toHaveLength(4);
  });

  test('a customer moved to another technician after the route check keeps the payment and the void from landing', async () => {
    const other = await technician(true);
    // The move happens at the write itself, after billingAccess let the request in.
    await trx.raw(`CREATE FUNCTION test_move_visit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE scheduled_services SET technician_id = '${other.id}' WHERE customer_id = NEW.customer_id; RETURN NEW; END $$`);
    await trx.raw('CREATE TRIGGER test_move_visit AFTER UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION test_move_visit()');
    for (const send of [recordCash, (id) => request('POST', `/invoices/${id}/void`)]) {
      const invoice = await invoiceFor(mockTech.id);
      expect(await send(invoice.id)).toEqual({ status: 404, body: { error: 'This customer is no longer on your route.' } });
      expect(await statusOf(invoice.id)).toBe('sent');
      expect(await trx('payments').where({ customer_id: invoice.customer_id })).toEqual([]);
    }
    expect(await bells()).toEqual([]);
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

  describe('refunds', () => {
    beforeEach(() => { mockRefund.mockReset().mockResolvedValue({ id: 'pay', status: 'paid', refund_amount: '40.00', refund_issued_amount: '40.00', metadata: { secret: 1 }, stripe_payment_intent_id: 'pi_x', stripe_refund_id: 're_one' }); });
    async function paymentFor(customerId, fields = {}) {
      const [row] = await trx('payments').insert({
        id: randomUUID(), customer_id: customerId, amount: 120, status: 'paid', processor: 'stripe', payment_date: etDateString(), description: 'Synthetic payment', stripe_payment_intent_id: `pi_${randomUUID()}`, ...fields,
      }).returning('*');
      return row;
    }
    const customerOn = async (technicianId) => (await invoiceFor(technicianId)).customer_id;
    const refund = (customerId, paymentId) => request('POST', `/customers/${customerId}/refund`, { paymentId, amount: 40 });

    test('a route customer\'s payment is refunded, and the admins get a bell with the amount', async () => {
      const customerId = await customerOn(mockTech.id);
      const payment = await paymentFor(customerId);
      const res = await refund(customerId, payment.id);
      expect(res).toEqual({ status: 200, body: { id: 'pay', status: 'paid', refund_amount: '40.00', refund_issued_amount: '40.00' } });
      expect(mockRefund).toHaveBeenCalledWith(payment.id, expect.objectContaining({ amount: 40 }));
      const bell = (await bells()).find((row) => row.title === 'Billing — check Synthetic Payer\'s $40.00 refund');
      expect(bell.link).toBe(`/admin/customers?customerId=${customerId}&tab=billing`);
    });

    test('an office refund, from the customer page or the bar, rings with the amount and who gave it', async () => {
      const customerId = await customerOn(mockTech.id);
      const payment = await paymentFor(customerId);
      const officeId = randomUUID();
      staff.push(officeId);
      [mockTech] = await trx('technicians').insert({ id: officeId, name: 'Synthetic Office', email: `${officeId}@example.invalid`, role: 'admin' }).returning('*');
      const officeBells = async () => (await bells()).filter((row) => row.title === 'Billing — check Synthetic Payer\'s $40.00 refund' && row.body.startsWith('Synthetic Office refunded a payment'));
      expect((await refund(customerId, payment.id)).status).toBe(200);
      expect(await officeBells()).toHaveLength(1);
      mockRefund.mockResolvedValue({ id: 'pay', status: 'paid', refund_issued_amount: '40.00', stripe_refund_id: 're_bar' });
      await require('../routes/admin-customers').refundPaymentFromBar({ customerId, paymentId: payment.id, amount: 40, actor: { technicianId: officeId } });
      expect(await officeBells()).toHaveLength(2);

      mockRefund.mockRejectedValue(new Error('Refund processing failed'));
      expect((await refund(customerId, payment.id)).status).toBe(500);
      await trx('payments').where({ id: payment.id }).update({ metadata: JSON.stringify({ pending_refund_key: 'refund_pay_office' }) });
      expect((await refund(customerId, payment.id)).status).toBe(500);
      expect((await bells()).filter((row) => row.title.endsWith('unfinished refund'))).toHaveLength(1);
    });

    test('an office cash payment still rings nothing', async () => {
      const invoice = await invoiceFor(mockTech.id);
      const before = (await bells()).length;
      mockTech = { ...mockTech, role: 'admin' };
      expect((await recordCash(invoice.id)).status).toBe(200);
      expect(await bells()).toHaveLength(before);
    });

    test('a second part-refund of the same amount on the same payment rings too', async () => {
      const customerId = await customerOn(mockTech.id);
      const payment = await paymentFor(customerId);
      await refund(customerId, payment.id);
      mockRefund.mockResolvedValue({ id: 'pay', status: 'paid', refund_amount: '80.00', refund_issued_amount: '40.00', stripe_refund_id: 're_two' });
      await refund(customerId, payment.id);
      expect((await bells()).filter((row) => row.title.endsWith('$40.00 refund'))).toHaveLength(2);
    });

    test('refused, with nothing sent to Stripe: another route, the switch off, a payer\'s payment, another customer\'s payment', async () => {
      const own = await customerOn(mockTech.id);
      const theirs = await customerOn((await technician(true)).id);
      const theirPayment = await paymentFor(theirs);
      expect((await refund(theirs, theirPayment.id)).status).toBe(404);
      expect((await refund(own, theirPayment.id)).status).toBe(404);
      const [payer] = await trx('payers').insert({ display_name: 'Synthetic Builder' }).returning('id');
      expect((await refund(own, (await paymentFor(own, { payer_id: payer.id })).id)).status).toBe(404);
      const ownPayment = await paymentFor(own);
      mockTech = { ...mockTech, can_manage_billing: false };
      expect((await refund(own, ownPayment.id)).status).toBe(403);
      expect(mockRefund).not.toHaveBeenCalled();
    });

    describe('sent by the real refund writer', () => {
      const real = (...args) => jest.requireActual('../services/stripe').refund(...args);
      const markerOf = async (id) => (await trx('payments').where({ id }).first(trx.raw("metadata::jsonb ->> 'pending_refund_key' as key"))).key;
      const moveVisit = async (customerId) => trx('scheduled_services').where({ customer_id: customerId }).update({ technician_id: (await technician(true)).id });
      beforeEach(() => { mockRefund.mockImplementation(real); mockRefundsCreate.mockReset().mockResolvedValue({ id: 're_real', status: 'succeeded', amount: 4000 }); });

      test('the technician\'s visit is locked while Stripe is asked', async () => {
        const customerId = await customerOn(mockTech.id);
        const payment = await paymentFor(customerId);
        const locked = () => trx('scheduled_services').where({ customer_id: customerId }).first(trx.raw("xmax::text <> '0' as locked"));
        expect((await locked()).locked).toBe(false);
        let duringSend;
        mockRefundsCreate.mockImplementation(async () => { duringSend = (await locked()).locked; return { id: 're_real', status: 'succeeded', amount: 4000 }; });
        expect(await refund(customerId, payment.id)).toMatchObject({ status: 200, body: { refund_issued_amount: 40 } });
        expect(duringSend).toBe(true);
        expect(await markerOf(payment.id)).toBeNull();
      });

      test('a customer moved to another technician after the route check: nothing is sent, no marker stays, no bell rings', async () => {
        const customerId = await customerOn(mockTech.id);
        const payment = await paymentFor(customerId);
        mockRefund.mockImplementation(async (...args) => { await moveVisit(customerId); return real(...args); });
        expect(await refund(customerId, payment.id)).toEqual({ status: 404, body: { error: 'This customer is no longer on your route.' } });
        expect(mockRefundsCreate).not.toHaveBeenCalled();
        expect(await markerOf(payment.id)).toBeNull();
        expect(await bells()).toEqual([]);
      });

      test('the same refusal keeps the marker of an earlier attempt whose outcome is unknown', async () => {
        const customerId = await customerOn(mockTech.id);
        const payment = await paymentFor(customerId);
        mockRefundsCreate.mockRejectedValue(new Error('connection reset'));
        expect((await refund(customerId, payment.id)).status).toBe(500);
        const marker = await markerOf(payment.id);
        expect(marker).toBeTruthy();
        mockRefund.mockImplementation(async (...args) => { await moveVisit(customerId); return real(...args); });
        expect((await refund(customerId, payment.id)).status).toBe(404);
        expect(mockRefundsCreate).toHaveBeenCalledTimes(1);
        expect(await markerOf(payment.id)).toBe(marker);
        expect(await bells()).toHaveLength(1);
      });
    });

    test('a refund Stripe has not confirmed rings; a plain refusal does not', async () => {
      const customerId = await customerOn(mockTech.id);
      const payment = await paymentFor(customerId);
      const before = (await bells()).length;
      mockRefund.mockRejectedValue(new Error('Refund processing failed'));
      expect((await refund(customerId, payment.id)).status).toBe(500);
      expect(await bells()).toHaveLength(before);
      await trx('payments').where({ id: payment.id }).update({ metadata: JSON.stringify({ pending_refund_key: 'refund_pay_x' }) });
      expect((await refund(customerId, payment.id)).status).toBe(500);
      expect((await bells()).map((row) => row.title)).toContain('Billing — check Synthetic Payer\'s unfinished refund');
    });

    test('the profile lists the customer\'s own payments without Stripe ids, and the card only with the switch on', async () => {
      const customerId = await customerOn(mockTech.id);
      const payment = await paymentFor(customerId);
      const { body } = await request('GET', `/customers/${customerId}`);
      expect(body.payments.map((row) => row.id)).toEqual([payment.id]);
      expect(body.payments[0]).not.toHaveProperty('stripe_payment_intent_id');
      expect(body.payments[0]).not.toHaveProperty('metadata');
      expect(body.payments[0]).toHaveProperty('last_four');
      mockTech = { ...mockTech, can_manage_billing: false };
      expect((await request('GET', `/customers/${customerId}`)).body.payments[0]).not.toHaveProperty('last_four');
    });
  });

  describe('Tap to Pay on the prepay invoice (no visit on it)', () => {
    const { technicianMayCollectInvoice, technicianMayCollectInvoiceLocked } = require('../routes/stripe-terminal')._test;
    const asTech = (technicianRow) => ({ techRole: 'technician', technicianId: technicianRow.id, technician: technicianRow });
    const both = async (req, invoice) => [await technicianMayCollectInvoice(req, invoice), await technicianMayCollectInvoiceLocked(trx, req, invoice)];
    async function prepayInvoiceFor(technicianId) {
      const invoice = await invoiceFor(technicianId);
      await trx('annual_prepay_terms').insert({
        id: randomUUID(), customer_id: invoice.customer_id, prepay_invoice_id: invoice.id, term_start: '2026-12-22', term_end: '2027-12-22', status: 'payment_pending',
      });
      return invoice;
    }

    test('needs a prepay term, the switch and the customer on the route', async () => {
      expect(await both(asTech(mockTech), await invoiceFor(mockTech.id))).toEqual([false, false]);
      const invoice = await prepayInvoiceFor(mockTech.id);
      expect(await both(asTech(mockTech), invoice)).toEqual([true, true]);
      expect(await both(asTech({ ...mockTech, can_manage_billing: false }), invoice)).toEqual([false, false]);
      expect(await both(asTech(await technician(true)), invoice)).toEqual([false, false]);
    });

    test('holds the visit until the payment is created, and answers visit_busy when somebody is editing it', async () => {
      // Committed rows: a second connection must see them. Removed below.
      await trx.rollback();
      trx = database;
      require('../models/db').connection = database;
      let invoice; let tech; let first; let second;
      try {
        tech = await technician(true);
        invoice = await prepayInvoiceFor(tech.id);
        first = await database.transaction();
        second = await database.transaction();
        await expect(technicianMayCollectInvoiceLocked(first, asTech(tech), invoice, { noWait: true })).resolves.toBe(true);
        await expect(technicianMayCollectInvoiceLocked(second, asTech(tech), invoice, { noWait: true }))
          .rejects.toMatchObject({ statusCode: 409, code: 'visit_busy' });
      } finally {
        await first?.rollback();
        await second?.rollback();
        if (invoice) {
          await database('annual_prepay_terms').where({ customer_id: invoice.customer_id }).del();
          await database('invoices').where({ id: invoice.id }).del();
          await database('scheduled_services').where({ customer_id: invoice.customer_id }).del();
          await database('customers').where({ id: invoice.customer_id }).del();
        }
        if (tech) await database('technicians').where({ id: tech.id }).del();
        trx = null;
      }
    });
  });
});
