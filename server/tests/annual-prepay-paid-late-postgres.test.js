/**
 * An annual prepay plan paid late (#3131 items 3 and 4), on real PostgreSQL: a paid plan with no room left for a visit
 * tells the office once, and a plan created already paid keeps the renewal date its coverage was moved to.
 * Every fixture rolls back. Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString } = require('../utils/datetime-et');
const renewals = require('../services/annual-prepay-renewals');

const SERVICE = 'Quarterly Pest Control Service';
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const ymd = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

(SKIP ? describe.skip : describe)('an annual prepay plan paid late', () => {
  let database; let trx; let customerId;
  const today = etDateString();

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Latepay', active: true,
      phone: '+19415550144', email: `${customerId}@example.invalid`,
    });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  const paidInvoice = async () => {
    const id = randomUUID();
    await trx('invoices').insert({
      id, customer_id: customerId, invoice_number: `QA-${id.slice(0, 8)}`, token: randomUUID(), status: 'paid', paid_at: new Date(),
      total: 400, subtotal: 400, line_items: '[]',
    });
    return id;
  };
  const term = async (fields) => {
    const [row] = await trx('annual_prepay_terms').insert({
      customer_id: customerId, prepay_invoice_id: await paidInvoice(), status: 'active', prepay_amount: 400,
      coverage_service_type: SERVICE, coverage_visit_count: 4, coverage_cadence: 'quarterly', ...fields,
    }).returning('*');
    return row;
  };
  const visits = () => trx('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date');
  const bells = (termId) => trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'annual_prepay_term_id' = ?", [termId]).select('title', 'body');

  // Paid today, 400 days after it was made, when the customer's next year began 20 days ago.
  const paidAfterNextYearBegan = async () => {
    const start = addDays(today, -400);
    const late = await term({ term_start: start, term_end: addDays(start, 364) });
    await term({ term_start: addDays(today, -20), term_end: addDays(today, 344) });
    return late;
  };

  test('no visit fits before the next year: the office is told, once', async () => {
    const late = await paidAfterNextYearBegan();
    await renewals.refreshTermSnapshot(late.id);
    await renewals.refreshTermSnapshot(late.id);
    expect(await visits()).toHaveLength(0);
    expect(await bells(late.id)).toEqual([{
      title: 'Annual prepay: paid visits could not be scheduled',
      body: 'Paid, but 0 of 4 visits are booked and no date fits. Extend the term or book them by hand.',
    }]);
  });

  test('every paid visit is already booked: nothing to tell', async () => {
    const late = await paidAfterNextYearBegan();
    for (const day of [0, 90, 180, 270]) {
      await trx('scheduled_services').insert({
        id: randomUUID(), customer_id: customerId, scheduled_date: addDays(ymd(late.term_start), day), service_type: SERVICE, status: 'completed',
      });
    }
    await renewals.refreshTermSnapshot(late.id);
    expect(await bells(late.id)).toHaveLength(0);
  });

  test('a plan created already paid keeps the renewal date its coverage moved to', async () => {
    const start = addDays(today, -30);
    const created = await renewals.createTermForAnnualPrepay({
      customerId, prepayInvoiceId: await paidInvoice(), planLabel: 'Synthetic plan', monthlyRate: 0, prepayAmount: 400,
      termStart: start, termEnd: addDays(start, 364), coverageServiceType: SERVICE, coverageVisitCount: 4, coverageCadence: 'quarterly',
    });
    expect(await visits()).toHaveLength(4);
    expect(ymd(created.term_end)).toBe(addDays(start, 394));
    const customer = await trx('customers').where({ id: customerId }).first('waveguard_renewal_date');
    expect(ymd(customer.waveguard_renewal_date)).toBe(ymd(created.term_end));
  });
});
