/**
 * Reported cost figures (owner 2026-12-25: the internal cost figures get corrected, customer prices stay). Each figure is
 * pinned here with the prices beside it, so a later cost change that reaches a price or holds a quote fails.
 */
const { priceMosquito, priceLawnCare, pricePestControl, generateEstimate, constants } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { SERVICE_TIME_STANDARDS } = require('../services/scheduling/service-time-standards');
const { LAWN_REPORTING_MINUTES } = require('@waves/lawn-cost-floor');

const { productCosts } = constants.MOSQUITO;
const POLYZONE = productCosts.polyzoneOz;
afterEach(() => { productCosts.polyzoneOz = POLYZONE; });

const LOTS = [6000, 12000, 25000, 50000];
const mosquito = (lotSqFt, tier) => priceMosquito({ lotSqFt, homeSqFt: 2000 }, { tier });
const LAWN = { track: 'st_augustine', lawnFreq: 9 };
const EASY = { turfSf: 4250 };
const HARD = {
  turfSf: 4250, overallPestPressure: 'HIGH', maintenanceCondition: 'POOR', shrubDensity: 'HEAVY', landscapeComplexity: 'COMPLEX',
};

describe('mosquito', () => {
  test('a visit costs the card mix on 20% of the lot, in whole gallons', () => {
    const gallons = { 5000: 1, 7500: 1, 10000: 2, 15000: 2, 20000: 3, 30000: 4, 43560: 6 };
    for (const [lot, count] of Object.entries(gallons)) {
      expect(mosquito(Number(lot), 'monthly12').costs.materialPerVisit).toBeCloseTo(count * 6.59, 1);
    }
  });

  test('the sprayed share is of the lot, not the area left after the house and hardscape', () => {
    const line = priceMosquito({ lotSqFt: 15100, mosquitoTreatableSqFt: 12000 }, { tier: 'monthly12' });
    expect(line.mosquitoTreatableSqFt).toBe(12000); // 2 gallons if this were the base
    expect(line.costs.materialPerVisit).toBe(19.77); // 3 gallons
    expect(mosquito(12000, 'monthly12').costs.adulticide).toBe('Deltamethrin');
  });

  test('prices are the ones sold before the cost was corrected', () => {
    expect(LOTS.map((lot) => mosquito(lot, 'seasonal9').perVisit)).toEqual([77, 80, 94, 110]);
    expect(LOTS.map((lot) => mosquito(lot, 'monthly12').perVisit)).toEqual([69, 72, 86, 98]);
  });

  test('the saved estimate shape carries the low margin to the office review note', () => {
    const estimate = generateEstimate({
      homeSqFt: 2000, lotSqFt: 43560, propertyType: 'single_family', services: { mosquito: { tier: 'monthly12' } },
    });
    const line = estimate.lineItems.find((item) => item.service === 'mosquito');
    expect(line.belowMarginFloor).toBe(true);
    expect(mapV1ToLegacyShape(estimate).results.mqMeta).toMatchObject({ belowMarginFloor: true, finalMargin: line.finalMargin });
  });

  test('a margin a few cents under the floor still gets the office note', () => {
    productCosts.polyzoneOz = 387 / 128;
    const line = generateEstimate({
      homeSqFt: 2000, lotSqFt: 17000, propertyType: 'single_family', services: { mosquito: { tier: 'monthly12' } },
    }).lineItems.find((item) => item.service === 'mosquito');
    expect(line.annual).toBe(900);
    expect(line.costs.annualCost).toBeCloseTo(585.12, 2); // 34.99%; whole dollars read 35%
    expect(line.belowMarginFloor).toBe(true);
  });

  test('a margin under the floor is reported and never holds the quote or moves the price', () => {
    const before = mosquito(12000, 'monthly12');
    productCosts.polyzoneOz = POLYZONE * 10;
    const after = mosquito(12000, 'monthly12');
    expect(after.marginFloorOk).toBe(false);
    expect(after.requiresManualReview).toBe(false);
    expect(after.manualReviewReasons).toEqual(before.manualReviewReasons);
    expect([after.perVisit, after.annual, after.monthly]).toEqual([before.perVisit, before.annual, before.monthly]);
  });
});

describe('lawn', () => {
  test('the reported time is the owner standard: 20 minutes on site and 12 of drive, whatever the size', () => {
    for (const turfSf of [2500, 4250, 12000]) {
      const { costs } = priceLawnCare({ turfSf }, LAWN);
      expect([costs.annualLabor, costs.annualDrive]).toEqual([105, 63]); // 9 visits at $35/hr
    }
    expect(LAWN_REPORTING_MINUTES).toEqual({
      onSite: SERVICE_TIME_STANDARDS.recurringLawn.workMinutes, drive: constants.GLOBAL.REPORTING_DRIVE_MINUTES,
    });
  });

  test('high pressure and poor condition add no callback cost to the reported margin', () => {
    const [easy, hard] = [EASY, HARD].map((property) => priceLawnCare(property, LAWN));
    expect(hard.costs.annualCallbackReserve).toBe(18); // $2 a visit
    expect(hard.costs).toEqual(easy.costs);
    expect(hard.margin).toBe(easy.margin);
  });

  test('the price and the floor keep their own cost, adders included', () => {
    const [easy, hard] = [EASY, HARD].map((property) => priceLawnCare(property, LAWN));
    expect([easy.annual, hard.annual]).toEqual([576, 576]);
    expect([easy.minimumCollectedAnnualPrice, hard.minimumCollectedAnnualPrice]).toEqual([506.54, 766.16]);
    expect(priceLawnCare(HARD, { ...LAWN, useLawnCostFloor: true }).annual).toBe(774);
  });

  test('a saved cost-plus quote keeps the margin of the cost it was priced on', () => {
    const { costFloorDetails } = priceLawnCare(HARD, { ...LAWN, costPlusList: true }).selected;
    expect(costFloorDetails.reportedCost.annualCallbackReserve).toBe(costFloorDetails.annualCallbackReserve);
    expect(costFloorDetails.reportedCost.annualCost).toBe(costFloorDetails.annualCost);
  });

  test('the saved estimate shape reports the same margin, and an older stored line still reads', () => {
    const estimate = generateEstimate({
      homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family', measuredTurfSf: 4250, services: { lawn: LAWN },
    });
    const line = estimate.lineItems.find((item) => item.service === 'lawn_care');
    const row = () => mapV1ToLegacyShape(estimate).results.lawn.find((tier) => tier.v === 9);
    expect(row().prov.margin).toBeCloseTo(line.margin, 3);
    for (const tier of line.tiers) delete tier.costFloorDetails.reportedCost;
    expect(row().prov.margin).toBeGreaterThan(line.margin); // the old floor cost: 14 fewer minutes
  });
});

describe('pest', () => {
  test('a visit costs the two-tank recipe and the prices stand', () => {
    const rows = ['quarterly', 'bimonthly', 'monthly'].map((frequency) => (
      pricePestControl({ homeSqFt: 2500, lotSqFt: 9000 }, { frequency })
    ));
    expect(rows.map((row) => row.costs.materialPerVisit)).toEqual([2.26, 1.94, 1.94]);
    expect(rows.map((row) => row.perApp)).toEqual([115, 101.2, 89.7]);
  });
});
