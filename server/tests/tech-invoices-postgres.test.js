// Real migrated PostgreSQL, synthetic records. A technician who handles billing works the Invoices page of a customer on their own
// route (owner 2026-12-30): the real routes, sender and reminder writers run, and only the text, email and storage providers are fakes.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.S3_BUCKET = process.env.S3_BUCKET || 'test-bucket';
jest.mock('../models/db', () => require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } }));
jest.mock('../models/marker-db', () => () => require('../models/db'));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
// The two providers. Each runs the sender's own last check before it "sends", as the real one does.
const mockText = jest.fn();
const mockEmail = jest.fn();
const mockStore = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (input) => mockText(input) }));
jest.mock('../services/email-template-library', () => ({ ...jest.requireActual('../services/email-template-library'), sendTemplate: (input) => mockEmail(input) }));
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true }));
let mockAuditFails = false;
jest.mock('../services/audit-log', () => {
  const real = jest.requireActual('../services/audit-log');
  return { ...real, recordAuditEvent: async (event) => { if (mockAuditFails) throw new Error('no audit'); return real.recordAuditEvent(event); } };
});
jest.mock('@aws-sdk/client-s3', () => ({ ...jest.requireActual('@aws-sdk/client-s3'), S3Client: jest.fn(() => ({ send: (...args) => mockStore(...args) })) }));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async () => 'https://files.example.invalid/x') }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { testPhone } = require('./helpers/test-phone');
const { prepayInvoiceNote } = require('../services/pay-plan-choice');
const { staleStoredCopyReason } = require('../constants/email-replay-exclusions');
const { STALE_SEND_PARK_ERROR } = require('../services/invoice-helpers');

jest.setTimeout(120000);

