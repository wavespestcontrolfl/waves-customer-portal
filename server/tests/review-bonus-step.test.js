const {
  computeMonthlyReviewStepPlan,
  validatePolicyStrict,
  getPolicy,
  savePolicy,
} = require('../services/review-incentives');

function makeSaveConn(initialRow = null) {
  let stored = initialRow;
  const trx = jest.fn((table) => {
    if (table !== 'system_settings') throw new Error(`unexpected table ${table}`);
    return {
      where: jest.fn(() => ({
        first: jest.fn(async () => (stored ? { key: 'review_incentives.policy', value: stored } : null)),
      })),
      insert: jest.fn((row) => ({
        onConflict: jest.fn(() => ({
          merge: jest.fn(async () => {
            stored = row.value;
          }),
        })),
      })),
    };
  });
  trx.raw = jest.fn(async () => ({ rows: [] }));
  trx.fn = { now: () => new Date() };
  return {
    transaction: async (cb) => cb(trx),
    getStored: () => (stored ? JSON.parse(stored) : null),
  };
}

function makePayout(index, { status = 'earned', amountCents = 1500, day = null } = {}) {
  const dd = String(day || Math.min(28, index)).padStart(2, '0');
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    status,
    source: 'google_review',
    amount_cents: amountCents,
    earned_at: `2027-02-${dd}T15:00:00Z`,
    earned_on: `2027-02-${dd}`,
  };
}

