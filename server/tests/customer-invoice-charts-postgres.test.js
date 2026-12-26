// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// The Dashboard tabs in Customers and Invoices.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// Far enough ahead that no seeded row is near it.
const NOW = new Date('2031-07-21T15:00:00Z');

postgres('customer and invoice charts against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerCharts;
  let invoiceCharts;
  let phones = 0;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    ({ customerCharts } = require('../services/customer-charts'));
    ({ invoiceCharts } = require('../services/invoice-charts'));
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(async () => {
    await trx.rollback();
    require('../models/db').connection = database;
  });
  afterAll(() => database.destroy());

  const customer = async (fields) => {
    phones += 1;
    const [{ id }] = await trx('customers').insert({
      first_name: 'Sample', last_name: 'Customer', phone: `fx-charts-${phones}`, active: true, pipeline_stage: 'active_customer', waveguard_tier: 'Bronze', monthly_rate: 50, ...fields,
    }).returning('id');
    return id;
  };
  const member = async (joined, fields = {}) => {
    const id = await customer({ member_since: joined, ...fields });
    await trx('scheduled_services').insert({ customer_id: id, scheduled_date: joined, service_type: 'Pest Control Visit', status: 'completed', is_recurring: true });
  };
  const former = (left, reason) => ({ active: false, pipeline_stage: 'churned', monthly_rate: null, waveguard_tier: null, churn_mrr: 30, churned_at: left, churn_reason_code: reason });

  test('counts plans joined and left in each month, and gives every one that left a reason', async () => {
    await member('2031-07-21');
    await member('2031-02-01', former('2031-02-28', 'moving'));
    await member('2031-02-10', former('2031-07-05', null));
    await member('2030-01-10', former('2031-01-31', 'price')); // the day before the period
    const feed = await customerCharts('6m', NOW);
    expect(feed.buckets.map((b) => [b.start, b.joined, b.left])).toEqual([
      ['2031-02-01', 2, 1], ['2031-03-01', 0, 0], ['2031-04-01', 0, 0], ['2031-05-01', 0, 0], ['2031-06-01', 0, 0], ['2031-07-01', 1, 1],
    ]);
    expect(feed.reasons).toEqual(expect.arrayContaining([{ label: 'Moving away', customers: 1 }, { label: 'No reason given', customers: 1 }]));
    expect(feed.reasons).toHaveLength(2);
    // Two joined in February: one left inside 90 days, one after. July's have not had their 90 days.
    expect(feed.stayed.at(-1)).toEqual({ month: '2031-02-01', joined: 2, kept: 1, pct: 50 });
  });

  test('a past period stops at its last day', async () => {
    await member('2029-05-01', former('2030-12-31', 'price'));
    await member('2029-05-01', former('2031-01-01', 'moving'));
    const feed = await customerCharts('last_year', NOW);
    expect(feed.reasons).toEqual([{ label: 'Price', customers: 1 }]);
    expect(feed.buckets.at(-1)).toMatchObject({ start: '2030-12-01', left: 1 });
  });

  test('a resend does not move the first send', async () => {
    const id = await customer({});
    const [{ id: invoiceId }] = await trx('invoices').insert({
      customer_id: id, invoice_number: 'FX-CHARTS-RESENT', token: 'fx-charts-resent', title: 'Synthetic', status: 'paid', subtotal: 100, total: 100, line_items: '[]',
      sent_at: '2031-07-20T15:00:00Z', email_sent_at: '2031-07-20T15:00:00Z', paid_at: '2031-07-21T14:00:00Z',
    }).returning('id');
    await trx('activity_log').insert(['2031-07-01T14:00:00Z', '2031-07-20T15:00:00Z'].map((at) => ({
      customer_id: id, action: 'invoice_sent', description: 'Synthetic', metadata: JSON.stringify({ invoiceId }), created_at: at,
    })));
    expect((await invoiceCharts('6m', NOW)).buckets.at(-1)).toMatchObject({ paid: 1, days: 20 });
  });

  test('times each paid invoice from its first send, in the Eastern month it was paid', async () => {
    const id = await customer({});
    let n = 0;
    const invoice = (fields) => ({ customer_id: id, invoice_number: `FX-CHARTS-${n += 1}`, token: `fx-charts-${n}`, title: 'Synthetic', status: 'paid', subtotal: 100, total: 100, line_items: '[]', ...fields });
    await trx('invoices').insert([
      invoice({ sms_sent_at: '2031-07-01T15:00:00Z', sent_at: '2031-07-03T15:00:00Z', paid_at: '2031-07-05T15:00:00Z' }),
      invoice({ sent_at: '2031-07-10T15:00:00Z', paid_at: '2031-07-10T14:00:00Z' }), // paid just before the send was stamped
      invoice({ sent_at: '2031-06-29T03:00:00Z', paid_at: '2031-07-01T03:00:00Z' }), // 11 PM Eastern on June 30
      invoice({ paid_at: '2031-07-11T15:00:00Z' }), // never sent
      invoice({ sent_at: '2031-07-01T15:00:00Z', paid_at: '2031-07-20T15:00:00Z', archived_at: '2031-07-20T15:00:00Z' }),
      invoice({ status: 'void', sent_at: '2031-07-01T15:00:00Z', paid_at: '2031-07-20T15:00:00Z' }),
    ]);
    const before = (await invoiceCharts('6m', NOW)).aging.over_90;
    await trx('invoices').insert(invoice({ status: 'sent', sent_at: '2020-01-01T15:00:00Z', due_date: '2020-01-31' }));
    const feed = await invoiceCharts('6m', NOW);
    expect(feed.buckets.map((b) => [b.start, b.paid, b.days])).toEqual([
      ['2031-02-01', 0, null], ['2031-03-01', 0, null], ['2031-04-01', 0, null], ['2031-05-01', 0, null], ['2031-06-01', 1, 2], ['2031-07-01', 2, 2],
    ]);
    expect(feed.aging.over_90 - before).toBe(100);
  });
});
