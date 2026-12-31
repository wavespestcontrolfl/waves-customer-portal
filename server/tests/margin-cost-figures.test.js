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
  test('a visit costs the planned year on 20% of the lot: one first mix, then bifenthrin and PolyZone in turn', () => {
    const material = { 5000: [1.41, 1.58], 8000: [2.25, 2.53], 10000: [2.82, 3.16], 15000: [4.23, 4.74], 20000: [5.64, 6.32], 43560: [12.28, 13.76] };
    for (const [lot, dollars] of Object.entries(material)) {
      expect(['monthly12', 'seasonal9'].map((tier) => mosquito(Number(lot), tier).costs.materialPerVisit)).toEqual(dollars);
    }
  });

  test('labor is the owner standard: minutes by lot size plus 10 of drive, at $35 an hour', () => {
    // Past 18,488 sq ft the 11 visits at a gallon per 1,000 refill the tank; the first, at a gallon per 1,500, does not yet.
    const onSite = { 5000: 20, 8000: 25, 10000: 30, 15000: 40, 20000: (50 + 11 * 55) / 12, 43560: (100 + 11 * 105) / 12 };
    for (const [lot, minutes] of Object.entries(onSite)) {
      const { costs } = mosquito(Number(lot), 'monthly12');
      expect(costs.laborPerVisit).toBeCloseTo(35 * (minutes + 10) / 60, 2);
      expect([costs.vehiclePerVisit, costs.callbackReservePerVisit]).toEqual([5, 3]);
    }
  });

  test('a refill of the 14 L tank adds five minutes, and only past a full tank', () => {
    // 18,400 sq ft is 3.68 gallons and 44.5 minutes; 18,600 is 3.72 gallons, 44.9 minutes and one refill on 11 of 12 visits.
    const yearMinutes = (lot) => Math.round((mosquito(lot, 'monthly12').costs.laborPerVisit * 60 / 35 - 10) * 12 / 5) * 5;
    expect([yearMinutes(18400), yearMinutes(18600)]).toEqual([12 * 45, 45 + 11 * 50]);
  });

  test('the year adds up from the visit parts, and scheduling keeps its own minutes', () => {
    const line = mosquito(10000, 'monthly12');
    expect(line.costs.annualCost).toBeCloseTo((2.82 + 35 * 40 / 60 + 5 + 3) * 12 + 51, 2);
    expect(line.margin).toBe(0.459);
    expect(line.estimatedOnSiteMinutes).toBe(30);
    expect(mosquito(43560, 'monthly12').estimatedOnSiteMinutes).not.toBe(100);
  });

  test('the sprayed share is of the lot, not the area left after the house and hardscape', () => {
    const line = priceMosquito({ lotSqFt: 15100, mosquitoTreatableSqFt: 12000 }, { tier: 'monthly12' });
    expect(line.mosquitoTreatableSqFt).toBe(12000); // $3.38 if this were the base
    expect(line.costs.materialPerVisit).toBe(4.26);
    expect(mosquito(12000, 'monthly12').costs.adulticide).toBe('Deltamethrin and bifenthrin in turn');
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
    productCosts.polyzoneOz = 11.586;
    const line = generateEstimate({
      homeSqFt: 2000, lotSqFt: 10000, propertyType: 'single_family', services: { mosquito: { tier: 'monthly12' } },
    }).lineItems.find((item) => item.service === 'mosquito');
    expect(line.annual).toBe(828);
    expect(line.costs.annualCost).toBeCloseTo(538.24, 2); // 34.995%; whole dollars read 35%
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
  test('the reported time grows with the lawn, 4 of the 9 visits with the spreader; the drive stays 12 minutes', () => {
    // 9 visits at $35/hr: about 20, 26 and 46 minutes each.
    for (const [turfSf, annualLabor] of [[2500, 105.58], [4250, 134.75], [12000, 240.92]]) {
      const { costs } = priceLawnCare({ turfSf }, LAWN);
      expect([costs.annualLabor, costs.annualDrive]).toEqual([annualLabor, 63]);
    }
    expect(LAWN_REPORTING_MINUTES).toEqual({
      onSite: SERVICE_TIME_STANDARDS.recurringLawn.workMinutes, drive: constants.GLOBAL.REPORTING_DRIVE_MINUTES,
    });
  });

  test('high pressure and poor condition add no callback cost to the reported margin', () => {
    const [easy, hard] = [EASY, HARD].map((property) => priceLawnCare(property, LAWN));
    expect(hard.costs.annualCallbackReserve).toBe(0); // no return allowance (owner 2026-12-28)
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
