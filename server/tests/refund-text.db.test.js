/**
 * GATE_REFUND_TEXT (owner 2026-12-24): one text per refund, queued on the scheduled-SMS rail beside the refund email.
 * Real PostgreSQL for the queue and the recheck. Synthetic data only; nothing is sent.
 */
const { randomUUID } = require('crypto');
const knexFactory = require('knex');

let mockDb;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _self, args) => mockDb(...args),
  get: (_target, key) => (typeof mockDb[key] === 'function' ? mockDb[key].bind(mockDb) : mockDb[key]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { _TEMPLATE } = require('../models/migrations/20261224030000_refund_issued_sms_template');
const { countSegments, detectEncoding } = require('../services/messaging/segment-counter');
const { queueRefundText } = require('../services/refund-text');
const registry = require('../services/messaging/deferred-replay-registry');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

test('the wording is one segment and names Waves once', () => {
  const text = _TEMPLATE.body.replace('{first_name}', 'Christopher').replace('{amount}', '1,129.00').replace('{refund_date}', 'September 15, 2026');
  expect(countSegments(text).segmentCount).toBe(1);
  expect(detectEncoding(text).encoding).toBe('GSM_7');
  expect(text.match(/Waves/g)).toHaveLength(1);
});

postgres('queueing the refund text', () => {
  let knex;
  let customer;
  let paymentId;
  const saved = process.env.GATE_REFUND_TEXT;
  beforeAll(() => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    mockDb = knex;
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.GATE_REFUND_TEXT; else process.env.GATE_REFUND_TEXT = saved;
    await knex.destroy();
  });
  beforeEach(async () => {
    process.env.GATE_REFUND_TEXT = 'true';
    [customer] = await knex('customers').insert({ first_name: 'Pat', last_name: 'Synthetic', phone: '+19415550188',
      email: `refund-${randomUUID()}@example.com` }).returning(['id', 'first_name', 'phone']);
    [{ id: paymentId }] = await knex('payments').insert({ customer_id: customer.id, amount: 129, status: 'refunded',
      payment_date: '2026-09-01', metadata: JSON.stringify({}) }).returning('id');
  });
  afterEach(async () => {
    await knex('sms_log').where({ customer_id: customer.id }).del();
    await knex('payments').where({ id: paymentId }).del();
    await knex('customers').where({ id: customer.id }).del();
  });

  const queue = (extra = {}) => queueRefundText({ customerId: customer.id, paymentId, refundId: 're_1', amount: '129.00', refundDate: 'September 15, 2026', ...extra });
  const rows = () => knex('sms_log').where({ customer_id: customer.id }).orderBy('created_at');
  const recheck = async () => registry.recheckDeferredReplay('refund_issued_deferred', (await rows())[0].metadata);

  test('two reports of one refund queue one text; a second refund queues its own', async () => {
    await Promise.all([queue(), queue()]);
    expect(await rows()).toMatchObject([{ status: 'scheduled', message_type: 'refund_issued', to_phone: '+19415550188',
      message_body: 'Hi Pat, Waves refunded $129.00 on September 15, 2026. It can take 5 to 10 business days to reach your account.' }]);
    await queue({ refundId: 're_2', amount: '20' });
    expect(await rows()).toHaveLength(2);
  });

  test('gate off queues nothing and drops a waiting text', async () => {
    await queue();
    expect(await recheck()).toMatchObject({ eligible: true });
    delete process.env.GATE_REFUND_TEXT;
    expect(await recheck()).toMatchObject({ eligible: false });
    await queue({ refundId: 're_2' });
    expect(await rows()).toHaveLength(1);
  });

  test('a refund the bank returned is not announced', async () => {
    await queue();
    await knex('payments').where({ id: paymentId }).update({ metadata: JSON.stringify({ failed_refund_ids: ['re_1'] }) });
    expect(await recheck()).toMatchObject({ eligible: false, reason: 'refund-bounced' });
  });

  test('no phone, no text', async () => {
    await knex('customers').where({ id: customer.id }).update({ phone: '' });
    await queue();
    expect(await rows()).toEqual([]);
  });
});
