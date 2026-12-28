jest.mock('../services/tech-scorecard-siteone-use', () => ({
  readSiteOneProductUse: jest.fn(),
}));
jest.mock('../services/tech-scorecard-arrival', () => ({
  readArrivalOnTime: jest.fn(),
}));
jest.mock('../services/tech-scorecard-closeout', () => ({
  readCloseoutInTwoHours: jest.fn(),
}));
jest.mock('../services/tech-truck-care', () => ({
  readTruckCare: jest.fn(),
}));
jest.mock('../services/callback-credit', () => ({
  callbackCreditByTechnician: jest.fn(),
  PERFORMED_OUTCOME_SQL: () => 'TRUE',
  VISIT_IS_CALLBACK_SQL: () => 'FALSE',
}));
jest.mock('../services/completion-record-invariants', () => ({
  _private: { internalTestVisitSql: () => 'FALSE' },
}));

const { readSiteOneProductUse } = require('../services/tech-scorecard-siteone-use');
const { readArrivalOnTime } = require('../services/tech-scorecard-arrival');
const { readCloseoutInTwoHours } = require('../services/tech-scorecard-closeout');
const { readTruckCare } = require('../services/tech-truck-care');
const { callbackCreditByTechnician } = require('../services/callback-credit');
const {
  MonthlyScorecardError,
  readMonthlyScorecard,
  readSeasonScorecard,
} = require('../services/tech-scorecard-v2-monthly');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

