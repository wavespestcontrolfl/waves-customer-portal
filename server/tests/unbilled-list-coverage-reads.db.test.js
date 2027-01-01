// The Follow ups lists ask, for each visit, whether a prepay year or a combined first-application invoice already pays
// for it. Two sets read once for the list skip that question where the answer can only be "no". On real Postgres: the
// lists say the same with the sets and without them (every visit asked), and their reads do not grow with the visits.
// Every fixture rolls back; made-up names and numbers only.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({ executeDashboardTool: jest.fn(), INTERNAL_TEST_CUSTOMERS: [] }));

const Prepay = require('../services/annual-prepay-renewals');
const FirstApplication = require('../services/estimate-first-application-invoice');
const { listUninvoicedLeaks } = require('../routes/admin-billing-recovery');
const { getStaleVisits } = require('../routes/admin-command-center').__private;
const { etDateString } = require('../utils/datetime-et');

const SERVICE = 'Quarterly Pest Control Service';
const day = (ago) => etDateString(new Date(Date.now() - ago * 864e5));

jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('what pays for a visit, asked once for the whole list', () => {
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
  });
  beforeEach(async () => { trx = await database.transaction(); mockConnection = trx; });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const add = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const addCustomer = (extra = {}) => add('customers', { first_name: 'Synthetic', last_name: 'Listcoverage', active: true, phone: testPhone(), ...extra });
  const addVisit = async (customerId, extra = {}) => {
    const visitId = await add('scheduled_services', {
      customer_id: customerId, scheduled_date: day(1), service_type: SERVICE, status: 'completed', estimated_price: 117, completed_at: new Date(Date.now() - 864e5), ...extra,
    });
    if ((extra.status || 'completed') === 'completed') {
      await add('service_records', { customer_id: customerId, scheduled_service_id: visitId, service_date: day(1), service_type: SERVICE, status: 'completed' });
    }
    return visitId;
  };
  const addInvoice = (customerId, extra) => add('invoices', {
    customer_id: customerId, invoice_number: `WPC-TEST-${randomUUID().slice(0, 8)}`, token: randomUUID(), total: 117, subtotal: 117, line_items: '[]', ...extra,
  });
  const addYear = async (customerId, billStatus, status) => add('annual_prepay_terms', {
    customer_id: customerId, prepay_invoice_id: await addInvoice(customerId, { status: billStatus }), status,
    term_start: day(5), term_end: day(-359), first_visit_date: day(5), coverage_service_type: SERVICE, coverage_visit_count: 4, coverage_cadence: 'quarterly', prepay_amount: 400,
  });

  // Two visits of one quote, billed on one invoice that sits on the first of them. `stamped` carries the invoice on both
  // rows; `otherDay` has moved the second visit since.
  async function combinedTrip(billStatus, { stamped = false, otherDay = false, visit = {} } = {}) {
    const customerId = await addCustomer({ billing_mode: 'per_application', per_application_fee: 65 });
    const estimateId = await add('estimates', { customer_id: customerId, status: 'accepted' });
    const first = await addVisit(customerId, { source_estimate_id: estimateId, ...visit });
    const second = await addVisit(customerId, { source_estimate_id: estimateId, estimated_price: null, ...visit, ...(otherDay ? { scheduled_date: day(2) } : {}) });
    const invoiceId = await addInvoice(customerId, {
      scheduled_service_id: first, status: billStatus, title: 'First Service Application',
      notes: 'Auto-generated from accepted estimate. Customer selected pay per application, first application only.',
    });
    if (stamped) await trx('scheduled_services').whereIn('id', [first, second]).update({ first_application_invoice_id: invoiceId });
    return { first, second };
  }

  const withoutTheSets = () => {
    jest.spyOn(Prepay, 'customersWithPrepayYear').mockRejectedValue(new Error('unread'));
    jest.spyOn(FirstApplication, 'visitsWithFirstApplicationCandidate').mockRejectedValue(new Error('unread'));
  };
  const counted = async (run) => {
    let reads = 0;
    const note = () => { reads += 1; };
    trx.on('query', note);
    const answer = await run();
    trx.removeListener('query', note);
    return { answer, reads };
  };

  test('finished visits with no bill: a covered visit stays off the list, and the sets change no answer', async () => {
    const plain = await addVisit(await addCustomer());
    const paid = await addCustomer();
    const paidYear = await addVisit(paid, { annual_prepay_term_id: await addYear(paid, 'paid', 'active'), prepaid_method: 'annual_prepay_invoice', prepaid_amount: 100 });
    const held = await addCustomer();
    const heldYear = await addVisit(held, { paf_held_term_id: await addYear(held, 'sent', 'payment_pending') });
    const sameDay = await combinedTrip('paid');
    const moved = await combinedTrip('paid', { stamped: true, otherDay: true });
    const voided = await combinedTrip('void');
    const refunded = await combinedTrip('refunded');

    const list = await listUninvoicedLeaks(30);
    const leaks = list.leaks.map((v) => v.scheduled_service_id);
    const review = new Map(list.needs_review.map((v) => [v.scheduled_service_id, v.review_reasons]));
    expect(leaks).toContain(plain);
    for (const covered of [paidYear, heldYear, sameDay.second, moved.second]) {
      expect(leaks).not.toContain(covered);
      expect(review.has(covered)).toBe(false);
    }
    expect(review.get(voided.second)).toContain('combined_invoice');
    expect(review.get(refunded.second)).toContain('combined_invoice');

    withoutTheSets();
    expect(await listUninvoicedLeaks(30)).toEqual(list);
  });

  test('finished visits with no bill: ten more visits add no reads', async () => {
    const addPlain = async () => {
      const customerId = await addCustomer({ billing_mode: 'per_application', per_application_fee: 65 });
      await addVisit(customerId, { source_estimate_id: await add('estimates', { customer_id: customerId, status: 'accepted' }), estimated_price: null });
    };
    await addPlain();
    await listUninvoicedLeaks(30);
    const one = await counted(() => listUninvoicedLeaks(30));
    for (let i = 0; i < 10; i += 1) await addPlain();
    const eleven = await counted(() => listUninvoicedLeaks(30));
    const shown = ({ answer }) => answer.leaks.length + answer.needs_review.length;
    expect(shown(eleven)).toBe(shown(one) + 10);
    expect(eleven.reads).toBe(one.reads);
  });

  test('visits left open: a combined invoice still shows on its second visit, and quotes without one add no reads', async () => {
    const open = { status: 'confirmed', completed_at: null };
    const trip = await combinedTrip('paid', { visit: open });
    const now = new Date();
    const before = await counted(() => getStaleVisits(now, {}));
    for (let i = 0; i < 5; i += 1) {
      const customerId = await addCustomer();
      await addVisit(customerId, { ...open, source_estimate_id: await add('estimates', { customer_id: customerId, status: 'accepted' }) });
    }
    const after = await counted(() => getStaleVisits(now, {}));
    expect(after.answer.visits.length).toBe(before.answer.visits.length + 5);
    expect(after.reads).toBe(before.reads);
    expect(after.answer.visits.find((v) => v.sourceRecordId === trip.second).metadata.invoiceStatus).toBe('paid');

    withoutTheSets();
    expect(await getStaleVisits(now, {})).toEqual(after.answer);
  });
});
