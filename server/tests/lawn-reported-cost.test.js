/**
 * The lawn cost the quote tool reports (owner 2026-12-30: "Yes, update this"): one program, one figure for every grass.
 * It feeds the cost, the margin and the low-margin warning and never a price. A saved quote that replays with the cost floor
 * armed sells at the older budgets, so those stay as they were.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const floorPackage = require('@waves/lawn-cost-floor');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { extractEngineInputs } = require('../routes/estimate-public');

const TRACKS = ['st_augustine', 'bermuda', 'zoysia', 'bahia'];
const quote = (engine, track, lawnSqFt, extra = {}) => engine.generateEstimate({
  homeSqFt: 2000, stories: 1, lotSqFt: 30000, propertyType: 'single_family', lawnSqFt,
  services: { lawn: { track, lawnFreq: 9 }, pest: { frequency: 'quarterly' } }, ...extra,
});
const lawnOf = (estimate) => estimate.lineItems.find((line) => line.service === 'lawn_care');

describe('lawn products in the reported cost', () => {
  test.each([[9, 147.06], [12, 168.33]])('8,545 sq ft, %s visits: $%s a year', (visits, dollars) => {
    expect(floorPackage.lawnReportedAnnualMaterial(8545, visits)).toBeCloseTo(dollars, 2);
  });

  test('every number of visits and a missing lawn size give a real figure; short plans take their share of 12 visits', () => {
    for (const visits of [4, 6, 9, 12]) for (const size of [undefined, 0, 1500, 30000]) expect(floorPackage.lawnReportedAnnualMaterial(size, visits)).toBeGreaterThan(0);
    expect(floorPackage.lawnReportedAnnualMaterial(8545, 6)).toBeCloseTo(168.33 / 2, 1);
  });

  test('8,545 sq ft, 9 visits: still $840, at a 45.9% margin, the same cost for every grass', () => {
    for (const track of TRACKS) {
      expect(lawnOf(quote({ generateEstimate }, track, 8545))).toMatchObject({ annual: 840, margin: 0.459, costs: { total: 454.14, annualCallbackReserve: 0 } });
    }
  });
});

describe('the reported cost never reaches a price', () => {
  const withReportedMaterial = (material) => {
    let engine;
    jest.isolateModules(() => {
      jest.doMock('@waves/lawn-cost-floor', () => ({
        ...floorPackage,
        computeLawnReportedCost: (args) => floorPackage.computeLawnReportedCost({ ...args, annualMaterial: material }),
      }));
      engine = require('../services/pricing-engine/estimate-engine');
    });
    jest.dontMock('@waves/lawn-cost-floor');
    return engine;
  };
  const prices = (estimate) => ({
    summary: Object.fromEntries(Object.entries(estimate.summary).filter(([key]) => !/margin|cost/i.test(key))),
    lines: estimate.lineItems.map((line) => [
      line.service, line.perApp, line.annual, line.monthly, line.annualAfterDiscount, line.monthlyAfterDiscount, line.minimumCollectedAnnualPrice,
      (line.tiers || []).map((tier) => [tier.tier, tier.perApp, tier.annual, tier.monthly, tier.costFloorAnnual]),
    ]),
  });

  test.each([0, 90000, NaN])('products at %s a year: every price, discount and floor is the same', (material) => {
    const moved = withReportedMaterial(material);
    for (const track of TRACKS) for (const size of [1500, 8545, 22000]) for (const floor of [{}, { useLawnCostFloor: true }]) {
      for (const discount of [{}, { manualDiscount: { type: 'PERCENT', value: 30 } }]) {
        const [now, other] = [{ generateEstimate }, moved].map((engine) => quote(engine, track, size, { ...floor, ...discount }));
        expect(prices(other)).toEqual(prices(now));
        expect(lawnOf(other).costs.total).not.toBe(lawnOf(now).costs.total);
      }
    }
  });
});

describe('a saved quote priced with the cost floor armed', () => {
  // Dollars from the engine before 2026-12-30. A link already sent must open at these.
  test.each([['st_augustine', 3000, 558], ['st_augustine', 8545, 900], ['st_augustine', 20000, 1611], ['bermuda', 3000, 558], ['bermuda', 8545, 909], ['bermuda', 20000, 1638], ['zoysia', 3000, 594], ['zoysia', 8545, 999], ['zoysia', 20000, 1845]])('%s, %s sq ft reopens at $%s a year', (track, lawnSqFt, annual) => {
    const services = { lawn: { track, lawnFreq: 9 } };
    const saved = {
      engineInputs: { homeSqFt: 2000, stories: 1, lotSqFt: 30000, propertyType: 'single_family', lawnSqFt, features: { complexity: 'complex', shrubs: 'heavy' }, services },
      engineResult: { pricingMetadata: { lawnCostFloorArmed: true }, lineItems: [{ service: 'lawn_care', annual }] },
    };
    expect(lawnOf(generateEstimate(extractEngineInputs(saved)))).toMatchObject({ annual, costFloorApplied: true });
  });
});
