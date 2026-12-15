'use strict';

/**
 * Property-based invariant tests for money & billing math:
 *   1. `server/services/stripe-pricing.js` (credit-only 2.9% surcharge, cents math)
 *   2. `server/services/annual-prepay-renewals.js` (`splitCoverageAmount` cent conservation)
 *
 * Uses a deterministic seeded PRNG (no external dependency) across 2,000 trials.
 */

const {
  computeChargeAmount,
  computeSurchargeCents,
  shouldSurcharge,
  isCardMethodType,
  CONFIGURED_COST_BPS,
  NETWORK_CAP_BPS,
} = require('../services/stripe-pricing');
const { _private: { splitCoverageAmount } } = require('../services/annual-prepay-renewals');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

const NON_CARD_METHODS = ['ach', 'us_bank_account', 'bank', 'bank_account', 'cash', 'check', 'zelle', 'venmo', 'paypal', 'other'];
const CARD_METHODS = ['card', 'card_present', 'apple_pay', 'google_pay', 'link'];
const NON_CREDIT_FUNDINGS = ['debit', 'prepaid', 'unknown', null, undefined, ''];

describe('stripe-pricing property invariants (1,000 randomized trials)', () => {
  test('non-card methods and non-credit fundings NEVER add a surcharge; credit never exceeds cap and is monotonic', () => {
    const rng = mulberry32(202612151);

    for (let i = 0; i < 1000; i += 1) {
      const baseCents = Math.floor(rng() * 500_000) + 1; // $0.01 to $5,000.00
      const baseDollars = baseCents / 100;

      // 1. Non-card method NEVER surcharges even if funding === 'credit'
      const nonCard = pick(rng, NON_CARD_METHODS);
      expect(isCardMethodType(nonCard)).toBe(false);
      expect(shouldSurcharge(nonCard, 'credit')).toBe(false);
      const nonCardRes = computeChargeAmount(baseDollars, nonCard, { funding: 'credit' });
      expect(nonCardRes.surchargeCents).toBe(0);
      expect(nonCardRes.totalCents).toBe(baseCents);
      expect(nonCardRes.rateBps).toBe(0);

      // 2. Card method with non-credit funding NEVER surcharges
      const cardMethod = pick(rng, CARD_METHODS);
      const nonCredit = pick(rng, NON_CREDIT_FUNDINGS);
      expect(isCardMethodType(cardMethod)).toBe(true);
      expect(shouldSurcharge(cardMethod, nonCredit)).toBe(false);
      const debitRes = computeChargeAmount(baseDollars, cardMethod, { funding: nonCredit });
      expect(debitRes.surchargeCents).toBe(0);
      expect(debitRes.totalCents).toBe(baseCents);

      // 3. Confirmed credit card obeys exact cent math, cap ceiling, and monotonicity
      const creditRes = computeChargeAmount(baseDollars, cardMethod, { funding: 'credit' });
      const expectedMaxBps = Math.min(CONFIGURED_COST_BPS, NETWORK_CAP_BPS);
      expect(creditRes.baseCents).toBe(baseCents);
      expect(creditRes.surchargeCents).toBeGreaterThanOrEqual(0);
      expect(creditRes.surchargeCents).toBeLessThanOrEqual(Math.floor((baseCents * expectedMaxBps) / 10_000));
      expect(creditRes.totalCents).toBe(creditRes.baseCents + creditRes.surchargeCents);
      expect(Math.round(creditRes.total * 100)).toBe(creditRes.totalCents);

      // Monotonicity: adding $0.01 to base never lowers surcharge or total
      const nextSurcharge = computeSurchargeCents(baseCents + 1);
      expect(nextSurcharge).toBeGreaterThanOrEqual(creditRes.surchargeCents);

      // Stripe ceiling override is strictly respected
      const cap = Math.floor(rng() * (creditRes.surchargeCents + 50));
      const cappedRes = computeChargeAmount(baseDollars, cardMethod, { funding: 'credit', stripeMaxCents: cap });
      expect(cappedRes.surchargeCents).toBeLessThanOrEqual(cap);
      expect(cappedRes.totalCents).toBe(baseCents + cappedRes.surchargeCents);
    }
  });
});

describe('annual-prepay splitCoverageAmount property invariants (1,000 randomized trials)', () => {
  test('exact cent conservation across all positive totals and visit counts', () => {
    const rng = mulberry32(202612152);

    for (let i = 0; i < 1000; i += 1) {
      const totalCents = Math.floor(rng() * 1_000_000) + 1; // $0.01 to $10,000.00
      const totalDollars = totalCents / 100;
      const visitCount = Math.floor(rng() * 24) + 1; // 1 to 24 visits

      const shares = splitCoverageAmount(totalDollars, visitCount);
      expect(shares).toHaveLength(visitCount);

      const shareCents = shares.map((s) => Math.round(s * 100));
      const sumCents = shareCents.reduce((acc, c) => acc + c, 0);

      // Exact conservation to the cent (zero penny drift)
      expect(sumCents).toBe(totalCents);

      // Every share non-negative and exact to 2 decimal places
      for (const c of shareCents) {
        expect(c).toBeGreaterThanOrEqual(0);
      }

      // First N-1 shares are identical floor(totalCents / visitCount), last absorbs remainder
      const base = Math.floor(totalCents / visitCount);
      for (let j = 0; j < visitCount - 1; j += 1) {
        expect(shareCents[j]).toBe(base);
      }
      expect(shareCents[visitCount - 1]).toBe(base + (totalCents - base * visitCount));
    }
  });

  test('invalid totals or visit counts fail closed to empty array', () => {
    expect(splitCoverageAmount(0, 4)).toEqual([]);
    expect(splitCoverageAmount(-100, 4)).toEqual([]);
    expect(splitCoverageAmount(NaN, 4)).toEqual([]);
    expect(splitCoverageAmount(500, 0)).toEqual([]);
    expect(splitCoverageAmount(500, -2)).toEqual([]);
    expect(splitCoverageAmount(500, 2.5)).toEqual([]);
  });
});
