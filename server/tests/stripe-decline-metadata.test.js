'use strict';

const {
  extractStripeDeclineDetails,
  parsePaymentMetadata,
  withStripeDeclineMetadata,
} = require('../services/stripe-decline-metadata');

describe('stripe-decline-metadata', () => {
  test('extracts wallet, network decline code, physical last4 (never dynamic_last4), and PI from Stripe error', () => {
    const err = {
      type: 'StripeCardError',
      code: 'card_declined',
      decline_code: 'invalid_account',
      payment_intent: {
        id: 'pi_synthetic_apple_pay',
        latest_charge: {
          id: 'ch_synthetic_1',
          outcome: { network_decline_code: '46', advice_code: 'do_not_try_again' },
        },
        last_payment_error: {
          code: 'card_declined',
          decline_code: 'invalid_account',
          network_decline_code: '46',
          advice_code: 'do_not_try_again',
          payment_method: {
            id: 'pm_synthetic_1',
            type: 'card',
            created: 1754500000,
            billing_details: { name: 'Synthetic Person', email: 'private@example.com' },
            card: {
              brand: 'visa',
              last4: '6412',
              funding: 'debit',
              wallet: { type: 'apple_pay', dynamic_last4: '5401' },
            },
          },
        },
      },
    };
    const now = new Date('2026-12-15T07:00:00.000Z');
    const details = extractStripeDeclineDetails(err, { card_brand: 'visa', last_four: '6412', card_funding: 'debit' }, { now });
    expect(details).toEqual({
      payment_intent_id: 'pi_synthetic_apple_pay',
      charge_id: 'ch_synthetic_1',
      code: 'card_declined',
      decline_code: 'invalid_account',
      network_decline_code: '46',
      network_advice_code: 'do_not_try_again',
      payment_method_type: 'card',
      card_brand: 'visa',
      card_last4: '6412',
      card_funding: 'debit',
      wallet_type: 'apple_pay',
      pm_created_at: new Date(1754500000 * 1000).toISOString(),
      captured_at: '2026-12-15T07:00:00.000Z',
    });
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain('5401');
    expect(serialized).not.toContain('private@example.com');
    expect(serialized).not.toContain('Synthetic Person');
  });

  test('falls back to local cardRow fields when Stripe error omits payment_method details', () => {
    const err = {
      code: 'card_declined',
      decline_code: 'expired_card',
      raw: { payment_intent: { id: 'pi_synthetic_2' } },
    };
    const cardRow = {
      method_type: 'card',
      card_brand: 'mastercard',
      last_four: '9876',
      card_funding: 'credit',
      created_at: '2025-08-01T12:00:00.000Z',
    };
    const details = extractStripeDeclineDetails(err, cardRow);
    expect(details).toMatchObject({
      payment_intent_id: 'pi_synthetic_2',
      code: 'card_declined',
      decline_code: 'expired_card',
      card_brand: 'mastercard',
      card_last4: '9876',
      card_funding: 'credit',
      wallet_type: null,
      pm_created_at: '2025-08-01T12:00:00.000Z',
    });
  });

  test('returns null when input carries no Stripe failure signal', () => {
    expect(extractStripeDeclineDetails(null)).toBeNull();
    expect(extractStripeDeclineDetails({})).toBeNull();
    expect(extractStripeDeclineDetails({ message: 'local timeout' })).toBeNull();
  });

  test('withStripeDeclineMetadata preserves existing metadata keys non-destructively', () => {
    const merged = withStripeDeclineMetadata(
      JSON.stringify({ invoice_id: 'inv-1', source: 'card_on_file_failed_attempt' }),
      { decline_code: 'insufficient_funds' },
    );
    expect(merged).toEqual({
      invoice_id: 'inv-1',
      source: 'card_on_file_failed_attempt',
      stripe_decline: { decline_code: 'insufficient_funds' },
    });
    expect(parsePaymentMetadata('not-json')).toEqual({});
  });
});