postgres('the Invoices page of a technician who handles billing', () => {
  const customers = [];
  const staff = [];
  let server;
  let me;
  let sent;

  const row = (table, id) => db(table).where({ id }).first();
  async function person(role, handlesBilling = true) {
    const id = randomUUID();
    const [made] = await db('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role, can_manage_billing: handlesBilling, field_dispatchable: true }).returning('*');
    staff.push(id);
    return made;
  }
  async function bill(technicianId, fields = {}, customer = {}) {
    const [{ id: customerId }] = await db('customers').insert({ first_name: 'Synthetic', last_name: 'Billing', phone: testPhone(), email: `${randomUUID()}@example.invalid`, ...customer }).returning('id');
    customers.push(customerId);
    await db('scheduled_services').insert({ customer_id: customerId, technician_id: technicianId, scheduled_date: etDateString(), service_type: 'Quarterly Pest Control', status: 'confirmed' });
    const [made] = await db('invoices').insert({
      customer_id: customerId, token: randomUUID().replace(/-/g, '').slice(0, 24), invoice_number: `TI-${randomUUID().slice(0, 8)}`, status: 'sent', sent_at: new Date(), subtotal: 120, total: 120,
      notes: `Auto-generated from accepted estimate #x. Customer selected: slow payer`, line_items: JSON.stringify([{ description: 'Quarterly Pest Control', quantity: 1, unit_price: 120, amount: 120, cost: 31 }]), ...fields,
    }).returning('*');
    return made;
  }
  const reminders = async (invoice, fields = {}) => (await db('invoice_followup_sequences').insert({ invoice_id: invoice.id, customer_id: invoice.customer_id, next_touch_at: new Date(), ...fields }).returning('*'))[0];
  const file = async (invoice) => (await db('invoice_attachments').insert({ invoice_id: invoice.id, customer_id: invoice.customer_id, file_name: 'photo.pdf', mime_type: 'application/pdf', file_size_bytes: 9, s3_key: `invoice-attachments/${randomUUID()}` }).returning('*'))[0];
  // Moved to another of the customer's visits, or its service record is.
  const visitOf = async (invoice) => (await db('scheduled_services').where({ customer_id: invoice.customer_id }).first('id')).id;
  const relinked = async (invoice) => db('invoices').where({ id: invoice.id }).update({ scheduled_service_id: await visitOf(invoice) });
  const recordMoved = async (invoice) => db('service_records').where({ id: invoice.service_record_id }).update({ scheduled_service_id: await visitOf(invoice) });
  const newAddress = (invoice) => db('customers').where({ id: invoice.customer_id }).update({ email: 'moved@example.invalid' });
  const archived = (invoice) => db('customers').where({ id: invoice.customer_id }).update({ deleted_at: new Date() });
  const refundedNow = (invoice) => db('payments').insert({ customer_id: invoice.customer_id, payment_date: etDateString(), amount: 120, status: 'refunded', refund_amount: 120 });
  // Which of the invoice and its customer another change would have to wait for.
  const waits = async (invoice) => {
    const codes = [];
    for (const [table, id] of [['invoices', invoice.id], ['customers', invoice.customer_id]]) {
      await db.transaction(async (trx) => { await trx.raw("SET LOCAL lock_timeout = '150ms'"); await trx(table).where({ id }).update({ updated_at: new Date() }); }).catch((err) => codes.push(err.code));
    }
    return codes;
  };
  const giveAway = (invoice) => db('scheduled_services').where({ customer_id: invoice.customer_id }).update({ technician_id: null });

  async function call(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, ...(body instanceof FormData ? { body } : { headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }) });
    return { status: res.status, body: await res.json() };
  }
  // The admins' bells about this technician. A send rings after its answer.
  const bells = async (count) => {
    let titles = [];
    for (let i = 0; i < 40 && titles.length < count; i += 1) {
      titles = await db('notifications').whereRaw("metadata->>'technicianId' = ?", [me.id]).orderBy('created_at').pluck('title');
      if (titles.length < count) await new Promise((r) => { setTimeout(r, 50); });
    }
    return titles;
  };
  const told = async (words) => (await db('notifications').whereRaw("metadata->>'technicianId' = ?", [me.id])).some((bell) => words.test(JSON.stringify(bell)));
  // An edit as the form sends it: with what it was opened on.
  const change = async (invoice, body) => call('PUT', `/invoices/${invoice.id}`, { edit_version: (await call('GET', `/invoices/${invoice.id}?full=1`)).body.updated_at, ...body });
  const upload = () => { const form = new FormData(); form.append('attachments', new Blob(['%PDF-1.4 x']), 'note.pdf'); return form; };

  // Every route this opens, by what it is asked for.
  const LINE = { client_id: 'li_1', _kind: 'service', description: 'Mosquito treatment', quantity: 2, unit_price: 45, amount: 90 };
  const newBill = (customerId, fields = {}) => ({ customerId, serviceDate: etDateString(), lineItems: [LINE], notes: 'Treated the yard', dueDate: etDateString(), ...fields });
  const tomorrow = () => `${etDateString(new Date(Date.now() + 86400000))}T09:00`;
  const billsOf = (customerId) => db('invoices').where({ customer_id: customerId }).orderBy('created_at');
  const draft = (fields = {}, customer = {}) => bill(me.id, { status: 'draft', sent_at: null, notes: null, line_items: JSON.stringify([LINE]), subtotal: 90, total: 90, ...fields }, customer);
  const READS = [
    (i) => ['GET', `/invoices?customerId=${i.customer_id}`],
    (i) => ['GET', `/invoices/${i.id}?full=1`],
    (i) => ['GET', `/invoices/${i.id}/attachments`],
    (i, f) => ['GET', `/invoices/${i.id}/attachments/${f.id}/url`],
    (i) => ['GET', `/invoices/${i.id}/followup`],
    (i) => ['GET', `/invoices/service-records/${i.customer_id}`],
  ];
  const WRITES = [
    (i) => ['GET', `/invoices/${i.id}/recipients`],
    (i) => ['POST', `/invoices/${i.id}/send`, { resend: true }],
    (i) => ['POST', `/invoices/${i.id}/send-receipt`, { via: 'email' }],
    (i) => ['POST', `/invoices/${i.id}/attachments`, upload()],
    (i, f) => ['DELETE', `/invoices/${i.id}/attachments/${f.id}`],
    (i) => ['POST', `/invoices/${i.id}/followup/pause`, {}],
    (i) => ['PUT', `/invoices/${i.id}`, { notes: 'Changed' }],
    (i) => ['POST', `/invoices/${i.id}/schedule-send`, { scheduledFor: tomorrow() }],
  ];
  const CREATE = (i) => ['POST', '/invoices', newBill(i.customer_id)];
  const MONEY = [(i) => ['POST', `/invoices/${i.id}/void`, {}], (i) => ['POST', `/invoices/${i.id}/record-payment`, { method: 'cash', totalSeen: 120 }]];
  const COMBINED = [(i) => ['POST', `/customers/${i.customer_id}/dunning-schedule/pause`, {}], (i) => ['POST', `/customers/${i.customer_id}/dunning-schedule/resume`, {}]];
  const days = (n) => etDateString(new Date(Date.now() + n * 86400000));
  const plan = (fields = {}) => ({ totalBalance: 120, paymentAmount: 40, paymentFrequency: 'monthly', planStartDate: days(0), nextPaymentDate: days(30), ...fields });
  const CREDIT = [
    (i) => ['POST', `/invoices/${i.id}/apply-credit`, {}],
    (i) => ['POST', `/invoices/${i.id}/payment-plan`, plan()],
    (i) => ['POST', `/invoices/${i.id}/payment-plan/cancel`, { paymentPlanId: randomUUID() }],
  ];
  const PAUSE = (i) => ['POST', `/customers/${i.customer_id}/resume-service`];
  const plansOf = (invoice) => db('payment_plans').where({ invoice_id: invoice.id }).orderBy('created_at');
  const creditOf = async (invoice) => Number((await row('customers', invoice.customer_id)).account_credits);
  // A change that lands once the route has let the request in, just before the save takes its locks.
  const meanwhile = (change) => jest.spyOn(require('../services/invoice'), 'lockInvoiceOwnershipRows').mockImplementationOnce(async (trx, id) => {
    await change();
    return require('../services/invoice').lockInvoiceOwnershipRows(trx, id);
  });
  const statuses = async (routes, invoice, attachment) => {
    const out = [];
    for (const route of routes) out.push((await call(...route(invoice, attachment))).status);
    return out;
  };
  const untouched = async (invoice, attachment) => {
    expect(sent).toEqual([]);
    expect(await row('invoices', invoice.id)).toMatchObject({ status: invoice.status, updated_at: invoice.updated_at });
    expect(await db('invoice_attachments').where({ invoice_id: invoice.id }).pluck('id')).toEqual([attachment.id]);
    expect(await db('invoice_followup_sequences').where({ invoice_id: invoice.id }).first()).toMatchObject({ status: 'active' });
  };

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    const app = express();
    app.use(express.json());
    app.use('/invoices', require('../routes/admin-invoices'));
    app.use('/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0);
  });
  beforeEach(async () => {
    process.env.GATE_TECH_BILLING = 'true';
    me = await person('technician');
    mockStaff = me;
    sent = [];
    mockStore.mockReset().mockResolvedValue({});
    const through = (channel, ok) => async (input) => {
      const before = sent.length;
      // A receipt's text asks its sender just before it is handed over, in place of the handoff.
      if (!input.withProviderHandoff) {
        const check = await input.preProviderCheck({ channel });
        if (check.ok) sent.push(channel);
        return check.ok ? ok : { sent: false, blocked: true, reason: check.reason };
      }
      const handed = await input.withProviderHandoff(async (_dispatch, lastCheck) => { if (typeof lastCheck === 'function') await lastCheck(); sent.push(channel); return ok; });
      return sent.length > before ? ok : { sent: false, blocked: true, reason: 'refused at the handoff', ...handed };
    };
    mockText.mockImplementation(through('text', { sent: true, deliveryOutcome: 'accepted', channel: 'sms', providerMessageId: 'SM1', channelResults: { sms: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM1' } } }));
    mockEmail.mockImplementation(through('email', { sent: true, message: { id: null }, sentAt: new Date() }));
  });
  afterEach(() => { delete process.env.GATE_TECH_BILLING; });
  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    for (const table of ['payments', 'payment_plans', 'activity_log', 'sms_log', 'collections_flags', 'invoice_followup_sequences', 'invoice_attachments', 'invoices', 'service_records', 'service_visits', 'scheduled_services', 'notification_prefs', 'customer_properties']) {
      await db(table).whereIn('customer_id', customers).del().catch(() => {});
    }
    await db('customers').whereIn('id', customers).del().catch(() => {});
    await db('notifications').whereRaw("metadata->>'technicianId' = ANY(?)", [staff]).del();
    await db('technicians').whereIn('id', staff).del().catch(() => {});
    await db.destroy();
  });

  test('a colleague\'s customer, and the switch off, are refused on every route, and nothing changes', async () => {
    const theirs = await bill((await person('technician')).id);
    await reminders(theirs);
    const attachment = await file(theirs);
    const all = [...READS, ...WRITES, ...MONEY, ...COMBINED, ...CREDIT, PAUSE, CREATE];
    expect(await statuses(all, theirs, attachment)).toEqual(all.map(() => 404));
    await untouched(theirs, attachment);

    const mine = await bill(me.id);
    await reminders(mine);
    const ours = await file(mine);
    // Nor one the office archived, at the door or inside a save.
    const archive = (deletedAt) => db('customers').where({ id: mine.customer_id }).update({ deleted_at: deletedAt });
    await archive(new Date());
    expect(await statuses(all, mine, ours)).toEqual(all.map(() => 404));
    const { fenceTechRoute } = require('../services/tech-billing');
    const fenced = () => db.transaction((trx) => fenceTechRoute(trx, { technicianId: me.id, techRole: 'technician' }, mine.customer_id));
    await expect(fenced()).rejects.toThrow('no longer on your route');
    await archive(null);
    await fenced();
    await untouched(mine, ours);
    mockStaff = await person('technician', false);
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: mockStaff.id });
    // The single invoice keeps the visit checkout's own rule, which says not found.
    expect(await statuses(all, mine, ours)).toEqual(all.map((_, i) => (i === 1 ? 404 : 403)));
    await untouched(mine, ours);
    // A check that cannot be made answers, and never hangs.
    const broken = jest.spyOn(require('../services/invoice-payer-ownership'), 'liveInvoiceOwnership').mockRejectedValueOnce(new Error('down'));
    mockStaff = me;
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: me.id });
    expect((await call('GET', `/invoices/${mine.id}?full=1`)).status).toBe(500);
    broken.mockRestore();
    // The whole business's list is the office's.
    mockStaff = me;
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: me.id });
    const list = (query) => call('GET', `/invoices${query}`);
    // Nor another customer's, however the request names two.
    for (const query of ['', `?customerId=${mine.customer_id}&customer_id=${theirs.customer_id}`, `?customer_id=${theirs.customer_id}&customerId=${mine.customer_id}`, `?customer_id=${mine.customer_id}`,
      `?customerId=${mine.customer_id}&customerId=${theirs.customer_id}`, `?customerId[]=${mine.customer_id}`]) expect((await list(query)).status).toBe(404);
    expect((await list(`?customerId=${mine.customer_id}&search=${theirs.invoice_number}`)).body).toMatchObject({ invoices: [], total: 0 });
  });

  test('a third party\'s bill, and one held for the office, can be read but not acted on', async () => {
    const [payer] = await db('payers').insert({ display_name: 'Synthetic Property Management' }).returning('id');
    try {
      const release = jest.spyOn(require('../services/pay-combined'), 'releaseCombinedSessionBeforeCollection');
      const stamped = await bill(me.id, { payer_id: payer.id });
      const assignedLater = await bill(me.id, {}, { payer_id: payer.id });
      // Named just after the check: who they are is still not shown.
      const passed = [[require('../services/invoice-payer-ownership'), 'invoicePayerOwnership'], [require('../services/visit-completion-packets'), 'invoicePayerOwnedNow']]
        .map(([of, name]) => jest.spyOn(of, name).mockResolvedValueOnce(null));
      expect(await call('GET', `/invoices/${stamped.id}/recipients`)).toEqual({ status: 409, body: { error: 'Cannot send an invoice billed to a third party. Ask the office.' } });
      passed.forEach((spy) => { expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore(); });
      const held = await bill(me.id, { status: 'draft', sent_at: null, scheduled_send_error: 'chemical_addon_review: 40% area' });
      const unconfirmed = await bill(me.id, { status: 'scheduled', sent_at: null, scheduled_send_error: STALE_SEND_PARK_ERROR });
      for (const invoice of [stamped, assignedLater, held, unconfirmed]) {
        await reminders(invoice);
        const attachment = await file(invoice);
        expect(await statuses(READS, invoice, attachment)).toEqual(READS.map(() => 200));
        // A receipt is refused for not being paid first.
        expect(await statuses(WRITES, invoice, attachment)).toEqual(WRITES.map((_, i) => (i === 2 ? 400 : 409)));
        if (invoice !== unconfirmed) expect(await statuses(MONEY, invoice)).toEqual([409, 409]);
        await db('customers').where({ id: invoice.customer_id }).update({ account_credits: 500 });
        // The office's own check answers 400 for a plan on a bill with its payer written on it, or one held for its price.
        expect(await statuses(CREDIT, invoice)).toEqual([409, [stamped, held].includes(invoice) ? 400 : 409, 409]);
        expect([await creditOf(invoice), await plansOf(invoice)]).toEqual([500, []]);
        await untouched(invoice, attachment);
      }
      for (const invoice of [stamped, assignedLater]) {
        expect((await call('GET', `/invoices/${invoice.id}?full=1`)).body).toMatchObject({ payer_billed: true });
        expect((await call('GET', `/invoices?customerId=${invoice.customer_id}`)).body.invoices).toMatchObject([{ payer_billed: true }]);
        // How they paid is not shown.
        await db('invoices').where({ id: invoice.id }).update({ payment_method: 'card', card_brand: 'visa', card_last_four: '4242' });
        const { body: { invoices: [listed] } } = await call('GET', `/invoices?customerId=${invoice.customer_id}`);
        for (const copy of [listed, (await call('GET', `/invoices/${invoice.id}?full=1`)).body]) expect(copy).toMatchObject({ payment_method: null, card_brand: null, card_last_four: null });
      }
      expect((await call('GET', `/invoices/${unconfirmed.id}?full=1`)).body).toMatchObject({ payer_billed: false, review_hold: true });
      // Refused before the customer's own open payment is touched.
      expect(release).not.toHaveBeenCalled();
      // Money taken at the visit is still taken when only the invoice's delivery is in doubt.
      const pays = (...args) => db.transaction((trx) => require('../services/tech-billing').fenceTechPayment(trx, ...args));
      await expect(pays(me, unconfirmed)).resolves.toBeUndefined();
      expect((await call(...MONEY[1](unconfirmed))).status).toBe(200);
      expect((await row('invoices', unconfirmed.id)).status).toBe('paid');
      // Visits billed together, one of them to a payer: seen on the screen, and refused even when the payer is named as they tap.
      const tapped = await bill(me.id);
      const own = await db('scheduled_services').where({ customer_id: tapped.customer_id }).first();
      const [{ id: other }] = await db('scheduled_services').insert({ customer_id: tapped.customer_id, technician_id: me.id, scheduled_date: own.scheduled_date, service_type: 'Lawn Care', status: 'confirmed' }).returning('id');
      const [{ id: visit }] = await db('service_visits').insert({ customer_id: tapped.customer_id, scheduled_date: own.scheduled_date, stop_base_key: randomUUID(), created_by: 'test' }).returning('id');
      const [{ id: packet }] = await db('visit_completion_packets').insert({ visit_id: visit, idempotency_key: randomUUID(), request_hash: 'x', payload: '{}' }).returning('id');
      for (const service of [own.id, other]) await db('visit_completion_packet_items').insert({ packet_id: packet, scheduled_service_id: service, derived_idempotency_key: randomUUID() });
      await db('invoices').where({ id: tapped.id }).update({ scheduled_service_id: own.id, visit_completion_packet_id: packet });
      const payOther = (conn) => conn('scheduled_services').where({ id: other }).update({ payer_id: payer.id });
      release.mockImplementationOnce(payOther);
      const pay = (extra) => call('POST', `/invoices/${tapped.id}/record-payment`, { method: 'cash', totalSeen: 120, ...extra });
      const theirs = { status: 409, body: { error: 'Cannot record a payment on an invoice billed to a third party. Ask the office.' } };
      expect((await call('GET', `/invoices/${tapped.id}?full=1`)).body.payer_billed).toBe(false);
      expect(await pay({ checkoutTender: true })).toMatchObject(theirs);
      expect(release).toHaveBeenCalledTimes(2);
      await payOther(db);
      for (const extra of [{}, { checkoutTender: true }]) expect(await pay(extra)).toMatchObject(theirs);
      expect(release).toHaveBeenCalledTimes(2);
      expect((await call('GET', `/invoices/${tapped.id}?full=1`)).body.payer_billed).toBe(true);
      expect(await row('invoices', tapped.id)).toMatchObject({ status: 'sent', paid_at: null });
      await db('scheduled_services').where({ id: other }).update({ payer_id: null });
      release.mockRestore();
      // A payer named while the files are being stored: none is kept.
      const late = await bill(me.id);
      mockStore.mockImplementationOnce(async () => { await db('customers').where({ id: late.customer_id }).update({ payer_id: payer.id }); return {}; });
      expect((await call('POST', `/invoices/${late.id}/attachments`, upload())).status).toBe(409);
      expect(await db('invoice_attachments').where({ invoice_id: late.id })).toEqual([]);
      const paid = await bill(me.id, { status: 'paid', paid_at: new Date() }, { payer_id: payer.id });
      expect((await call('POST', `/invoices/${paid.id}/send-receipt`, { via: 'email' })).status).toBe(409);
      expect(sent).toEqual([]);
    } finally {
      await db('invoices').where({ payer_id: payer.id }).update({ payer_id: null });
      await db('customers').where({ payer_id: payer.id }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
  });

  test('their copy has the bill\'s lines and dates, and no pay link, office note, cost or reason', async () => {
    const mine = await bill(me.id, { stripe_payment_intent_id: null });
    await reminders(mine, { status: 'paused', paused_reason: 'Husband lost his job' });
    const list = (await call('GET', `/invoices?customerId=${mine.customer_id}`)).body;
    const one = (await call('GET', `/invoices/${mine.id}?full=1`)).body;
    expect(list.invoices).toHaveLength(1);
    for (const copy of [list.invoices[0], one]) {
      expect(copy).toMatchObject({ id: mine.id, invoice_number: mine.invoice_number, first_name: 'Synthetic', line_items: [{ description: 'Quarterly Pest Control', quantity: 1, unit_price: 120, amount: 120 }] });
      expect(Number(copy.total)).toBe(120);
      expect(JSON.stringify(copy)).not.toMatch(new RegExp(`${mine.token}|slow payer|cost|stripe`));
    }
    expect(one.read_only).toBe(false);
    // A customer they only added: seen, with nothing to act on until there is a visit.
    const added = await bill(null, {}, { assigned_to: me.id });
    for (const copy of [(await call('GET', `/invoices/${added.id}?full=1`)).body, (await call('GET', `/invoices?customerId=${added.customer_id}`)).body.invoices[0]]) expect(copy).toMatchObject({ id: added.id, read_only: true });
    // Taking money needs the visit too, and is refused before the customer's own open payment is touched.
    const release = jest.spyOn(require('../services/pay-combined'), 'releaseCombinedSessionBeforeCollection');
    expect((await call(...MONEY[1](added))).status).toBe(404);
    expect(release).not.toHaveBeenCalled();
    release.mockRestore();
    const panel = (await call('GET', `/invoices/${mine.id}/followup`)).body;
    expect(panel.sequence.status).toBe('paused');
    expect(JSON.stringify(panel)).not.toMatch(/lost his job/);
    // The office's own copy keeps all of it.
    mockStaff = await person('admin');
    expect((await call('GET', `/invoices?customerId=${mine.customer_id}`)).body.invoices[0]).toMatchObject({ token: mine.token, notes: mine.notes });
  });

  test('one tap sends the bill by text and email, tells the admins, and says nothing of the pay link', async () => {
    const mine = await bill(me.id);
    const asked = jest.spyOn(require('../services/invoice'), 'sendViaSMSAndEmail');
    const answer = await call('POST', `/invoices/${mine.id}/send`, { resend: true, requestReview: true, checkoutSendInvoice: true });
    expect(asked.mock.calls[0][1].requestReview).toBeUndefined();
    asked.mockRestore();
    expect(answer).toMatchObject({ status: 200, body: { ok: true, sms: { ok: true }, email: { ok: true } } });
    expect(sent).toEqual(['text', 'email']);
    expect(JSON.stringify(answer.body)).not.toMatch(new RegExp(`${mine.token}|payUrl|/pay/|/l/`));
    expect(await bells(1)).toEqual([expect.stringMatching(/^Billing — check .*sent invoice/)]);
    // A second send is a second bell.
    await call('POST', `/invoices/${mine.id}/send`, { resend: true });
    expect(await bells(2)).toHaveLength(2);
    // Somebody else's send got there first: said so, and no bell for this tap.
    const leg = { ok: true, alreadyDelivered: true };
    jest.spyOn(require('../services/invoice'), 'sendViaSMSAndEmail').mockResolvedValueOnce({ ok: true, sms: leg, email: leg });
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ already_delivered: true });
    require('../services/invoice').sendViaSMSAndEmail.mockRestore();
    expect(await bells(3)).toHaveLength(2);
    // Sending never closes a visit that has no report.
    expect(await db('audit_log').where({ resource_type: 'invoices', resource_id: mine.id }).whereRaw("metadata->>'approvedTarget' = 'none'").first('id')).toBeTruthy();
  });

  test('a bill with nothing left to pay, or that account credit would pay, is not sent, settled or closed', async () => {
    const { gates } = require('../config/feature-gates');
    const gate = gates.autoApplyAccountCredit;
    gates.autoApplyAccountCredit = true;
    const visitOf = (invoice) => db('scheduled_services').where({ customer_id: invoice.customer_id }).first();
    const nothing = { status: 409, body: { ok: false, error: 'Nothing is left to pay on this invoice. Ask the office.' } };
    const left = async (invoice) => {
      expect(sent).toEqual([]);
      expect(await row('invoices', invoice.id)).toMatchObject({ status: 'sent', send_claim_token: null });
      expect((await visitOf(invoice)).status).toBe('confirmed');
    };
    try {
      const paidUp = await bill(me.id, { credit_applied: 120 });
      const credited = await bill(me.id, {}, { account_credits: 500, auto_apply_account_credit: true });
      for (const invoice of [paidUp, credited]) {
        await db('invoices').where({ id: invoice.id }).update({ scheduled_service_id: (await visitOf(invoice)).id });
        expect(await call('POST', `/invoices/${invoice.id}/send`, { resend: true })).toMatchObject(nothing);
        await left(invoice);
      }
      // The same when it happens as they tap.
      const Invoices = require('../services/invoice');
      const real = Invoices.sendViaSMSAndEmail;
      for (const late of [(i) => db('invoices').where({ id: i.id }).update({ credit_applied: 120 }), (i) => db('customers').where({ id: i.customer_id }).update({ account_credits: 500, auto_apply_account_credit: true })]) {
        const mine = await bill(me.id);
        await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: (await visitOf(mine)).id });
        const spy = jest.spyOn(Invoices, 'sendViaSMSAndEmail').mockImplementationOnce(async function tapped(...args) { await late(mine); return real.apply(this, args); });
        expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject(nothing.body);
        spy.mockRestore();
        await left(mine);
      }
      // And after the invoice is claimed: the credit is left alone.
      const last = await bill(me.id);
      const Credit = require('../services/customer-credit');
      const apply = Credit.autoApplyAccountCreditIfEnabled;
      const spy = jest.spyOn(Credit, 'autoApplyAccountCreditIfEnabled').mockImplementationOnce(async (...args) => {
        await db('customers').where({ id: last.customer_id }).update({ account_credits: 500, auto_apply_account_credit: true });
        return apply(...args);
      });
      expect((await call('POST', `/invoices/${last.id}/send`, { resend: true })).body).toMatchObject({ ok: false });
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      await left(last);
      expect(Number((await row('customers', last.customer_id)).account_credits)).toBe(500);
      // A message asks for the whole bill, which a payment plan is paying.
      const planned = await bill(me.id, {}, { account_credits: 500, auto_apply_account_credit: true });
      await db('payment_plans').insert({ invoice_id: planned.id, customer_id: planned.customer_id, status: 'active', next_payment_date: etDateString(), plan_start_date: etDateString(), payment_amount: 20, payment_frequency: 'monthly', total_balance: 120 });
      expect((await call('POST', `/invoices/${planned.id}/send`, { resend: true })).body.error).toMatch(/on a payment plan/);
      await left(planned);
      // Part of it drawn, then the visit is called off before either message leaves: the credit goes back.
      const off = await bill(me.id, { status: 'draft', sent_at: null }, { account_credits: 50, auto_apply_account_credit: true });
      await db('scheduled_services').insert({ customer_id: off.customer_id, technician_id: me.id, scheduled_date: etDateString(), service_type: 'Lawn Care', status: 'confirmed' });
      const visit = await visitOf(off);
      await db('invoices').where({ id: off.id }).update({ scheduled_service_id: visit.id });
      const drawn = [];
      mockText.mockImplementationOnce(async (input) => {
        drawn.push(Number((await row('invoices', off.id)).credit_applied));
        await db('scheduled_services').where({ id: visit.id }).update({ status: 'cancelled' });
        const handed = await input.withProviderHandoff(async () => { sent.push('text'); return { sent: true }; });
        return { sent: false, blocked: true, ...handed };
      });
      await call('POST', `/invoices/${off.id}/send`, {});
      expect([drawn, sent]).toEqual([[50], []]);
      expect((await row('invoices', off.id)).status).toBe('void');
      expect((await bells(2)).filter((title) => /voided invoice/.test(title))).toHaveLength(1);
      expect(Number((await row('customers', off.customer_id)).account_credits)).toBe(50);
    } finally { gates.autoApplyAccountCredit = gate; }
  });

  test('a customer given to a colleague while it goes out: nothing at the claim, and no email after the text', async () => {
    const claimed = await bill(me.id);
    const Invoices = require('../services/invoice');
    const real = Invoices.sendViaSMSAndEmail;
    const spy = jest.spyOn(Invoices, 'sendViaSMSAndEmail').mockImplementationOnce(async function late(...args) { await giveAway(claimed); return real.apply(this, args); });
    expect((await call('POST', `/invoices/${claimed.id}/send`, { resend: true })).body).toMatchObject({ ok: false, error: 'This customer is no longer on your route.' });
    spy.mockRestore();
    expect(sent).toEqual([]);
    expect(await row('invoices', claimed.id)).toMatchObject({ status: 'sent', send_claim_token: null });

    const between = await bill(me.id);
    mockText.mockImplementationOnce(async (input) => {
      await input.withProviderHandoff(async () => { sent.push('text'); });
      await giveAway(between);
      return { sent: true, deliveryOutcome: 'accepted', channel: 'sms', channelResults: { sms: { sent: true, deliveryOutcome: 'accepted' } } };
    });
    expect((await call('POST', `/invoices/${between.id}/send`, { resend: true })).body).toMatchObject({ sms: { ok: true }, email: { ok: false } });
    expect(sent).toEqual(['text']);

    const beforeText = await bill(me.id);
    mockText.mockImplementationOnce(async (input) => { await giveAway(beforeText); return input.withProviderHandoff(async () => { sent.push('late text'); return { sent: true }; }); });
    expect((await call('POST', `/invoices/${beforeText.id}/send`, { resend: true })).body).toMatchObject({ ok: false });
    expect(sent).toEqual(['text']);
  });

  test('a phone or email corrected while it goes out: nothing goes to the old one', async () => {
    const corrected = { phone: (invoice) => db('customers').where({ id: invoice.customer_id }).update({ phone: testPhone() }), email: newAddress,
      billing: (invoice) => db('notification_prefs').insert({ customer_id: invoice.customer_id, billing_email: 'books@example.invalid' }) };
    for (const change of Object.values(corrected)) {
      const mine = await bill(me.id);
      mockText.mockImplementationOnce(async (input) => { await change(mine); return input.withProviderHandoff(async () => { sent.push('late text'); return { sent: true }; }); });
      expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ ok: false });
      expect(sent).toEqual([]);
    }
  });

  test('the email goes only to the billing address on file, even when the sender reads another one on the way', async () => {
    const mine = await bill(me.id);
    const billingEmail = (email) => db('notification_prefs').where({ customer_id: mine.customer_id }).update({ billing_email: email });
    await db('notification_prefs').insert({ customer_id: mine.customer_id, billing_email: 'books@example.invalid' });
    mockText.mockImplementationOnce(async (input) => {
      const ok = { sent: true, deliveryOutcome: 'accepted', channel: 'sms', channelResults: { sms: { sent: true, deliveryOutcome: 'accepted' } } };
      await input.withProviderHandoff(async () => { sent.push('text'); });
      await billingEmail(null);
      return ok;
    });
    mockEmail.mockImplementationOnce(async (input) => { await billingEmail('books@example.invalid'); return input.withProviderHandoff(async () => { sent.push('misdirected email'); return { sent: true }; }); });
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ sms: { ok: true }, email: { ok: false } });
    expect(sent).toEqual(['text']);
    // A receipt: the address, the phone and the amount it is handed over with.
    const paid = await bill(me.id, { status: 'paid', paid_at: new Date(), payment_method: 'cash' });
    const { expect: proof } = require('../services/tech-invoices').techReceiptProof({ technicianId: me.id, techRole: 'technician', technician: me, params: { id: paid.id } });
    expect(await proof.rederive({ ownClaimToken: null })).toEqual({ theirs: true });
    const { email, phone } = await row('customers', paid.customer_id);
    const line = await db.client.acquireConnection();
    try {
      const handed = (facts) => proof.matches({ amount: 120, ...facts }, (sql, bindings) => line.query(sql, bindings));
      expect(await Promise.all([await handed({ channel: 'email', to: email }), await handed({ channel: 'sms', to: phone }), await handed({ channel: 'app', to: null })])).toEqual([true, true, true]);
      for (const wrong of [{ channel: 'email', to: 'other@example.invalid' }, { channel: 'sms', to: testPhone() }, { channel: 'email', to: email, amount: 100 }, { channel: 'fax', to: phone }]) expect(await handed(wrong)).toBe(false);
    } finally { await db.client.releaseConnection(line); }
  });

  test('the address they save goes on the customer it was sent to, and nobody else\'s', async () => {
    const saved = async (invoice) => (await db('notification_prefs').where({ customer_id: invoice.customer_id }).first('billing_email'))?.billing_email || null;
    const save = (invoice, email) => call('POST', `/invoices/${invoice.id}/send`, { resend: true, invoiceRecipientEmail: email, saveBillingRecipient: true });
    const mine = await bill(me.id);
    expect((await save(mine, 'books@example.invalid')).body).toMatchObject({ email: { ok: true } });
    expect(await saved(mine)).toBe('books@example.invalid');
    // The admins are told the address was typed.
    await bells(1);
    expect((await db('notifications').whereRaw("metadata->>'technicianId' = ?", [me.id]).first()).body).toMatch(/address they typed in/);
    // The office is part way through saving another address: that one stands.
    const slow = await bill(me.id);
    await db('notification_prefs').insert({ customer_id: slow.customer_id });
    let office;
    mockEmail.mockImplementationOnce(async (input) => {
      await input.withProviderHandoff(async () => { sent.push('email'); });
      const trx = await db.transaction();
      await trx('notification_prefs').where({ customer_id: slow.customer_id }).update({ billing_email: 'office@example.invalid' });
      office = new Promise((done) => { setTimeout(() => trx.commit().then(done), 1500); });
      return { sent: true, message: { id: null }, sentAt: new Date() };
    });
    expect((await save(slow, 'books@example.invalid')).body).toMatchObject({ email: { ok: true } });
    await office;
    expect(await saved(slow)).toBe('office@example.invalid');
    // The office saves another address while it goes out: theirs stands.
    const corrected = await bill(me.id);
    mockEmail.mockImplementationOnce(async (input) => {
      await input.withProviderHandoff(async () => { sent.push('email'); });
      await db('notification_prefs').insert({ customer_id: corrected.customer_id, billing_email: 'office@example.invalid' }).onConflict('customer_id').merge();
      return { sent: true, message: { id: null }, sentAt: new Date() };
    });
    expect((await save(corrected, 'books@example.invalid')).body).toMatchObject({ email: { ok: true } });
    expect(await saved(corrected)).toBe('office@example.invalid');
    // The invoice moves to another of their customers right after it goes out.
    const moved = await bill(me.id);
    const Invoices = require('../services/invoice');
    const real = Invoices.sendViaSMSAndEmail;
    const spy = jest.spyOn(Invoices, 'sendViaSMSAndEmail').mockImplementationOnce(async function after(...args) { const out = await real.apply(this, args); await db('invoices').where({ id: moved.id }).update({ customer_id: mine.customer_id }); return out; });
    expect((await save(moved, 'late@example.invalid')).body).toMatchObject({ email: { ok: true } });
    spy.mockRestore();
    expect([await saved(mine), await saved(moved)]).toEqual(['books@example.invalid', null]);
  });

  test('a text that cannot go out now is not queued to go later', async () => {
    const mine = await bill(me.id);
    mockText.mockImplementation(async () => ({ sent: false, blocked: true, code: 'QUIET_HOURS_HOLD', deferred: true, deliveryOutcome: 'not_sent', nextAllowedAt: new Date(Date.now() + 3600000).toISOString() }));
    const queued = () => db('sms_log').where({ customer_id: mine.customer_id, status: 'scheduled' });
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ ok: true, sms: { ok: false }, email: { ok: true } });
    expect(await queued()).toEqual([]);
    mockStaff = await person('admin');
    await call('POST', `/invoices/${mine.id}/send`, { resend: true });
    expect(await queued()).toHaveLength(1);
  });

  test('a customer who disputes the bill is not sent it by a technician; the office still may', async () => {
    const mine = await bill(me.id);
    await db('collections_flags').insert({ customer_id: mine.customer_id, flag: 'collection_hold', reason: 'dispute on call: synthetic billing question', created_by: 'test' });
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
    mockStaff = await person('admin');
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ ok: true });
  });

  test('a hold the office places as they tap is not released by the send', async () => {
    const mine = await bill(me.id);
    const Invoices = require('../services/invoice');
    const real = Invoices.sendViaSMSAndEmail;
    const spy = jest.spyOn(Invoices, 'sendViaSMSAndEmail').mockImplementationOnce(async function late(...args) {
      await db('invoices').where({ id: mine.id }).update({ scheduled_send_error: 'chemical_addon_review: 40% area' });
      return real.apply(this, args);
    });
    expect((await call('POST', `/invoices/${mine.id}/send`, { resend: true })).body).toMatchObject({ ok: false, error: 'Cannot send an invoice held for the office to review.' });
    spy.mockRestore();
    expect(sent).toEqual([]);
    expect((await row('invoices', mine.id)).scheduled_send_error).toMatch(/^chemical_addon_review/);
  });

  test('a receipt goes out for a paid bill, and not once the customer is a colleague\'s', async () => {
    const paid = { status: 'paid', paid_at: new Date(), payment_method: 'cash' };
    const mine = await bill(me.id, paid);
    const answer = await call('POST', `/invoices/${mine.id}/send-receipt`, { via: 'email' });
    expect(answer).toMatchObject({ status: 200, body: { ok: true, email: { ok: true } } });
    expect(JSON.stringify(answer.body)).not.toMatch(new RegExp(`${mine.token}|slow payer`));
    expect(sent).toEqual(['email']);
    expect(await bells(1)).toEqual([expect.stringMatching(/sent receipt/)]);
    const late = await bill(me.id, paid);
    const queue = require('../services/receipt-delivery-queue');
    const real = queue.claimReceiptJobForOperatorSend;
    const spy = jest.spyOn(queue, 'claimReceiptJobForOperatorSend').mockImplementationOnce(async (...args) => { const claim = await real(...args); await giveAway(late); return claim; });
    expect((await call('POST', `/invoices/${late.id}/send-receipt`, { via: 'email' })).status).toBe(409);
    spy.mockRestore();
    expect(sent).toEqual(['email']);
    expect((await row('invoices', late.id)).receipt_sent_at).toBeNull();
    const unchanged = await bill(me.id, paid);
    expect((await call('POST', `/invoices/${unchanged.id}/send-receipt`, { via: 'both' })).body).toMatchObject({ email: { ok: true }, sms: { ok: true } });
    expect(sent.splice(1)).toEqual(['email', 'text']);
    // By both ways: one that changes after the first message stops the second.
    const both = await bill(me.id, paid);
    mockEmail.mockImplementationOnce(async (input) => {
      await input.withProviderHandoff(async (_dispatch, lastCheck) => { await lastCheck(); sent.push('email'); });
      await newAddress(both);
      return { sent: true, message: { id: null }, sentAt: new Date() };
    });
    expect((await call('POST', `/invoices/${both.id}/send-receipt`, { via: 'both' })).body).toMatchObject({ email: { ok: true }, sms: { ok: false } });
    expect(sent.splice(1)).toEqual(['email']);
    // Nor when they are given away, or somebody else is named to pay, while it is drawn. That is read off the pool.
    const [payer] = await db('payers').insert({ display_name: 'Synthetic Property Management' }).returning('id');
    const named = (table) => (invoice) => db(table).where(table === 'customers' ? { id: invoice.customer_id } : { customer_id: invoice.customer_id }).update({ payer_id: payer.id });
    try {
      const turnedOn = () => db('payers').where({ id: payer.id }).update({ active: true });
      for (const change of [giveAway, named('customers'), named('scheduled_services'), turnedOn, relinked, recordMoved, newAddress, refundedNow, archived]) {
        await db('payers').where({ id: payer.id }).update({ active: change !== turnedOn });
        const drawing = await bill(me.id, paid, change === turnedOn ? { payer_id: payer.id } : {});
        if (change === recordMoved) {
          const [record] = await db('service_records').insert({ customer_id: drawing.customer_id, service_date: etDateString(), service_type: 'Synthetic service' }).returning('id');
          drawing.service_record_id = record.id;
          await db('invoices').where({ id: drawing.id }).update({ service_record_id: record.id });
        }
        mockEmail.mockImplementationOnce(async (input) => {
          await change(drawing);
          // The library runs the sender's check just before the request, and answers a refusal as not sent.
          try { await input.withProviderHandoff(async (_dispatch, lastCheck) => { await lastCheck(); sent.push('late receipt'); }); } catch (err) { return { sent: false, blocked: err.providerBoundaryBlocked, reason: err.message }; }
          return { sent: true, message: { id: null }, sentAt: new Date() };
        });
        expect((await call('POST', `/invoices/${drawing.id}/send-receipt`, { via: 'email' })).body).toMatchObject({ email: { ok: false } });
        expect(sent).toEqual(['email']);
      }
    } finally {
      for (const table of ['customers', 'scheduled_services']) await db(table).where({ payer_id: payer.id }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
  });

  test('a new invoice: one customer on their route, the form\'s own fields, and nothing is kept of one that is refused', async () => {
    const { customer_id: customerId } = await bill(me.id);
    const made = await call('POST', '/invoices', newBill(customerId, { taxRate: 0.5, title: 'Mine now', lineItems: [{ ...LINE, cost: 3 }] }));
    expect(made).toEqual({ status: 201, body: { id: expect.any(String), customer_id: customerId, invoice_number: expect.any(String), status: 'draft', total: expect.anything(), due_date: expect.any(String), scheduled_send_at: null } });
    const saved = await row('invoices', made.body.id);
    expect(saved).toMatchObject({ total: '90.00', tax_amount: '0.00', notes: 'Treated the yard' });
    expect(saved.title).not.toBe('Mine now');
    expect(saved.line_items[0]).not.toHaveProperty('cost');
    expect(await bells(1)).toEqual([expect.stringMatching(/created invoice/)]);
    expect(await told(/billed \$90\.00 on invoice/)).toBe(true);
    expect(sent).toEqual([]);

    const theirs = await bill((await person('technician')).id);
    const elsewhere = (await db('service_records').insert({ customer_id: theirs.customer_id, service_date: etDateString(), service_type: 'Synthetic service' }).returning('id'))[0].id;
    expect((await call('POST', '/invoices', newBill(customerId, { serviceRecordId: elsewhere }))).status).toBe(404);
    for (const customerIds of [theirs.customer_id, [customerId], undefined]) expect((await call('POST', '/invoices', newBill(customerIds))).status).toBe(404);
    expect((await call('POST', '/invoices', newBill(customerId, { notes: `accepted estimate #${randomUUID()}` }))).status).toBe(409);
    expect((await call('POST', '/invoices', newBill(customerId, { notes: 'x Auto-generated from accepted estimate #x' }))).status).toBe(409);
    for (const lineItems of [[{ ...LINE, unit_price: 0.001, amount: 0 }], [LINE, { ...LINE, client_id: 'li_3', unit_price: -45, amount: -90 }]]) expect((await call('POST', '/invoices', newBill(customerId, { lineItems }))).status).toBe(409);
    const homes = await db('customer_properties').insert([
      { customer_id: customerId, label: 'Main', is_primary: true, active: true, address_line1: '1 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' },
      { customer_id: customerId, label: 'Other', is_primary: false, active: true, address_line1: '2 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' },
    ]).returning(['id', 'label']);
    expect((await call('GET', `/customers/${customerId}/properties`)).body.properties.map(({ label }) => label)).toEqual(['Main']);
    expect((await call('POST', '/invoices', newBill(customerId, { lineItems: [{ ...LINE, property_id: homes[1].id }] }))).status).toBe(409);
    expect(await billsOf(customerId)).toHaveLength(2);

    // A payer named, or the customer given away, while it is being saved.
    const [payer] = await db('payers').insert({ display_name: 'Synthetic Property Management' }).returning('id');
    const invoices = require('../services/invoice');
    const create = invoices.create;
    try {
      for (const [change, status] of [[() => db('customers').where({ id: customerId }).update({ payer_id: payer.id }), 409], [() => giveAway({ customer_id: customerId }), 409]]) {
        const spy = jest.spyOn(invoices, 'create').mockImplementationOnce(async (args) => { await change(); return create.call(invoices, args); });
        expect((await call('POST', '/invoices', newBill(customerId))).status).toBe(status);
        spy.mockRestore();
        await db('customers').where({ id: customerId }).update({ payer_id: null });
      }
    } finally {
      await db('customers').where({ id: customerId }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
    expect(await billsOf(customerId)).toHaveLength(2);
    expect(await bells(2)).toHaveLength(1);
  });

  test('a change: only the form\'s fields, and not a bill that holds more than the form shows', async () => {
    const mine = await draft();
    const answer = await change(mine, { notes: 'Gate was open', due_date: '2030-01-05', line_items: [{ ...LINE, quantity: 1, amount: 45 }], tax_rate: 0.5, title: 'Mine now', releaseChemicalReviewHold: true });
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(['customer_id', 'due_date', 'id', 'invoice_number', 'scheduled_send_at', 'status', 'total']);
    expect(await row('invoices', mine.id)).toMatchObject({ total: '45.00', notes: 'Gate was open', title: null, tax_amount: '0.00' });
    expect(await bells(1)).toEqual([expect.stringMatching(/changed invoice/)]);
    expect(await told(/made changes \(\$45\.00\) on invoice/)).toBe(true);

    // The note that ties a bill to its estimate is not shown, so saving the form does not wipe it.
    const minted = await draft({ notes: 'Auto-generated from accepted estimate #x' });
    expect((await call('GET', `/invoices/${minted.id}?full=1`)).body).toMatchObject({ notes: null, notes_locked: true, can_edit: true });
    expect((await change(minted, { notes: null, due_date: '2030-01-05' })).status).toBe(200);
    expect((await change(minted, { notes: 'Typed' })).status).toBe(409);
    expect((await row('invoices', minted.id)).notes).toBe('Auto-generated from accepted estimate #x');
    expect(await bells(2)).toHaveLength(2);

    const refused = [
      await draft({ line_items: JSON.stringify([{ ...LINE, cost: 31 }]) }), await draft({ stripe_payment_intent_id: 'pi_synthetic' }),
      await draft({ status: 'paid', paid_at: new Date() }), await draft({ scheduled_send_error: 'chemical_addon_review: price' }),
    ];
    for (const invoice of refused) {
      expect((await change(invoice, { notes: 'Changed' })).status).toBe(409);
      expect((await row('invoices', invoice.id)).notes).toBeNull();
    }
    for (const invoice of refused.slice(0, 3)) expect((await call('GET', `/invoices/${invoice.id}?full=1`)).body.can_edit).toBe(false);
    // Given away as it is saved.
    const late = await draft();
    const invoices = require('../services/invoice');
    const update = invoices.update;
    const spy = jest.spyOn(invoices, 'update').mockImplementationOnce(async (...args) => { await giveAway(late); return update.apply(invoices, args); });
    expect((await change(late, { notes: 'Changed' })).status).toBe(409);
    spy.mockRestore();
    expect((await row('invoices', late.id)).notes).toBeNull();
    expect(await bells(3)).toHaveLength(2);
  });

  test('a change cannot empty a bill, touch its tie to an estimate, or charge a home off the route', async () => {
    const kept = async (invoice) => { const { total, notes, line_items: lines } = await row('invoices', invoice.id); return { total, notes, lines }; };
    const mine = await draft();
    const tied = await draft({ notes: `Setup fee from accepted estimate #${randomUUID()}` });
    const before = [await kept(mine), await kept(tied)];
    for (const lines of [null, [], '[]', {}, [{}], [null], [{ ...LINE, unit_price: 0, amount: 0 }], [{ ...LINE, _kind: 'discount' }], [{ ...LINE, quantity: 0 }], [LINE, { ...LINE, client_id: 'li_3', quantity: -1, amount: -45 }], [{ ...LINE, unit_price: 0.001, amount: 0 }], [LINE, { ...LINE, client_id: 'li_3', unit_price: -45, amount: -90 }], [{ ...LINE, client_id: `scheduled_${randomUUID()}_primary` }]]) expect((await change(mine, { line_items: lines })).status).toBe(409);
    expect((await change(mine, { notes: `accepted estimate #${randomUUID()}` })).status).toBe(409);
    for (const notes of ['Changed', null]) expect((await change(tied, { notes })).status).toBe(409);
    expect([await kept(mine), await kept(tied)]).toEqual(before);
    expect((await change(mine, { notes: 'x Auto-generated from accepted estimate #x' })).status).toBe(409);
    expect((await change(tied, { notes: tied.notes, due_date: '2030-01-05' })).status).toBe(200);

    // A bill that charges for a home they do not visit is the office's, and no line can be put on that home.
    const [, other] = await db('customer_properties').insert([
      { customer_id: mine.customer_id, label: 'Main', is_primary: true, active: true, address_line1: '1 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' },
      { customer_id: mine.customer_id, label: 'Other', is_primary: false, active: true, address_line1: '2 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' },
    ]).returning('id');
    const away = { ...LINE, property_id: other.id };
    expect((await change(mine, { line_items: [LINE, away] })).status).toBe(409);
    await db('invoices').where({ id: mine.id }).update({ line_items: JSON.stringify([LINE, away]) });
    for (const body of [{ line_items: [LINE] }, { notes: 'Changed' }]) expect((await change(mine, body)).body.error).toMatch(/charges for a home off your route/);
    // Nor an annual prepay that does not say so itself.
    const prepay = await draft();
    await db('annual_prepay_terms').insert({ customer_id: prepay.customer_id, prepay_invoice_id: prepay.id, plan_label: 'Synthetic', term_start: etDateString(), term_end: '2099-01-01', prepay_amount: 90, status: 'payment_pending' });
    expect((await call('GET', `/invoices/${prepay.id}?full=1`)).body.can_edit).toBe(false);
    expect((await change(prepay, { notes: 'Changed' })).status).toBe(409);
    // A form left open while the office changed the bill, and one that does not say what it was opened on.
    const open = await draft();
    const { updated_at: opened } = (await call('GET', `/invoices/${open.id}?full=1`)).body;
    expect((await call('GET', `/invoices?customerId=${open.customer_id}`)).body.invoices[0].updated_at).toBe(opened);
    await db('invoices').where({ id: open.id }).update({ line_items: JSON.stringify([LINE, { ...LINE, client_id: 'li_2', description: 'Ant treatment' }]), total: 180, updated_at: new Date() });
    for (const version of [opened, undefined]) expect((await change(open, { line_items: [LINE], edit_version: version })).status).toBe(409);
    expect((await row('invoices', open.id)).total).toBe('180.00');
    // Changed by the office as it is saved.
    const late = await draft();
    const invoices = require('../services/invoice');
    const update = invoices.update;
    const spy = jest.spyOn(invoices, 'update').mockImplementationOnce(async (...args) => { await db('invoices').where({ id: late.id }).update({ notes: 'From the office', updated_at: new Date() }); return update.apply(invoices, args); });
    expect((await change(late, { notes: 'Changed' })).status).toBe(409);
    spy.mockRestore();
    expect((await row('invoices', late.id)).notes).toBe('From the office');
  });

  test('a visit\'s own line keeps its id, and its card on file is no longer theirs to charge once they change the bill', async () => {
    const { invoiceChargesBookedVisitOnly: bookedOnly } = require('../services/technician-visit-scope');
    const visit = { id: randomUUID() };
    const booked = { ...LINE, client_id: `scheduled_${visit.id}_primary` };
    const invoice = await draft({ line_items: JSON.stringify([booked]) });
    const charges = async () => bookedOnly({ ...await row('invoices', invoice.id), scheduled_service_id: visit.id });
    expect(await charges()).toBe(true);
    expect((await change(invoice, { notes: 'Treated the yard' })).status).toBe(200);
    expect(await charges()).toBe(true);
    for (const price of [500, 45]) {
      expect((await change(invoice, { line_items: [{ ...booked, unit_price: price, amount: price * 2, off_booking: false }] })).status).toBe(200);
      expect((await row('invoices', invoice.id)).line_items[0].client_id).toBe(booked.client_id);
      expect(await charges()).toBe(false);
    }
    expect((await call('GET', `/invoices/${invoice.id}?full=1`)).body).toMatchObject({ can_edit: true, line_items: [expect.not.objectContaining({ off_booking: true })] });
  });

  test('a discount typed by hand is saved as the form showed it', async () => {
    const [kind] = await db('discounts').insert({ discount_key: `synthetic_${randomUUID().slice(0, 8)}`, name: 'Synthetic custom', discount_type: 'variable_amount', amount: 0, is_active: true }).returning('*');
    try {
      const { customer_id: customerId } = await bill(me.id);
      const off = { client_id: 'li_9', _kind: 'discount', discount_id: kind.id, discount_key: kind.discount_key, discount_for: LINE.client_id, description: 'Synthetic custom', quantity: 1, unit_price: -20, amount: -20, is_waveguard_tier_discount: false, custom_discount_amount: 20 };
      const made = await call('POST', '/invoices', newBill(customerId, { lineItems: [LINE, off] }));
      expect(made).toMatchObject({ status: 201 });
      expect(Number(made.body.total)).toBe(70);
      const saved = await row('invoices', made.body.id);
      expect((await call('GET', `/invoices/${saved.id}?full=1`)).body.can_edit).toBe(true);
      const edited = await change(saved, { line_items: [{ ...LINE, quantity: 3, amount: 135 }, ...saved.line_items.slice(1)] });
      expect([edited.status, Number(edited.body.total)]).toEqual([200, 115]);
    } finally { await db('discounts').where({ id: kind.id }).del().catch(() => {}); }
  });

  test('a business\'s bill carries its tax to the form, and one on a payment plan is not offered for editing', async () => {
    const mine = await draft({ tax_rate: 0.07, tax_amount: 6.3, total: 96.3 }, { property_type: 'commercial' });
    const copies = async () => [(await call('GET', `/invoices/${mine.id}?full=1`)).body, (await call('GET', `/invoices?customerId=${mine.customer_id}`)).body.invoices[0]];
    for (const copy of await copies()) expect(copy).toMatchObject({ property_type: 'commercial', tax_rate: '0.0700', can_edit: true });
    await db('payment_plans').insert({ customer_id: mine.customer_id, invoice_id: mine.id, total_balance: 96.3, payment_amount: 30, payment_frequency: 'monthly', plan_start_date: etDateString(), next_payment_date: etDateString(), status: 'active' });
    for (const copy of await copies()) expect(copy.can_edit).toBe(false);
  });

  test('a send set for later: their invoice, with something left to pay, and no review request', async () => {
    const mine = await draft();
    const schedule = (invoice, body = {}) => call('POST', `/invoices/${invoice.id}/schedule-send`, { scheduledFor: tomorrow(), ...body });
    const answer = await schedule(mine, { requestReview: true, reviewDelayMinutes: 5 });
    expect(answer).toMatchObject({ status: 200, body: { ok: true, invoice: { id: mine.id, status: 'scheduled' } } });
    expect(JSON.stringify(answer.body)).not.toMatch(new RegExp(mine.token));
    expect(await row('invoices', mine.id)).toMatchObject({ status: 'scheduled', scheduled_request_review: false });
    expect(await bells(1)).toEqual([expect.stringMatching(/scheduled invoice/)]);
    expect(await told(/set \$\d+\.00 to send/)).toBe(true);
    const late = await draft();
    const lock = require('../services/invoice').lockInvoiceOwnershipRows;
    const spy = jest.spyOn(require('../services/invoice'), 'lockInvoiceOwnershipRows').mockImplementationOnce(async (...args) => { await giveAway(late); return lock(...args); });
    expect((await schedule(late)).status).toBe(409);
    spy.mockRestore();
    for (const invoice of [late, await draft({ credit_applied: 90 }), await draft({ status: 'scheduled', scheduled_send_error: STALE_SEND_PARK_ERROR }), await draft({ scheduled_send_error: 'payer_billed:x' })]) {
      if (invoice !== late) expect((await schedule(invoice)).status).toBe(409);
      expect(await row('invoices', invoice.id)).toMatchObject({ status: invoice.status, scheduled_send_at: null });
    }
    expect(await bells(2)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test('the customer\'s own credit pays their bill, all of it, once, and not when they are moved meanwhile', async () => {
    const mine = await bill(me.id, {}, { account_credits: 200 });
    await reminders(mine);
    // What the pop-up shows: the balance their Billing tab already reads.
    expect((await call('GET', `/customers/${mine.customer_id}/credits`)).body.balance).toBe(200);
    expect((await call('GET', `/customers/${mine.customer_id}/credits?only=balance`)).body).toMatchObject({ balance: 200, ledger: [] });
    const pay = (invoice, body = {}) => call('POST', `/invoices/${invoice.id}/apply-credit`, { customerId: invoice.customer_id, amountDue: 120, ...body });
    // Moved just before the credit is taken.
    const Invoices = require('../services/invoice');
    const lock = Invoices.lockInvoiceOwnershipRows;
    const moved = jest.spyOn(Invoices, 'lockInvoiceOwnershipRows').mockImplementationOnce(async (...args) => { await giveAway(mine); return lock(...args); });
    expect(await pay(mine)).toMatchObject({ status: 409 });
    expect(moved).toHaveBeenCalledTimes(1);
    moved.mockRestore();
    expect([await creditOf(mine), (await row('invoices', mine.id)).status]).toEqual([200, 'sent']);
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: me.id });
    // The bill is not what their box showed.
    for (const amountDue of [100, undefined]) expect((await pay(mine, { amountDue })).status).toBe(409);
    // The customer's open card payment is never ended by a technician's tap, and no answer names a Stripe id.
    const openCard = { status: 409, body: { error: 'The customer has a card payment open on this invoice. Ask the office.' } };
    const retire = jest.spyOn(require('../services/invoice-manual-payment'), 'retireOpenPaymentIntentBeforeSettlement');
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    expect(await pay(mine)).toEqual(openCard);
    expect(retire).not.toHaveBeenCalled();
    retire.mockRestore();
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: null });
    const [orphan] = await db('stripe_orphan_charges').insert({ invoice_id: mine.id, customer_id: mine.customer_id, stripe_payment_intent_id: `pi_${randomUUID()}`, amount: 120, original_db_error: 'x' }).returning('id');
    expect(await pay(mine)).toEqual(openCard);
    await db('stripe_orphan_charges').where({ id: orphan.id }).del();
    // Waiving a setup fee is the office's.
    expect(await pay(mine, { note: 'Asked for it', waiveSetupFee: true })).toEqual({ status: 200, body: { ok: true, applied: 120, fully_covered: true, balance: 80 } });
    expect([await creditOf(mine), await row('invoices', mine.id)]).toMatchObject([80, { status: 'prepaid', setup_fee_waived: false }]);
    expect((await pay(mine)).status).toBe(400);
    expect(await creditOf(mine)).toBe(80);
    // A bill or a reminder on its way out still asks for the money.
    const leaving = await bill(me.id, { status: 'sending' }, { account_credits: 200 });
    expect((await pay(leaving)).status).toBe(409);
    await db('invoices').where({ id: leaving.id }).update({ status: 'sent' });
    await reminders(leaving, { touch_claimed_at: new Date() });
    expect((await pay(leaving)).body.error).toMatch(/reminder for this invoice is going out/);
    expect(await creditOf(leaving)).toBe(200);
    // Cash recorded on its visit that the bill does not show yet.
    const cash = await bill(me.id, {}, { account_credits: 200 });
    const cashVisit = await visitOf(cash);
    await db('invoices').where({ id: cash.id }).update({ scheduled_service_id: cashVisit });
    await db('scheduled_services').where({ id: cashVisit }).update({ prepaid_method: 'cash', prepaid_amount: 40 });
    expect(await pay(cash)).toEqual({ status: 409, body: { error: expect.stringMatching(/payment recorded that this invoice does not show/) } });
    expect(await creditOf(cash)).toBe(200);
    // A deposit from their estimate, not taken off this bill yet.
    const deposited = await bill(me.id, {}, { account_credits: 200 });
    const [quote] = await db('estimates').insert({ customer_id: deposited.customer_id, status: 'accepted', token: randomUUID() }).returning('id');
    await db('estimate_deposits').insert({ estimate_id: quote.id, customer_id: deposited.customer_id, stripe_payment_intent_id: `pi_${randomUUID()}`, amount: 49, status: 'received', received_at: db.fn.now() });
    await db('invoices').where({ id: deposited.id }).update({ notes: `Auto-generated from accepted estimate #${quote.id}` });
    expect(await pay(deposited)).toEqual({ status: 409, body: { error: expect.stringMatching(/paid a deposit/) } });
    expect(await creditOf(deposited)).toBe(200);
    // A card dispute that may still put an earlier payment back.
    const disputed = await bill(me.id, {}, { account_credits: 200 });
    await db('payments').insert({ customer_id: disputed.customer_id, amount: 120, status: 'disputed', payment_date: days(0), metadata: { invoice_id: disputed.id } });
    expect(await pay(disputed)).toEqual({ status: 409, body: { error: expect.stringMatching(/dispute that is not settled/) } });
    expect(await creditOf(disputed)).toBe(200);
    // The year's bill, while the one for a single visit that it replaces is being paid.
    const visitBill = await bill(me.id, {}, { account_credits: 200 });
    const yearBill = await bill(me.id);
    await db('invoices').where({ id: yearBill.id }).update({ customer_id: visitBill.customer_id, notes: prepayInvoiceNote(visitBill.invoice_number) });
    await db('invoices').where({ id: visitBill.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    expect(await pay({ ...yearBill, customer_id: visitBill.customer_id })).toEqual({ status: 409, body: { error: expect.stringMatching(/open on the other bill/) } });
    await db('invoices').where({ id: visitBill.id }).update({ stripe_payment_intent_id: null });
    const [otherPlan] = await db('payment_plans').insert({ invoice_id: visitBill.id, customer_id: visitBill.customer_id, total_balance: 120, payment_amount: 60, payment_frequency: 'monthly', plan_start_date: days(0), next_payment_date: days(7), status: 'active' }).returning('id');
    expect(await pay({ ...yearBill, customer_id: visitBill.customer_id })).toEqual({ status: 409, body: { error: expect.stringMatching(/other bill for this work is on a payment plan/) } });
    await db('payment_plans').where({ id: otherPlan.id }).del();
    await db('invoices').where({ id: visitBill.id }).update({ status: 'processing' });
    expect(await pay({ ...yearBill, customer_id: visitBill.customer_id })).toEqual({ status: 409, body: { error: expect.stringMatching(/other billing option is currently processing/) } });
    expect(await creditOf(visitBill)).toBe(200);
    // Merged to another customer of theirs while the pop-up was open: that one's credit is not taken.
    const [shown, other] = [await bill(me.id, {}, { account_credits: 200 }), await bill(me.id, {}, { account_credits: 200 })];
    await db('invoices').where({ id: shown.id }).update({ customer_id: other.customer_id });
    expect((await pay(shown)).body.error).toMatch(/another customer now/);
    expect([await creditOf(shown), await creditOf(other)]).toEqual([200, 200]);
    // Two taps at once: one pays, the other is told so, and neither waits for the other.
    const twice = await bill(me.id, {}, { account_credits: 300 });
    const both = (await Promise.all([pay(twice), pay(twice)])).map(({ status }) => status).sort();
    expect(both[0]).toBe(200);
    expect(both[1]).toBeGreaterThanOrEqual(400);
    expect(both[1]).toBeLessThan(500);
    expect(await creditOf(twice)).toBe(180);
    // Not enough of it: nothing is taken.
    const short = await bill(me.id, {}, { account_credits: 50 });
    expect((await pay(short)).status).toBe(400);
    expect(await creditOf(short)).toBe(50);
    expect(await bells(2)).toEqual([expect.stringMatching(/\$120\.00 account credit/), expect.stringMatching(/\$120\.00 account credit/)]);
    expect(sent).toEqual([]);
  });

  test('a payment plan: the form\'s own fields, emailed once, and cancelled by its own id', async () => {
    const mine = await bill(me.id);
    await reminders(mine);
    const make = (fields) => call('POST', `/invoices/${mine.id}/payment-plan`, plan({ customerId: mine.customer_id, ...fields }));
    const moved = meanwhile(() => giveAway(mine));
    expect(await make()).toMatchObject({ status: 409 });
    moved.mockRestore();
    expect([await plansOf(mine), sent]).toEqual([[], []]);
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: me.id });
    expect((await make({ totalBalance: 100 })).status).toBe(409);
    expect((await make({ customerId: (await bill(me.id)).customer_id })).body.error).toMatch(/another customer now/);
    expect((await make({ paymentAmount: 0.001 })).status).toBe(400);
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    expect((await make()).body).toEqual({ error: expect.stringMatching(/card payment open/) });
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: null });
    // A bill set to go out later still asks for all of it, and a charge not yet settled may have paid it.
    await db('invoices').where({ id: mine.id }).update({ status: 'scheduled', scheduled_send_at: new Date(Date.now() + 86400000) });
    expect((await make()).body.error).toMatch(/set to go out later/);
    await db('invoices').where({ id: mine.id }).update({ status: 'sent', scheduled_send_at: null });
    const [text] = await db('sms_log').insert({ customer_id: mine.customer_id, direction: 'outbound', from_phone: '+19415550100', to_phone: '+19415550101', message_body: 'x', status: 'scheduled', scheduled_for: new Date(Date.now() + 86400000), metadata: { invoice_id: mine.id, entry_point: 'invoice_send_deferred' } }).returning('id');
    expect((await make()).body.error).toMatch(/waiting to go out/);
    await db('sms_log').where({ id: text.id }).del();
    // A prepaid year's bill that only the year itself names.
    const [year] = await db('annual_prepay_terms').insert({ customer_id: mine.customer_id, prepay_invoice_id: mine.id, plan_label: 'Synthetic', term_start: etDateString(), term_end: '2099-01-01', prepay_amount: 120, status: 'payment_pending' }).returning('id');
    expect((await make()).body.error).toMatch(/prepaid year/);
    await db('annual_prepay_terms').where({ id: year.id }).del();
    // Its visit, besides the one that keeps them on the route: still to come, which can charge the card as it is finished, or called off.
    const [itsVisit] = await db('scheduled_services').insert({ customer_id: mine.customer_id, technician_id: me.id, scheduled_date: days(1), service_type: 'Lawn Care', status: 'confirmed' }).returning('id');
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: itsVisit.id });
    for (const [status, says] of [['confirmed', /Finish the visit first/], ['cancelled', /called off/]]) {
      await db('scheduled_services').where({ id: itsVisit.id }).update({ status });
      expect((await make()).body.error).toMatch(says);
    }
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: null });
    await db('scheduled_services').where({ id: itsVisit.id }).del();
    const [charge] = await db('stripe_orphan_charges').insert({ invoice_id: mine.id, customer_id: mine.customer_id, stripe_payment_intent_id: `pi_${randomUUID()}`, amount: 120, original_db_error: 'x' }).returning('id');
    expect((await make()).body).toEqual({ error: expect.stringMatching(/card payment open/) });
    await db('stripe_orphan_charges').where({ id: charge.id }).del();
    // A reminder already going out asks for the whole bill.
    const claimed = (at) => db('invoice_followup_sequences').where({ invoice_id: mine.id }).update({ touch_claimed_at: at });
    await claimed(new Date());
    expect((await make()).body.error).toMatch(/reminder for this invoice is going out/);
    // One whose sender stopped is not waited for.
    await claimed(new Date(Date.now() - 11 * 60 * 1000));
    expect(await plansOf(mine)).toEqual([]);
    // A saved card is not theirs to name.
    const made = await make({ paymentMethodId: randomUUID(), notes: 'Paid monthly' });
    expect(made).toEqual({ status: 201, body: { ok: true, email: expect.objectContaining({ ok: true }) } });
    const [saved] = await plansOf(mine);
    expect(saved).toMatchObject({ customer_id: mine.customer_id, status: 'active', payment_method_id: null, notes: 'Paid monthly', payment_amount: '40.00' });
    expect(sent).toEqual(['email']);
    expect((await make()).status).toBe(409);
    const open = async () => (await call('GET', `/invoices/${mine.id}?full=1`)).body;
    expect(await db('invoice_followup_sequences').where({ invoice_id: mine.id }).first()).toMatchObject({ status: 'stopped' });
    // Nor is it chased, though it never had reminders.
    await db('invoice_followup_sequences').where({ invoice_id: mine.id }).del();
    const { loadEligibleInvoices } = require('../services/collections/contact-policy');
    expect(await loadEligibleInvoices(mine.customer_id)).toEqual([]);
    // Nor the lead bill of a combined reminder, nor a link for the whole amount as its visit is finished.
    const { resolveDunnableSet } = require('../services/customer-dunning/balance-set');
    const { payLinkUnlessOnPlan } = require('../services/collections/collection-hold');
    expect(await resolveDunnableSet(mine.customer_id)).toMatchObject({ kind: 'empty', reason: 'all_excluded', excluded: { stopped: [mine.id] } });
    expect(await payLinkUnlessOnPlan(mine, 'link')).toBe(null);
    const planVisit = await visitOf(mine);
    await db('scheduled_services').where({ id: planVisit }).update({ is_recurring: true });
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: planVisit, due_date: days(-30) });
    const { overdueRecurringInvoices } = require('../services/previsit-balance-reminder');
    expect(await overdueRecurringInvoices(mine.customer_id)).toEqual([]);
    await db('payment_plans').where({ invoice_id: mine.id, status: 'active' }).update({ status: 'cancelled' });
    expect((await overdueRecurringInvoices(mine.customer_id)).map(({ id }) => id)).toEqual([mine.id]);
    expect((await loadEligibleInvoices(mine.customer_id)).map(({ id }) => id)).toEqual([mine.id]);
    expect(await payLinkUnlessOnPlan(mine, 'link')).toBe('link');
    expect((await resolveDunnableSet(mine.customer_id)).anchor.id).toBe(mine.id);
    await db('payment_plans').where({ invoice_id: mine.id }).update({ status: 'active' });
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: null });
    // A bill on a plan is not set to go out, or edited.
    expect((await call('POST', `/invoices/${mine.id}/schedule-send`, { scheduledFor: `${days(2)}T10:00` })).body.error).toMatch(/on a payment plan/);
    expect((await row('invoices', mine.id)).scheduled_send_at).toBeNull();
    expect((await call('PUT', `/invoices/${mine.id}`, { notes: 'Changed' })).status).toBe(409);
    expect((await call('GET', `/invoices?customerId=${mine.customer_id}`)).body.invoices).toMatchObject([{ can_edit: false, active_payment_plan: { id: saved.id } }]);
    const cancel = (body) => call('POST', `/invoices/${mine.id}/payment-plan/cancel`, body);
    expect((await cancel({ paymentPlanId: randomUUID() })).status).toBe(409);
    const gone = meanwhile(() => giveAway(mine));
    expect((await cancel({ paymentPlanId: saved.id })).status).toBe(409);
    gone.mockRestore();
    expect((await plansOf(mine))[0].status).toBe('active');
    await db('scheduled_services').where({ customer_id: mine.customer_id }).update({ technician_id: me.id });
    expect(await cancel({ paymentPlanId: saved.id, reason: 'x' })).toEqual({ status: 200, body: { ok: true } });
    expect((await plansOf(mine))[0].status).toBe('cancelled');
    // Sent again: nothing more is saved, so nobody is told again.
    expect((await cancel({ paymentPlanId: saved.id })).status).toBe(200);
    expect(await open()).toMatchObject({ can_edit: false, active_payment_plan: null });
    expect(await bells(2)).toHaveLength(2);
    expect(sent).toEqual(['email']);
  });

  test('a plan for a customer moved as it is saved is kept, and nothing is emailed', async () => {
    const mine = await bill(me.id);
    const real = require('../services/invoice').lockInvoiceOwnershipRows;
    let asked = 0;
    const spy = jest.spyOn(require('../services/invoice'), 'lockInvoiceOwnershipRows').mockImplementation(async (trx, id) => {
      asked += 1;
      if (asked === 2) await giveAway(mine);
      return real(trx, id);
    });
    expect((await call('POST', `/invoices/${mine.id}/payment-plan`, plan({ customerId: mine.customer_id }))).body).toMatchObject({ ok: true, email: { ok: false, skipped: true, error: expect.stringMatching(/could not be checked again/) } });
    spy.mockRestore();
    expect(await plansOf(mine)).toHaveLength(1);
    // The customer moved, paid, or changed their billing address while the email was being made.
    const paidNow = (later) => db('invoices').where({ id: later.id }).update({ status: 'paid', paid_at: new Date() });
    for (const change of [giveAway, paidNow, (later) => db('customers').where({ id: later.customer_id }).update({ email: 'other@example.invalid' })]) {
      const later = await bill(me.id);
      let left = false;
      mockEmail.mockImplementationOnce((input) => input.withProviderHandoff(async (_dispatch, lastCheck) => { await change(later); await lastCheck(); left = true; })
        .then(() => ({ sent: true }), (err) => ({ sent: false, blocked: err.providerBoundaryBlocked })));
      expect((await call('POST', `/invoices/${later.id}/payment-plan`, plan({ customerId: later.customer_id }))).body).toMatchObject({ ok: true, email: { ok: false } });
      expect([left, (await plansOf(later)).length]).toEqual([false, 1]);
      // No stored copy of it is sent later either.
      expect(staleStoredCopyReason(mockEmail.mock.calls.at(-1)[0].categories)).toMatch(/the plan, who owes it/);
    }
    expect(sent).toEqual([]);
  });

  const YEAR = { termStart: etDateString(), amount: 400, serviceType: 'Quarterly Pest Control', visitCount: 4, coverageCadence: 'quarterly' };
  const PREPAYS = [['annual-prepay-invoice', {}], ['annual-prepay', { method: 'check', reference: '1042' }]];
  const termsOf = (customerId) => db('annual_prepay_terms').where({ customer_id: customerId });
  // A customer with one home and no bill yet.
  const household = async (customer = {}) => {
    const { id, customer_id: customerId } = await bill(me.id, {}, { address_line1: '1 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205', ...customer });
    await db('invoices').where({ id }).del();
    await db('customer_properties').insert({ customer_id: customerId, label: 'Main', is_primary: true, active: true, address_line1: '1 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' });
    return customerId;
  };

  test('a visit that is free, or another year\'s, is not offered as the first of a new prepaid year', async () => {
    const customerId = await household();
    const [year] = await db('annual_prepay_terms').insert({ customer_id: customerId, plan_label: 'Synthetic', term_start: '2001-01-01', term_end: '2002-01-01', prepay_amount: 400, status: 'cancelled' }).returning('id');
    const visits = [{}, { is_callback: true }, { annual_prepay_term_id: year.id }];
    await db('scheduled_services').insert(visits.map((fields, i) => ({ customer_id: customerId, technician_id: me.id, scheduled_date: days(30 + i), service_type: 'Quarterly Pest Control', status: 'pending', is_callback: false, annual_prepay_term_id: null, ...fields })));
    const { body } = await call('GET', `/customers/${customerId}`);
    const later = body.upcomingScheduled.filter(({ scheduled_date: date }) => String(date).slice(0, 10) >= days(30));
    expect(later.map((visit) => visit.prepay_skips)).toEqual([false, true, true]);
    expect(later[2]).not.toHaveProperty('annual_prepay_term_id');
  });

  test('a prepaid year: billed without being sent, or recorded as cash or a check, and sent by their own send', async () => {
    const billed = await household();
    const made = await call('POST', `/customers/${billed}/annual-prepay-invoice`, { ...YEAR, planLabel: 'Mine', chargeInPerson: true, allowOverlap: true, acknowledgeNoticedAmount: true });
    expect(made).toEqual({ status: 201, body: { success: true, invoice: { id: expect.any(String), invoice_number: expect.any(String), total: expect.anything() }, settledByDepositCredit: false, sendNext: true } });
    const [term] = await termsOf(billed);
    // Made for the year: voided, not undone.
    expect((await call('GET', `/invoices/${made.body.invoice.id}?full=1`)).body.annual_prepay).toMatchObject({ removable: false });
    expect(term).toMatchObject({ prepay_invoice_id: made.body.invoice.id, status: 'payment_pending', prepay_amount: '400.00', plan_label: 'Quarterly Pest Control Annual Prepay' });
    expect([sent, (await row('invoices', made.body.invoice.id)).status]).toEqual([[], 'draft']);
    expect((await call('POST', `/invoices/${made.body.invoice.id}/send`, { firstDelivery: true })).status).toBe(200);
    expect(sent.length).toBeGreaterThan(0);

    const paid = await household();
    expect((await call('POST', `/customers/${paid}/annual-prepay`, { ...YEAR, method: 'zelle' })).status).toBe(409);
    expect((await call('POST', `/customers/${paid}/annual-prepay`, YEAR)).status).toBe(409);
    // No start: sent twice it would be next year's too. No whole cent: a year nobody can pay. Two plans: it could pay for either.
    for (const [path, more] of PREPAYS) {
      for (const [fields, why] of [[{ termStart: undefined }, /date the year starts/], [{ amount: 0.001 }, /Enter an amount/], [{ serviceType: undefined }, /Choose the service/], [{ serviceType: ' ' }, /Choose the service/]]) expect((await call('POST', `/customers/${paid}/${path}`, { ...YEAR, ...more, ...fields })).body.error).toMatch(why);
    }
    const plans = await db('scheduled_services').insert([1, 2].map(() => ({ customer_id: paid, technician_id: me.id, scheduled_date: days(30), service_type: 'Quarterly Pest Control', status: 'pending', is_recurring: true }))).returning('id');
    for (const [path, more] of PREPAYS) expect((await call('POST', `/customers/${paid}/${path}`, { ...YEAR, ...more })).body.error).toMatch(/more than one Quarterly Pest Control plan/);
    await db('scheduled_services').whereIn('id', plans.map(({ id }) => id)).del();
    expect(await billsOf(paid)).toEqual([]);
    expect(await call('POST', `/customers/${paid}/annual-prepay`, { ...YEAR, method: 'check', reference: '1042' })).toMatchObject({ status: 201, body: { success: true, sendNext: false } });
    expect(await termsOf(paid)).toEqual([expect.objectContaining({ status: 'active' })]);
    expect(await billsOf(paid)).toEqual([expect.objectContaining({ status: 'paid', payment_method: 'check', payment_reference: '1042' })]);
    // The check waits for its bank deposit, and the payment names it. Cash does not.
    const [check] = await db('check_deposits').where({ customer_id: paid });
    expect(check).toMatchObject({ amount_cents: 40000, check_number: '1042', status: 'received', recorded_by_tech_id: me.id });
    expect((await db('payments').where({ customer_id: paid }).first()).metadata).toMatchObject({ check_deposit_id: check.id });
    await bells(3);
    expect(await told(/billed a prepaid year of Quarterly Pest Control \(\$400\.00\)/)).toBe(true);
    expect(await told(/recorded a prepaid year of Quarterly Pest Control \(\$400\.00\)/)).toBe(true);
    // Saved, and the step after it failed: it is said to be saved, and the admins are told all the same.
    const cash = await household();
    mockAuditFails = true;
    const failed = await call('POST', `/customers/${cash}/annual-prepay`, { ...YEAR, method: 'cash' });
    mockAuditFails = false;
    expect([failed, (await termsOf(cash)).length]).toEqual([{ status: 201, body: expect.objectContaining({ success: true, sendNext: false }) }, 1]);
    expect(await db('check_deposits').where({ customer_id: cash })).toEqual([]);
    expect((await bells(4)).filter((title) => /annual prepay/.test(title))).toHaveLength(3);
    // Tax on top of the check they hold: billed, yes; recorded as paid, no.
    const shop = await household({ property_type: 'commercial' });
    expect((await call('POST', `/customers/${shop}/annual-prepay`, { ...YEAR, method: 'check' })).body.error).toMatch(/Sales tax is added/);
    expect([(await billsOf(shop)).length, (await db('check_deposits').where({ customer_id: shop })).length]).toEqual([0, 0]);
    // A history line that cannot be written takes nothing with it, and a year that did not stay is never said to be saved.
    await db.raw('ALTER TABLE activity_log ADD CONSTRAINT synthetic_no_prepay CHECK (action NOT LIKE \'annual_prepay%\') NOT VALID');
    try {
      for (const [path, more] of PREPAYS) {
        const quiet = await household();
        expect((await call('POST', `/customers/${quiet}/${path}`, { ...YEAR, ...more })).status).toBe(201);
        expect([(await billsOf(quiet)).length, (await termsOf(quiet)).length]).toEqual([1, 1]);
      }
    } finally { await db.raw('ALTER TABLE activity_log DROP CONSTRAINT synthetic_no_prepay'); }
    const Renewals = require('../services/annual-prepay-renewals');
    const createTerm = Renewals.createTermForAnnualPrepay;
    const broken = jest.spyOn(Renewals, 'createTermForAnnualPrepay').mockImplementationOnce(async (fields) => {
      const term = await createTerm(fields);
      await fields.conn.raw('SELECT 1/0').catch(() => {});
      return term;
    });
    const nobody = await household();
    expect(await call('POST', `/customers/${nobody}/annual-prepay-invoice`, YEAR)).toEqual({ status: 500, body: { error: 'The prepaid year was not saved. Try again.' } });
    expect(await billsOf(nobody)).toEqual([]);
    broken.mockRestore();
    // A second year over the same dates.
    for (const [path, more] of PREPAYS) expect((await call('POST', `/customers/${paid}/${path}`, { ...YEAR, ...more, termStart: etDateString(), allowOverlap: true })).status).toBe(409);
    expect(await termsOf(paid)).toHaveLength(1);
  });

  test('a bill of theirs becomes a prepaid year for its own total, and back', async () => {
    const customerId = await household();
    const mine = await db('invoices').insert({ customer_id: customerId, token: randomUUID().replace(/-/g, '').slice(0, 24), invoice_number: `TI-${randomUUID().slice(0, 8)}`, status: 'sent', sent_at: new Date(), subtotal: 400, total: 400, line_items: JSON.stringify([{ ...LINE, quantity: 1, unit_price: 400, amount: 400 }]) }).returning('*').then(([made]) => made);
    await db('scheduled_services').where({ customer_id: customerId }).update({ is_recurring: true, recurring_pattern: 'quarterly' });
    const mark = (body = {}, id = mine.id) => call('POST', `/invoices/${id}/annual-prepay`, { customerId, termStart: etDateString(), months: 12, prepayAmount: 400, coverageServiceType: 'Quarterly Pest Control', coverageVisitCount: 4, coverageCadence: 'quarterly', ...body });
    const unmark = (id = mine.id, body = {}) => call('DELETE', `/invoices/${id}/annual-prepay`, { customerId, termStart: etDateString(), ...body });
    const termId = async () => (await row('invoices', mine.id)).annual_prepay_term_id;
    const Renewals = require('../services/annual-prepay-renewals');
    const whileSaved = async (act) => {
      const spy = jest.spyOn(Renewals, 'acquireTermiteGateAtEntry').mockImplementationOnce(async () => { await giveAway(mine); });
      const answer = await act();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      await db('scheduled_services').where({ customer_id: customerId }).update({ technician_id: me.id });
      return answer;
    };
    // The form opens with the service they really have.
    expect((await call('GET', `/invoices/${mine.id}?full=1`)).body).toMatchObject({ annual_prepay: null, suggested_coverage: { serviceType: 'Quarterly Pest Control', cadence: 'quarterly' } });
    for (const body of [{ customerId: randomUUID() }, { customerId: undefined }, { prepayAmount: 500 }, { prepayAmount: undefined }, { planLabel: 'Auto-generated from accepted estimate #x' }]) expect((await mark(body)).status).toBe(409);
    // On a payment plan: a prepaid year gets no plan, so this one becomes no year.
    const [plan] = await db('payment_plans').insert({ invoice_id: mine.id, customer_id: customerId, total_balance: 400, payment_amount: 200, payment_frequency: 'monthly', plan_start_date: days(0), next_payment_date: days(7), status: 'active' }).returning('id');
    expect((await mark()).body.error).toMatch(/on a payment plan/);
    await db('payment_plans').where({ id: plan.id }).del();
    expect((await whileSaved(mark)).status).toBe(409);
    // A year that names no service would skip the check against the years they have, and take one over.
    for (const coverageServiceType of [undefined, '  ']) expect((await mark({ coverageServiceType, coverageVisitCount: undefined })).body.error).toMatch(/Choose the service/);
    // Money already on the bill would start the year at once.
    for (const fields of [{ status: 'paid', paid_at: new Date() }, { status: 'prepaid' }, { paid_at: new Date() }, { payment_recorded_at: new Date() }, { credit_applied: 100 }, { status: 'processing' }]) {
      await db('invoices').where({ id: mine.id }).update(fields);
      expect((await mark()).body.error).toMatch(/has a payment on it/);
      await db('invoices').where({ id: mine.id }).update({ status: 'sent', paid_at: null, payment_recorded_at: null, credit_applied: 0 });
    }
    for (const status of ['paid', 'processing', 'disputed']) {
      const [payment] = await db('payments').insert({ customer_id: customerId, amount: 400, status, payment_date: days(0), metadata: { invoice_id: mine.id } }).returning('id');
      expect((await mark()).body.error).toMatch(/has a payment on it/);
      await db('payments').where({ id: payment.id }).del();
    }
    // A card payment open, or a charge nobody knows the end of.
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    expect((await mark()).body.error).toMatch(/card payment open/);
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: null });
    const charges = jest.spyOn(require('../services/stripe'), 'assertNoInvoiceChargeReconciliationPending').mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'STRIPE_AMBIGUOUS_OUTCOME' }));
    expect((await mark()).body.error).toMatch(/card payment open/);
    charges.mockRestore();
    // Somebody else pays for the customer, though this bill's own visit is theirs to pay.
    const [payer] = await db('payers').insert({ display_name: 'Synthetic Property Management' }).returning('id');
    const [visit] = await db('scheduled_services').where({ customer_id: customerId }).select('id');
    await db('customers').where({ id: customerId }).update({ payer_id: payer.id });
    await db('scheduled_services').where({ id: visit.id }).update({ self_pay_override: true });
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: visit.id });
    expect((await mark()).body.error).toMatch(/Someone else pays/);
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: null });
    await db('scheduled_services').where({ id: visit.id }).update({ self_pay_override: false });
    await db('customers').where({ id: customerId }).update({ payer_id: null });
    // Nor for a visit still to come.
    await db('scheduled_services').where({ id: visit.id }).update({ payer_id: payer.id });
    expect((await mark()).body.error).toMatch(/Someone else pays/);
    await db('scheduled_services').where({ id: visit.id }).update({ payer_id: null });
    // A deposit already taken off the bill.
    await db('invoices').where({ id: mine.id }).update({ line_items: JSON.stringify([{ ...LINE, quantity: 1, unit_price: 500, amount: 500 }, { description: 'Deposit', quantity: 1, unit_price: -100, amount: -100, category: 'deposit_credit' }]) });
    expect((await mark()).body.error).toMatch(/has a payment on it/);
    await db('invoices').where({ id: mine.id }).update({ line_items: JSON.stringify(mine.line_items) });
    // A year that only the year itself ties to this bill.
    const [loose] = await db('annual_prepay_terms').insert({ customer_id: customerId, prepay_invoice_id: mine.id, plan_label: 'Synthetic', term_start: '2001-01-01', term_end: '2002-01-01', prepay_amount: 400, status: 'payment_pending' }).returning('id');
    expect((await mark()).body.error).toMatch(/already has a prepaid year/);
    // A termite agreement waiting for the customer's signature is a year too.
    const [agreement] = await db('estimates').insert({ customer_id: customerId, status: 'accepted', token: randomUUID(), annual_plan_activation_status: 'awaiting_signature' }).returning('id');
    await db('annual_prepay_terms').where({ id: loose.id }).update({ prepay_invoice_id: null, status: 'cancelled' });
    expect((await mark()).body.error).toMatch(/awaiting the customer's signature/);
    await db('estimates').where({ id: agreement.id }).del();
    const twins = await db('scheduled_services').insert([1, 2].map(() => ({ customer_id: customerId, technician_id: me.id, scheduled_date: days(30), service_type: 'Quarterly Pest Control', status: 'pending', is_recurring: true }))).returning('id');
    expect((await mark()).body.error).toMatch(/more than one Quarterly Pest Control plan/);
    await db('scheduled_services').whereIn('id', twins.map(({ id }) => id)).del();
    // The bill of a finished visit of a year, before either side names the other.
    const [ofYear] = await db('scheduled_services').where({ customer_id: customerId }).select('id');
    await db('annual_prepay_terms').where({ id: loose.id }).update({ prepay_invoice_id: null });
    await db('scheduled_services').where({ id: ofYear.id }).update({ annual_prepay_term_id: loose.id });
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: ofYear.id });
    expect((await mark()).body.error).toMatch(/already has a prepaid year/);
    await db('invoices').where({ id: mine.id }).update({ scheduled_service_id: null });
    await db('scheduled_services').where({ id: ofYear.id }).update({ annual_prepay_term_id: null });
    await db('annual_prepay_terms').where({ id: loose.id }).del();
    // A plan no longer sold that they never had, and a station setup still to bill.
    expect((await mark({ coverageServiceType: 'Lawn Care', planLabel: 'Lawn Care', coverageVisitCount: 4 })).body.error).toMatch(/retired for new sales/);
    const setups = jest.spyOn(require('../services/secure-appointment-plans'), 'findDirectRodentSetupObligationForCoverage').mockResolvedValueOnce({ amount: 99, anchorId: null });
    expect((await mark()).body.error).toMatch(/still owes the \$99\.00 bait station setup/);
    setups.mockRestore();
    // Another home that only a colleague's visit knows of.
    const other = await person('technician');
    const [away] = await db('scheduled_services').insert({ customer_id: customerId, technician_id: other.id, scheduled_date: etDateString(), service_type: 'Quarterly Pest Control', status: 'confirmed', service_address_line1: '9 Elsewhere Ave', service_address_city: 'Sarasota', service_address_state: 'FL', service_address_zip: '34236' }).returning('id');
    expect((await mark()).body.error).toMatch(/more than one home/);
    await db('scheduled_services').where({ id: away.id }).del();
    // Monthly dues, or another plan, that the year would silence.
    await db('customers').where({ id: customerId }).update({ billing_mode: 'monthly_membership', monthly_rate: 50, active: true });
    expect((await mark()).body.error).toMatch(/monthly membership/);
    await db('customers').where({ id: customerId }).update({ billing_mode: null, monthly_rate: null });
    const [lawn] = await db('scheduled_services').insert({ customer_id: customerId, technician_id: me.id, scheduled_date: days(20), service_type: 'Lawn Care', status: 'pending', is_recurring: true }).returning('id');
    expect((await mark()).body.error).toMatch(/another active recurring plan/);
    await db('scheduled_services').where({ id: lawn.id }).del();
    expect([await termId(), await termsOf(customerId)]).toEqual([null, []]);

    expect(await mark({ monthlyRate: 1 })).toEqual({ status: 200, body: { ok: true } });
    expect(await termsOf(customerId)).toEqual([expect.objectContaining({ prepay_amount: '400.00', monthly_rate: null, status: 'payment_pending' })]);
    expect((await call('GET', `/invoices/${mine.id}?full=1`)).body.annual_prepay).toMatchObject({ coverageServiceType: 'Quarterly Pest Control', coverageVisitCount: 4, termStart: expect.stringMatching(new RegExp(`^${etDateString()}`)), removable: true });
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    expect((await call('GET', `/invoices/${mine.id}?full=1`)).body.annual_prepay).toMatchObject({ removable: false });
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: null });
    expect((await mark()).body.error).toMatch(/already has a prepaid year/);

    await giveAway(mine);
    expect((await unmark()).status).toBe(404);
    await db('scheduled_services').where({ customer_id: customerId }).update({ technician_id: me.id });
    await db('customer_properties').insert({ customer_id: customerId, label: 'Other', is_primary: false, active: true, address_line1: '2 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' });
    expect((await unmark()).body.error).toMatch(/more than one home/);
    await db('customer_properties').where({ customer_id: customerId, label: 'Other' }).del();
    // The customer's open card payment is left alone.
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: 'pi_synthetic' });
    const retire = jest.spyOn(require('../services/invoice-manual-payment'), 'retireOpenPaymentIntentBeforeSettlement');
    expect((await unmark()).body.error).toMatch(/card payment open/);
    expect(retire).not.toHaveBeenCalled();
    retire.mockRestore();
    await db('invoices').where({ id: mine.id }).update({ stripe_payment_intent_id: null });
    expect((await whileSaved(unmark)).status).toBe(409);
    // Not the year, or the customer, the box showed.
    for (const body of [{ customerId: randomUUID() }, { customerId: undefined }, { termStart: days(1) }, { termStart: undefined }]) expect((await unmark(mine.id, body)).body.error).toMatch(/prepaid year changed/);
    // A yearly plan's own bill, and one the office put on a payment plan.
    for (const field of [{ annual_plan_version: 1 }, { renewed_from_term_id: (await termsOf(customerId))[0].id }]) {
      await db('annual_prepay_terms').where({ customer_id: customerId }).update(field);
      expect((await unmark()).body.error).toMatch(/yearly plan/);
      await db('annual_prepay_terms').where({ customer_id: customerId }).update({ annual_plan_version: null, renewed_from_term_id: null });
    }
    const [later] = await db('payment_plans').insert({ invoice_id: mine.id, customer_id: customerId, total_balance: 400, payment_amount: 200, payment_frequency: 'monthly', plan_start_date: days(0), next_payment_date: days(7), status: 'active' }).returning('id');
    expect((await unmark()).body.error).toMatch(/on a payment plan/);
    await db('payment_plans').where({ id: later.id }).del();
    // Billed as a year, or with a deposit on it: undoing would leave a bill for nothing, or money with no year.
    for (const [line, why] of [[{ category: 'Annual prepay' }, /Void it instead/], [{ category: 'deposit_credit', amount: -1 }, /deposit on it/]]) {
      await db('invoices').where({ id: mine.id }).update({ line_items: JSON.stringify([{ ...LINE, ...line }]) });
      expect((await unmark()).body.error).toMatch(why);
    }
    await db('invoices').where({ id: mine.id }).update({ line_items: JSON.stringify(mine.line_items) });
    expect(await termId()).not.toBeNull();
    // Undone, and the bill cannot be read back after: still undone.
    const readBack = jest.spyOn(require('../services/invoice'), 'getById').mockRejectedValue(new Error('unreadable'));
    expect(await unmark()).toEqual({ status: 200, body: { ok: true } });
    expect(readBack).toHaveBeenCalledTimes(1);
    readBack.mockRestore();
    expect(await termId()).toBeNull();
    expect((await unmark()).body.error).toMatch(/not a prepaid year any more/);
    // One undone is made again by the office.
    expect((await mark()).body.error).toMatch(/already has a prepaid year/);
    await db('annual_prepay_terms').where({ customer_id: customerId }).del();
    expect(await bells(2)).toHaveLength(2);
    expect(await told(/marked a prepaid year \(\$400\.00\)/)).toBe(true);
    expect(await told(/removed the prepaid year \(\$400\.00\)/)).toBe(true);

    // A home they do not visit, a third party's bill, and a colleague's.
    await db('customer_properties').insert({ customer_id: customerId, label: 'Other', is_primary: false, active: true, address_line1: '2 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' });
    expect((await mark()).body.error).toMatch(/more than one home/);
    const theirs = await bill((await person('technician')).id);
    expect([(await mark({}, theirs.id)).status, (await unmark(theirs.id)).status]).toEqual([404, 404]);
    expect(sent).toEqual([]);
  });

  test('a renewal starts from the price before tax, without the one-time setup, and only for who handles billing', async () => {
    const customerId = await household();
    const [inv] = await db('invoices').insert({ customer_id: customerId, token: randomUUID().replace(/-/g, '').slice(0, 24), invoice_number: `TI-${randomUUID().slice(0, 8)}`, status: 'paid', paid_at: new Date(), subtotal: 499, tax_rate: 0.07, tax_amount: 34.93, total: 533.93, line_items: JSON.stringify([{ description: 'Annual prepay', quantity: 1, unit_price: 400, amount: 400 }, { description: 'Bait station setup fee', quantity: 1, unit_price: 99, amount: 99 }]) }).returning('id');
    await db('annual_prepay_terms').insert({ customer_id: customerId, prepay_invoice_id: inv.id, plan_label: 'Synthetic', term_start: etDateString(), term_end: '2099-01-01', prepay_amount: 533.93, next_term_prepay_amount: 550, coverage_service_type: 'Quarterly Pest Control', coverage_visit_count: 4, coverage_cadence: 'quarterly', status: 'active' });
    const renewal = { coverageCadence: 'quarterly', prepayInvoiceSubtotal: 499, prepaySetupFeeAmount: 99, nextTermPrepayAmount: 550 };
    const [term] = (await call('GET', `/customers/${customerId}`)).body.annualPrepayTerms;
    expect(term).toMatchObject({ prepayAmount: 533.93, ...renewal });
    for (const key of ['renewalNotes', 'monthlyRate', 'prepayInvoiceId']) expect(term).not.toHaveProperty(key);
    mockStaff = { ...me, can_manage_billing: false };
    try {
      const [plain] = (await call('GET', `/customers/${customerId}`)).body.annualPrepayTerms;
      expect(plain).toMatchObject({ prepayAmount: 533.93 });
      for (const key of Object.keys(renewal)) expect(plain).not.toHaveProperty(key);
    } finally { mockStaff = me; }
  });

  test('a prepaid year that is refused leaves nothing behind', async () => {
    const [payer] = await db('payers').insert({ display_name: 'Synthetic Property Management' }).returning('id');
    const plans = require('../services/secure-appointment-plans');
    const owes = plans.findDirectRodentSetupObligationForCoverage;
    try {
      const customerId = await household();
      const nothing = async () => { expect([await billsOf(customerId), await termsOf(customerId)]).toEqual([[], []]); };
      for (const [path, more] of PREPAYS) {
        const post = (fields) => call('POST', `/customers/${customerId}/${path}`, { ...YEAR, ...more, ...fields });
        for (const field of ['note', 'serviceType']) expect((await post({ [field]: 'x Auto-generated from accepted estimate #x' })).status).toBe(409);
        // Given away, or a payer named, after the route let it in and just before it is saved.
        for (const [change, undo, status] of [
          [() => giveAway({ customer_id: customerId }), () => db('scheduled_services').where({ customer_id: customerId }).update({ technician_id: me.id }), 409],
          [() => db('customers').where({ id: customerId }).update({ payer_id: payer.id }), () => db('customers').where({ id: customerId }).update({ payer_id: null }), 409],
        ]) {
          const spy = jest.spyOn(plans, 'findDirectRodentSetupObligationForCoverage').mockImplementationOnce(async (...args) => { await change(); return owes(...args); });
          expect((await post({})).status).toBe(status);
          spy.mockRestore();
          await undo();
        }
        await nothing();
      }
      // A home they do not visit.
      await db('customer_properties').insert({ customer_id: customerId, label: 'Other', is_primary: false, active: true, address_line1: '2 Synthetic St', city: 'Bradenton', state: 'FL', zip: '34205' });
      for (const [path, more] of PREPAYS) expect((await call('POST', `/customers/${customerId}/${path}`, { ...YEAR, ...more })).body.error).toMatch(/more than one home/);
      await nothing();
      expect(sent).toEqual([]);
      expect(await bells(1)).toEqual([]);
      // A colleague's customer.
      const theirs = await bill((await person('technician')).id);
      for (const [path, more] of PREPAYS) expect((await call('POST', `/customers/${theirs.customer_id}/${path}`, { ...YEAR, ...more })).status).toBe(404);
      expect((await call('GET', `/customers/${theirs.customer_id}/deposit-credit`)).status).toBe(404);
      expect(await call('GET', `/customers/${customerId}/deposit-credit`)).toEqual({ status: 200, body: { credit: null } });
    } finally {
      await db('customers').where({ payer_id: payer.id }).update({ payer_id: null });
      await db('payers').where({ id: payer.id }).del();
    }
  });

  test('the pause Auto Pay put on can be cleared, and one the office set cannot', async () => {
    const paused = (reason) => ({ service_paused_at: new Date(Date.now() - 86400000), service_pause_reason: reason });
    const mine = await bill(me.id, {}, paused('autopay_final_failure'));
    const clear = async (invoice, at) => call(...PAUSE(invoice), { servicePausedAt: at ?? (await row('customers', invoice.customer_id)).service_paused_at });
    const facts = async (invoice) => (await call('GET', `/customers/${invoice.customer_id}`)).body.customer;
    expect(await facts(mine)).toMatchObject({ servicePausedOn: days(-1), servicePauseReason: 'autopay_final_failure' });
    // Another pause went on since the page opened.
    expect((await clear(mine, new Date(Date.now() - 2 * 86400000))).body.error).toMatch(/paused again since/);
    expect((await call(...PAUSE(mine))).status).toBe(409);
    expect(await clear(mine)).toEqual({ status: 200, body: { success: true, resumed: true } });
    expect(await row('customers', mine.customer_id)).toMatchObject({ service_paused_at: null, service_pause_reason: null });
    expect(await db('audit_log').where({ resource_id: mine.customer_id, action: 'customer.billing_pause_cleared' }).first()).toMatchObject({ actor_type: 'technician', actor_id: me.id });
    expect((await clear(mine)).body).toMatchObject({ resumed: false });
    const office = await bill(me.id, {}, paused('owner_request'));
    expect((await facts(office)).servicePauseReason).toBe(null);
    expect((await clear(office)).status).toBe(409);
    expect((await row('customers', office.customer_id)).service_pause_reason).toBe('owner_request');
    // Without the switch, a pause is not shown.
    await db('technicians').where({ id: me.id }).update({ can_manage_billing: false });
    mockStaff = { ...me, can_manage_billing: false };
    expect(await facts(office)).not.toHaveProperty('servicePausedAt');
    expect(await bells(1)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test('a file is added and removed, only on its own invoice', async () => {
    const mine = await bill(me.id);
    expect((await call('POST', `/invoices/${mine.id}/attachments`, upload())).status).toBe(201);
    const [added] = (await call('GET', `/invoices/${mine.id}/attachments`)).body.attachments;
    expect(added).toMatchObject({ file_name: 'note.pdf' });
    expect(await db('activity_log').where({ customer_id: mine.customer_id, action: 'invoice_attachment_uploaded' }).first('admin_user_id')).toEqual({ admin_user_id: me.id });
    const elsewhere = await file(await bill((await person('technician')).id));
    expect((await call('DELETE', `/invoices/${mine.id}/attachments/${elsewhere.id}`)).status).toBe(404);
    expect((await call('GET', `/invoices/${mine.id}/attachments/${elsewhere.id}/url`)).status).toBe(404);
    expect(await row('invoice_attachments', elsewhere.id)).toBeTruthy();
    // Who pays it cannot change while the stored file is being deleted.
    let waited;
    mockStore.mockImplementationOnce(async () => { waited = await waits(mine); return {}; });
    expect((await call('DELETE', `/invoices/${mine.id}/attachments/${added.id}`)).status).toBe(200);
    expect(waited).toEqual(['55P03', '55P03']);
    expect(await row('invoice_attachments', added.id)).toBeUndefined();
  });

  test('reminders pause and resume, and ones the office stopped stay stopped', async () => {
    const mine = await bill(me.id);
    const { id } = await reminders(mine);
    expect((await call('POST', `/invoices/${mine.id}/followup/pause`, { reason: 'Paying Friday' })).body).toEqual({ ok: true });
    expect(await row('invoice_followup_sequences', id)).toMatchObject({ status: 'paused', paused_reason: 'Paying Friday', paused_by_admin_id: me.id, next_touch_at: null });
    expect((await call('POST', `/invoices/${mine.id}/followup/resume`)).status).toBe(200);
    expect((await row('invoice_followup_sequences', id)).status).toBe('active');
    expect(await bells(2)).toHaveLength(2);
    // Who pays it, and any hold on it, cannot change until the reminders have.
    const followups = require('../services/invoice-followups');
    const real = followups.pauseSequence;
    let waited;
    const spy = jest.spyOn(followups, 'pauseSequence').mockImplementationOnce(async (...args) => { waited = await waits(mine); return real(...args); });
    expect((await call('POST', `/invoices/${mine.id}/followup/pause`, {})).status).toBe(200);
    spy.mockRestore();
    expect(waited).toEqual(['55P03', '55P03']);
    // Moved to another visit just before it is locked: nothing changes.
    const invoices = require('../services/invoice');
    const lock = invoices.lockInvoiceOwnershipRows;
    const moving = jest.spyOn(invoices, 'lockInvoiceOwnershipRows').mockImplementationOnce(async (...args) => { const held = await lock(...args); await relinked(mine); return held; });
    expect(await call('POST', `/invoices/${mine.id}/followup/resume`)).toEqual({ status: 409, body: { error: 'This invoice changed. Open it again.' } });
    moving.mockRestore();
    // Every reminder has gone out: resuming starts none, leaves the pause as it was, and nobody is told it did.
    await db('invoice_followup_sequences').where({ id }).update({ step_index: 99 });
    expect((await call('POST', `/invoices/${mine.id}/followup/resume`)).status).toBe(409);
    expect(await row('invoice_followup_sequences', id)).toMatchObject({ status: 'paused', paused_by_admin_id: me.id });
    expect(await bells(4)).toHaveLength(3);
    await db('invoice_followup_sequences').where({ id }).update({ status: 'stopped', stopped_reason: 'Agreed with the office' });
    for (const control of ['pause', 'resume']) expect((await call('POST', `/invoices/${mine.id}/followup/${control}`, {})).status).toBe(409);
    expect((await row('invoice_followup_sequences', id)).status).toBe('stopped');
    for (const control of ['stop', 'send-now']) expect((await call('POST', `/invoices/${mine.id}/followup/${control}`, {})).status).toBe(403);
    expect(sent).toEqual([]);
  });
});
