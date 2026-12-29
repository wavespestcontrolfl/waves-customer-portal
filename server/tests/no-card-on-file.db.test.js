// Real migrated PostgreSQL, synthetic records, rolled back. The schedule's red card icon (owner 2026-12-29, "all
// customers"): who has nothing saved that we can charge.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { noCardOnFile } = require('../services/scheduling/day-view-batches');
const { loadBatchStripePaymentMethods } = require('../services/autopay-eligibility');

postgres('no card on file, against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerId;
  // Asked the way each feed asks: one read for the whole day, and one read for one visit. They must agree.
  const icon = async (visit = {}) => {
    const row = { customer_id: customerId, ...visit };
    const batch = loadBatchStripePaymentMethods(trx, [customerId]);
    const answers = await Promise.all([noCardOnFile(trx, row, batch), noCardOnFile(trx, row)]);
    expect(answers[0]).toBe(answers[1]);
    return answers[0];
  };
  const save = (fields) => trx('payment_methods').insert({
    customer_id: customerId, processor: 'stripe', stripe_payment_method_id: `pm_synthetic_${randomUUID().slice(0, 8)}`, ...fields,
  });

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Wallet', email: `${customerId}@example.invalid`, phone: '+19415550123', city: 'Bradenton', zip: '34205' });
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  test('shows for any customer with nothing saved, also when the visit is prepaid or paid in full', async () => {
    expect(await icon()).toBe(true);
    expect(await icon({ billing_mode: 'annual_prepay' })).toBe(true);
    expect(await icon({ prepaid_amount: '400.00', prepaid_method: 'check' })).toBe(true);
  });

  test('goes away once a card is saved, and comes back when it expires', async () => {
    await save({ method_type: 'card', exp_month: '12', exp_year: '2099' });
    expect(await icon()).toBe(false);
    await trx('payment_methods').where({ customer_id: customerId }).update({ exp_year: '2020' });
    expect(await icon()).toBe(true);
  });

  test('a saved bank account counts, until bank payments are blocked for the customer', async () => {
    await save({ method_type: 'us_bank_account' });
    expect(await icon()).toBe(false);
    expect(await icon({ ach_status: 'suspended' })).toBe(true);
  });

  test('never when someone else pays, and never when the wallet cannot be read', async () => {
    expect(await icon({ billed_to_payer_id: 7 })).toBe(false);
    expect(await noCardOnFile(trx, { customer_id: customerId }, Promise.reject(new Error('down')))).toBe(false);
    expect(await icon({ customer_id: null })).toBe(false);
  });
});
