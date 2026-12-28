// Pure unit tests for Scoreboard v2 helpers (tech-scorecard-v2-scoreboard.js).
jest.mock('../models/db', () => jest.fn());

const { MONTHLY_DEFAULT_WEIGHTS } = require('../services/tech-scorecard-v2-calc');
const {
  __private: {
    resolveTargetMonth,
    buildAvailableMonths,
    describePartDetail,
    formatParts,
    summarizeMonthlyReviews,
    buildStayBonusV2,
    countConsecutiveGoldPrior,
  },
} = require('../services/tech-scorecard-v2-scoreboard');

describe('resolveTargetMonth & buildAvailableMonths', () => {
  test('defaults to current ET month, accepts past months, rejects malformed or future months', () => {
    expect(resolveTargetMonth(undefined, '2027-05-14')).toBe('2027-05');
    expect(resolveTargetMonth('', '2027-05-14')).toBe('2027-05');
    expect(resolveTargetMonth('2027-02', '2027-05-14')).toBe('2027-02');
    expect(() => resolveTargetMonth('2027-06', '2027-05-14')).toThrow(/Future months/);
    expect(() => resolveTargetMonth('2027-13', '2027-05-14')).toThrow(/YYYY-MM/);
    expect(() => resolveTargetMonth(['2027-05'], '2027-05-14')).toThrow(/YYYY-MM/);
  });

  test('lists up to 12 recent months newest-first and includes an older requested month', () => {
    const recent = buildAvailableMonths('2027-05', '2027-05');
    expect(recent).toHaveLength(12);
    expect(recent[0]).toEqual({ value: '2027-05', label: 'May 2027' });
    expect(recent[11]).toEqual({ value: '2026-06', label: 'Jun 2026' });
    const withOld = buildAvailableMonths('2027-05', '2026-03');
    expect(withOld).toHaveLength(13);
    expect(withOld[withOld.length - 1]).toEqual({ value: '2026-03', label: 'Mar 2026' });
  });
});

describe('formatParts & describePartDetail', () => {
  test('formats all six Scorecard v2 parts with owner_missing and low_volume wording and zero ownerRating', () => {
    const parts = formatParts({
      weights: MONTHLY_DEFAULT_WEIGHTS,
      effectiveParts: {
        callbacks: { status: 'scored', score: 100 },
        arrival: { status: 'scored', score: 92 },
        productUse: { status: 'owner_missing', score: 100 },
        truck: { status: 'low_volume', score: null },
        closeout: { status: 'scored', score: 100 },
        reviews: { status: 'scored', score: 50 },
      },
      details: {
        callbacks: { callbacks: 1, completedVisits: 60 },
        arrival: { workedDays: 20, firstStopOnTimeDays: 19, onTimeStops: 57, measuredStops: 60 },
        productUse: { deviationPct: 8, totals: { serviceCount: 40, buyCount: 6 } },
        truck: null,
        closeout: { onTime: 59, owed: 60 },
        reviews: { reviewCount: 3 },
      },
    });
    expect(parts.map((p) => p.key)).toEqual(['callbacks', 'arrival', 'productUse', 'truck', 'closeout', 'reviews']);
    expect(parts.reduce((s, p) => s + p.weight, 0)).toBe(100);
    expect(parts.find((p) => p.key === 'productUse').detail).toBe('Full points for now. Product use is not scored yet.');
    expect(parts.find((p) => p.key === 'truck').detail).toMatch(/Re-weighted/i);
    expect(parts.find((p) => p.key === 'callbacks').detail).toContain('1 return visit across 60');
    expect(describePartDetail('truck', 'scored', { done: 3, due: 4 })).toBe('3 of 4 done on time.');
  });
});

