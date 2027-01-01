// The Bed Weed Control plan's price (owner 2027-01-01): $79, $89, $119 a visit, 6 visits a year, WaveGuard % on it, never under $79.
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { areaAddOnReplayOverrides } = require('../services/estimate-area-addon-knob-replay');
const { serviceCountsTowardWaveGuardTier, isTierDiscountEligible } = require('../services/pricing-engine/discount-engine');
const { AREA_ADDONS } = require('../services/pricing-engine/constants');

const HOME = { homeSqFt: 2000, lotSqFt: 8000 };
const MORE = [['pest', { frequency: 'quarterly' }], ['mosquito', { tier: 'monthly12' }], ['rodentBait', {}], ['lawn', { track: 'st_augustine', tier: 'enhanced' }]];
const quote = (areaSqFt, { others = 0, ...input } = {}) => generateEstimate({
  ...HOME, lawnSqFt: 4000, ...input, services: { ...Object.fromEntries(MORE.slice(0, others)), bedWeedControl: { areaSqFt } },
});
const lineOf = (estimate) => estimate.lineItems.find((line) => line.service === 'bed_weed_control');
const perVisitPaid = (line) => line.annualAfterDiscount / 6;
const gate = process.env.GATE_BED_WEEDS;
beforeEach(() => { process.env.GATE_BED_WEEDS = 'true'; });
afterEach(() => { if (gate === undefined) delete process.env.GATE_BED_WEEDS; else process.env.GATE_BED_WEEDS = gate; });

test.each([[1000, 79, 474], [1001, 89, 534], [2000, 89, 534], [3500, 119, 714]])('beds of %s sq ft are $%s a visit and $%s a year', (area, perVisit, annual) => {
  expect(lineOf(quote(area))).toMatchObject({ perVisit, annual, annualAfterDiscount: annual, visitsPerYear: 6 });
});

test.each([[undefined, 'bed_area_required'], [0, 'bed_area_required'], [3501, 'bed_area_above_largest_size']])('beds of %s sq ft are quoted by hand', (area, reason) => {
  expect(lineOf(quote(area))).toMatchObject({ annual: null, quoteRequired: true, manualReviewReasons: [reason] });
});

test('it takes the tier % of the other plans, and never goes under $79 a visit', () => {
  const paid = (area) => [1, 2, 3, 4].map((others) => perVisitPaid(lineOf(quote(area, { others }))));
  expect(paid(3500).map((n) => Number(n.toFixed(2)))).toEqual([119, 107.1, 101.15, 95.2]);
  expect(paid(2000).map((n) => Number(n.toFixed(2)))).toEqual([89, 80.1, 79, 79]);
  expect(paid(1000)).toEqual([79, 79, 79, 79]);
});

test('it does not count toward the tier', () => {
  // The rule acceptance reads, then the quote itself.
  expect([serviceCountsTowardWaveGuardTier('bed_weed_control'), isTierDiscountEligible('bed_weed_control')]).toEqual([false, false]);
  for (const others of [1, 2, 3]) {
    const without = generateEstimate({ ...HOME, lawnSqFt: 4000, services: Object.fromEntries(MORE.slice(0, others)) });
    expect(quote(2000, { others }).waveGuard.tier).toBe(without.waveGuard.tier);
  }
});

test('the saved row carries its price, its minutes and its discount rules', () => {
  const row = mapV1ToLegacyShape(quote(2000, { others: 2 })).recurring.services.find((service) => service.service === 'bed_weed_control');
  expect(row).toMatchObject({ name: 'Bed Weed Control', perTreatment: 80.1, listPerVisit: 89, visitsPerYear: 6, annual: 480.6, annualAfterDiscount: 480.6, estimatedOnSiteMinutes: 22, countsTowardWaveGuardTier: false, waveGuardDiscountEligible: false, detail: 'Up to 2,000 sq ft of beds | 6 visits/yr | $89 a visit before your WaveGuard discount' });
});

test('a commercial property gets no automatic price', () => {
  expect(quote(2000, { isCommercial: true, propertyType: 'commercial' }).lineItems.filter((line) => line.service === 'bed_weed_control' && line.annual)).toEqual([]);
});

describe('a saved quote', () => {
  const live = [...AREA_ADDONS.items.bed_pre_emergent.planPrices];
  afterEach(() => { AREA_ADDONS.items.bed_pre_emergent.planPrices = [...live]; });

  test('keeps its price when the settings change, and a new quote takes the new price', () => {
    const replay = areaAddOnReplayOverrides({ result: mapV1ToLegacyShape(quote(2000)) });
    AREA_ADDONS.items.bed_pre_emergent.planPrices = [99, 109, 139];
    expect(lineOf(quote(2000, replay)).perVisit).toBe(89);
    expect(lineOf(quote(2000)).perVisit).toBe(109);
  });

  test('is refused while the gate is off, where a new one just has no bed line', () => {
    const replay = areaAddOnReplayOverrides({ result: mapV1ToLegacyShape(quote(2000)) });
    delete process.env.GATE_BED_WEEDS;
    expect(() => quote(2000, replay)).toThrow('Bed Weed Control is not on sale');
    expect(lineOf(quote(2000))).toBeUndefined();
  });
});
