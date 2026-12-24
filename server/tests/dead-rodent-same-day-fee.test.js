/**
 * The $75 same-day fee on the two dead rodent services (owner 2026-12-24): its own line, once, never discounted, never a
 * service, and never the only thing to pay.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { SAME_DAY_FEE_KEY } = require('../services/pricing-engine/dead-rodent-lines');
const estimatePublic = require('../routes/estimate-public');

const HOME = { homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family' };
const TODAY = '2026-12-24';
const quote = (deadAnimalRemoval, { services = {}, ...input } = {}) => generateEstimate({ ...HOME, ...input, services: { deadAnimalRemoval, ...services } });
const oneTimeTotal = (...args) => mapV1ToLegacyShape(quote(...args)).oneTime.total;
const feeRows = (result) => result.lineItems.filter((l) => l.service === SAME_DAY_FEE_KEY);

describe('price', () => {
  test.each([
    ['reachable', undefined, 199, 274], ['attic', undefined, 299, 374],
    ['reachable', 'light', 594, 669], ['attic', 'light', 694, 769],
  ])('%s, sanitation %s: $%i, or $%i the same day', (tier, sanitation, plain, sameDay) => {
    expect(oneTimeTotal({ tier, sanitation })).toBe(plain);
    expect(oneTimeTotal({ tier, sanitation, sameDayDate: TODAY })).toBe(sameDay);
    expect(feeRows(quote({ tier, sanitation, sameDayDate: TODAY }))).toEqual([expect.objectContaining({ price: 75, sameDayDate: TODAY })]);
    expect(feeRows(quote({ tier, sanitation }))).toEqual([]);
  });

  test('a percent discount leaves the fee whole: $594 less 10% plus $75 is $609.60', () => {
    expect(oneTimeTotal({ tier: 'reachable', sanitation: 'light', sameDayDate: TODAY }, { manualDiscount: { type: 'PERCENT', value: 10 } })).toBe(609.6);
  });

  test.each([['in_wall'], [undefined]])('a custom quote (%s) says the fee on its own line and has nothing to pay yet', (tier) => {
    const result = quote({ tier, sameDayDate: TODAY });
    expect(feeRows(result)).toEqual([]);
    expect(result.lineItems.filter((l) => Number(l.price) > 0)).toEqual([]);
    expect(result.lineItems[0]).toMatchObject({ quoteRequired: true, sameDayDate: TODAY, detail: expect.stringMatching(/plus the \$75 same-day fee/) });
  });

  test.each([['today'], [true], ['2026-13-40'], ['12/24/2026']])('refuses a day that is not a date: %s', (sameDayDate) => {
    expect(() => quote({ tier: 'attic', sameDayDate })).toThrow(/YYYY-MM-DD/);
  });
});

describe('a charge, never a service', () => {
  test('it has no service family and the booked time does not change', () => {
    const { normalizeOneTimeBreakdown } = estimatePublic;
    const { estimateVisitDurationSummary } = require('../services/pricing-engine/service-duration');
    const saved = (input) => ({ estimate_data: { result: mapV1ToLegacyShape(quote(input)) } });
    const minutes = (input) => estimateVisitDurationSummary(saved(input), { serviceMode: 'one_time' }).onSiteMinutes;
    expect(minutes({ tier: 'attic', sanitation: 'light', sameDayDate: TODAY })).toBe(minutes({ tier: 'attic', sanitation: 'light' }));
    const fee = normalizeOneTimeBreakdown(saved({ tier: 'attic', sameDayDate: TODAY }).estimate_data).items.find((i) => i.service === SAME_DAY_FEE_KEY);
    expect(fee).toMatchObject({ label: 'Same-Day Service Fee', sameDayDate: TODAY });
    expect(estimatePublic.serviceCategoryForOneTimeItem(fee)).toBeNull();
  });

  test('it never makes a visit, and the visit stays the removal', () => {
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    const rows = resolveEstimateSlotProfile({ id: 'e1', estimate_data: { result: mapV1ToLegacyShape(quote({ tier: 'attic', sanitation: 'light', sameDayDate: TODAY })) } }, { serviceMode: 'one_time' }).services;
    expect(rows.map((r) => r.engineKey)).toEqual(['rodent_dead_animal_sanitation']);
  });
});
