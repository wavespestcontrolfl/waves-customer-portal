'use strict';

const {
  parseArgs,
  planAndBackfill,
} = require('../../ops/agents/backfill-failed-payment-stripe-details');

describe('backfill-failed-payment-stripe-details', () => {
  test('defaults to dry-run and 90 days; parses --apply and --days', () => {
    expect(parseArgs([])).toEqual({ days: 90, apply: false });
    expect(parseArgs(['--days', '30', '--apply'])).toEqual({ days: 30, apply: true });
  });

  test('dry-run matches unlinked card-on-file failed row via Stripe PI window and writes nothing', async () => {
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
        update: (patch) => { updates.push({ table, patch }); return Promise.resolve(1); },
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
            data: [{
              id: 'pi_synthetic_match',
              amount: 5502,
              status: 'requires_payment_method',
              metadata: { waves_invoice_id: 'inv-1' },
              last_payment_error: {
                code: 'card_declined',
                decline_code: 'invalid_account',
                network_decline_code: '46',
                payment_method: {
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

    const dry = await planAndBackfill(mockDb, { days: 90, apply: false, fetchImpl });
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

    const applied = await planAndBackfill(mockDb, { days: 90, apply: true, fetchImpl });
    expect(applied.mode).toBe('apply');
    expect(applied.updated).toBe(1);
    expect(updates).toHaveLength(1);
    // Guard: backfill ONLY updates metadata JSONB, never stripe_payment_intent_id or status
    expect(Object.keys(updates[0].patch)).toEqual(['metadata']);
    expect(updates[0].patch.metadata.bindings[0]).not.toContain('5401');
  });
});
