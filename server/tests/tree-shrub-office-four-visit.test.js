// The office can quote 4 tree & shrub visits a year (four_x, owner 2026-12-22).
// Nobody else can: not the website, not the Intelligence Bar. A 6x quote never
// shows it, and the plan retired on 2026-09-24 stays retired.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const {
  recurringTreeShrubRowAtRetiredCadence, retiredTreeShrubRequoteNeeded, treeShrubFrequenciesFromResultStats,
} = require('../routes/estimate-public');

const PROFILE = {
  address: 'TEST-FOUR-VISIT', propertyType: 'single_family', category: 'residential', homeSqFt: 2000, lotSqFt: 9000,
  stories: 1, footprint: 2000, serviceZone: 'A', shrubDensity: 'MODERATE', treeDensity: 'MODERATE', landscapeComplexity: 'MODERATE',
  pool: 'NO', poolCage: 'NO', hasLargeDriveway: false, nearWater: 'NO', estimatedBedAreaSf: 1400, bedAreaSource: 'manual', treeCount: 3, estimatedTreeCount: 3,
};
const staffQuote = (treeShrubTier, options = {}) => ({
  result: mapV1ToLegacyShape(generateEstimate(translateV2CallToV1Input(PROFILE, ['LAWN', 'TREE_SHRUB'], { treeShrubTier, lawnFreq: 9, ...options }))),
});
const shrubRow = (quote) => quote.result.recurring.services.find((svc) => svc.service === 'tree_shrub');