describe('summarizeMonthlyReviews', () => {
  const policy = {
    amountCents: 1500,
    monthlyCapCount: 15,
    stepThresholdCount: 8,
    stepAmountCents: 2000,
  };
  const makePayout = (i, earnedDate) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    source: 'google_review',
    status: 'earned',
    amount_cents: 1500,
    earned_at: `${earnedDate}T16:00:00Z`,
    earned_date: earnedDate,
  });

  test('applies $15 base below 8, upgrades all capped reviews to $20 at 8+, and caps at 15 ($300 max)', () => {
    const five = Array.from({ length: 5 }, (_, i) => makePayout(i + 1, `2027-03-0${i + 1}`));
    const belowStep = summarizeMonthlyReviews(five, policy);
    expect(belowStep).toMatchObject({
      count: 5, countedCount: 5, earnedCents: 7500, stepReached: false,
    });
    expect(belowStep.latestReview).toEqual({
      earnedDate: '2027-03-05', amountCents: 1500, overCap: false, status: 'earned',
    });

    const sixteen = Array.from({ length: 16 }, (_, i) => makePayout(i + 1, `2027-03-${String(i + 1).padStart(2, '0')}`));
    const capped = summarizeMonthlyReviews(sixteen, policy);
    expect(capped).toMatchObject({
      count: 16, countedCount: 15, earnedCents: 30000, stepReached: true, monthlyCapCount: 15,
    });
    expect(capped.latestReview.overCap).toBe(true);
    expect(capped.latestReview.amountCents).toBe(0);
    // Every review of the month is listed, and the list adds up to what was earned.
    expect(capped.lines).toHaveLength(16);
    expect(capped.lines.reduce((total, line) => total + line.amountCents, 0)).toBe(capped.earnedCents);
  });

  test('includes paid reviews and step catch-ups (both owed and already paid) in monthly earnings total', () => {
    const onePaid = [{ ...makePayout(1, '2027-03-04'), status: 'paid' }];
    expect(summarizeMonthlyReviews(onePaid, policy)).toMatchObject({
      count: 1, paidCount: 1, earnedCents: 1500, stepReached: false,
    });

    // 4 paid at $15 + 4 earned hitting the 8-review $20 step -> all 8 count at $20 ($160) both before and after catch-up is paid
    const mixed = Array.from({ length: 8 }, (_, i) => ({
      ...makePayout(i + 1, `2027-03-${String(i + 1).padStart(2, '0')}`),
      status: i < 4 ? 'paid' : 'earned',
    }));
    const paidLineMap = new Map(mixed.slice(0, 4).map((p) => [p.id, 1500]));
    const beforeCatchup = summarizeMonthlyReviews(mixed, policy, { paidLineAmountByPayoutId: paidLineMap });
    expect(beforeCatchup).toMatchObject({ count: 8, paidCount: 4, earnedCents: 16000, stepReached: true });

    const paidCatchupMap = new Map(mixed.slice(0, 4).map((p) => [p.id, 500]));
    const afterCatchup = summarizeMonthlyReviews(mixed, policy, {
      paidLineAmountByPayoutId: paidLineMap, paidCatchupByPayoutId: paidCatchupMap,
    });
    expect(afterCatchup).toMatchObject({ count: 8, paidCount: 4, earnedCents: 16000, stepReached: true });

    // Lowering monthlyCapCount after 10 reviews are already paid preserves all 10 paid amounts ($150) while capping an 11th unpaid review
    const loweredPolicy = { amountCents: 1500, monthlyCapCount: 8, stepThresholdCount: null, stepAmountCents: null };
    const tenPaidPlusOneEarned = Array.from({ length: 11 }, (_, i) => ({
      ...makePayout(i + 1, `2027-03-${String(i + 1).padStart(2, '0')}`),
      status: i < 10 ? 'paid' : 'earned',
    }));
    const lowered = summarizeMonthlyReviews(tenPaidPlusOneEarned, loweredPolicy);
    expect(lowered).toMatchObject({ count: 11, paidCount: 10, countedCount: 10, earnedCents: 15000 });
    expect(lowered.latestReview).toMatchObject({ earnedDate: '2027-03-11', amountCents: 0, overCap: true });
    expect(lowered.lines[1]).toMatchObject({ earnedDate: '2027-03-10', amountCents: 1500, overCap: false });
  });
});

describe('buildStayBonusV2 & countConsecutiveGoldPrior', () => {
  test('reports stay bonuses as retired while preserving settled historical years', () => {
    expect(buildStayBonusV2({ hireDate: null, hireDateBad: false }, '2027-05-01', null)).toEqual({ reason: 'retired', settledYears: [] });
    expect(buildStayBonusV2({ hireDate: '2027-01-12', hireDateBad: false }, '2027-05-01', { settledKeys: [], payableKeys: [] })).toEqual({
      reason: 'retired', settledYears: [],
    });
    expect(buildStayBonusV2({ hireDate: '2022-01-12', hireDateBad: false }, '2028-01-20', { settledKeys: ['1', '3'], payableKeys: [] })).toEqual({
      reason: 'retired', settledYears: [1, 3],
    });
  });

  test('counts trailing consecutive Gold months from 2027-01 onward only', () => {
    expect(countConsecutiveGoldPrior([
      { month: '2026-12', complete: true, tier: 'gold' },
      { month: '2027-01', complete: true, tier: 'gold' },
      { month: '2027-02', complete: true, tier: 'gold' },
    ])).toBe(2);
    expect(countConsecutiveGoldPrior([
      { month: '2027-01', complete: true, tier: 'gold' },
      { month: '2027-02', complete: true, tier: 'silver' },
    ])).toBe(0);
  });
});
