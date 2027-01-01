// The "bill Pat's visit" bell on real Postgres: quiet or closed once something covers the visit, open while nothing does.
// Made-up people only; every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { etDateString, addETDays } = require('../utils/datetime-et');

let mockTrx;
jest.mock('../models/db', () => new Proxy((...args) => mockTrx(...args), {
  get(_target, key) {
    const value = mockTrx?.[key];
    return typeof value === 'function' ? value.bind(mockTrx) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

(SKIP ? describe.skip : describe)('the unbilled visit bell (live Postgres)', () => {
  let database;
  let customerId;
  let visitId;
  const SERVICE = 'Quarterly Pest Control Service';
  const day = etDateString(addETDays(new Date(), -1));

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    mockTrx = await database.transaction();
    [customerId, visitId] = [randomUUID(), randomUUID()];
    await mockTrx('customers').insert({ id: customerId, first_name: 'Pat', last_name: 'Fixture', active: true, phone: testPhone() });
    await mockTrx('scheduled_services').insert({ id: visitId, customer_id: customerId, scheduled_date: day, service_type: SERVICE, status: 'completed', completed_at: new Date() });
    await mockTrx('service_records').insert({ id: randomUUID(), customer_id: customerId, scheduled_service_id: visitId, service_date: day, service_type: SERVICE, status: 'completed' });
  });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  const invoice = async (row = {}) => {
    const id = randomUUID();
    await mockTrx('invoices').insert({ id, customer_id: customerId, invoice_number: `T-${id.slice(0, 8)}`, token: randomUUID(), total: 117, subtotal: 117, line_items: '[]', status: 'sent', ...row });
    return id;
  };
  const prepaidYear = async (invoiceStatus, { start = day, service = SERVICE, termStatus = 'active' } = {}) => mockTrx('annual_prepay_terms').insert({
    customer_id: customerId, prepay_invoice_id: await invoice({ status: invoiceStatus }), status: termStatus, term_start: start,
    term_end: etDateString(addETDays(new Date(`${start}T17:00:00Z`), 364)), first_visit_date: start,
    coverage_service_type: service, coverage_visit_count: 4, coverage_cadence: 'quarterly', prepay_amount: 400,
  });
  const disposition = (kind, invoiceId = null) => mockTrx('visit_billing_dispositions').insert({ scheduled_service_id: visitId, disposition: kind, invoice_id: invoiceId });
  const bell = () => mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`unbilled-completion:${visitId}`]).first();
  const ring = async () => require('../services/series-price-guards').raiseUnbilledCompletionAlert(await mockTrx('scheduled_services').where({ id: visitId }).first());
  const sweep = () => require('../services/attention-bells').runAttentionBells({ kinds: [require('../services/unbilled-visit-bell').UNBILLED_VISIT_KIND] });

  test.each([
    ['its bill was sent', () => invoice({ scheduled_service_id: visitId }), 'The visit was billed'],
    ['a paid year bought it, with no stamp on the visit', () => prepaidYear('paid'), "The visit is on the customer's annual prepay"],
    ['the office said another bill covers it', async () => disposition('billed_elsewhere', await invoice()), 'The visit was billed'],
    ['the office marked it free', () => disposition('no_charge'), 'The office settled it in Billing Recovery'],
  ])('closes once %s, and would not have rung after it', async (_name, settle, reason) => {
    await ring();
    await sweep();
    expect(await bell()).toMatchObject({ done_at: null });
    await settle();
    await sweep();
    expect(await bell()).toMatchObject({ resolution: reason, done_at: expect.any(Date) });
    await mockTrx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`unbilled-completion:${visitId}`]).del();
    await ring();
    expect(await bell()).toBeUndefined();
  });

  test.each([
    ['a draft nobody sent', () => invoice({ scheduled_service_id: visitId, status: 'draft' })],
    ['the draft Billing Recovery just made', async () => disposition('billed', await invoice({ status: 'draft' }))],
    ['a void bill', () => invoice({ scheduled_service_id: visitId, status: 'void' })],
    ['a bill for something else', () => invoice()],
    ['a refunded year', () => prepaidYear('refunded')],
    ['a paid year for another service', () => prepaidYear('paid', { service: 'Lawn Care Program' })],
    ['a year that starts after the visit', () => prepaidYear('paid', { start: etDateString(addETDays(new Date(), 20)) })],
  ])('stays open with %s', async (_name, add) => {
    await add();
    await ring();
    await sweep();
    expect(await bell()).toMatchObject({ done_at: null });
  });
});