describe('a staff 4x quote', () => {
  const quote = staffQuote('four_x');

  test('is one program at 4 visits with the full product budget', () => {
    expect(quote.result.results.ts).toHaveLength(1);
    expect(quote.result.results.ts[0]).toMatchObject({ tier: 'four_x', name: '4x applications/yr', v: 4, selected: true });
    expect(shrubRow(quote)).toMatchObject({ tier: 'four_x', frequency: 'quarterly', serviceKey: 'tree_shrub_quarterly', visitsPerYear: 4 });
    // $91.35 a visit after the 10% bundle discount (light would be about $81.60).
    expect(quote.result.results.ts[0].pa * 0.9).toBeCloseTo(91.35, 2);
  });

  test('passes the retired-plan gate and shows the customer that one program', () => {
    expect(recurringTreeShrubRowAtRetiredCadence(quote)).toBe(false);
    expect(retiredTreeShrubRequoteNeeded(quote)).toBe(false);
    expect(treeShrubFrequenciesFromResultStats(quote).map(({ key, label }) => [key, label])).toEqual([['four_x', 'Quarterly (4 visits)']]);
  });

  test('prefills the booking window with the quarterly shrub service at the quoted price a visit', () => {
    const { indexServicesForSchedule, scheduleLinesFromEstimate } = require('../routes/admin-customers')._private;
    const index = indexServicesForSchedule([
      { id: 'svc-6', service_key: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care Service', category: 'tree_shrub', frequency: 'bimonthly', visits_per_year: 6 },
      { id: 'svc-4', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care Service', category: 'tree_shrub', frequency: 'quarterly', visits_per_year: 4 },
    ]);
    const line = (q) => scheduleLinesFromEstimate({ id: 'est-1', status: 'sent', estimate_data: q }, index).find((entry) => /shrub/i.test(entry.name));
    expect(line(quote)).toMatchObject({ serviceId: 'svc-4', cadence: 'quarterly', visitsPerYear: 4, officeFourVisit: true });
    // $101.50 before the bundle discount; the customer was quoted, and must be booked at, $91.35.
    expect(line(quote).price).toBe(91.35);
    const staffDiscount = staffQuote('four_x', { manualDiscount: { type: 'FIXED', value: 50 } });
    expect(shrubRow(staffDiscount).manualFinalAnnual).toBeLessThan(365.40);
    expect(line(staffDiscount).price).toBeCloseTo(shrubRow(staffDiscount).manualFinalAnnual / 4, 2);
    expect(line(staffQuote('standard'))).not.toHaveProperty('officeFourVisit');
  });

  test('saves through the raw staff input shape too', async () => {
    const engineInputs = translateV2CallToV1Input(PROFILE, ['TREE_SHRUB'], { treeShrubTier: 'four_x' });
    const deps = { needsSync: () => false };
    expect((await serverRecomputeFromEstimateData({ engineInputs }, deps)).recomputed).toBe(true);
    await expect(serverRecomputeFromEstimateData({ engineInputs: { ...engineInputs, services: { treeShrub: { tier: 'light' } } } }, deps))
      .rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('everything else is unchanged', () => {
  test.each([['standard', 6], ['enhanced', 9], [undefined, 6]])('a %s quote keeps its two rows, has no 4x row and no tier key on the saved row', (tier, visits) => {
    const quote = staffQuote(tier);
    expect(quote.result.results.ts.map((row) => row.tier)).toEqual(['standard', 'enhanced']);
    expect(treeShrubFrequenciesFromResultStats(quote).map((row) => row.key)).toEqual(['standard', 'enhanced']);
    for (const key of ['tier', 'frequency', 'serviceKey']) expect(shrubRow(quote)).not.toHaveProperty(key);
    expect(shrubRow(quote).visitsPerYear).toBe(visits);
  });

  test('the retired plan still needs a new quote: light, a keyless 4-visit row, and a mislabeled four_x row', () => {
    const gate = (row) => recurringTreeShrubRowAtRetiredCadence({ result: { recurring: { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', ...row }] } } });
    expect(gate({ tier: 'four_x', visitsPerYear: 4 })).toBe(false);
    expect(gate({ visitsPerYear: 4 })).toBe(true);
    expect(gate({ tier: 'light', visitsPerYear: 4 })).toBe(true);
    expect(gate({ tier: 'four_x', selectedTier: 'light', visitsPerYear: 4 })).toBe(true);
    expect(gate({ tier: 'four_x', visitsPerYear: 4, visits: 12 })).toBe(true);
    expect(gate({ tier: 'four_x', visitsPerYear: 4, frequency: 'monthly' })).toBe(true);
    expect(gate({ tier: 'four_x', name: 'Quarterly Tree & Shrub Care Service' })).toBe(true);
    expect(() => staffQuote('light')).toThrow('Tree & Shrub program must be 6x, 9x or 4x.');
  });

  test('a technician quote refuses four_x when it prices and when it saves', () => {
    const { assertNoOperatorPriceAdjustments: check } = require('../services/pricing-engine/operator-price-adjustments');
    const refused = expect.objectContaining({ code: 'TECH_OFFICE_ONLY_PROGRAM', statusCode: 403 });
    const caught = (payload) => { try { check(payload); return null; } catch (err) { return err; } };
    expect(caught({ options: { treeShrubTier: 'four_x' } })).toEqual(refused);
    expect(caught({ estimateData: { engineRequest: { options: { treeShrubTier: 'four_x' } } } })).toEqual(refused);
    expect(caught({ estimateData: { engineInputs: { services: { treeShrub: { tier: 'four_x' } } } } })).toEqual(refused);
    expect(caught({ options: { treeShrubTier: 'enhanced' } })).toBeNull();
  });

  test.each([['technician', 'four_x', 403], ['admin', 'four_x', 200], ['technician', 'enhanced', 200]])(
    'posting straight to the estimate route as %s with %s answers %i', async (techRole, treeShrubTier, status) => {
      const { route } = require('../routes/property-lookup-v2').stack.find((layer) => layer.route?.path === '/calculate-estimate');
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json: jest.fn() };
      const [guard] = route.stack.map((layer) => layer.handle);
      const next = jest.fn();
      guard({ techRole, body: { profile: PROFILE, selectedServices: ['TREE_SHRUB'], options: { treeShrubTier } } }, res, next);
      expect(res.statusCode).toBe(status);
      expect(next).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      if (status === 403) expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TECH_OFFICE_ONLY_PROGRAM' }));
    });

  test('the website quote and the Intelligence Bar refuse four_x', () => {
    const { publicQuoteTreeShrubTierRejection } = require('../routes/public-quote')._internals;
    const { validateAgentEngineInput } = require('../services/intelligence-bar/estimate-tools')._private;
    expect(publicQuoteTreeShrubTierRejection('four_x')).toBeTruthy();
    expect(publicQuoteTreeShrubTierRejection('standard')).toBeNull();
    expect(validateAgentEngineInput({ homeSqFt: 2000, services: { treeShrub: { tier: 'four_x' } } })).toMatch(/not a currently sold program/);
    expect(generateEstimate(translateV2CallToV1Input(PROFILE, ['TREE_SHRUB'], {})).lineItems
      .find((line) => line.service === 'tree_shrub').availableTiers).toEqual(['standard', 'enhanced']);
  });
});
