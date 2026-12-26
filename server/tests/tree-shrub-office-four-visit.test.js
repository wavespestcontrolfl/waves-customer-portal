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
const staffQuote = (treeShrubTier, options = {}, { services = ['LAWN', 'TREE_SHRUB'], member = [] } = {}) => ({
  result: mapV1ToLegacyShape(generateEstimate({
    ...translateV2CallToV1Input(PROFILE, services, { treeShrubTier, lawnFreq: 9, ...options }), priorQualifyingServices: member, recurringCustomer: member.length > 0,
  })),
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
    const lines = (q) => scheduleLinesFromEstimate({ id: 'est-1', status: 'sent', monthly_total: 80, onetime_total: 0, estimate_data: q }, index);
    const line = (q) => lines(q).find((entry) => /shrub/i.test(entry.name));
    expect(line(quote)).toMatchObject({ serviceId: 'svc-4', cadence: 'quarterly', visitsPerYear: 4, officeFourVisit: true });
    // $101.50 before the bundle discount; the customer was quoted, and must be booked at, $91.35.
    expect(line(quote).price).toBe(91.35);
    const staffDiscount = staffQuote('four_x', { manualDiscount: { type: 'FIXED', value: 50 } });
    expect(shrubRow(staffDiscount).manualFinalAnnual).toBeLessThan(365.40);
    expect(line(staffDiscount).price).toBeCloseTo(shrubRow(staffDiscount).manualFinalAnnual / 4, 2);
    // The rest of a 4x quote books at its quoted price too; a 6x quote's lines are as before.
    expect(lines(quote).map((entry) => entry.price)).toEqual([66, 91.35]);
    expect(lines(staffQuote('standard')).map((entry) => entry.price)).toEqual([73.33, 80]);
    expect(line(staffQuote('standard'))).not.toHaveProperty('officeFourVisit');
    // Without the quarterly catalog row, the 6-visit row never stands in for it.
    const sixOnly = indexServicesForSchedule([{ id: 'svc-6', service_key: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care Service', category: 'tree_shrub', frequency: 'bimonthly', visits_per_year: 6 }]);
    expect(scheduleLinesFromEstimate({ id: 'est-1', status: 'sent', monthly_total: 80, onetime_total: 0, estimate_data: quote }, sixOnly)[1])
      .toMatchObject({ serviceId: null, cadence: 'quarterly', visitsPerYear: 4, officeFourVisit: true, price: 91.35 });
    // No provable quoted price: blank for staff, never the quote's monthly or one-time total.
    const { annualAfterDiscount: _net, ...unproven } = shrubRow(quote);
    expect(lines({ result: { recurring: { discount: 0.1, services: [unproven] } } })).toEqual([expect.objectContaining({ officeFourVisit: true, price: null })]);
  });

  test('an existing customer adding shrubs alone is shown the member price the office saved', () => {
    const alone = (options) => staffQuote('four_x', options, { services: ['TREE_SHRUB'], member: ['pest_control'] });
    const [program] = treeShrubFrequenciesFromResultStats(alone());
    expect(program).toMatchObject({ annual: 365.4, perTreatment: 91.35 });
    expect(program.annual).toBe(alone().result.recurring.annualAfterDiscount);
    // A staff discount comes off once.
    const discounted = alone({ manualDiscount: { type: 'FIXED', value: 50 } });
    expect(treeShrubFrequenciesFromResultStats(discounted)[0]).toMatchObject({ annual: 315.4, perTreatment: 78.85 });
    expect(discounted.result.recurring.annualAfterDiscount).toBe(315.4);
    // $328.86 over 4 visits is $82.215: shown and billed as $82.22.
    expect(treeShrubFrequenciesFromResultStats(alone({ manualDiscount: { type: 'PERCENT', value: 10 } }))[0]).toMatchObject({ annual: 328.86, perTreatment: 82.22 });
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
  test.each([['standard', 6], [undefined, 6]])('a %s quote keeps its one row, has no 4x row and no tier key on the saved row', (tier, visits) => {
    const quote = staffQuote(tier);
    expect(quote.result.results.ts.map((row) => row.tier)).toEqual(['standard']);
    expect(treeShrubFrequenciesFromResultStats(quote).map((row) => row.key)).toEqual(['standard']);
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
    expect(gate({ tier: 'four_x', visitsPerYear: 4, frequency: 5 })).toBe(true);
    expect(gate({ tier: 'four_x', visitsPerYear: 4, serviceKey: 'tree_shrub_program' })).toBe(true);
    expect(gate({ tier: 'four_x', visitsPerYear: 4, frequencyKey: 5 })).toBe(true);
    // The page asks for a new quote too when the saved row disagrees with its 4x program, or 4x sits beside 6x.
    const beside = staffQuote('standard');
    beside.result.results.ts.push(staffQuote('four_x').result.results.ts[0]);
    expect(retiredTreeShrubRequoteNeeded(beside)).toBe(true);
    expect(retiredTreeShrubRequoteNeeded(staffQuote('standard'))).toBe(false);
    const twoShrubRows = staffQuote('four_x');
    twoShrubRows.result.recurring.services.push({ ...shrubRow(twoShrubRows), tier: 'standard', frequency: 'bimonthly', serviceKey: 'tree_shrub_program', visitsPerYear: 6 });
    expect(retiredTreeShrubRequoteNeeded(twoShrubRows)).toBe(true);
    // Staff booking and phone acceptance refuse a retired row behind a 4x one too.
    const retiredBehind = staffQuote('four_x');
    retiredBehind.result.recurring.services.push({ ...shrubRow(retiredBehind), tier: 'light' });
    const { soldOfficeFourVisits } = require('../routes/estimate-public');
    expect([soldOfficeFourVisits(staffQuote('four_x')), soldOfficeFourVisits(retiredBehind), soldOfficeFourVisits(staffQuote('standard'))]).toEqual([true, false, false]);
    expect(recurringTreeShrubRowAtRetiredCadence(retiredBehind)).toBe(true);
    const sixNamedFour = staffQuote('four_x');
    Object.assign(sixNamedFour.result.results.ts[0], { key: 'standard', tier: 'four_x' });
    expect(retiredTreeShrubRequoteNeeded(sixNamedFour)).toBe(true);
    const twoNames = staffQuote('four_x');
    Object.assign(twoNames.result.results.ts[0], { key: 'four_x', tier: 'light' });
    expect(retiredTreeShrubRequoteNeeded(twoNames)).toBe(true);
    const sixOnTheLadder = staffQuote('four_x');
    sixOnTheLadder.result.results.ts[0].v = 6;
    expect(retiredTreeShrubRequoteNeeded(sixOnTheLadder)).toBe(true);
    const mixed = staffQuote('four_x');
    shrubRow(mixed).selectedTier = 'light';
    expect(retiredTreeShrubRequoteNeeded(mixed)).toBe(true);
    const { isOfficeFourVisitTreeShrubRow } = require('../routes/estimate-public');
    expect(isOfficeFourVisitTreeShrubRow({ name: 'Lawn Care', service: 'lawn_care', tier: 'four_x', visitsPerYear: 4, frequency: 'quarterly' })).toBe(false);
    expect(() => staffQuote('light')).toThrow('Tree & Shrub program must be 6x or 4x.');
    expect(() => staffQuote('enhanced')).toThrow('Tree & Shrub program must be 6x or 4x.');
  });

  test('a technician quote refuses four_x when it prices and when it saves', () => {
    const { assertNoOperatorPriceAdjustments: check } = require('../services/pricing-engine/operator-price-adjustments');
    const refused = expect.objectContaining({ code: 'TECH_OFFICE_ONLY_PROGRAM', statusCode: 403 });
    const caught = (payload) => { try { check(payload); return null; } catch (err) { return err; } };
    expect(caught({ options: { treeShrubTier: 'four_x' } })).toEqual(refused);
    expect(caught({ estimateData: { engineRequest: { options: { treeShrubTier: 'four_x' } } } })).toEqual(refused);
    expect(caught({ estimateData: { engineInputs: { services: { treeShrub: { tier: 'four_x' } } } } })).toEqual(refused);
    expect(caught({ options: { treeShrubTier: 'standard' } })).toBeNull();
  });

  test.each([['technician', 'four_x', 403], ['admin', 'four_x', 200], ['technician', 'standard', 200]])(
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
      .find((line) => line.service === 'tree_shrub').availableTiers).toEqual(['standard']);
  });
});
