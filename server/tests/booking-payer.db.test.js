// Real migrated PostgreSQL and the real New Appointment handler, on synthetic records deleted afterwards: a visit booked
// for someone else to pay bills to them, never to the customer (owner 2026-12-29).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const DATE = '2099-05-06';

postgres('a visit someone else pays for', () => {
  let db; let customerId; let payer;
  const { createScheduleBooking } = SKIP ? {} : require('../routes/admin-schedule');
  const book = (body = {}) => createScheduleBooking({
    actor: { technicianId: null, technicianName: 'Synthetic Office' },
    body: { customerId, scheduledDate: DATE, windowStart: '10:00', serviceType: 'Synthetic Pest Control', estimatedPrice: 89, sendConfirmationSms: false, ...body },
  });
  const visits = () => db('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date');
  const bills = (visit) => require('../services/payer').resolveForInvoice({ customerId, scheduledServiceId: visit.id, throwOnError: true });
  const bell = async () => (await require('../services/booking-payer').PAYER_UNCONFIRMED_KIND.load()).find((b) => b.id === String(payer.id));

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    db = require('../models/db');
  });
  beforeEach(async () => {
    customerId = randomUUID();
    await db('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Tenant', email: `${customerId}@example.invalid`, phone: '+19415550123', city: 'Bradenton', zip: '34205', monthly_rate: 50, billing_mode: 'monthly_membership' });
    [payer] = await db('payers').insert({ display_name: 'Synthetic Property Manager', active: true }).returning('*');
  });
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300)); // the booking's after-save work
    for (const table of ['appointment_reminders', 'activity_log', 'scheduled_services']) await db(table).where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('payers').where({ id: payer.id }).del();
  });
  afterAll(() => db.destroy());

  test('bills to the payer; with no payer sent, to the customer', async () => {
    expect((await book({ payerId: payer.id })).status).toBe(201);
    const [visit] = await visits();
    expect((await bills(visit)).payerId).toBe(payer.id);
    expect(await require('../services/appointment-card-request').requestCardForAppointment({ scheduledServiceId: visit.id, trigger: 'admin' })).not.toMatchObject({ action: 'sent' });
    await db('scheduled_services').where({ id: visit.id }).del();
    expect((await book()).status).toBe(201);
    expect((await bills((await visits())[0])).payerId).toBeNull();
  });

  test('every visit of a plan bills to the payer at its own price, not to the tenant’s membership', async () => {
    const plan = { isRecurring: true, recurringPattern: 'quarterly', recurringCount: 3, createInvoice: true };
    expect((await book({ ...plan, payerId: payer.id })).status).toBe(201);
    const rows = await visits();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => [r.payer_id, Number(r.estimated_price), r.create_invoice_on_complete])).toEqual(Array(3).fill([payer.id, 89, true]));
  });

  test('an account that bills someone else: the form starts on them for the office only, and Customer bills the customer', async () => {
    const { accountPayer } = require('../services/booking-payer');
    await db('customers').where({ id: customerId }).update({ payer_id: payer.id });
    expect(await accountPayer({ query: { customerId }, techRole: 'admin' })).toMatchObject({ payer: { id: payer.id } });
    expect(await accountPayer({ query: { customerId }, techRole: 'technician' })).toEqual({});
    expect((await book({ selfPayOverride: true })).status).toBe(201);
    expect((await bills((await visits())[0])).payerId).toBeNull();
  });

  test('an unknown or inactive payer, or prepay by the tenant, is refused before anything is saved', async () => {
    expect(await book({ payerId: 'x' })).toMatchObject({ status: 400 });
    expect(await book({ payerId: payer.id, prepaid: { totalAmount: 89 } })).toMatchObject({ status: 422 });
    expect(await book({ payerId: payer.id, billingTerm: 'prepay_annual' })).toMatchObject({ status: 422 });
    await db('payers').where({ id: payer.id }).update({ active: false });
    expect(await book({ payerId: payer.id })).toMatchObject({ status: 400 });
    expect(await visits()).toHaveLength(0);
  });

  test('the office has a bell until the payer has an invoice email', async () => {
    expect(await bell()).toBeUndefined();
    await book({ payerId: payer.id });
    const raised = await bell();
    expect(require('../services/admin-alert-compose').composeAdminAlert(raised.spec).headline).toMatch(/invoice email/);
    await db('payers').where({ id: payer.id }).update({ ap_email: 'ap@example.invalid' });
    expect(await bell()).toBeUndefined();
  });
});
