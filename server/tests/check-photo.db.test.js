/** A photo of a check (GATE_CHECK_PHOTO), through the real invoice routes and PostgreSQL. The model is a fake; synthetic data. */
const { randomUUID } = require('crypto');
const { once } = require('events');
const express = require('express');

const mockStaff = {};
const mockAsk = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockStaff); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
jest.mock('../services/llm/call', () => ({ ...jest.requireActual('../services/llm/call'), dispatchWithFallback: mockAsk }));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({})) }));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

postgres('a photo of a check', () => {
  const db = require('../models/db');
  const { etDateString } = require('../utils/datetime-et');
  const { normalizeModelId } = require('../services/llm-cost');
  const { primary } = require('../config/models').TEXT_POLICIES.checkPhoto;
  const GATES = ['GATE_CHECK_PHOTO', 'GATE_CHECKOUT_TENDER_RECEIPT', 'GATE_UNDO_MANUAL_PAYMENT', 'GATE_TECH_BILLING'];
  const PHOTO = 'data:image/jpeg;base64,c3ludGhldGlj';
  const CLEAR = { number: '2187', number_in_bottom_line: '002187', amount_in_numbers: '95.00', amount_in_words: '95.00' };
  const saved = { ...process.env };
  let server;
  let techs;
  let price;
  let priceRead = false; // a setup that failed earlier must not delete the price already there
  let closes;
  const priceRow = () => db('llm_model_prices').where({ model_key: normalizeModelId(primary.model) });
  let customerId;
  let invoiceId;

  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/${invoiceId}${path && `/${path}`}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const as = (techRole, technicianId) => Object.assign(mockStaff, { techRole, technicianId, technician: { name: 'Synthetic', can_manage_billing: true } });
  const says = (json) => mockAsk.mockImplementation(async (_policy, _payload, { validate }) => (validate({ json })
    ? { ok: false, failures: [] }
    : { ok: true, json, provider: primary.provider, usage: { input_tokens: 2000, output_tokens: 100 }, failures: [] }));
  const read = () => call('POST', 'check-photo', { photo: PHOTO });
  const record = (more) => call('POST', 'record-payment', { method: 'check', reference: '2187', sendReceipt: false, checkoutTender: true, totalSeen: 95, ...more });
  const undo = async (paymentId) => call('POST', 'undo-payment', { reason: 'synthetic', paymentId: paymentId || (await db('payments').where({ customer_id: customerId }).first('id')).id });
  const status = async () => (await db('invoices').where({ id: invoiceId }).first('status')).status;
  const receiptWait = async () => (new Date((await db('receipt_delivery_jobs').where({ invoice_id: invoiceId }).first('next_attempt_at')).next_attempt_at) - Date.now()) / 1000;

  beforeAll(async () => {
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use(require('../routes/admin-invoices'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0);
    await once(server, 'listening');
    techs = await db('technicians').insert(['One', 'Two'].map((name) => ({ name: `Synthetic check ${name}` }))).returning('id');
    techs = techs.map(({ id }) => id);
    price = await priceRow().first();
    priceRead = true;
    await db('llm_model_prices').insert({ model_key: normalizeModelId(primary.model), provider: primary.provider, source: 'test', source_model_id: primary.model, input_per_mtok: 1, output_per_mtok: 5, fetched_at: new Date() }).onConflict('model_key').merge();
  });

  beforeEach(async () => {
    for (const gate of GATES) process.env[gate] = 'true';
    [{ id: customerId }] = await db('customers').insert({ first_name: 'Synthetic', last_name: 'Check', phone: '+15555550187' }).returning('id');
    const [{ id: visitId }] = await db('scheduled_services').insert({ customer_id: customerId, technician_id: techs[0], scheduled_date: etDateString(), service_type: 'Synthetic', status: 'confirmed' }).returning('id');
    [{ id: invoiceId }] = await db('invoices').insert({
      token: randomUUID(), invoice_number: `INV-CHECK-${randomUUID().slice(0, 8)}`, customer_id: customerId, scheduled_service_id: visitId, status: 'viewed', subtotal: 95, total: 95,
    }).returning('id');
    as('technician', techs[0]);
    says(CLEAR);
  });

  afterEach(async () => {
    closes?.mockRestore();
    closes = null;
    process.env = { ...saved };
    mockAsk.mockReset();
    await db('check_photo_reads').where({ invoice_id: invoiceId }).del();
    await db('receipt_delivery_jobs').where({ invoice_id: invoiceId }).del();
    await db('invoice_followup_sequences').where({ invoice_id: invoiceId }).del();
    const deposits = await db('check_deposit_invoices').where({ invoice_id: invoiceId }).pluck('check_deposit_id');
    await db('check_deposit_invoices').where({ invoice_id: invoiceId }).del();
    await db('check_deposits').whereIn('id', deposits).del();
    await db('audit_log').whereIn('resource_id', [invoiceId, customerId]).del();
    await db('activity_log').where({ customer_id: customerId }).del();
    await db('payments').where({ customer_id: customerId }).del();
    await db('annual_prepay_terms').where({ customer_id: customerId }).del();
    await db('projects').where({ customer_id: customerId }).del();
    await db('inbound_payment_notices').where({ matched_invoice_id: invoiceId }).del();
    await db('payment_plans').where({ customer_id: customerId }).del();
    await db('review_requests').where({ customer_id: customerId }).del();
    await db('review_sequences').where({ customer_id: customerId }).del();
    await db('invoices').where({ id: invoiceId }).del();
    await db('service_records').where({ customer_id: customerId }).del();
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  afterAll(async () => {
    if (priceRead) await priceRow().del();
    if (price) await db('llm_model_prices').insert(price);
    await db('technicians').whereIn('id', techs).del();
    await new Promise((done) => server.close(done));
    await db.destroy();
  });

  it.each([
    ['a clear check', {}, { number: '2187', amountCents: 9500 }],
    ['no line of machine print', { number_in_bottom_line: '' }, { number: '2187', amountCents: 9500 }],
    ['machine print that is no check number', { number_in_bottom_line: '00000002188' }, { number: null, amountCents: 9500 }],
    ['two different numbers', { number_in_bottom_line: '2181' }, { number: null, amountCents: 9500 }],
    ['an account number for a number', { number: '063100277 1234567' }, { number: null, amountCents: 9500 }],
    ['words and numbers that differ', { amount_in_words: '59.00' }, { number: '2187', amountCents: null }],
    ['an amount in one place only', { amount_in_numbers: '' }, { number: '2187', amountCents: null }],
    ['no check at all', { number: '', number_in_bottom_line: '', amount_in_numbers: '', amount_in_words: '' }, { number: null, amountCents: null }],
  ])('reads %s', async (_name, change, expected) => {
    says({ ...CLEAR, ...change });
    expect(await read()).toEqual({ status: 200, body: expected });
    expect(await status()).toBe('viewed');
  });

  it('keeps only what the read cost, never the photo or what it said', async () => {
    await read();
    const [row] = await db('check_photo_reads').where({ invoice_id: invoiceId });
    expect(Object.keys(row).sort()).toEqual(['cost_cents', 'created_at', 'id', 'invoice_id', 'technician_id', 'updated_at']);
    expect(Number(row.cost_cents)).toBeGreaterThan(0);
    expect(Number(row.cost_cents)).toBeLessThan(1);
  });

  it('stops at $1 a month, before anything is sent', async () => {
    await db('check_photo_reads').insert({ invoice_id: invoiceId, cost_cents: 99.9 });
    expect(await read()).toEqual({ status: 409, body: { error: 'This month’s limit for reading checks is used up. Type the check number.' } });
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('answers nothing read when no model answers, and refuses what is not a photo', async () => {
    mockAsk.mockResolvedValue({ ok: false, failures: [] });
    expect((await read()).body).toEqual({ number: null, amountCents: null });
    expect((await call('POST', 'check-photo', { photo: 'data:text/html;base64,AAAA' })).status).toBe(400);
  });

  it('holds the receipt a minute, and the technician who recorded the payment can undo it before then', async () => {
    const { status: answered, body: { paymentId } } = await record({ holdReceipt: true });
    expect(answered).toBe(200);
    expect(paymentId).toBe((await db('payments').where({ customer_id: customerId }).first('id')).id);
    expect(await status()).toBe('paid');
    expect(await receiptWait()).toBeGreaterThan(50);
    expect((await undo(randomUUID())).body.code).toBe('payment_changed');
    expect((await undo(paymentId)).status).toBe(200);
    expect(await status()).toBe('viewed');
    expect(await db('receipt_delivery_jobs').where({ invoice_id: invoiceId })).toEqual([]);
  });

  it('a typed check number keeps its receipt on the usual time', async () => {
    await record();
    expect(await receiptWait()).toBeLessThan(5);
  });

  it('a technician cannot undo a payment someone else recorded, or their own after a minute', async () => {
    as('admin', techs[1]);
    await record({ holdReceipt: true });
    as('technician', techs[0]);
    expect(await undo()).toMatchObject({ status: 409, body: { code: 'office_only' } });
    await db('audit_log').where({ resource_id: invoiceId, action: 'invoice.manual_payment_recorded' }).update({ actor_id: techs[0] });
    const older = db.raw("created_at - interval '61 seconds'");
    await db('audit_log').where({ resource_id: invoiceId, action: 'invoice.manual_payment_recorded' }).update({ created_at: older });
    await db('payments').where({ customer_id: customerId }).update({ created_at: older });
    await db('invoices').where({ id: invoiceId }).update({ payment_recorded_at: db.raw("payment_recorded_at - interval '61 seconds'"), updated_at: db.raw("payment_recorded_at - interval '61 seconds'") });
    expect(await undo()).toMatchObject({ status: 409, body: { code: 'office_only' } });
    expect(await status()).toBe('paid');
  });

  it('is only for a customer on the technician’s route', async () => {
    as('technician', techs[1]);
    expect((await read()).status).toBe(404);
    expect((await undo(randomUUID())).status).toBe(404);
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it.each([
    ['an annual prepay', () => db('annual_prepay_terms').insert({ customer_id: customerId, prepay_invoice_id: invoiceId, term_start: etDateString(), term_end: etDateString(), status: 'payment_pending' })],
    ['a customer whose billing is paused', () => db('customers').where({ id: customerId }).update({ service_paused_at: new Date() })],
    ['a report held for payment', () => db('projects').insert({ customer_id: customerId, invoice_id: invoiceId, project_type: 'wdo_inspection', created_by_tech_id: techs[0], report_hold_status: 'held' })],
    ['a Zelle payment the bank already matched', async () => {
      await db('inbound_payment_notices').insert({ plaid_transaction_id: randomUUID(), received_at: new Date(), matched_invoice_id: invoiceId, status: 'processing' });
    }],
    ['a payment plan', () => db('payment_plans').insert({ customer_id: customerId, invoice_id: invoiceId, status: 'active', total_balance: 95, payment_amount: 95, payment_frequency: 'monthly', plan_start_date: etDateString(), next_payment_date: etDateString() })],
    ['a visit the payment would close', () => { closes = jest.spyOn(require('../services/invoice-issued-closeout'), 'issuedCloseoutTarget').mockResolvedValue({ visitId: 'synthetic' }); }],
    ['a completed visit the invoice names itself', async () => {
      const [{ id }] = await db('scheduled_services').insert({ customer_id: customerId, technician_id: techs[0], scheduled_date: etDateString(), service_type: 'Synthetic', status: 'completed' }).returning('id');
      await db('invoices').where({ id: invoiceId }).update({ scheduled_service_id: id });
    }],
    ['a visit already completed', async () => {
      const [{ id }] = await db('service_records').insert({ customer_id: customerId, technician_id: techs[0], service_date: etDateString(), service_type: 'Synthetic' }).returning('id');
      await db('invoices').where({ id: invoiceId }).update({ service_record_id: id });
    }],
  ])('%s: no photo, and a photo records nothing, because it could not be undone; a typed number still does', async (_name, setUp) => {
    await setUp();
    expect((await call('GET', 'check-photo')).body).toEqual({ enabled: false });
    expect((await call('POST', 'check-photo', { photo: PHOTO })).status).toBe(409);
    expect(mockAsk).not.toHaveBeenCalled(); // and none is sent to be read
    expect(await record({ holdReceipt: true })).toMatchObject({ status: 409, body: { error: expect.stringContaining('could not be undone') } });
    if (closes) expect(closes).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ noHold: true })); // also one that would close once its report is sent
    expect(await status()).toBe('viewed');
    expect((await record()).status).toBe(200);
    expect((await call('GET', '')).body).toMatchObject({ status: 'paid' });
  });

  it('a photo payment that does not name its amount, its check number and the visit checkout is refused', async () => {
    for (const missing of [{ checkoutTender: false }, { totalSeen: undefined }, { reference: '' }, { reference: undefined }, { reference: 2187 }, { reference: ['2187'] }, { method: 'cash' }]) {
      expect([missing, (await record({ holdReceipt: true, ...missing })).status]).toEqual([missing, 400]);
    }
    expect(await status()).toBe('viewed');
  });

  it('a photo payment closes no visit, also one that starts right after the check; a typed number still may', async () => {
    closes = jest.spyOn(require('../services/invoice-issued-closeout'), 'closeOutVisitForIssuedInvoice').mockResolvedValue({ closed: false });
    for (const [photo, approvedTarget] of [[true, 'none'], [false, undefined]]) {
      expect((await record(photo ? { holdReceipt: true } : { reference: '2188' })).status).toBe(200);
      expect(closes.mock.calls.at(-1)[0].approvedTarget).toBe(approvedTarget);
      expect((await undo((await db('payments').where({ customer_id: customerId, status: 'paid' }).first('id')).id)).status).toBe(200);
    }
  });

  it('one check pays one invoice: its photo never records a second, and a typed number still can', async () => {
    expect((await record({ reference: 'Check #002187' })).status).toBe(200); // the same check, as the office typed it
    const first = invoiceId;
    try {
      [{ id: invoiceId }] = await db('invoices').insert({ token: randomUUID(), invoice_number: `INV-CHECK-${randomUUID().slice(0, 8)}`, customer_id: customerId, status: 'viewed', subtotal: 95, total: 95 }).returning('id');
      expect(await record({ holdReceipt: true })).toMatchObject({ status: 409, body: { error: expect.stringContaining('already recorded for this customer') } });
      expect(await status()).toBe('viewed');
      expect((await record({ holdReceipt: true, reference: '2188' })).status).toBe(200);
    } finally {
      for (const table of ['receipt_delivery_jobs', 'invoice_followup_sequences']) await db(table).where({ invoice_id: invoiceId }).del();
      const checks = await db('check_deposit_invoices').where({ invoice_id: invoiceId }).pluck('check_deposit_id');
      await db('check_deposit_invoices').where({ invoice_id: invoiceId }).del();
      await db('check_deposits').whereIn('id', checks).del();
      await db('audit_log').where({ resource_id: invoiceId }).del();
      await db('invoices').where({ id: invoiceId }).del();
      invoiceId = first;
    }
  });

  it('a technician’s undo never answers with the office’s correction text', async () => {
    const { body: { paymentId } } = await record({ holdReceipt: true });
    const { body } = await undo(paymentId);
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty('correction');
  });

  it('looking a payment up to undo stays with the office', async () => {
    await record({ holdReceipt: true });
    expect((await call('GET', 'undo-payment')).status).toBe(403);
    as('admin', techs[1]);
    expect((await call('GET', 'undo-payment')).body.eligible).toBe(true);
  });

  it.each(['technician', 'admin'])('an amount that moved while the photo was read records nothing, for %s', async (role) => {
    as(role, techs[0]);
    await db('invoices').where({ id: invoiceId }).update({ subtotal: 120, total: 120 });
    expect((await record({ holdReceipt: true })).status).toBe(409);
    expect(await status()).toBe('viewed');
  });

  it.each(['GATE_CHECK_PHOTO', 'GATE_CHECKOUT_TENDER_RECEIPT', 'GATE_UNDO_MANUAL_PAYMENT'])('without %s: no photo, no technician undo, and a payment from a photo is refused', async (gate) => {
    delete process.env[gate];
    for (const role of ['technician', 'admin']) {
      as(role, techs[0]);
      expect((await call('GET', 'check-photo')).status).toBe(role === 'admin' ? 404 : 403);
      expect((await read()).status).toBe(role === 'admin' ? 404 : 403);
      expect((await record({ holdReceipt: true })).status).toBe(400);
    }
    expect(await status()).toBe('viewed');
    as('technician', techs[0]);
    expect((await record()).status).toBe(200);
    expect((await undo()).status).toBe(403);
  });
});