describe('tech-scorecard-v2-monthly', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('combines all 6 parts into a Gold monthly score and awards $300 on 3rd straight Gold', async () => {
    const mockConn = {
      raw: jest.fn()
        .mockResolvedValueOnce({ rows: [{ visits: 100, month_visits: 20 }] }) // rolling callbacks denominator
        .mockResolvedValueOnce({ rows: [{ total: 5 }] }),   // monthly reviews (4+ -> 100)
    };
    callbackCreditByTechnician.mockResolvedValueOnce(new Map([[TECH_ID, 2]])); // 2/100 -> 100
    readArrivalOnTime.mockResolvedValueOnce({ status: 'scored', score: 95 });
    readSiteOneProductUse.mockResolvedValueOnce({ status: 'scored', score: 100 });
    readCloseoutInTwoHours.mockResolvedValueOnce({ status: 'scored', score: 90 });

    const res = await readMonthlyScorecard(TECH_ID, '2027-05', { consecutiveGoldPrior: 2 }, mockConn);
    // (100*33 + 95*27 + 100*27 + 90*13) / 100 = 9735 / 100 = 97.35 (truck and reviews carry 0 weight)
    expect(res.complete).toBe(true);
    expect(res.score).toBe(97.35);
    expect(res.tier).toBe('gold');
    expect(res.bonusCents).toBe(30000);
    expect(res.rollingWindow).toEqual({ month: '2027-05', from: '2027-03-01', to: '2027-05-31' });
  });

  test('product use gives full points whatever the comparison says, and keeps the comparison for the office (owner 2026-12-21)', async () => {
    const mockConn = {
      raw: jest.fn()
        .mockResolvedValueOnce({ rows: [{ visits: 100, month_visits: 20 }] })
        .mockResolvedValueOnce({ rows: [{ total: 0 }] }),
    };
    callbackCreditByTechnician.mockResolvedValueOnce(new Map([[TECH_ID, 2]])); // 2/100 -> 100
    readArrivalOnTime.mockResolvedValueOnce({ status: 'scored', score: 80 });
    const comparison = { status: 'scored', score: 0, deviationPct: -100 };
    readSiteOneProductUse.mockResolvedValueOnce(comparison);
    readCloseoutInTwoHours.mockResolvedValueOnce({ status: 'scored', score: 90 });

    const res = await readMonthlyScorecard(TECH_ID, '2027-02', {}, mockConn);
    // (100*33 + 80*27 + 100*27 + 90*13) / 100 = 93.30. Scored as 0, product use would leave 66.30: under the 80
    // a commission rate above 5% needs.
    expect(res.score).toBe(93.3);
    expect(res.details.productUse).toBe(comparison);
  });

  test('re-weights a low_volume part and awards 100 for owner_missing closeout', async () => {
    const mockConn = {
      raw: jest.fn()
        .mockResolvedValueOnce({ rows: [{ visits: 80, month_visits: 20 }] })
        .mockResolvedValueOnce({ rows: [{ total: 2 }] }), // 2 reviews -> 50 (0 weight)
    };
    callbackCreditByTechnician.mockResolvedValueOnce(new Map([[TECH_ID, 2]])); // 2.5/100 -> 87.5
    readArrivalOnTime.mockResolvedValueOnce({ status: 'low_volume', score: null });
    readSiteOneProductUse.mockResolvedValueOnce({ status: 'low_volume', score: null }); // full points all the same
    readCloseoutInTwoHours.mockResolvedValueOnce({ status: 'owner_missing', score: null });

    const res = await readMonthlyScorecard(TECH_ID, '2027-03', {}, mockConn);
    // Active weights: callbacks 33 (87.5), productUse 27 (100), closeout 13 (100) -> sum = 73
    // Weighted = 2887.5 + 2700 + 1300 = 6887.5; 6887.5 / 73 = 94.349 -> 94.35 (Gold -> $200)
    expect(res.complete).toBe(true);
    expect(res.activeWeightSum).toBe(73);
    expect(res.score).toBe(94.35);
    expect(res.tier).toBe('gold');
    expect(res.bonusCents).toBe(20000);
  });

  test('readSeasonScorecard tracks Gold streak across Mar-Aug and qualifies for $500 top prize at 5+ Gold', async () => {
    const mockConn = {
      raw: jest.fn().mockImplementation((sql) => {
        if (sql.includes('canonical_records')) return Promise.resolve({ rows: [{ visits: 100, month_visits: 20 }] });
        return Promise.resolve({ rows: [{ total: 4 }] });
      }),
    };
    callbackCreditByTechnician.mockResolvedValue(new Map([[TECH_ID, 1]]));
    readArrivalOnTime.mockResolvedValue({ status: 'scored', score: 100 });
    readSiteOneProductUse.mockResolvedValue({ status: 'scored', score: 100 });
    readCloseoutInTwoHours.mockResolvedValue({ status: 'scored', score: 100 });

    const season = await readSeasonScorecard(TECH_ID, 2027, {}, mockConn);
    expect(season.months).toHaveLength(6);
    expect(season.months[0].bonusCents).toBe(20000); // Mar: 1st Gold ($200)
    expect(season.months[1].bonusCents).toBe(20000); // Apr: 2nd Gold ($200)
    expect(season.months[2].bonusCents).toBe(30000); // May: 3rd straight Gold ($300)
    expect(season.topPrize).toEqual({
      qualified: true,
      goldMonths: 6,
      scoredMonths: 6,
      averageScore: 100,
      prizeCents: 50000,
      altPaidDaysOff: 0,
    });

    // Preserving an existing Jan-Feb Gold streak (2 prior) awards $300 in March
    const carried = await readSeasonScorecard(TECH_ID, 2027, { consecutiveGoldPrior: 2 }, mockConn);
    expect(carried.months[0].bonusCents).toBe(30000);
    // Verify review SQL uses earned_at and restricts to PAYOUT_ELIGIBLE_SOURCES
    const reviewCall = mockConn.raw.mock.calls.find(([sql]) => sql.includes('review_incentive_payouts'));
    expect(reviewCall[0]).toContain('earned_at');
    expect(reviewCall[0]).toContain('source = ANY(?)');
    expect(reviewCall[0]).not.toContain('review_published_at');
  });

  describe('truck care (owner 2026-12-28)', () => {
    const month = (truckCare) => {
      callbackCreditByTechnician.mockResolvedValueOnce(new Map([[TECH_ID, 0]])); // 100
      readArrivalOnTime.mockResolvedValueOnce({ status: 'scored', score: 80 });
      readCloseoutInTwoHours.mockResolvedValueOnce({ status: 'scored', score: 100 });
      readTruckCare.mockResolvedValueOnce(truckCare);
      return readMonthlyScorecard(TECH_ID, '2027-02', {}, {
        raw: jest.fn().mockResolvedValueOnce({ rows: [{ visits: 100, month_visits: 20 }] }).mockResolvedValueOnce({ rows: [{ total: 0 }] }),
      });
    };

    test('is 15% of the score once it counts for the technician', async () => {
      const res = await month({ status: 'scored', score: 50, done: 3, due: 6, tasks: [] });
      expect(res.weights).toEqual({ callbacks: 28, arrival: 23, productUse: 23, truck: 15, closeout: 11, reviews: 0 });
      expect(res.score).toBe(87.9); // 28 + 80% of 23 + 23 + 50% of 15 + 11
    });

    test('is no part of the score before that: the old weights stand', async () => {
      const res = await month(null);
      expect(res.weights.truck).toBe(0);
      expect(res.score).toBe(94.6); // 33 + 80% of 27 + 27 + 13
    });

    test('a month that asked for nothing leaves the other parts to make the score', async () => {
      const res = await month({ status: 'low_volume', score: null, done: 0, due: 0, tasks: [] });
      expect(res.score).toBe(94.59); // 80.4 of 85
    });
  });

  test('rejects invalid technicianId or year', async () => {
    await expect(readMonthlyScorecard('bad-id', '2027-03')).rejects.toThrow(MonthlyScorecardError);
    await expect(readSeasonScorecard(TECH_ID, 1999)).rejects.toThrow(MonthlyScorecardError);
  });

  test('reads active tech_scorecard_safety_caps row and caps a Gold month at 79 ($0 bonus)', async () => {
    const capRow = {
      id: 'cap-1',
      reason: 'wrong_product_application',
      note: 'Applied non-label rate',
      recorded_at: '2027-05-12T15:00:00.000Z',
    };
    const mockConn = jest.fn((table) => {
      if (table === 'tech_scorecard_safety_caps') {
        const chain = {
          where: jest.fn(() => chain),
          whereNull: jest.fn(() => chain),
          first: jest.fn(async () => capRow),
        };
        return chain;
      }
      throw new Error(`Unexpected table ${table}`);
    });
    mockConn.raw = jest.fn()
      .mockResolvedValueOnce({ rows: [{ visits: 100, month_visits: 20 }] })
      .mockResolvedValueOnce({ rows: [{ total: 5 }] });
    callbackCreditByTechnician.mockResolvedValueOnce(new Map([[TECH_ID, 1]]));
    readArrivalOnTime.mockResolvedValueOnce({ status: 'scored', score: 100 });
    readSiteOneProductUse.mockResolvedValueOnce({ status: 'scored', score: 100 });
    readCloseoutInTwoHours.mockResolvedValueOnce({ status: 'scored', score: 100 });

    const res = await readMonthlyScorecard(TECH_ID, '2027-05', { consecutiveGoldPrior: 2 }, mockConn);
    expect(res.complete).toBe(true);
    expect(res.uncappedScore).toBe(100);
    expect(res.score).toBe(79);
    expect(res.safetyCapped).toBe(true);
    expect(res.safetyCap).toEqual({
      id: 'cap-1',
      reason: 'wrong_product_application',
      note: 'Applied non-label rate',
      recordedAt: '2027-05-12T15:00:00.000Z',
    });
    expect(res.tier).toBe('none');
    expect(res.bonusCents).toBe(0);
  });
});
