const calc = require('../services/tech-scorecard-v2-calc');

const {
  TechScorecardV2Error,
  MONTHLY_DEFAULT_WEIGHTS,
  SAFETY_CAP_SCORE,
  monthWindow,
  rollingThreeMonthWindow,
  previousYearMonth,
  firstFridayAfterMonth,
  seasonWindowV2,
  seasonTopPrizePayDate,
  stayBonusFlatSchedule,
  nextFlatStayBonus,
  monthlyTier,
  monthlyWeightedScore,
  monthlyBonusCents,
  callbackScoreV2,
  productUseScoreV2,
  reviewScoreV2,
  seasonTopPrize,
} = calc;

describe('tech-scorecard-v2-calc', () => {
  describe('monthWindow & rollingThreeMonthWindow', () => {
    test('handles regular months, leap years, and year boundaries', () => {
      expect(monthWindow('2027-02')).toEqual({ month: '2027-02', from: '2027-02-01', to: '2027-02-28' });
      expect(monthWindow('2028-02')).toEqual({ month: '2028-02', from: '2028-02-01', to: '2028-02-29' });
      expect(rollingThreeMonthWindow('2027-01')).toEqual({ month: '2027-01', from: '2026-11-01', to: '2027-01-31' });
      expect(rollingThreeMonthWindow('2027-02')).toEqual({ month: '2027-02', from: '2026-12-01', to: '2027-02-28' });
      expect(rollingThreeMonthWindow('2027-05')).toEqual({ month: '2027-05', from: '2027-03-01', to: '2027-05-31' });
    });

    test('rejects invalid month strings', () => {
      expect(() => monthWindow('2027-13')).toThrow(TechScorecardV2Error);
      expect(() => rollingThreeMonthWindow('2027-00')).toThrow(TechScorecardV2Error);
    });
  });

  describe('monthlyWeightedScore', () => {
    const allHundred = {
      callbacks: 100, arrival: 100, productUse: 100, truck: 100, closeout: 100, reviews: 100,
    };

    test('computes exact weighted 6-part score with default weights', () => {
      const res = monthlyWeightedScore({
        callbacks: 90, arrival: 80, productUse: 100, truck: 100, closeout: 90, reviews: 50,
      });
      // (90*25 + 80*20 + 100*20 + 100*15 + 90*10 + 50*10) / 100 = 8750 / 100 = 87.5
      expect(res.complete).toBe(true);
      expect(res.score).toBe(87.5);
      expect(res.tier).toBe('silver');
      expect(res.safetyCapped).toBe(false);
    });

    test('gives full 100 points for owner_missing parts', () => {
      const res = monthlyWeightedScore({
        callbacks: 80,
        arrival: { status: 'owner_missing' },
        productUse: 80,
        truck: { status: 'owner_missing' },
        closeout: 80,
        reviews: 80,
      });
      // 80*(25+20+10+10) + 100*(20+15) = 5200 + 3500 = 8700 / 100 = 87
      expect(res.score).toBe(87);
      expect(res.effectiveParts.arrival).toEqual({ status: 'owner_missing', score: 100 });
      expect(res.effectiveParts.truck).toEqual({ status: 'owner_missing', score: 100 });
    });

    test('re-weights remaining active parts when a part is low_volume', () => {
      const res = monthlyWeightedScore({
        callbacks: 100,
        arrival: 80,
        productUse: { status: 'low_volume' },
        truck: 100,
        closeout: 100,
        reviews: 50,
      });
      // Active weight = 80 (25+20+15+10+10). Weighted = 2500 + 1600 + 1500 + 1000 + 500 = 7100.
      // 7100 / 80 = 88.75
      expect(res.complete).toBe(true);
      expect(res.activeWeightSum).toBe(80);
      expect(res.score).toBe(88.75);
      expect(res.tier).toBe('silver');
    });

    test('returns incomplete when all 6 parts are low_volume', () => {
      const low = { status: 'low_volume' };
      const res = monthlyWeightedScore({
        callbacks: low, arrival: low, productUse: low, truck: low, closeout: low, reviews: low,
      });
      expect(res.complete).toBe(false);
      expect(res.score).toBeNull();
      expect(res.tier).toBe('none');
    });

    test('applies safety cap of 79 when safetyCapTriggered is true', () => {
      const capped = monthlyWeightedScore(allHundred, MONTHLY_DEFAULT_WEIGHTS, { safetyCapTriggered: true });
      expect(capped.uncappedScore).toBe(100);
      expect(capped.score).toBe(SAFETY_CAP_SCORE);
      expect(capped.tier).toBe('none');
      expect(capped.safetyCapped).toBe(true);

      const alreadyLow = monthlyWeightedScore(
        { callbacks: 70, arrival: 70, productUse: 70, truck: 70, closeout: 70, reviews: 70 },
        MONTHLY_DEFAULT_WEIGHTS,
        { safetyCapTriggered: true },
      );
      expect(alreadyLow.score).toBe(70);
      expect(alreadyLow.safetyCapped).toBe(false);
    });

    test('rejects non-boolean safetyCapTriggered values like "false"', () => {
      expect(() => monthlyWeightedScore(allHundred, MONTHLY_DEFAULT_WEIGHTS, { safetyCapTriggered: 'false' }))
        .toThrow(TechScorecardV2Error);
      expect(() => monthlyWeightedScore(allHundred, MONTHLY_DEFAULT_WEIGHTS, { safetyCapTriggered: 1 }))
        .toThrow(TechScorecardV2Error);
    });

    test('rejects unknown keys, weights not summing to 100, or >2 decimals', () => {
      expect(() => monthlyWeightedScore({ ...allHundred, ownerRating: 100 })).toThrow(TechScorecardV2Error);
      expect(() => monthlyWeightedScore(allHundred, { ...MONTHLY_DEFAULT_WEIGHTS, callbacks: 30 })).toThrow(TechScorecardV2Error);
      expect(() => monthlyWeightedScore({ ...allHundred, callbacks: 90.123 })).toThrow(TechScorecardV2Error);
    });
  });

  describe('monthlyTier & monthlyBonusCents', () => {
    test('maps flat bonus tiers including 3rd+ consecutive Gold streak', () => {
      expect(monthlyTier(90)).toBe('gold');
      expect(monthlyTier(89.99)).toBe('silver');
      expect(monthlyTier(80)).toBe('silver');
      expect(monthlyTier(79.99)).toBe('none');

      expect(monthlyBonusCents({ score: 79.99 })).toBe(0);
      expect(monthlyBonusCents({ score: 80 })).toBe(10000);
      expect(monthlyBonusCents({ score: 90, consecutiveGoldPrior: 0 })).toBe(20000);
      expect(monthlyBonusCents({ score: 92, consecutiveGoldPrior: 1 })).toBe(20000);
      expect(monthlyBonusCents({ score: 95, consecutiveGoldPrior: 2 })).toBe(30000);
      expect(monthlyBonusCents({ score: 95, consecutiveGoldPrior: 5 })).toBe(30000);
      // Silver does not get streak even if prior months were Gold
      expect(monthlyBonusCents({ score: 85, consecutiveGoldPrior: 4 })).toBe(10000);
    });

    test('rejects custom cutLines with silver <= SAFETY_CAP_SCORE', () => {
      expect(() => monthlyTier(79, { gold: 90, silver: 75 })).toThrow(TechScorecardV2Error);
      expect(() => monthlyTier(79, { gold: 90, silver: 79 })).toThrow(TechScorecardV2Error);
      expect(() => monthlyBonusCents({ score: 79, cutLines: { gold: 90, silver: 75 } })).toThrow(TechScorecardV2Error);
    });
  });

  describe('callbackScoreV2', () => {
    test('scores <= 2 per 100 as 100, >= 6 per 100 as 0, and linear in between', () => {
      expect(callbackScoreV2({ callbacks: 0, completedVisits: 0 })).toBeNull();
      expect(callbackScoreV2({ callbacks: 0, completedVisits: 100 })).toBe(100);
      expect(callbackScoreV2({ callbacks: 2, completedVisits: 100 })).toBe(100);
      expect(callbackScoreV2({ callbacks: 4, completedVisits: 100 })).toBe(50);
      expect(callbackScoreV2({ callbacks: 3, completedVisits: 100 })).toBe(75);
      expect(callbackScoreV2({ callbacks: 6, completedVisits: 100 })).toBe(0);
      expect(callbackScoreV2({ callbacks: 9, completedVisits: 100 })).toBe(0);
      // 1 callback in 30 visits = 3.333... per 100 -> (6 - 3.3333)/4 * 100 = 66.67
      expect(callbackScoreV2({ callbacks: 1, completedVisits: 30 })).toBe(66.67);
    });
  });

  describe('productUseScoreV2', () => {
    test('scores within +/-15% as 100, >= 40% off as 0, linear between', () => {
      expect(productUseScoreV2({ actualQty: 10, expectedQty: 0 })).toBeNull();
      expect(productUseScoreV2({ actualQty: 100, expectedQty: 100 })).toBe(100);
      expect(productUseScoreV2({ actualQty: 85, expectedQty: 100 })).toBe(100);
      expect(productUseScoreV2({ actualQty: 115, expectedQty: 100 })).toBe(100);
      expect(productUseScoreV2({ actualQty: 127.5, expectedQty: 100 })).toBe(50);
      expect(productUseScoreV2({ actualQty: 72.5, expectedQty: 100 })).toBe(50);
      expect(productUseScoreV2({ actualQty: 140, expectedQty: 100 })).toBe(0);
      expect(productUseScoreV2({ actualQty: 60, expectedQty: 100 })).toBe(0);
      // Equal underuse and overuse around 160 (both deviate by 44.01 -> exact 49.975 -> 49.98 half-up)
      expect(productUseScoreV2({ actualQty: 115.99, expectedQty: 160 })).toBe(49.98);
      expect(productUseScoreV2({ actualQty: 204.01, expectedQty: 160 })).toBe(49.98);
    });
  });

  describe('reviewScoreV2', () => {
    test('scores 4+ as 100, 2-3 as 50, 0-1 as 0', () => {
      expect(reviewScoreV2(0)).toBe(0);
      expect(reviewScoreV2(1)).toBe(0);
      expect(reviewScoreV2(2)).toBe(50);
      expect(reviewScoreV2(3)).toBe(50);
      expect(reviewScoreV2(4)).toBe(100);
      expect(reviewScoreV2(15)).toBe(100);
    });
  });

  describe('seasonTopPrize', () => {
    test('awards $500 flat or 2 paid days off for Gold in 5 of 6 months', () => {
      const win = seasonTopPrize({ monthlyScores: [92, 90, 88, 91, 95, 90] });
      expect(win).toEqual({
        qualified: true,
        goldMonths: 5,
        scoredMonths: 6,
        averageScore: 91,
        prizeCents: 50000,
        altPaidDaysOff: 2,
      });

      const miss = seasonTopPrize({ monthlyScores: [92, 90, 88, 89, 95, 90] });
      expect(miss.qualified).toBe(false);
      expect(miss.goldMonths).toBe(4);
      expect(miss.prizeCents).toBe(0);
      expect(miss.altPaidDaysOff).toBe(0);

      const partial = seasonTopPrize({ monthlyScores: [92, null, 90] });
      expect(partial.scoredMonths).toBe(2);
      expect(partial.averageScore).toBe(91);
      expect(partial.qualified).toBe(false);
    });
  });

  describe('payday and flat anniversary stay bonus helpers', () => {
    test('previousYearMonth steps back across year boundary', () => {
      expect(previousYearMonth('2027-01')).toBe('2026-12');
      expect(previousYearMonth('2027-05')).toBe('2027-04');
    });

    test('firstFridayAfterMonth returns first Friday strictly after month end', () => {
      expect(firstFridayAfterMonth('2027-01')).toBe('2027-02-05'); // Jan 31 Sun -> Feb 5 Fri
      expect(firstFridayAfterMonth('2027-03')).toBe('2027-04-02'); // Mar 31 Wed -> Apr 2 Fri
      expect(firstFridayAfterMonth('2027-04')).toBe('2027-05-07'); // Apr 30 Fri -> strictly after -> May 7 Fri
      expect(firstFridayAfterMonth('2027-07')).toBe('2027-08-06'); // Jul 31 Sat -> Aug 6 Fri
      expect(firstFridayAfterMonth('2027-08')).toBe('2027-09-03'); // Aug 31 Tue -> Sep 3 Fri
    });

    test('seasonWindowV2 and seasonTopPrizePayDate match Mar-Aug and last Friday of Sept', () => {
      expect(seasonWindowV2(2027)).toEqual({ start: '2027-03-01', end: '2027-08-31' });
      expect(seasonTopPrizePayDate(2027)).toBe('2027-09-24');
      expect(seasonTopPrizePayDate(2028)).toBe('2028-09-29');
    });

    test('stayBonusFlatSchedule and nextFlatStayBonus return flat $1,500 / $3,000 / $5,000 milestones', () => {
      expect(stayBonusFlatSchedule('2027-01-12')).toEqual([
        { years: 1, cents: 150000, dueDate: '2028-01-12' },
        { years: 3, cents: 300000, dueDate: '2030-01-12' },
        { years: 5, cents: 500000, dueDate: '2032-01-12' },
      ]);
      // Leap-day hire rolls to Mar 1 in non-leap milestone years (matching tech-rewards-calc.js)
      expect(stayBonusFlatSchedule('2028-02-29')).toEqual([
        { years: 1, cents: 150000, dueDate: '2029-03-01' },
        { years: 3, cents: 300000, dueDate: '2031-03-01' },
        { years: 5, cents: 500000, dueDate: '2033-03-01' },
      ]);
      expect(nextFlatStayBonus({ hireDate: '2027-01-12', asOf: '2027-06-01' })).toEqual({ years: 1, cents: 150000, dueDate: '2028-01-12' });
      expect(nextFlatStayBonus({ hireDate: '2027-01-12', asOf: '2028-01-13' })).toEqual({ years: 3, cents: 300000, dueDate: '2030-01-12' });
      expect(nextFlatStayBonus({ hireDate: '2027-01-12', asOf: '2033-01-01' })).toBeNull();
    });
  });
});
