/**
 * A promo code waiting on an invoice (GATE_PAY_PROMO_CODE) against real
 * PostgreSQL: a saved-card charge takes the amount after the code, never the
 * full bill. The code is saved on the pay page and redeemed by the page's
 * payment setup; when that setup never ran, the card was charged in full.
 * Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
const mockIntents = { create: jest.fn(), retrieve: jest.fn(), cancel: jest.fn() };
jest.mock('stripe', () => jest.fn(() => ({ paymentIntents: mockIntents, paymentMethods: { retrieve: jest.fn() } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/receipt-delivery-queue', () => ({
  enqueueReceiptDelivery: jest.fn(async () => ({ enqueued: true })), scheduleReceiptDeliveryDrain: jest.fn(),
}));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('saved-card charge on an invoice with a promo code waiting', () => {
  let db; let StripeService; let promo; let gates;
  let customerId; let cardId; let discount; const previousKey = process.env.STRIPE_SECRET_KEY;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    process.env.STRIPE_SECRET_KEY = 'sk_test_synthetic';
    db = require('../models/db');
    gates = require('../config/feature-gates').gates;
    StripeService = require('../services/stripe');
    promo = require('../services/invoice-promo-code');
  });
  afterAll(async () => {
    if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
    await db.destroy();
  });

  beforeEach(async () => {
    jest.replaceProperty(gates, 'payPromoCode', true);
    mockIntents.create.mockReset().mockImplementation(async (params) => ({
      id: `pi_${randomUUID()}`, status: 'succeeded', latest_charge: `ch_${randomUUID()}`, amount: params.amount, created: 1798400000,
    }));
    mockIntents.retrieve.mockReset();
    mockIntents.cancel.mockReset().mockResolvedValue({ status: 'canceled' });
    customerId = randomUUID();
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', email: `${customerId}@example.invalid`,
      phone: '+19415550144', address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true,
      pipeline_stage: 'active_customer', stripe_customer_id: `cus_${customerId}`,
    });
    cardId = randomUUID();
    await db('payment_methods').insert({
      id: cardId, customer_id: customerId, processor: 'stripe', stripe_payment_method_id: `pm_${cardId}`,
      method_type: 'card', card_funding: 'debit', last_four: '4242', exp_month: '12', exp_year: '2099',
    });
    [discount] = await db('discounts').insert({
      discount_key: `promo_${randomUUID()}`, name: 'Fixture promo', discount_type: 'fixed_amount', amount: 25,
      promo_code: `FIX${randomUUID().slice(0, 8).toUpperCase()}`, is_active: true,
    }).returning('*');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    const invoiceIds = await db('invoices').where({ customer_id: customerId }).pluck('id');
    await db('invoice_promo_codes').where({ customer_id: customerId }).del();
    await db('stripe_invoice_charge_attempts').whereIn('invoice_id', invoiceIds).del();
    await db('payments').where({ customer_id: customerId }).del();
    await db('customer_credit_ledger').where({ customer_id: customerId }).del();
    await db('activity_log').where({ customer_id: customerId }).del();
    await db('notifications').whereRaw("metadata->>'invoiceId' = ANY(?::text[])", [invoiceIds]).del();
    await db('autopay_log').where({ customer_id: customerId }).del();
    await db('audit_log').whereIn('resource_id', invoiceIds).del();
    await db('invoices').whereIn('id', invoiceIds).del();
    await db('service_records').where({ customer_id: customerId }).del();
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('payment_methods').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('discounts').where({ id: discount.id }).del();
  });

  async function invoice(fields = {}) {
    const [row] = await db('invoices').insert({
      customer_id: customerId, invoice_number: `T-${randomUUID().slice(0, 12)}`, token: randomUUID().replaceAll('-', ''),
      status: 'sent', subtotal: 100, total: 100, line_items: JSON.stringify([]), ...fields,
    }).returning('*');
    return row;
  }
  const enter = async (inv) => {
    expect((await promo.enterPromoCodeOnInvoice({ invoice: inv, rawCode: discount.promo_code })).ok).toBe(true);
  };
  const charge = (inv, opts = {}) => StripeService.chargeInvoiceWithSavedCard(inv.id, cardId, opts);
  const fresh = (inv) => db('invoices').where({ id: inv.id }).first();
  const code = (inv) => db('invoice_promo_codes').where({ invoice_id: inv.id }).first();
  const chargedCents = () => mockIntents.create.mock.calls.map(([params]) => params.amount);
  const balance = async () => Number((await db('customers').where({ id: customerId }).first('account_credits')).account_credits);

  test('the card is charged the bill minus the code, and the code is used once', async () => {
    const inv = await invoice();
    await enter(inv);

    await expect(charge(inv)).resolves.toMatchObject({ status: 'paid', amount: 75 });

    expect(chargedCents()).toEqual([7500]);
    expect(await fresh(inv)).toMatchObject({ status: 'paid', total: '100.00', credit_applied: '25.00' });
    expect((await code(inv)).status).toBe('redeemed');
    expect((await db('discounts').where({ id: discount.id }).first()).promo_code_current_uses).toBe(1);
    expect(await balance()).toBe(0);
  });

  test('the quote staff approve is the amount charged', async () => {
    const inv = await invoice();
    await enter(inv);
    const quote = await StripeService.quoteInvoiceSavedCardCharge(inv.id, cardId);
    expect(quote).toMatchObject({ total: 75, projectedCreditApplied: 25 });
    await expect(charge(inv, { expectedTotal: quote.total })).resolves.toMatchObject({ amount: 75 });
  });

  test('a code worth the whole bill settles it with no card charge and leaves the rest as credit', async () => {
    const inv = await invoice({ subtotal: 20, total: 20 });
    await enter(inv);
    await expect(charge(inv)).resolves.toMatchObject({ covered_by_credit: true, status: 'prepaid' });
    expect(mockIntents.create).not.toHaveBeenCalled();
    expect(await fresh(inv)).toMatchObject({ status: 'prepaid', credit_applied: '20.00' });
    expect(await balance()).toBe(5);
  });

  test('a declined card keeps the code applied, and the retry charges the same lower amount', async () => {
    const inv = await invoice();
    await enter(inv);
    mockIntents.create.mockRejectedValueOnce(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', code: 'card_declined' }));
    await expect(charge(inv)).rejects.toThrow('declined');
    expect(await fresh(inv)).toMatchObject({ status: 'sent', credit_applied: '25.00' });
    await expect(charge(inv)).resolves.toMatchObject({ amount: 75 });
    expect(chargedCents()).toEqual([7500, 7500]);
    expect(await db('customer_credit_ledger').where({ customer_id: customerId, source: 'promo_code' })).toHaveLength(1);
  });

  test('an abandoned pay-page payment is retired, then the lower amount is charged', async () => {
    const inv = await invoice({ stripe_payment_intent_id: 'pi_abandoned' });
    await enter(inv);
    mockIntents.retrieve.mockResolvedValue({ id: 'pi_abandoned', status: 'requires_payment_method', metadata: {} });
    await expect(charge(inv)).resolves.toMatchObject({ amount: 75 });
    expect(mockIntents.cancel).toHaveBeenCalledWith('pi_abandoned', expect.anything());
  });

  test('a pay-page payment already in flight refuses the charge and spends nothing', async () => {
    const inv = await invoice({ stripe_payment_intent_id: 'pi_live' });
    await enter(inv);
    mockIntents.retrieve.mockResolvedValue({ id: 'pi_live', status: 'processing', metadata: {} });
    await expect(charge(inv)).rejects.toThrow('different active payment');
    expect(mockIntents.create).not.toHaveBeenCalled();
    expect((await code(inv)).status).toBe('entered');
  });

  test.each([
    ['a stale quote, code covering the bill', 20, { expectedTotal: 20 }, false, 'amount changed'],
    ['a stale quote, code covering part of it', 100, { expectedTotal: 100 }, false, 'amount changed'],
    ['a code that cannot be applied', 100, {}, true, 'switch the code off'],
  ])('%s refuses without canceling the open pay-page payment', async (_name, total, opts, blockCredit, message) => {
    const inv = await invoice({ subtotal: total, total, stripe_payment_intent_id: 'pi_abandoned' });
    await enter(inv);
    mockIntents.retrieve.mockResolvedValue({ id: 'pi_abandoned', status: 'requires_payment_method', metadata: {} });
    if (blockCredit) {
      jest.spyOn(require('../services/customer-credit'), 'applyAccountCreditToInvoice').mockResolvedValue({ applied: 0, skipped: 'payer_check_failed' });
    }
    await expect(charge(inv, opts)).rejects.toThrow(message);
    expect(mockIntents.cancel).not.toHaveBeenCalled();
    expect(await fresh(inv)).toMatchObject({ status: 'sent', stripe_payment_intent_id: 'pi_abandoned', credit_applied: '0.00' });
    expect((await code(inv)).status).toBe('entered');
  });

  test('a code entered while the charge is being prepared still comes off', async () => {
    const inv = await invoice();
    jest.spyOn(StripeService, 'ensureStripeCustomer').mockImplementationOnce(async () => {
      await enter(inv);
      return `cus_${customerId}`;
    });
    await expect(charge(inv)).resolves.toMatchObject({ amount: 75 });
  });

  test.each([['the whole bill', 20], ['part of the bill', 100]])('a charge its own checks refuse never spends a code worth %s', async (_name, total) => {
    const inv = await invoice({ subtotal: total, total });
    await enter(inv);
    const visitId = randomUUID();
    await db('scheduled_services').insert({
      id: visitId, customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'Pest Control', status: 'completed',
      prepaid_method: 'cash', prepaid_amount: total,
    });
    await expect(charge(inv, { requireSelfPayScheduledServiceId: visitId, requireNoUnappliedVisitPrepayment: true }))
      .rejects.toMatchObject({ code: 'UNAPPLIED_VISIT_PREPAYMENT' });
    expect(await fresh(inv)).toMatchObject({ status: 'sent', credit_applied: '0.00' });
    expect((await code(inv)).status).toBe('entered');
    expect(mockIntents.create).not.toHaveBeenCalled();
  });

  test('credit the code leaves on the account counts in the quote, so the quoted total is accepted', async () => {
    jest.replaceProperty(gates, 'autoApplyAccountCredit', true);
    await db('customers').where({ id: customerId }).update({ account_credits: 0.2, auto_apply_account_credit: true });
    const inv = await invoice({ subtotal: 25.2, total: 25.2 });
    await enter(inv);
    const quote = await StripeService.quoteInvoiceSavedCardCharge(inv.id, cardId);
    expect(quote).toMatchObject({ total: 0, coveredByCredit: true });
    await expect(charge(inv, { expectedTotal: quote.total })).resolves.toMatchObject({ covered_by_credit: true });
    expect(mockIntents.create).not.toHaveBeenCalled();
    expect(await balance()).toBe(0);
  });

  test('staff who approved a card charge are asked again when the code now covers the bill', async () => {
    const inv = await invoice({ subtotal: 20, total: 20 });
    await enter(inv);
    await expect(charge(inv, { expectedTotal: 20 })).rejects.toThrow('amount changed');
    expect((await code(inv)).status).toBe('entered');
    await expect(charge(inv, { expectedTotal: 0 })).resolves.toMatchObject({ covered_by_credit: true });
  });

  test.each([
    ['switched off', { is_active: false }, 'code_inactive'],
    ['expired', { promo_code_expiry: '2020-01-01' }, 'code_inactive'],
    ['used up by other customers', { promo_code_max_uses: 1, promo_code_current_uses: 1 }, 'uses_exhausted'],
  ])('a code %s since it was entered never blocks collection: it is voided and the bill is charged in full', async (_name, change, reason) => {
    const inv = await invoice();
    await enter(inv);
    await db('discounts').where({ id: discount.id }).update(change);
    const quote = await StripeService.quoteInvoiceSavedCardCharge(inv.id, cardId);
    expect(quote.total).toBe(100);
    await expect(charge(inv, { expectedTotal: quote.total })).resolves.toMatchObject({ amount: 100 });
    expect(await code(inv)).toMatchObject({ status: 'void', void_reason: reason });
  });

  test('a code whose discount was deleted goes with it, and the bill is charged in full', async () => {
    const inv = await invoice();
    await enter(inv);
    await db('discounts').where({ id: discount.id }).del();
    expect(await code(inv)).toBeUndefined();
    await expect(charge(inv)).resolves.toMatchObject({ amount: 100 });
  });

  test('a credit the invoice will not take refuses the charge in staff words, and switching the code off unblocks it', async () => {
    const inv = await invoice();
    await enter(inv);
    const apply = jest.spyOn(require('../services/customer-credit'), 'applyAccountCreditToInvoice')
      .mockResolvedValue({ applied: 0, skipped: 'payer_check_failed' });
    await expect(charge(inv)).rejects.toThrow('switch the code off in Discounts');
    expect(mockIntents.create).not.toHaveBeenCalled();
    expect(await balance()).toBe(0);
    expect((await code(inv)).status).toBe('entered');
    expect((await db('stripe_invoice_charge_attempts').where({ invoice_id: inv.id }).first()).status).toBe('failed');

    await db('discounts').where({ id: discount.id }).update({ is_active: false });
    await expect(charge(inv)).resolves.toMatchObject({ amount: 100 });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  describe('the office bell when an automatic charge is refused over a code that did not apply', () => {
    const bells = (inv) => db('notifications').whereRaw("metadata->>'invoiceId' = ?", [inv.id]);
    const closePass = () => {
      const kind = require('../services/attention-bell-kinds').KINDS.find((row) => row.prefix === 'promo-charge-blocked:');
      return require('../services/attention-bells').runAttentionBells({ kinds: [kind] });
    };
    // The credit step refuses: the code stays waiting and nothing is charged.
    const blockCredit = () => jest.spyOn(require('../services/customer-credit'), 'applyAccountCreditToInvoice')
      .mockResolvedValue({ applied: 0, skipped: 'payer_check_failed' });
    const turnOnAutopay = async () => {
      await db('payment_methods').where({ id: cardId }).update({ is_default: true, autopay_enabled: true });
      await db('customers').where({ id: customerId }).update({ autopay_enabled: true, autopay_payment_method_id: cardId });
    };
    const sweep = () => require('../services/completion-balance-sweep')
      .runCompletionBalanceSweep({ customerId, excludeInvoiceId: randomUUID(), paymentMethodId: cardId });
    const blockedSweep = async () => {
      jest.replaceProperty(gates, 'completionBalanceSweep', true);
      await turnOnAutopay();
      const inv = await invoice({ service_date: '2026-12-01', due_date: '2026-12-01' });
      await enter(inv);
      const credit = blockCredit();
      expect(await sweep()).toMatchObject({ considered: 1, failed: 1, charged: 0 });
      return { inv, credit };
    };

    test('the balance sweep rings one bell, naming the bill and the next step, however often it runs', async () => {
      const { inv } = await blockedSweep();
      await sweep();
      expect(mockIntents.create).not.toHaveBeenCalled();
      const rows = await bells(inv);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        recipient_type: 'admin', category: 'billing', done_at: null, link: `/admin/invoices?invoice=${inv.id}`,
        title: "Billing — Synthetic Fixture's card was not charged",
        body: `The promo code on ${inv.invoice_number} did not apply, so charge it again or switch the code off in Discounts.`,
      });
      expect(rows[0].metadata).toMatchObject({ severity: 'needs-you', who: 'person', subject: { type: 'invoice', id: inv.id } });
    });

    test('a bell the office marked Done stays done when the sweep is refused again', async () => {
      const { inv } = await blockedSweep();
      await bells(inv).update({ done_at: new Date(), done_by: 'fixture', read_at: new Date() });
      await sweep();
      const rows = await bells(inv);
      expect(rows).toHaveLength(1);
      expect(rows[0].done_at).not.toBeNull();
    });

    test('the bell stands while the code waits and closes itself once the bill is charged', async () => {
      const { inv, credit } = await blockedSweep();
      await closePass();
      expect((await bells(inv).first()).done_at).toBeNull();
      credit.mockRestore();
      await expect(charge(inv)).resolves.toMatchObject({ amount: 75 });
      await closePass();
      expect(await bells(inv).first()).toMatchObject({ resolution: 'Promo code was settled, or the invoice was paid or closed' });
    });

    test('the failed-card retry rings one bell across its runs', async () => {
      await turnOnAutopay();
      const visitId = randomUUID();
      await db('scheduled_services').insert({
        id: visitId, customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'Pest Control', status: 'completed',
      });
      await db('service_records').insert({
        customer_id: customerId, scheduled_service_id: visitId, service_date: '2026-12-01', service_type: 'Pest Control', status: 'completed',
        structured_notes: JSON.stringify({ visitOutcome: 'completed' }),
      });
      const inv = await invoice({ scheduled_service_id: visitId });
      await db('payments').insert({
        customer_id: customerId, payment_method_id: cardId, amount: 100, base_amount_cents: 10000, status: 'failed', processor: 'stripe',
        payment_date: '2026-12-01', metadata: JSON.stringify({
          invoice_id: inv.id, source: 'card_on_file_failed_attempt', ambiguous_outcome: false, payment_method_type: 'card',
          base_amount_cents: 10000, decline_code: 'insufficient_funds',
        }),
      });
      await enter(inv);
      blockCredit();
      const refusals = [];
      const retry = () => require('../services/invoice-card-smart-retry').processFailedCardSmartRetryBatch({
        now: new Date(Date.now() + 4 * 86400000), config: { createdAfter: new Date(Date.now() - 3600000), limit: 15 },
        // The real charge, for this fixture only.
        chargeSavedCard: async (id, pm, opts) => {
          if (id !== inv.id) throw new Error('not this fixture');
          return StripeService.chargeInvoiceWithSavedCard(id, pm, opts).catch((err) => { refusals.push(err.code || err.message); throw err; });
        },
        sendInvoice: async () => ({ email: { ok: false } }),
      });
      await retry();
      await retry();
      expect(refusals).toEqual(['PENDING_PROMO_REQUIRES_SETUP', 'PENDING_PROMO_REQUIRES_SETUP']);
      expect(await bells(inv)).toHaveLength(1);
    });

    test('a charge refused for any other reason rings no promo bell', async () => {
      jest.replaceProperty(gates, 'completionBalanceSweep', true);
      await turnOnAutopay();
      const inv = await invoice({ service_date: '2026-12-01', due_date: '2026-12-01' });
      mockIntents.create.mockRejectedValue(Object.assign(new Error('declined'), { type: 'StripeCardError', code: 'card_declined' }));
      expect(await sweep()).toMatchObject({ failed: 1 });
      expect(await bells(inv)).toHaveLength(0);
    });
  });

  test('gate off, or no code: the full bill is charged', async () => {
    await expect(charge(await invoice())).resolves.toMatchObject({ amount: 100 });
    const inv = await invoice();
    await enter(inv);
    jest.replaceProperty(gates, 'payPromoCode', false);
    await expect(charge(inv)).resolves.toMatchObject({ amount: 100 });
    expect((await code(inv)).status).toBe('entered');
  });
});
