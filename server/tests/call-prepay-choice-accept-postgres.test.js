/**
 * The annual-prepay card's tap through PostgreSQL with the REAL accept: converter, invoice and term all run
 * (call-prepay-choice.db.test.js stubs the accept, so it could not see that the accept refused every card).
 * Everything runs inside one transaction that is rolled back. Made-up names, numbers and addresses only. Skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  Object.defineProperty(proxy, 'schema', { get: () => mockConn.schema });
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const db = require('../models/db');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { evaluateCallPrepay, previewTokenOf, acceptCallPrepayChoice } = require('../services/call-prepay-choice');

const HOME = { address_line1: '100 Example Lane', city: 'Sampleton', state: 'FL', zip: '34292' };
const MESSAGE_TABLES = ['sms_log', 'outbox_messages', 'email_messages'];

describeDb('the annual-prepay tap with the real accept (PostgreSQL)', () => {
  const firstVisit = etDateString(addETDays(new Date(), 12));
  const customerId = randomUUID();
  const callId = randomUUID();
  const visitId = randomUUID();
  let database;
  let estimate;
  const messages = () => Promise.all(MESSAGE_TABLES.map(async (table) => Number((await db(table).count('* as n').first()).n)));

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) && !ciTest) throw new Error('Use a private test database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
    mockConn = await database.transaction();
    await db('customers').insert({ id: customerId, first_name: 'Pat', last_name: 'Sampleton', phone: '+19415553177', email: 'pat@example.com', pipeline_stage: 'won', ...HOME });
    const [home] = await db('customer_properties').insert({ customer_id: customerId, is_primary: true, ...HOME }).returning('id');
    [estimate] = await db('estimates').insert({
      customer_id: customerId, property_id: home.id, status: 'viewed', monthly_total: 39.33, annual_total: 472, token: randomUUID(),
      address: '100 Example Lane, Sampleton, FL 34292', expires_at: addETDays(new Date(), 6),
      estimate_data: JSON.stringify({
        recurring: { services: [{ name: 'Pest Control', service: 'pest_control', frequency: 'quarterly', visitsPerYear: 4, price: 118, perApp: 118, annual: 472 }] },
        customerSelection: { frequency: 'quarterly' },
      }),
    }).returning('*');
    await db('call_log').insert({
      id: callId, customer_id: customerId, twilio_call_sid: `CA${callId.replace(/-/g, '')}`, from_phone: '+19415550101', processing_status: 'processed', v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({ meta: { call_summary: 'Wants the yearly plan.' }, service_request: { primary_service_category: 'pest_general', billing_choice: 'annual_prepay' }, scheduling: { status: 'confirmed' } }),
    });
    await db('scheduled_services').insert({
      id: visitId, customer_id: customerId, property_id: home.id, source_call_log_id: callId, scheduled_date: firstVisit, window_start: '11:00', window_end: '12:00',
      service_type: 'Quarterly Pest Control Service', status: 'confirmed', source_action: 'ai_call_pipeline',
      service_address_line1: HOME.address_line1, service_address_city: HOME.city, service_address_state: HOME.state, service_address_zip: HOME.zip,
    });
  });
  afterAll(async () => { await mockConn.rollback(); await database.destroy(); });

  test('accepts the estimate, makes one draft invoice and one unpaid year from the booked visit, and messages nobody', async () => {
    const before = await messages();
    const item = { call_log_id: callId, payload: { customer_id: customerId, estimate_id: estimate.id } };
    const evaluation = await evaluateCallPrepay({ callLogId: callId, customerId });
    const out = await acceptCallPrepayChoice({ item, previewToken: previewTokenOf(evaluation) });

    expect(out).toMatchObject({ ok: true, amount: evaluation.amount });
    expect(await db('estimates').where({ id: estimate.id }).first('status')).toEqual({ status: 'accepted' });
    const invoices = await db('invoices').where({ customer_id: customerId });
    expect(invoices).toEqual([expect.objectContaining({ id: out.invoiceId, status: 'draft', sent_at: null })]);
    expect(Number(invoices[0].total)).toBe(Number(evaluation.amount));
    const terms = await db('annual_prepay_terms').where({ customer_id: customerId });
    expect(terms).toEqual([expect.objectContaining({ status: 'payment_pending', prepay_invoice_id: out.invoiceId })]);
    expect(dateOnlyString(terms[0].term_start)).toBe(firstVisit);
    expect(await db('scheduled_services').where({ id: visitId }).first('source_estimate_id')).toEqual({ source_estimate_id: estimate.id });
    expect(await messages()).toEqual(before);

    // A second tap makes nothing more.
    expect(await acceptCallPrepayChoice({ item, previewToken: previewTokenOf(evaluation) })).toMatchObject({ ok: false });
    expect(await db('invoices').where({ customer_id: customerId })).toHaveLength(1);
  });
});
