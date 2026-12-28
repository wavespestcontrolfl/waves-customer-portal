/**
 * Two Stripe events whose safety net failed silently (sweep #9375 B5), on real PostgreSQL: a payment dispute whose
 * office alert could not be saved, and a cleared bank payment whose reset of the blocked bank could not be saved.
 * Both now fail the event, so Stripe sends it again, and the second delivery repairs it.
 * Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
// A fake Stripe client: it needs a key to be built, and no call leaves this machine.
jest.mock('../config/stripe-config', () => ({ ...jest.requireActual('../config/stripe-config'), secretKey: 'synthetic' }));
const mockIntent = jest.fn();
const mockCharge = jest.fn(async () => ({ amount: 10000 }));
jest.mock('stripe', () => jest.fn(() => ({
  paymentIntents: { retrieve: (...args) => mockIntent(...args) },
  charges: { retrieve: (...args) => mockCharge(...args) },
})));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('Stripe events whose safety net must not fail silently', () => {
  let db; let webhook; let StripeService; let Notifications;
  let customerId; let ids; let payerId; let statementId;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    db = require('../models/db');
    StripeService = require('../services/stripe');
    Notifications = require('../services/notification-service');
    webhook = require('../routes/stripe-webhook');
  });
  afterAll(async () => { await db.destroy(); });

  beforeEach(async () => {
    const tag = randomUUID();
    ids = { pi: `pi_${tag}`, charge: `ch_${tag}`, dispute: `dp_${tag}` };
    customerId = randomUUID(); payerId = null; statementId = null;
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', email: `${customerId}@example.invalid`,
      phone: '+19415550143', address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true,
      pipeline_stage: 'active_customer', ach_status: 'suspended', ach_failure_count: 2,
    });
    intentMetadata({});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await alerts().del();
    await db('stripe_orphan_charges').where({ stripe_charge_id: ids.charge }).del();
    await db('payments').where({ stripe_charge_id: ids.charge }).del();
    await db('ach_failure_log').where({ customer_id: customerId }).del();
    await db('invoices').where({ customer_id: customerId }).del();
    if (statementId) await db('payer_statements').where({ id: statementId }).del();
    if (payerId) await db('payers').where({ id: payerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  const alerts = () => db('notifications').where({ recipient_type: 'admin', category: 'dispute' })
    .whereRaw("metadata->>'dedupeKey' = ?", [`dispute-opened:${ids.dispute}`]);
  function intentMetadata(metadata) {
    const intent = { id: ids.pi, amount: 10000, amount_received: 10000, metadata };
    mockIntent.mockResolvedValue(intent);
    jest.spyOn(StripeService, 'retrievePaymentIntent').mockResolvedValue(intent);
  }
  const opened = (over = {}) => webhook._handleDisputeCreated({
    id: ids.dispute, charge: ids.charge, payment_intent: ids.pi, amount: 10000, reason: 'product_not_received', status: 'needs_response',
    evidence_details: { due_by: Date.UTC(2027, 0, 12, 17) / 1000 }, ...over,
  });
  // The shape notifyAdmin has when its insert fails: it swallows the error and returns null.
  const alertInsertFailsOnce = () => jest.spyOn(Notifications, 'writeAdmin').mockResolvedValueOnce(null);
  const payment = (fields = {}) => db('payments').insert({
    customer_id: customerId, processor: 'stripe', payment_date: '2026-12-01', amount: 100, status: 'paid',
    stripe_payment_intent_id: ids.pi, stripe_charge_id: ids.charge, ...fields,
  });
  const invoice = async (fields = {}) => {
    const id = randomUUID();
    await db('invoices').insert({
      id, customer_id: customerId, invoice_number: `QA-${id.slice(0, 8)}`, token: randomUUID(), status: 'paid',
      subtotal: 100, tax_amount: 0, total: 100, line_items: '[]', stripe_payment_intent_id: ids.pi, ...fields,
    });
    return id;
  };
  const invoiceNow = (id) => db('invoices').where({ id }).first('status', 'total', 'stripe_payment_intent_id');

  const paidStatement = async () => {
    const [payer] = await db('payers').insert({ display_name: 'QA Builders', payment_terms: 'net30', active: true }).returning('id');
    payerId = payer.id;
    const [row] = await db('payer_statements').insert({
      payer_id: payerId, period_start: '2026-11-01', period_end: '2026-11-30', status: 'paid', terms_snapshot: 'net30',
      total: 100, subtotal: 100, invoice_count: 1, token: randomUUID(), stripe_payment_intent_id: ids.pi,
    }).returning('id');
    statementId = row.id;
    await payment({ customer_id: null, payer_id: payerId, statement_id: statementId });
  };
  const combined = (fields = {}) => payment({ metadata: JSON.stringify({ combined_payment: true }), ...fields });

  test.each([
    ['a paid invoice', async () => { await invoice(); await payment(); }, {}, 'Charge: '],
    ['a no-show fee', async () => { intentMetadata({ purpose: 'appointment_card_no_show_fee', waves_customer_id: customerId }); }, {}, 'no-show fee was disputed'],
    // The first delivery reopened the statement, so the second finds only the disputed payment.
    ['a payer statement', paidStatement, {}, 'Charge: '],
    ['a combined balance payment', combined, {}, '1 invoices reopened'],
    ['part of a combined balance payment', combined, { amount: 4000 }, 'withdrew $40.00 of a $100.00 combined charge'],
    ['a combined payment that has not settled', async () => { intentMetadata({ combined_allocation: '1', waves_customer_id: customerId }); }, {}, 'Settlement is fenced'],
    ['part of a combined payment that has not settled', async () => { intentMetadata({ combined_allocation: '1' }); }, { amount: 4000 }, 'withdrew $40.00 of unsettled combined PI'],
  ])('dispute on %s: a lost alert fails the event, the next delivery raises it, and a third stays quiet', async (_name, setUp, over, detail) => {
    await setUp();
    alertInsertFailsOnce();
    await expect(opened(over)).rejects.toThrow('dispute alert failed to save');
    expect(await alerts()).toHaveLength(0);

    await opened(over);
    await opened(over);
    const [alert, ...more] = await alerts();
    expect(more).toHaveLength(0);
    expect(alert.title).toBe(`Billing — Answer a $${((over.amount || 10000) / 100).toFixed(2)} payment dispute`);
    expect(alert.body).toBe('Reason: product not received; send evidence in the Stripe dashboard by 1/12/2027.');
    expect(alert.detail).toContain(detail);
    expect(alert.metadata).toMatchObject({ severity: 'needs-you', choiceKey: 'dispute_opened' });
  });

  test('a payer statement dispute names the statement when the first alert saves', async () => {
    await paidStatement();
    await opened();
    const [alert] = await alerts();
    expect(alert).toMatchObject({ link: '/admin/payers' });
    expect(alert.detail).toContain(`Statement S-${statementId}`);
  });

  test('the second delivery changes no money: the invoice reopened once, at the same total', async () => {
    const id = await invoice();
    await payment();
    alertInsertFailsOnce();
    await expect(opened()).rejects.toThrow('dispute alert failed to save');
    const reopened = await invoiceNow(id);
    expect(reopened).toMatchObject({ status: 'overdue', total: '100.00', stripe_payment_intent_id: null });
    await opened();
    expect(await invoiceNow(id)).toEqual(reopened);
  });

  test('an unsettled combined payment: the lost alert takes its marker with it, so the retry leaves the invoice alone', async () => {
    const id = await invoice({ status: 'processing' });
    intentMetadata({ combined_allocation: '1', waves_invoice_id: id, waves_customer_id: customerId });
    alertInsertFailsOnce();
    await expect(opened()).rejects.toThrow('dispute alert failed to save');
    expect(await db('payments').where({ stripe_charge_id: ids.charge })).toHaveLength(0);
    await opened();
    expect(await db('payments').where({ stripe_charge_id: ids.charge })).toHaveLength(1);
    expect(await invoiceNow(id)).toMatchObject({ status: 'processing', stripe_payment_intent_id: ids.pi });
  });

  test.each(['ach_failure_log', 'customers'])('a cleared bank payment: a failed reset of %s fails the event, and the next delivery unblocks the bank', async (table) => {
    await payment();
    await db('ach_failure_log').insert({ customer_id: customerId, failure_reason: 'synthetic', resolved: false });
    const cleared = { id: ids.pi, payment_method_types: ['us_bank_account'], metadata: {} };
    const now = () => db('customers').where({ id: customerId }).first('ach_status', 'ach_failure_count');
    const block = `qa_block_${customerId.replace(/-/g, '')}`;
    const column = table === 'customers' ? 'id' : 'customer_id';
    await db.raw(`CREATE FUNCTION ${block}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.${column} = '${customerId}' THEN RAISE EXCEPTION 'synthetic write failure'; END IF; RETURN NEW; END $$`);
    await db.raw(`CREATE TRIGGER ${block} BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${block}()`);
    try {
      await expect(webhook._resetAchFailureStateForSucceededIntent(cleared)).rejects.toThrow('synthetic write failure');
      expect(await now()).toEqual({ ach_status: 'suspended', ach_failure_count: 2 });
    } finally {
      await db.raw(`DROP TRIGGER ${block} ON ${table}`);
      await db.raw(`DROP FUNCTION ${block}()`);
    }
    await webhook._resetAchFailureStateForSucceededIntent(cleared);
    expect(await now()).toEqual({ ach_status: 'active', ach_failure_count: 0 });
  });
});
