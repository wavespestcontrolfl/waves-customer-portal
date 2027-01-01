// What Stripe kept of each visit's payment (services/visit-fees.js), against real PostgreSQL, one rolled-back transaction per test.
// All names and numbers are synthetic. CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getRealMargins } = require('../services/real-margins');
const { feesByVisit, split } = require('../services/visit-fees');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');
const PEST = 'Quarterly Pest Control Service';

describe('splitting a fee', () => {
  const parts = (...weights) => weights.map((weight, id) => ({ id, weight }));
  const centsOf = (shares) => shares.map(({ cents }) => cents);

  it.each([
    [100, parts(1, 1, 1), null, [33, 34, 33]], [344, parts(5000, 15000), null, [86, 258]], [5, parts(0, 0), null, [3, 2]],
    [-7, parts(3, 1), null, [-5, -2]], [1000, parts(1, 1), 4, [250, 250]],
  ])('%s cents', (total, list, whole, expected) => expect(centsOf(split(total, list, whole))).toEqual(expected));

  it('always adds up to the charge', () => {
    for (let total = -50; total < 400; total += 7) expect(centsOf(split(total, parts(3333, 1, 9999, 4750))).reduce((a, b) => a + b, 0)).toBe(total);
  });
});

postgres('the fee of a visit (live Postgres)', () => {
  let database;
  let trx;
  let customerId;
  const rows = [];
  let serial = 0;
  const next = (kind) => `${kind}_fee_test_${(serial += 1)}`;

  const visit = async (date, billed, scheduled = {}) => {
    const id = randomUUID();
    await trx('scheduled_services').insert({ id, customer_id: customerId, scheduled_date: date, service_type: PEST, status: 'completed', ...scheduled });
    const [{ id: cost }] = await trx('job_costs').insert({
      scheduled_service_id: id, customer_id: customerId, service_date: date, service_type: PEST,
      products_cost: 0, labor_cost: 0, drive_cost: 0, total_cost: 0, revenue: billed, products_used: '[]',
    }).returning('id');
    rows.push({ id: cost, scheduled_service_id: id, customer_id: customerId, revenue: billed });
    return id;
  };
  const bill = async (over = {}) => {
    const id = randomUUID();
    const invoice = { id, token: id.replace(/-/g, ''), invoice_number: next('TST'), customer_id: customerId, status: 'paid', payment_method: 'card', total: 100, ...over };
    await trx('invoices').insert({ ...invoice, line_items: JSON.stringify(over.line_items || []) });
    return invoice;
  };
  // One charge over its bills: [invoice, amount] each. `fee` null: Stripe has not reported it.
  const pay = async (bills, { fee, type = 'charge', surcharge = 0, refundedSurcharge = 0, linked = true, status = 'paid' }) => {
    const intent = next('pi');
    const ids = [];
    for (const [i, [invoice, amount]] of bills.entries()) {
      const id = randomUUID();
      ids.push(id);
      await trx('payments').insert({
        id, customer_id: customerId, payment_date: '2026-12-10', amount, status, description: 'Test', metadata: JSON.stringify({ invoice_id: invoice?.id }), processor: 'stripe', stripe_payment_intent_id: intent,
        surcharge_amount_cents: i ? 0 : surcharge, refunded_surcharge_cents: i ? 0 : refundedSurcharge,
      });
    }
    if (fee == null) return;
    await trx('stripe_payout_transactions').insert({
      stripe_txn_id: next('txn'), type, amount: bills.reduce((total, [, amount]) => total + amount, 0), fee, payment_id: linked ? ids[0] : null,
      description: bills.length > 1 ? 'Combined' : `Invoice ${bills[0][0]?.invoice_number} — on file`,
    });
  };
  const read = async () => {
    const fees = await feesByVisit(trx, rows);
    return rows.map(({ id }) => { const { cents, known } = fees.get(id); return known ? cents : 'not known'; });
  };

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's: the managed runner sets both marks and names
    // the database after the worktree id. Or CI's database.
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    // The driver copies every query parameter of a connection string into its settings: refuse a URL with a query
    // and build the pool from the parts this guard read.
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: {
        host: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        user: decodeURIComponent(target.username) || undefined,
        password: decodeURIComponent(target.password) || undefined,
        database: target.pathname.slice(1),
      },
      pool: { min: 0, max: 2 },
    });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    rows.length = 0;
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Fee', last_name: 'Synthetic', phone: '+15550100177' }).returning('id');
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  it('is the fee Stripe reported, less the surcharge the customer paid', async () => {
    const [plain, surcharged, refunded] = [await visit('2026-12-01', 100), await visit('2026-12-02', 105.3), await visit('2026-12-03', 105.3)];
    await pay([[await bill({ scheduled_service_id: plain }), 100]], { fee: 3.2 });
    await pay([[await bill({ scheduled_service_id: surcharged }), 108.35]], { fee: 3.44, surcharge: 305 });
    await pay([[await bill({ scheduled_service_id: refunded }), 108.35]], { fee: 3.44, surcharge: 305, refundedSurcharge: 305, status: 'refunded' });
    expect(await read()).toEqual([320, 39, 344]);
  });

  it('a bank payment is found by the number of its bill, and only at the amount paid', async () => {
    const [found, other] = [await visit('2026-12-01', 117), await visit('2026-12-02', 90)];
    await pay([[await bill({ scheduled_service_id: found, payment_method: 'us_bank_account' }), 117]], { fee: 0.94, type: 'payment', linked: false });
    const second = await bill({ scheduled_service_id: other, payment_method: 'us_bank_account' });
    await pay([[second, 90]], { fee: null });
    await trx('stripe_payout_transactions').insert({ stripe_txn_id: next('txn'), type: 'payment', amount: 55, fee: 0.44, description: `Invoice ${second.invoice_number} — on file` });
    expect(await read()).toEqual([94, 'not known']);
  });

  it('one charge over two bills, and one bill over two visits, add up to the fee', async () => {
    const [alone, first, second] = [await visit('2026-12-01', 50), await visit('2026-12-02', 50), await visit('2026-12-02', 100)];
    const shared = await bill({ scheduled_service_id: first, line_items: [{ description: 'Pest', amount: 50, scheduled_service_id: first }, { description: 'Lawn', amount: 100, scheduled_service_id: second }] });
    await pay([[await bill({ scheduled_service_id: alone }), 50], [shared, 150]], { fee: 6.11 });
    const fees = await read();
    expect(fees).toEqual([153, 153, 305]);
    expect(fees.reduce((total, fee) => total + fee, 0)).toBe(611);
  });

  it('a first bill that covers two visits shares its fee, though it names only one', async () => {
    const [{ id: estimate }] = await trx('estimates').insert({ customer_id: customerId, token: next('est'), status: 'accepted' }).returning('id');
    const sold = { source_estimate_id: estimate, is_recurring: true };
    const [first, beside] = [await visit('2026-12-02', 50, sold), await visit('2026-12-02', 100, sold)];
    const shared = await bill({ scheduled_service_id: first });
    await trx('scheduled_services').whereIn('id', [first, beside]).update({ first_application_invoice_id: shared.id });
    const own = await visit('2026-12-09', 80, sold); // a later visit of the same estimate, on its own bill
    await pay([[shared, 150]], { fee: 4.5 });
    await pay([[await bill({ scheduled_service_id: own }), 80]], { fee: 2.62 });
    expect(await read()).toEqual([150, 300, 262]);
  });

  it('a cost that names only the record of its visit has the fee, once', async () => {
    const id = await visit('2026-12-01', 100);
    const [{ id: record }] = await trx('service_records').insert({ customer_id: customerId, scheduled_service_id: id, service_date: '2026-12-01', service_type: PEST, status: 'completed' }).returning('id');
    await pay([[await bill({ scheduled_service_id: id }), 100]], { fee: 3.2 });
    const byRecord = { id: randomUUID(), service_record_id: record, customer_id: customerId, revenue: 100 };
    const both = await feesByVisit(trx, [byRecord, ...rows]);
    expect([both.get(byRecord.id).cents, both.get(rows[0].id).cents]).toEqual([0, 320]);
    expect((await feesByVisit(trx, [byRecord])).get(byRecord.id)).toEqual({ cents: 320, known: true });
  });

  it('a paid year is spread over every visit it was sold with', async () => {
    const termInvoice = await bill({ total: 400 });
    const [{ id: term }] = await trx('annual_prepay_terms').insert({
      customer_id: customerId, prepay_invoice_id: termInvoice.id, prepay_amount: 400, term_start: '2026-11-01', term_end: '2027-10-31', status: 'active', coverage_visit_count: 4,
    }).returning('id');
    await visit('2026-11-02', 100, { annual_prepay_term_id: term });
    await visit('2026-12-02', 100, { annual_prepay_term_id: term });
    await pay([[termInvoice, 400]], { fee: 11.9 });
    expect(await read()).toEqual([298, 297]);
  });

  it('is nothing for a bill not paid, or paid off Stripe, and not known where it cannot be told', async () => {
    await bill({ scheduled_service_id: await visit('2026-12-01', 80), status: 'sent', payment_method: null });
    await bill({ scheduled_service_id: await visit('2026-12-02', 80), payment_method: 'check' });
    await bill({ scheduled_service_id: await visit('2026-12-03', 80) }); // says card, and no charge is on file
    await pay([[await bill({ scheduled_service_id: await visit('2026-12-04', 80) }), 80]], { fee: null }); // not reported yet
    await visit('2026-12-05', 80); // no bill
    await visit('2026-12-06', 0); // free
    expect(await read()).toEqual([0, 0, 'not known', 'not known', 'not known', 0]);
  });

  it('Margins takes it off both columns as a part of its own, and still adds up', async () => {
    const before = await getRealMargins(trx, { months: 3, now: NOW });
    await pay([[await bill({ scheduled_service_id: await visit('2026-12-01', 100) }), 100]], { fee: 3.2 });
    await visit('2026-12-02', 100);
    const after = await getRealMargins(trx, { months: 3, now: NOW });
    const own = (margins) => margins.services.find(({ key }) => key === 'pest');
    expect(own(after).fees - own(before).fees).toBeCloseTo(3.2);
    expect(own(after).feesUnknown - own(before).feesUnknown).toBe(1);
    expect(own(after).other).toBe(own(before).other);
    const { billed, products, other, fees, buyer } = own(after);
    expect(buyer.cost).toBeCloseTo(buyer.labor + buyer.drive + products + other + fees);
    expect(buyer.kept).toBeCloseTo(billed - buyer.cost);
    expect(after.reconciled).toBe(true);
  });
});
