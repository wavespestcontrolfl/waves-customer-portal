'use strict';

const {
  parseArgs,
  planAndBackfill,
  resolveStripePiForRow,
  enrichFromPaymentMethod,
  piMatchesFailedRow,
} = require('../../ops/agents/backfill-failed-payment-stripe-details');

describe('backfill-failed-payment-stripe-details', () => {
  test('defaults to dry-run and 90 days; requires --execute and rejects invalid arguments', () => {
    expect(parseArgs([])).toEqual({ days: 90, execute: false });
    expect(parseArgs(['--days', '30', '--execute'])).toEqual({ days: 30, execute: true });
    expect(parseArgs(['--days=14'])).toEqual({ days: 14, execute: false });
    expect(() => parseArgs(['--apply'])).toThrow(/Unknown or unsupported/);
    expect(() => parseArgs(['--days', '0'])).toThrow(/between 1 and 365/);
    expect(() => parseArgs(['--days', 'abc'])).toThrow(/between 1 and 365/);
    expect(() => parseArgs(['--days', '400'])).toThrow(/between 1 and 365/);
  });

  test('piMatchesFailedRow rejects processing/succeeded intents, missing identifiers, and mismatched invoice/attempt/PM ids', () => {
    const criteria = { targetCents: 5502, invoiceId: 'inv-1', attemptId: 'att-1', expectedPmId: 'pm_1' };
    expect(piMatchesFailedRow({
      amount: 5502, status: 'processing', metadata: { saved_card_attempt_id: 'att-1', waves_invoice_id: 'inv-1' }, last_payment_error: { code: 'x' },
    }, criteria)).toBe(false);
    expect(piMatchesFailedRow({
      amount: 5502, status: 'succeeded', metadata: { saved_card_attempt_id: 'att-1', waves_invoice_id: 'inv-1' }, last_payment_error: { code: 'x' },
    }, criteria)).toBe(false);
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: { saved_card_attempt_id: 'att-other', waves_invoice_id: 'inv-1' }, last_payment_error: { code: 'x' },
    }, criteria)).toBe(false);
    // Missing waves_invoice_id on PI metadata when row has invoiceId must fail closed
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: { saved_card_attempt_id: 'att-1' },
      last_payment_error: { code: 'card_declined', payment_method: { id: 'pm_1' } },
    }, criteria)).toBe(false);
    // Missing PM id on PI when row has expectedPmId must fail closed
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: { saved_card_attempt_id: 'att-1', waves_invoice_id: 'inv-1' },
      last_payment_error: { code: 'card_declined' },
    }, criteria)).toBe(false);
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: { saved_card_attempt_id: 'att-1', waves_invoice_id: 'inv-1' },
      last_payment_error: { code: 'x', payment_method: { id: 'pm_other' } },
    }, criteria)).toBe(false);
    // Amount + PM-only match with no invoiceId or attemptId must fail closed
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: {},
      last_payment_error: { code: 'card_declined', payment_method: { id: 'pm_1' } },
    }, { targetCents: 5502, invoiceId: null, attemptId: null, expectedPmId: 'pm_1' })).toBe(false);
    expect(piMatchesFailedRow({
      amount: 5502, status: 'requires_payment_method', metadata: { saved_card_attempt_id: 'att-1', waves_invoice_id: 'inv-1' },
      last_payment_error: { code: 'card_declined', payment_method: { id: 'pm_1' } },
    }, criteria)).toBe(true);
  });

  test('resolveStripePiForRow validates direct PI charge/PM identity and enrichFromPaymentMethod preserves attempt-time card fields', async () => {
    const baseRow = {
      id: 'pay-2', amount: '55.02', created_at: '2026-12-03T18:52:31.714Z',
      stripe_payment_intent_id: 'pi_direct_1', stripe_charge_id: 'ch_expected_1',
    };
    const cardRow = { stripe_payment_method_id: 'pm_expected_1' };
    for (const payload of [
      { id: 'pi_direct_1', status: 'succeeded', last_payment_error: { code: 'card_declined' } },
      { id: 'pi_direct_1', status: 'processing', last_payment_error: { code: 'card_declined' } },
      { id: 'pi_direct_1', status: 'requires_payment_method', last_payment_error: null },
      { id: 'pi_direct_1', status: 'requires_payment_method', latest_charge: 'ch_other_2', last_payment_error: { code: 'card_declined', payment_method: { id: 'pm_expected_1' } } },
      { id: 'pi_direct_1', status: 'requires_payment_method', latest_charge: 'ch_expected_1', last_payment_error: { code: 'card_declined', payment_method: { id: 'pm_other_2' } } },
    ]) {
      const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => payload }));
      await expect(resolveStripePiForRow(baseRow, {}, cardRow, null, fetchImpl)).resolves.toBeNull();
    }
    const okPi = {
      id: 'pi_direct_1', status: 'requires_payment_method', latest_charge: 'ch_expected_1',
      last_payment_error: { code: 'card_declined', decline_code: 'expired_card', payment_method: { id: 'pm_expected_1' } },
    };
    const okFetch = jest.fn(async () => ({ ok: true, json: async () => okPi }));
    await expect(resolveStripePiForRow(baseRow, {}, cardRow, null, okFetch)).resolves.toEqual(okPi);

    // Enrich fills ONLY missing fields (wallet_type), preserving historical attempt-time last4/brand/funding
    const pmFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        id: 'pm_expected_1', type: 'card',
        card: { brand: 'mastercard', last4: '9999', funding: 'credit', wallet: { type: 'apple_pay' } },
      }),
    }));
    const enriched = await enrichFromPaymentMethod(
      { card_brand: 'visa', card_last4: '6412', card_funding: 'debit', wallet_type: null, pm_created_at: '2025-08-01T00:00:00.000Z' },
      cardRow,
      okPi,
      pmFetch,
    );
    expect(enriched).toMatchObject({
      card_brand: 'visa',
      card_last4: '6412',
      card_funding: 'debit',
      wallet_type: 'apple_pay',
      pm_created_at: '2025-08-01T00:00:00.000Z',
    });
  });

  test('dry-run writes nothing, --execute respects actual affected-row count (including zero-row concurrent race)', async () => {
    let updateReturn = 1;
    const updates = [];
    const failedRows = [{
      id: 'pay-1',
      amount: '55.02',
      created_at: '2026-12-03T18:52:31.714Z',
      payment_method_id: 'pm-row-1',
      stripe_payment_intent_id: null,
      failure_reason: 'The card cannot be used.',
      metadata: {
        source: 'card_on_file_failed_attempt',
        invoice_id: 'inv-1',
        decline_code: 'invalid_account',
        saved_card_attempt_id: 'att-1',
      },
      customer_stripe_id: 'cus_synthetic_1',
    }];
    const pmRows = [{
      id: 'pm-row-1',
      stripe_payment_method_id: 'pm_synthetic_1',
      stripe_customer_id: 'cus_synthetic_1',
      method_type: 'card',
      card_brand: 'visa',
      last_four: '6412',
      card_funding: 'debit',
      created_at: '2026-08-05T12:00:00.000Z',
    }];
    const mockDb = (table) => {
      const chain = {
        leftJoin: () => chain,
        where: () => chain,
        whereIn: () => chain,
        whereRaw: () => chain,
        select: () => chain,
        orderBy: () => chain,
        update: (patch) => { updates.push({ table, patch }); return Promise.resolve(updateReturn); },
        then: (resolve) => {
          if (table === 'payments as p') return resolve(failedRows);
          if (table === 'payment_methods') return resolve(pmRows);
          if (table === 'stripe_invoice_charge_attempts') return resolve([]);
          return resolve([]);
        },
      };
      return chain;
    };
    mockDb.raw = (sql, bindings) => ({ sql, bindings });

    const fetchImpl = jest.fn(async (url) => {
      const href = String(url);
      if (href.includes('/v1/payment_intents')) {
        return {
          ok: true,
          json: async () => ({
            has_more: false,
            data: [{
              id: 'pi_synthetic_match',
              amount: 5502,
              status: 'requires_payment_method',
              metadata: { waves_invoice_id: 'inv-1', saved_card_attempt_id: 'att-1' },
              last_payment_error: {
                code: 'card_declined',
                decline_code: 'invalid_account',
                network_decline_code: '46',
                payment_method: {
                  id: 'pm_synthetic_1',
                  type: 'card',
                  created: 1754500000,
                  card: { brand: 'visa', last4: '6412', funding: 'debit', wallet: { type: 'apple_pay', dynamic_last4: '5401' } },
                },
              },
            }],
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });

    const dry = await planAndBackfill(mockDb, { days: 90, execute: false, fetchImpl });
    expect(dry.mode).toBe('dry-run');
    expect(dry.updated).toBe(0);
    expect(updates).toHaveLength(0);
    expect(dry.results[0]).toMatchObject({
      payment_id: 'pay-1',
      matched: true,
      applied: false,
      decline_code: 'invalid_account',
      network_decline_code: '46',
      wallet_type: 'apple_pay',
    });

    const executed = await planAndBackfill(mockDb, { days: 90, execute: true, fetchImpl });
    expect(executed.mode).toBe('execute');
    expect(executed.updated).toBe(1);
    expect(executed.results[0].applied).toBe(true);
    expect(Object.keys(updates[0].patch)).toEqual(['metadata']);
    expect(updates[0].patch.metadata.bindings[0]).not.toContain('5401');

    // Zero-row update (concurrent webhook/backfill already populated stripe_decline) must report applied: false, updated: 0
    updateReturn = 0;
    const raced = await planAndBackfill(mockDb, { days: 90, execute: true, fetchImpl });
    expect(raced.updated).toBe(0);
    expect(raced.results[0].applied).toBe(false);
  });
});
