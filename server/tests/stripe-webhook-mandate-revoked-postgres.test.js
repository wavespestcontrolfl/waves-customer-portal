/**
 * mandate.updated against real PostgreSQL: a revoked bank authorization stops
 * Auto Pay only for a customer whose Auto Pay is using that bank (sweep #9375
 * B3). Before, it turned Auto Pay off for the whole customer, a card payer
 * included, wrote no log, and answered Stripe "done" when its write failed.
 * Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
jest.mock('stripe', () => jest.fn(() => ({})));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('mandate.updated: a revoked bank authorization', () => {
  let db; let handleMandateUpdated; let getChargeableAutopayMethod; let AutopayLog;
  let customerId; let bankPm; let bank;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    db = require('../models/db');
    AutopayLog = require('../services/autopay-log');
    ({ getChargeableAutopayMethod } = require('../services/autopay-eligibility'));
    ({ _handleMandateUpdated: handleMandateUpdated } = require('../routes/stripe-webhook'));
  });
  afterAll(async () => { await db.destroy(); });

  async function addMethod(fields) {
    const id = randomUUID();
    await db('payment_methods').insert({
      id, customer_id: customerId, processor: 'stripe', stripe_payment_method_id: `pm_${id}`,
      is_default: false, autopay_enabled: false, ...fields,
    });
    return id;
  }
  const addBank = (fields = {}) => addMethod({ method_type: 'us_bank_account', ach_status: 'verified', ...fields });
  const inCharge = { is_default: true, autopay_enabled: true };
  const pointAt = (id) => db('customers').where({ id: customerId }).update({ autopay_payment_method_id: id });
  const customer = () => db('customers').where({ id: customerId }).first('id', 'autopay_enabled', 'ach_status', 'autopay_payment_method_id');
  const method = (id) => db('payment_methods').where({ id }).first('autopay_enabled', 'ach_status');
  const log = () => db('autopay_log').where({ customer_id: customerId }).select('event_type', 'payment_method_id', 'details');
  const revoked = (over = {}) => ({ id: 'mandate_1', type: 'multi_use', status: 'inactive', payment_method: bankPm, ...over });

  beforeEach(async () => {
    customerId = randomUUID();
    bankPm = `pm_${randomUUID()}`;
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', email: `${customerId}@example.invalid`,
      phone: '+19415550143', address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true,
      pipeline_stage: 'active_customer', autopay_enabled: true, ach_status: 'active',
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db('customers').where({ id: customerId }).update({ autopay_payment_method_id: null });
    await db('autopay_log').where({ customer_id: customerId }).del();
    await db('payment_methods').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  test('Auto Pay on a card keeps running; only the revoked bank is blocked', async () => {
    const card = await addMethod({ method_type: 'card', exp_month: '12', exp_year: '2099', ...inCharge });
    bank = await addBank({ stripe_payment_method_id: bankPm });
    await pointAt(card);

    await handleMandateUpdated(revoked());

    expect(await customer()).toMatchObject({ autopay_enabled: true, ach_status: 'active' });
    expect((await getChargeableAutopayMethod(await customer(), db)).id).toBe(card);
    expect(await method(bank)).toEqual({ autopay_enabled: false, ach_status: 'verification_failed' });
    expect(await log()).toEqual([]);
  });

  test('Auto Pay on another bank keeps running and stays chargeable', async () => {
    const otherBank = await addBank(inCharge);
    bank = await addBank({ stripe_payment_method_id: bankPm });
    await pointAt(otherBank);

    await handleMandateUpdated(revoked());

    expect((await customer()).autopay_enabled).toBe(true);
    expect((await getChargeableAutopayMethod(await customer(), db)).id).toBe(otherBank);
  });

  test.each([['the pointer', true], ['the default fallback, with no pointer', false]])(
    'the bank Auto Pay uses (%s) turns Auto Pay off and logs it, once per state', async (_label, pointer) => {
      bank = await addBank({ stripe_payment_method_id: bankPm, ...inCharge });
      if (pointer) await pointAt(bank);

      await handleMandateUpdated(revoked({ payment_method: { id: bankPm } }));
      await handleMandateUpdated(revoked());

      expect(await customer()).toMatchObject({ autopay_enabled: false, ach_status: 'revoked' });
      expect(await log()).toEqual([{
        event_type: 'autopay_disabled', payment_method_id: bank,
        details: { source: 'ach_mandate_revoked', stripe_payment_method_id: bankPm, stripe_mandate_id: 'mandate_1' },
      }]);
    },
  );

  test.each([
    ['an active mandate', { status: 'active' }],
    ['a one-payment mandate that was used', { type: 'single_use' }],
    ['a mandate with no payment method', { payment_method: null }],
  ])('%s changes nothing', async (_label, over) => {
    bank = await addBank({ stripe_payment_method_id: bankPm, ...inCharge });
    await pointAt(bank);
    await handleMandateUpdated(revoked(over));
    expect((await customer()).autopay_enabled).toBe(true);
    expect(await method(bank)).toEqual({ autopay_enabled: true, ach_status: 'verified' });
  });

  test('a failed write escapes, so Stripe retries, and leaves nothing half done', async () => {
    bank = await addBank({ stripe_payment_method_id: bankPm, ...inCharge });
    await pointAt(bank);
    jest.spyOn(AutopayLog, 'logAutopay').mockRejectedValueOnce(new Error('insert failed'));

    await expect(handleMandateUpdated(revoked())).rejects.toThrow('insert failed');
    expect(await customer()).toMatchObject({ autopay_enabled: true, ach_status: 'active' });
    expect(await method(bank)).toEqual({ autopay_enabled: true, ach_status: 'verified' });
  });
});
