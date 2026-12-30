// A bahia lawn is quoted like any other lawn (owner 2026-12-30): no review, and a new plan's price is the St. Augustine one.
const { priceLawnCare, priceOneTimeLawn } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine');

const property = { turfSf: 4500, turfConfidence: 'HIGH', turfBasis: 'measuredTurfSf' };
const BASE = { homeSqFt: 1800, lotSqFt: 8783, stories: 1, estimatedTurfSf: 4500 };
const lawnLine = (estimate) => estimate.lineItems.find((l) => l.service === 'lawn_care');

afterEach(() => { delete process.env.GATE_LAWN_V13; });

describe('priceLawnCare with GATE_LAWN_V13 on', () => {
  beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });

  test.each(['bahia', 'D', 'BAHIA'])('track %s prices with no review and no note about a program', (track) => {
    const result = priceLawnCare(property, { track });
    expect(result.track).toBe('bahia');
    expect(result.requiresManualReview).toBe(false);
    expect(result.manualReviewReasons).toEqual([]);
    expect(result.requiresCustomQuote).toBeUndefined();
    expect(result.customQuoteReason).toBeUndefined();
    expect(result.notes.join(' ')).not.toMatch(/bahia|program/i);
  });

  test('the other tracks are not parked', () => {
    for (const track of ['st_augustine', 'bermuda', 'zoysia']) {
      const result = priceLawnCare(property, { track });
      expect({ track, review: result.requiresManualReview }).toEqual({ track, review: false });
    }
  });

  test('one-time lawn work prices with no review', () => {
    expect(priceOneTimeLawn(property, { track: 'bahia' }).requiresManualReview).toBe(false);
  });

  test('a new bahia estimate is the St. Augustine price, and replayed as sold it is not reviewed', () => {
    const input = (track) => ({ ...BASE, services: { lawn: { track, tier: 'enhanced' } } });
    const fresh = lawnLine(generateEstimate(input('bahia')));
    const plain = lawnLine(generateEstimate(input('st_augustine')));
    expect(fresh.requiresCustomQuote).toBeUndefined();
    expect(fresh.manualReviewReasons).toEqual([]);
    expect({ perApp: fresh.perApp, annual: fresh.annual }).toEqual({ perApp: plain.perApp, annual: plain.annual });
    expect(lawnLine(generateEstimate({ ...input('bahia'), savedEstimateReplay: true })).requiresManualReview).toBe(false);
  });
});

describe('priceLawnCare with GATE_LAWN_V13 off', () => {
  test('bahia prices as before, with no review', () => {
    const result = priceLawnCare(property, { track: 'bahia' });
    expect(result.requiresManualReview).toBe(false);
    expect(result.manualReviewReasons).toEqual([]);
    expect(result.requiresCustomQuote).toBeUndefined();
  });
});
