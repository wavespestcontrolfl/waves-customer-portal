/**
 * Unit coverage for @waves/lawn-cost-floor — the single source of truth the
 * server pricing engine and the client estimate preview both import.
 * Behavioral parity with each consumer is covered by lawn-client-server-parity
 * and lawn-pricing-golden-master; this pins the pure functions directly.
 */
const {
  LAWN_V13_WHOLE_LAWN_PER_1K_YR,
  LAWN_V13_SPOT_RESERVE_PER_1K_VISIT,
  LAWN_V13_ANNUAL_PER_1K_YR,
  LAWN_MATERIAL_BUDGETS,
  MATERIAL_REFERENCE_SQFT,
  lawnMaterialBudget,
  lawnMaterialCostPerVisit,
  lawnComplexityMinutes,
  computeLawnCostFloor,
} = require('@waves/lawn-cost-floor');

function v13ExpectedReferenceBudget(visits) {
  const wholeLawn = visits === 9 ? 20.35 : LAWN_V13_WHOLE_LAWN_PER_1K_YR * (visits / 12);
  const per1k = wholeLawn + LAWN_V13_SPOT_RESERVE_PER_1K_VISIT * visits;
  return Math.ceil(per1k * (MATERIAL_REFERENCE_SQFT / 1000));
}

describe('lawnMaterialBudget', () => {
  it('returns the Lawn V13 budget (12x $22.87/1k/yr base, 9x actual $20.35/1k/yr + $0.75/1k/visit spot reserve) with per-grass reserves', () => {
    expect(LAWN_V13_WHOLE_LAWN_PER_1K_YR).toBe(22.87);
    expect(LAWN_V13_SPOT_RESERVE_PER_1K_VISIT).toBe(0.75);
    expect(LAWN_V13_ANNUAL_PER_1K_YR).toBe(31.87);
    expect(LAWN_MATERIAL_BUDGETS.st_augustine).toEqual({ 4: 48, 6: 72, 9: 122, 12: 144 });
    expect(LAWN_MATERIAL_BUDGETS.bermuda).toEqual({ 4: 50, 6: 75, 9: 127, 12: 150 });
    expect(LAWN_MATERIAL_BUDGETS.zoysia).toEqual({ 4: 64, 6: 95, 9: 157, 12: 185 });
    expect(LAWN_MATERIAL_BUDGETS.bahia).toEqual({ 4: 32, 6: 48, 9: 68, 12: 88 });
  });
  it('falls back to st_augustine for an unknown track', () => {
    expect(lawnMaterialBudget('made_up', 6)).toBe(LAWN_MATERIAL_BUDGETS.st_augustine[6]);
  });

  it('keeps every V13 turf track budget at or above the Lawn V13 cost basis at 4,500 sqft', () => {
    for (const track of ['st_augustine', 'bermuda', 'zoysia']) {
      for (const visits of [4, 6, 9, 12]) {
        expect(lawnMaterialBudget(track, visits)).toBeGreaterThanOrEqual(
          v13ExpectedReferenceBudget(visits)
        );
      }
    }
    expect(lawnMaterialBudget('bahia', 12)).toBeLessThan(lawnMaterialBudget('st_augustine', 12));
  });
});

describe('lawnMaterialCostPerVisit', () => {
  it('scales the annual budget by sf/4500 UNCLAMPED (the old drift source)', () => {
    // 0.556× at 2,500 sqft — below the removed 0.6 clamp floor.
    expect(lawnMaterialCostPerVisit(141, 2500, 9)).toBeCloseTo((141 * (2500 / 4500)) / 9, 9);
    // 4.0× at 18,000 sqft — above the removed 2.5 clamp ceiling.
    expect(lawnMaterialCostPerVisit(141, 18000, 9)).toBeCloseTo((141 * (18000 / 4500)) / 9, 9);
  });
});

describe('lawnComplexityMinutes', () => {
  it('sums landscape/shrub/fence terms like the server', () => {
    expect(lawnComplexityMinutes({})).toBe(0);
    expect(lawnComplexityMinutes({ landscapeComplexity: 'MODERATE' })).toBe(5);
    expect(lawnComplexityMinutes({ landscapeComplexity: 'COMPLEX' })).toBe(10);
    expect(lawnComplexityMinutes({ shrubDensity: 'HEAVY' })).toBe(5);
    // largeDriveway is retired estimator-wide (2026-07-30): a legacy caller
    // still passing the flag must get no minutes for it.
    expect(lawnComplexityMinutes({ hasLargeDriveway: true })).toBe(0);
    expect(lawnComplexityMinutes({ hasPrivacyFence: true })).toBe(5);
    expect(lawnComplexityMinutes({ landscapeComplexity: 'complex', shrubDensity: 'heavy', hasPrivacyFence: true })).toBe(20);
  });
});

describe('computeLawnCostFloor', () => {
  it('reproduces the canonical 4,250 St-Aug Enhanced/9 DENSE floor under inventory-backed guardrails', () => {
    const floor = computeLawnCostFloor({
      lawnSqFt: 4250,
      visits: 9,
      materialCostPerVisit: lawnMaterialCostPerVisit(167, 4250, 9),
      laborMinutesBase: 12,
      laborMinutesPer1000Sqft: 2.5,
      complexityMinutes: 0,
      laborRate: 35,
      routeDriveMinutes: 5,
      callbackReservePerVisit: 2,
      equipmentReservePerVisit: 0,
      adminAnnual: 51,
      targetGrossMargin: 0.55,
    });
    const perApp = Math.ceil(floor.minimumCollectedAnnualPrice / 9);
    expect(perApp).toBe(92);
    expect(perApp * 9).toBe(828);
  });
});
