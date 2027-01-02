/**
 * The cash forecast's dues and the visits dues cover, against live Postgres: every member is asked in one read, and each
 * answer is the one the dues run and completion give that member alone. Made-up records, rolled back.
 */
const SKIP = !process.env.DATABASE_URL;

let mockTrx;
jest.mock('../models/db', () => new Proxy((...args) => mockTrx(...args), {
  get(_target, key) {
    const value = mockTrx?.[key];
    return typeof value === 'function' ? value.bind(mockTrx) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');

(SKIP ? describe.skip : describe)('cash forecast dues (live Postgres)', () => {
  const NOW = new Date('2031-01-02T15:00:00Z'); // a Thursday; the 13 weeks end Mar 30, so dues fall on Feb 1 and Mar 1
  let database;
  const add = async (table, row) => (await mockTrx(table).insert(row).returning('id'))[0].id;
  const member = async (name, fields = {}) => {
    const id = await add('customers', {
      first_name: name, last_name: 'Made Up', phone: testPhone(), active: true, billing_mode: 'monthly_membership', waveguard_tier: 'Bronze', monthly_rate: 80, billing_day: 1, autopay_enabled: true, ...fields,
    });
    await add('payment_methods', { customer_id: id, processor: 'stripe', stripe_payment_method_id: `pm_${randomUUID()}`, method_type: 'card', is_default: true, autopay_enabled: true, exp_month: 12, exp_year: 2040 });
    return id;
  };
  const invoice = (customerId, fields) => add('invoices', { customer_id: customerId, token: randomUUID(), invoice_number: `MU-${randomUUID().slice(0, 12)}`, total: 80, ...fields });
  const dues = (month) => JSON.stringify([{ description: 'Made up dues', membership_dues_month: month }]);

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => { mockTrx = await database.transaction(); });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  test('each member gets the dues run\'s answer for each month, from one read of the payments and one of the invoices', async () => {
    const ids = {
      plain: await member('Plain'),
      paidFeb: await member('PaidFeb'),
      billedMar: await member('BilledMar'),
      voided: await member('Voided'),
      prepaid: await member('Prepaid'),
      held: await member('Held'),
      visits: await member('Visits', { autopay_enabled: false }),
    };
    await add('payments', { customer_id: ids.paidFeb, payment_date: '2031-01-02', amount: 80, status: 'paid', metadata: JSON.stringify({ billed_month: '2031-02' }) });
    await invoice(ids.billedMar, { status: 'sent', line_items: dues('2031-03') });
    await invoice(ids.voided, { status: 'void', line_items: dues('2031-03') });
    await add('annual_prepay_terms', {
      customer_id: ids.prepaid, term_start: '2030-03-01', term_end: '2031-02-15', status: 'active', prepay_invoice_id: await invoice(ids.prepaid, { status: 'paid', paid_at: NOW, total: 900 }),
    });
    await add('collections_flags', { customer_id: ids.held, flag: 'collection_hold', reason: 'dispute: made up' });
    const visit = (day, fields = {}) => add('scheduled_services', { customer_id: ids.visits, scheduled_date: day, service_type: 'Quarterly Pest Control Service', status: 'confirmed', is_recurring: true, ...fields });
    const own = await visit('2031-01-10'); // its own dues invoice does not cover it, only the month's other visit
    await visit('2031-01-20');
    await visit('2031-02-10');
    await invoice(ids.visits, { status: 'void', scheduled_service_id: own, line_items: dues('2031-01') });

    const reads = [];
    mockTrx.on('query', (q) => reads.push(q.sql));
    const input = await require('../services/cash-forecast/load').loadForecastInput({
      database: mockTrx, now: NOW, readCashBalances: async () => null, readStripeBalance: async () => ({}),
    });

    const days = (id) => input.dues.filter((d) => d.customerId === id).map((d) => d.day);
    expect(Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, days(id)]))).toEqual({
      plain: ['2031-02-01', '2031-03-01'],
      paidFeb: ['2031-03-01'],
      billedMar: ['2031-02-01'],
      voided: ['2031-02-01', '2031-03-01'],
      prepaid: ['2031-03-01'],
      held: [],
      visits: [], // Auto Pay is off: each month's first visit bills instead
    });
    const booked = (day) => input.booked.filter((v) => v.day === day).map((v) => v.value);
    expect(['2031-01-10', '2031-01-20', '2031-02-10'].map(booked)).toEqual([[80], [0], [80]]);
    // one read for the dues days and one for the visits, however many members there are
    expect(reads.filter((sql) => /billed_month/.test(sql))).toHaveLength(2);
    expect(reads.filter((sql) => /line_items::jsonb @>/.test(sql))).toHaveLength(2);
  });
});
