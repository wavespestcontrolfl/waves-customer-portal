// Real migrated PostgreSQL, synthetic records, rolled back after every test. New Appointment locks the card ask on for a
// new customer with no card on file who pays their own bill (owner 2026-12-29).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { CONSENT_VERSION } = require('../services/payment-method-consent-text');
const { newCustomerCardAskRequired } = require('../services/new-customer-card-ask');

postgres('who must be asked for a card, against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerId;
  const required = (id = customerId) => newCustomerCardAskRequired(id, { database: trx });
  const visit = (status) => trx('scheduled_services').insert({ customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'Synthetic Pest Control', status });

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    process.env.GATE_NEW_CUSTOMER_CARD_ASK = 'true';
    trx = await database.transaction();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Newcomer', email: `${customerId}@example.invalid`, phone: '+19415550123', city: 'Bradenton', zip: '34205' });
  });
  afterEach(async () => {
    delete process.env.GATE_NEW_CUSTOMER_CARD_ASK;
    await trx.rollback();
  });
  afterAll(() => database.destroy());

  test('a new customer with no card, also with their first visit already booked, and one not saved yet', async () => {
    expect(await required()).toBe(true);
    await visit('confirmed');
    expect(await required()).toBe(true);
    expect(await required(null)).toBe(true);
  });

  test('nobody while the gate is off', async () => {
    delete process.env.GATE_NEW_CUSTOMER_CARD_ASK;
    expect(await required()).toBe(false);
    expect(await required(null)).toBe(false);
  });

  test('not a customer who has had a visit', async () => {
    await visit('completed');
    expect(await required()).toBe(false);
  });

  test('not a customer whose bill goes to someone else', async () => {
    const [payer] = await trx('payers').insert({ display_name: 'Synthetic Property Manager', ap_email: `${randomUUID()}@example.invalid`, active: true }).returning('id');
    await trx('customers').where({ id: customerId }).update({ payer_id: payer.id });
    expect(await required()).toBe(false);
  });

  test('not a customer with a saved card they agreed to have charged, until it expires', async () => {
    const pm = `pm_synthetic_${customerId.slice(0, 8)}`;
    await trx('payment_methods').insert({ customer_id: customerId, processor: 'stripe', method_type: 'card', stripe_payment_method_id: pm, exp_month: '12', exp_year: '2099' });
    await trx('payment_method_consents').insert({ customer_id: customerId, stripe_payment_method_id: pm, source: 'appointment_card_request', consent_text_version: CONSENT_VERSION, consent_text_snapshot: 'synthetic' });
    expect(await required()).toBe(false);
    await trx('payment_methods').where({ customer_id: customerId }).update({ exp_year: '2020' });
    expect(await required()).toBe(true);
  });

  test('nobody when the answer cannot be read', async () => {
    expect(await newCustomerCardAskRequired(customerId, { database: () => { throw new Error('down'); } })).toBe(false);
  });
});
