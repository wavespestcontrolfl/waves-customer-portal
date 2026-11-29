const {
  DEFAULT_POLICY,
  validatePolicyStrict,
  computeMonthlyReviewStepSummary,
  __private: { parsePolicy },
} = require('../services/review-incentives');

function makePayout(idx, { status = 'earned', amount_cents = 1500, source = 'google_review' } = {}) {
  return {
    id: `p-${String(idx).padStart(2, '0')}`,
    source,
    status,
    amount_cents,
    earned_at: `2027-03-${String(Math.min(28, idx)).padStart(2, '0')}T15:00:00Z`,
  };
}

describe('review-incentives monthly step tier ($15 -> $20 at 8+/mo, cap 15)', () => {
  test('defaults stay null (disabled) for full backwards compatibility', () => {
    expect(DEFAULT_POLICY.stepThresholdCount).toBeNull();
    expect(DEFAULT_POLICY.stepAmountCents).toBeNull();
    expect(parsePolicy({ amountCents: 1500 })).toMatchObject({
      amountCents: 1500,
      stepThresholdCount: null,
      stepAmountCents: null,
    });
  });

  test('validates stepThresholdCount and stepAmountCents strictly', () => {
    const ok = validatePolicyStrict({
      amountCents: 1500,
      monthlyCapCount: 15,
      stepThresholdCount: 8,
      stepAmountCents: 2000,
    });
    expect(ok).toMatchObject({
      amountCents: 1500,
      monthlyCapCount: 15,
      stepThresholdCount: 8,
      stepAmountCents: 2000,
    });

    // Must be set together
    expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 8 })).toThrow();
    expect(() => validatePolicyStrict({ amountCents: 1500, stepAmountCents: 2000 })).toThrow();
    // stepAmountCents must exceed amountCents
    expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 8, stepAmountCents: 1500 })).toThrow();
    // stepThresholdCount must not exceed monthlyCapCount
    expect(() => validatePolicyStrict({
      amountCents: 1500, monthlyCapCount: 5, stepThresholdCount: 8, stepAmountCents: 2000,
    })).toThrow();
  });

  test('pays $15 below 8 reviews and upgrades all counted reviews to $20 at 8+ (with retroactive step-up on already-paid)', () => {
    const policy = {
      amountCents: 1500,
      monthlyCapCount: 15,
      stepThresholdCount: 8,
      stepAmountCents: 2000,
    };

    // 7 reviews -> $15 each ($105), no step
    const seven = Array.from({ length: 7 }, (_, i) => makePayout(i + 1, { status: 'paid', amount_cents: 1500 }));
    const res7 = computeMonthlyReviewStepSummary({ payouts: seven, policy });
    expect(res7).toMatchObject({
      countedReviews: 7,
      stepReached: false,
      effectiveRateCents: 1500,
      totalOwedCents: 10500,
      alreadyPaidCents: 10500,
      retroactiveStepUpCents: 0,
      remainingToPayCents: 0,
    });

    // 8th review arrives (7 already paid at $15, 1 earned) -> all 8 pay $20 ($160): $20 earned + $35 retroactive = $55 due
    const eight = [...seven, makePayout(8, { status: 'earned', amount_cents: 1500 })];
    const res8 = computeMonthlyReviewStepSummary({ payouts: eight, policy });
    expect(res8).toMatchObject({
      countedReviews: 8,
      stepReached: true,
      effectiveRateCents: 2000,
      totalOwedCents: 16000,
      alreadyPaidCents: 10500,
      earnedUnpaidCents: 2000,
      retroactiveStepUpCents: 3500,
      remainingToPayCents: 5500,
    });

    // 18 reviews in month -> capped at 15 ($300 max), 3 over cap, legacy review_request ignored
    const eighteen = [
      ...Array.from({ length: 18 }, (_, i) => makePayout(i + 1, { status: 'earned', amount_cents: 1500 })),
      makePayout(99, { status: 'earned', amount_cents: 1500, source: 'review_request' }),
    ];
    const res18 = computeMonthlyReviewStepSummary({ payouts: eighteen, policy });
    expect(res18).toMatchObject({
      totalReviews: 18,
      countedReviews: 15,
      overCapReviews: 3,
      stepReached: true,
      effectiveRateCents: 2000,
      totalOwedCents: 30000,
      remainingToPayCents: 30000,
    });
  });
});