describe('review-bonus-step (PR 7: $20 step at 8+/mo + 15/mo cap)', () => {
  describe('policy validation & normalization', () => {
    test('defaults keep stepThresholdCount and stepAmountCents null (backwards compatible)', () => {
      const p = validatePolicyStrict({});
      expect(p.stepThresholdCount).toBeNull();
      expect(p.stepAmountCents).toBeNull();
    });

    test('accepts valid step pair (8 reviews -> $20, 15/mo cap) and paired null reset', () => {
      const p = validatePolicyStrict({
        amountCents: 1500,
        monthlyCapCount: 15,
        stepThresholdCount: 8,
        stepAmountCents: 2000,
      });
      expect(p.stepThresholdCount).toBe(8);
      expect(p.stepAmountCents).toBe(2000);
      expect(p.monthlyCapCount).toBe(15);
    });

    test('rejects half-configured or contradictory step pairs on strict validation', () => {
      expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 8 })).toThrow(/must both be set/i);
      expect(() => validatePolicyStrict({ amountCents: 1500, stepAmountCents: 2000 })).toThrow(/must both be set/i);
      expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 8, stepAmountCents: 1500 })).toThrow(/greater than/i);
      expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 8, stepAmountCents: 1200 })).toThrow(/greater than/i);
      expect(() => validatePolicyStrict({ amountCents: 1500, monthlyCapCount: 6, stepThresholdCount: 8, stepAmountCents: 2000 })).toThrow(/cannot exceed/i);
      expect(() => validatePolicyStrict({ amountCents: 1500, stepThresholdCount: 1, stepAmountCents: 2000 })).toThrow(/not valid/i);
    });

    test('lenient getPolicy normalizes invalid or partial step pairs to null/null', async () => {
      const connOf = (obj) => jest.fn(() => ({
        where: jest.fn(() => ({ first: jest.fn(async () => ({ value: JSON.stringify(obj) })) })),
      }));
      const partial = await getPolicy(connOf({ amountCents: 1500, stepThresholdCount: 8 }));
      expect(partial.stepThresholdCount).toBeNull();
      expect(partial.stepAmountCents).toBeNull();

      const lower = await getPolicy(connOf({ amountCents: 1500, stepThresholdCount: 8, stepAmountCents: 1400 }));
      expect(lower.stepThresholdCount).toBeNull();
      expect(lower.stepAmountCents).toBeNull();
    });

    test('savePolicy keeps replace: true backwards-compatible when step fields are omitted', async () => {
      const conn = makeSaveConn(null);
      const saved = await savePolicy({
        replace: true,
        enabled: true,
        amountCents: 1500,
        currency: 'USD',
        minRating: 1,
        requireCustomerMatchForGoogle: true,
        programStartsAt: null,
        monthlyCapCount: 15,
      }, conn);
      expect(saved.stepThresholdCount).toBeNull();
      expect(saved.stepAmountCents).toBeNull();

      const patched = await savePolicy({ stepThresholdCount: 8, stepAmountCents: 2000 }, conn);
      expect(patched.stepThresholdCount).toBe(8);
      expect(patched.stepAmountCents).toBe(2000);
      expect(conn.getStored().stepAmountCents).toBe(2000);
    });
  });

  describe('computeMonthlyReviewStepPlan (pure)', () => {
    const policy = {
      amountCents: 1500,
      monthlyCapCount: 15,
      stepThresholdCount: 8,
      stepAmountCents: 2000,
    };

    test('7 reviews stay at $15 with $0 catch-up', () => {
      const payouts = [
        ...Array.from({ length: 4 }, (_, i) => makePayout(i + 1, { status: 'paid', day: 2 + i })),
        ...Array.from({ length: 3 }, (_, i) => makePayout(i + 5, { status: 'earned', day: 9 + i })),
      ];
      const plan = computeMonthlyReviewStepPlan({ policy, payouts });
      expect(plan.stepReached).toBe(false);
      expect(plan.countedCount).toBe(7);
      expect(plan.netCatchupCents).toBe(0);
      expect(plan.catchupByPayoutId.size).toBe(0);
      expect(plan.effectiveAmountByPayoutId.get(payouts[4].id)).toBe(1500);
    });

    test('8th review triggers $20 rate for earned #8 and per-payout $5 catch-ups on each of 7 paid $15 reviews', () => {
      const paid = Array.from({ length: 7 }, (_, i) => makePayout(i + 1, { status: 'paid', day: 2 + i * 2 }));
      const eighth = makePayout(8, { status: 'earned', day: 18 });
      const plan = computeMonthlyReviewStepPlan({ policy, payouts: [...paid, eighth] });
      expect(plan.stepReached).toBe(true);
      expect(plan.countedCount).toBe(8);
      expect(plan.effectiveAmountByPayoutId.get(eighth.id)).toBe(2000);
      expect(plan.grossCatchupOwed).toBe(3500);
      expect(plan.netCatchupCents).toBe(3500);
      expect(plan.catchupByPayoutId.size).toBe(7);
      expect(plan.catchupByPayoutId.get(paid[0].id)).toEqual({
        payoutId: paid[0].id,
        amountCents: 500,
        earnedOn: '2027-02-02',
      });
      expect(plan.catchupByPayoutId.get(paid[6].id)).toEqual({
        payoutId: paid[6].id,
        amountCents: 500,
        earnedOn: '2027-02-14',
      });
    });

    test('9th review after Week 3 finalized (#8 paid at $20 on pay line + #1..#7 catch-ups paid) yields $20 for #9 and $0 duplicate catch-up', () => {
      const paid1to7 = Array.from({ length: 7 }, (_, i) => makePayout(i + 1, { status: 'paid', day: 2 + i }));
      const paid8 = makePayout(8, { status: 'paid', amountCents: 1500, day: 16 });
      const ninth = makePayout(9, { status: 'earned', amountCents: 1500, day: 22 });
      const paidLineAmountByPayoutId = new Map([
        ...paid1to7.map((p) => [p.id, 1500]),
        [paid8.id, 2000],
      ]);
      const paidCatchupByPayoutId = new Map(paid1to7.map((p) => [p.id, 500]));
      const plan = computeMonthlyReviewStepPlan({
        policy,
        payouts: [...paid1to7, paid8, ninth],
        paidLineAmountByPayoutId,
        paidCatchupByPayoutId,
      });
      expect(plan.stepReached).toBe(true);
      expect(plan.effectiveAmountByPayoutId.get(ninth.id)).toBe(2000);
      expect(plan.grossCatchupOwed).toBe(3500);
      expect(plan.netCatchupCents).toBe(0);
      expect(plan.catchupByPayoutId.size).toBe(0);
    });

    test('manual $15 mark-paid on #9 after prior catch-ups emits ONLY a $5 catch-up allocated to #9 earned date', () => {
      const paid1to7 = Array.from({ length: 7 }, (_, i) => makePayout(i + 1, { status: 'paid', day: 2 + i }));
      const paid8 = makePayout(8, { status: 'paid', amountCents: 1500, day: 16 });
      const paid9Manual = makePayout(9, { status: 'paid', amountCents: 1500, day: 21 });
      const paidLineAmountByPayoutId = new Map([
        ...paid1to7.map((p) => [p.id, 1500]),
        [paid8.id, 2000],
      ]);
      const paidCatchupByPayoutId = new Map(paid1to7.map((p) => [p.id, 500]));
      const plan = computeMonthlyReviewStepPlan({
        policy,
        payouts: [...paid1to7, paid8, paid9Manual],
        paidLineAmountByPayoutId,
        paidCatchupByPayoutId,
      });
      expect(plan.grossCatchupOwed).toBe(4000);
      expect(plan.netCatchupCents).toBe(500);
      expect([...plan.catchupByPayoutId.values()]).toEqual([{
        payoutId: paid9Manual.id,
        amountCents: 500,
        earnedOn: '2027-02-21',
      }]);
    });

    test('16th review past 15/mo cap is overCap and gets no effective amount (max $300/mo)', () => {
      const payouts = Array.from({ length: 16 }, (_, i) => makePayout(i + 1, { status: 'earned', day: i + 1 }));
      const plan = computeMonthlyReviewStepPlan({ policy, payouts });
      expect(plan.countedCount).toBe(15);
      expect(plan.overCapPayoutIds.has(payouts[15].id)).toBe(true);
      expect(plan.effectiveAmountByPayoutId.has(payouts[15].id)).toBe(false);
      let total = 0;
      for (const amt of plan.effectiveAmountByPayoutId.values()) total += amt;
      expect(total).toBe(30000);
    });

    test('voided or cancelled payouts never count toward the 8-review threshold', () => {
      const active7 = Array.from({ length: 7 }, (_, i) => makePayout(i + 1, { status: 'earned', day: i + 1 }));
      const voided8 = makePayout(8, { status: 'voided', day: 12 });
      const plan = computeMonthlyReviewStepPlan({ policy, payouts: [...active7, voided8] });
      expect(plan.countedCount).toBe(7);
      expect(plan.stepReached).toBe(false);
      expect(plan.effectiveAmountByPayoutId.get(active7[0].id)).toBe(1500);
    });

    test('reopened earned payout subtracts surviving finalized catch-up credit (never overpays after cross-year void)', () => {
      const reopened = makePayout(1, { status: 'earned', amountCents: 1500, day: 2 });
      const rest7 = Array.from({ length: 7 }, (_, i) => makePayout(i + 2, { status: 'paid', amountCents: 1500, day: i + 3 }));
      const paidCatchupByPayoutId = new Map([
        [reopened.id, 500],
        ...rest7.map((p) => [p.id, 500]),
      ]);
      const plan = computeMonthlyReviewStepPlan({
        policy,
        payouts: [reopened, ...rest7],
        paidCatchupByPayoutId,
      });
      expect(plan.stepReached).toBe(true);
      // $20 target minus $5 surviving catch-up = $15 owed on the reopened base payout
      expect(plan.effectiveAmountByPayoutId.get(reopened.id)).toBe(1500);
      expect(plan.netCatchupCents).toBe(0);
    });
  });
});
