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

  it('a fee Stripe reported once is not counted for two bank payments of the same amount', async () => {
    const own = await bill({ scheduled_service_id: await visit('2026-12-01', 100), payment_method: 'us_bank_account' });
    await pay([[own, 100]], { fee: 0.8, type: 'payment', linked: false, status: 'disputed' });
    await pay([[own, 100]], { fee: null, status: 'processing' }); // collected again after the dispute, and not reported yet
    expect(await read()).toEqual(['not known']);
    await trx('stripe_payout_transactions').insert({ stripe_txn_id: next('txn'), type: 'payment', amount: 100, fee: 0.8, description: `Invoice ${own.invoice_number} — on file` });
    expect(await read()).toEqual([160]);
  });

  it('a fee that could be of either of two payments is known for neither', async () => {
    const [one, other] = [await visit('2026-12-01', 160), await visit('2026-12-02', 40)];
    const [both, second] = [await bill({ scheduled_service_id: one, payment_method: 'us_bank_account' }), await bill({ scheduled_service_id: other, payment_method: 'us_bank_account' })];
    await pay([[both, 100]], { fee: 0.8, type: 'payment', linked: false });
    await pay([[both, 60], [second, 40]], { fee: null }); // one payment of the same amount, over two bills
    expect(await read()).toEqual(['not known', 'not known']);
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

  it.each([
    ['stamped with the first bill shares its fee too', true, [150, 388]],
    ['not stamped with it, on the same day, keeps to its own bill', false, [450, 88]],
  ])('a visit that also has a bill of its own and is %s', async (_name, stamped, expected) => {
    const [{ id: estimate }] = await trx('estimates').insert({ customer_id: customerId, token: next('est'), status: 'accepted' }).returning('id');
    const sold = { source_estimate_id: estimate, is_recurring: true };
    const [first, beside] = [await visit('2026-12-02', 50, sold), await visit('2026-12-02', 100, sold)];
    const shared = await bill({ scheduled_service_id: first, title: 'First application', notes: 'Auto-generated from accepted estimate #1. Customer selected pay per application.' });
    if (stamped) await trx('scheduled_services').whereIn('id', [first, beside]).update({ first_application_invoice_id: shared.id });
    await pay([[shared, 150]], { fee: 4.5 });
    await pay([[await bill({ scheduled_service_id: beside }), 20]], { fee: 0.88 });
    expect(await read()).toEqual(expected);
  });

  it('finds the first bill of many visits in rows already read, and the same one the lookup of a single visit finds', async () => {
    const { findFirstApplicationInvoiceForEstimateService: one, findFirstApplicationInvoicesForVisits: many } = require('../services/estimate-first-application-invoice');
    const accepted = { title: 'First application', notes: 'Auto-generated from accepted estimate #1. Customer selected pay per application.' };
    const estimateOf = async () => (await trx('estimates').insert({ customer_id: customerId, token: next('est'), status: 'accepted' }).returning('id'))[0].id;
    const stamp = (ids, invoice) => trx('scheduled_services').whereIn('id', ids).update({ first_application_invoice_id: invoice.id });
    const pair = async (date, besideDate = date) => {
      const sold = { source_estimate_id: await estimateOf(), is_recurring: true };
      return [await visit(date, 50, sold), await visit(besideDate, 100, sold)];
    };
    const [byDay] = await pair('2026-12-02');
    await bill({ scheduled_service_id: byDay, ...accepted });
    const [plain] = await pair('2026-12-03');
    await bill({ scheduled_service_id: plain }); // not the bill of an accepted estimate
    const [moved, movedBeside] = await pair('2026-12-04', '2026-12-09');
    await stamp([moved, movedBeside], await bill({ scheduled_service_id: moved }));
    const [voided, voidedBeside] = await pair('2026-12-05', '2026-12-10');
    await stamp([voided, voidedBeside], await bill({ scheduled_service_id: voided, status: 'void' }));
    await bill({ scheduled_service_id: voided, ...accepted }); // its replacement
    const [refunded] = await pair('2026-12-06');
    await bill({ scheduled_service_id: refunded, status: 'refunded', ...accepted, created_at: '2026-12-06T12:00:00Z' });
    await bill({ scheduled_service_id: refunded, ...accepted, created_at: '2026-12-07T12:00:00Z' });
    const [cancelled] = await pair('2026-12-07');
    await bill({ scheduled_service_id: cancelled, status: 'cancelled', ...accepted, line_items: [{ description: 'One-time setup fee', amount: 99, quantity: 1 }] });
    await pair('2026-12-08'); // no bill at all
    await visit('2026-12-02', 70); // no estimate

    const visits = await trx('scheduled_services').where({ customer_id: customerId }).orderBy(['scheduled_date', 'id']);
    const invoices = await trx('invoices').where({ customer_id: customerId }).orderBy('id');
    const found = many(visits, { visits, invoices });
    const idsOf = (result) => result && [result.invoice, result.liveBeside, result.canceledSetupFee].map((invoice) => invoice?.id || null);
    const nothing = { invoice: null, liveBeside: null };
    for (const row of visits) expect(idsOf(found.get(row.id) || nothing)).toEqual(idsOf(await one(row, trx)));
    expect(visits.filter((row) => found.get(row.id)?.invoice)).toHaveLength(8); // by day, moved, voided and refunded, two visits each
  });

  it('a disputed saved-card payment whose bill was opened again is found by the bill the dispute wrote down', async () => {
    const shared = await bill({ scheduled_service_id: await visit('2026-12-01', 100), status: 'sent', payment_method: null });
    await pay([[shared, 100]], { fee: 3.2, status: 'disputed' });
    await trx('payments').where({ customer_id: customerId }).update({ metadata: JSON.stringify({ dispute_invoice_id: shared.id }) });
    expect(await read()).toEqual([320]);
  });

  it('reads the bills and the visits of the customers once, a first bill and a statement included', async () => {
    const [{ id: estimate }] = await trx('estimates').insert({ customer_id: customerId, token: next('est'), status: 'accepted' }).returning('id');
    const sold = { source_estimate_id: estimate, is_recurring: true };
    const first = await visit('2026-12-02', 50, sold);
    await visit('2026-12-02', 100, sold);
    const [{ id: payer }] = await trx('payers').insert({ display_name: 'Sample Payer' }).returning('id');
    const [{ id: statement }] = await trx('payer_statements').insert({ payer_id: payer, token: next('stmt'), period_start: '2026-12-01', period_end: '2026-12-31', terms_snapshot: 30, status: 'paid', payment_method: 'card' }).returning('id');
    await bill({ scheduled_service_id: first, payer_statement_id: statement });
    const queries = [];
    const note = ({ sql }) => queries.push(sql);
    trx.on('query', note);
    await feesByVisit(trx, rows);
    trx.removeListener('query', note);
    for (const table of ['invoices', 'scheduled_services']) expect(queries.filter((sql) => sql.includes(`from "${table}"`))).toHaveLength(1);
  });

  it('asks no more of the database when there are more visits to match', async () => {
    const reads = async () => {
      let count = 0;
      const add = () => { count += 1; };
      trx.on('query', add);
      await feesByVisit(trx, rows);
      trx.removeListener('query', add);
      return count;
    };
    const [{ id: estimate }] = await trx('estimates').insert({ customer_id: customerId, token: next('est'), status: 'accepted' }).returning('id');
    const sold = { source_estimate_id: estimate, is_recurring: true };
    await visit('2026-12-02', 50, sold);
    const few = await reads();
    for (let day = 10; day < 30; day += 1) await visit(`2026-12-${day}`, 50, sold);
    expect(await reads()).toBe(few);
  });

  describe('a bill paid through a payer statement', () => {
    const statement = async (method) => {
      const [{ id: payer }] = await trx('payers').insert({ display_name: 'Sample Payer' }).returning('id');
      const [{ id }] = await trx('payer_statements').insert({ payer_id: payer, token: next('stmt'), period_start: '2026-12-01', period_end: '2026-12-31', terms_snapshot: 30, status: 'paid', payment_method: method }).returning('id');
      const on = (scheduled_service_id, total, over = {}) => bill({ scheduled_service_id, total, payer_statement_id: id, payment_method: null, ...over });
      const payment = async ({ amount, fee, linked = true, surcharge = 0, type = 'charge' }) => {
        const paymentId = randomUUID();
        await trx('payments').insert({ id: paymentId, customer_id: null, payer_id: payer, statement_id: id, payment_date: '2026-12-10', amount, status: 'paid', description: 'Test', processor: 'stripe', stripe_payment_intent_id: next('pi'), surcharge_amount_cents: surcharge });
        if (fee != null) await trx('stripe_payout_transactions').insert({ stripe_txn_id: next('txn'), type, amount, fee, payment_id: linked ? paymentId : null, description: `Waves statement S-${id}` });
      };
      return { on, payment };
    };

    it('has its share of the fee by total, whoever the other bills are for', async () => {
      const { on, payment } = await statement('card');
      await on(await visit('2026-12-01', 50), 50);
      const [{ id: other }] = await trx('customers').insert({ first_name: 'Other', last_name: 'Synthetic', phone: '+15550100178' }).returning('id');
      await on(null, 150, { customer_id: other });
      await payment({ amount: 206, fee: 10, surcharge: 600 });
      expect(await read()).toEqual([100]); // $4 over $200 of bills
    });

    it('is found by the number of the statement when a bank payment has no link', async () => {
      const { on, payment } = await statement('us_bank_account');
      await on(await visit('2026-12-01', 50), 50);
      await payment({ amount: 50, fee: 0.4, linked: false, type: 'payment' });
      expect(await read()).toEqual([40]);
    });

    it.each(['refunded', 'disputed'])('keeps its fee when the payment is %s and the bill is a draft again', async (status) => {
      const { on, payment } = await statement('card');
      await on(await visit('2026-12-01', 50), 50);
      await payment({ amount: 50, fee: 1.8 });
      await trx('payments').update({ status });
      await trx('payer_statements').update({ status: 'sent', paid_at: null });
      await trx('invoices').update({ status: 'draft', paid_at: null });
      expect(await read()).toEqual([180]);
    });

    it('has no fee while it waits on a statement nobody paid', async () => {
      const { on } = await statement(null);
      await on(await visit('2026-12-01', 50), 50, { status: 'draft' });
      expect(await read()).toEqual([0]);
    });

    it.each([
      ['not known while Stripe has not reported it', 'card', { amount: 50, fee: null }, 'not known'],
      ['not known with no charge on file', 'card', null, 'not known'],
      ['nothing when it was paid by check', 'check', null, 0],
    ])('is %s', async (_why, method, paid, expected) => {
      const { on, payment } = await statement(method);
      await on(await visit('2026-12-01', 50), 50);
      if (paid) await payment(paid);
      expect(await read()).toEqual([expected]);
    });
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
