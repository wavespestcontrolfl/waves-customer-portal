/**
 * tsMeta.palmAddPerVisit: what the priced palms add to one visit, for the staff
 * estimate builder (owner 2026-12-22). It is the selected program's own price
 * minus the same quote with no palms, on the quote's stamped rates.
 */
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { TREE_SHRUB } = require('../services/pricing-engine/constants');

const NINE_DOLLARS = { perPalmAnnual: 9, minutesPerPalmVisit: 1.5, largePalmFactor: 2.5 };
let savedReserve;
beforeEach(() => {
  savedReserve = TREE_SHRUB.routinePalmCareReserve;
  TREE_SHRUB.routinePalmCareReserve = { ...NINE_DOLLARS };
});
afterEach(() => { TREE_SHRUB.routinePalmCareReserve = savedReserve; });

const quote = (treeShrub, bedArea = 1400) => mapV1ToLegacyShape(generateEstimate({
  homeSqFt: 2000, stories: 1, lotSqFt: 9000, bedArea,
  services: { treeShrub: { tier: 'standard', access: 'easy', treeCount: 3, ...treeShrub } },
}));
const selected = (mapped) => mapped.results.ts.find((row) => row.selected);

describe('tsMeta.palmAddPerVisit', () => {
  test('4 palms add $15.83 to a 6x visit, the exact gap between the two quotes', () => {
    const withPalms = quote({ palmCount: 4 });
    expect(withPalms.results.tsMeta.palmAddPerVisit).toBe(15.83);
    expect(selected(withPalms).pa).toBe(95.83);
    expect(selected(quote({})).pa).toBe(80);
  });

  test('follows the selected program, and large palms add more', () => {
    const nine = quote({ palmCount: 4, tier: 'enhanced' });
    expect(nine.results.tsMeta.palmAddPerVisit)
      .toBeCloseTo(selected(nine).pa - selected(quote({ tier: 'enhanced' })).pa, 1);
    expect(quote({ palmCount: 4, largePalmCount: 1 }).results.tsMeta.palmAddPerVisit).toBeGreaterThan(15.83);
  });

  test('an office 4x quote says what its palms add to one of its 4 visits', () => {
    const four = quote({ palmCount: 4, tier: 'four_x' });
    const none = quote({ tier: 'four_x' });
    expect(selected(four)).toMatchObject({ tier: 'four_x', v: 4 });
    expect(four.results.tsMeta.palmAddPerVisit).toBeGreaterThan(0);
    expect(four.results.tsMeta.palmAddPerVisit).toBeCloseTo(selected(four).pa - selected(none).pa, 1);
  });

  test('a saved quote keeps the palm rate it was stamped with after the live rate changes', () => {
    TREE_SHRUB.routinePalmCareReserve = { ...NINE_DOLLARS, perPalmAnnual: 16 };
    const stamped = generateEstimate({
      homeSqFt: 2000, stories: 1, lotSqFt: 9000, bedArea: 1400,
      services: { treeShrub: { tier: 'standard', access: 'easy', treeCount: 3, palmCount: 4 } },
    });
    const atSixteen = mapV1ToLegacyShape(stamped).results.tsMeta.palmAddPerVisit;
    TREE_SHRUB.routinePalmCareReserve = { ...NINE_DOLLARS };
    expect(mapV1ToLegacyShape(stamped).results.tsMeta.palmAddPerVisit).toBe(atSixteen);
    expect(atSixteen).toBeGreaterThan(15.83);
  });

  test('is 0 when the monthly minimum sets the price either way', () => {
    TREE_SHRUB.routinePalmCareReserve = { ...NINE_DOLLARS, perPalmAnnual: 1, minutesPerPalmVisit: 0 };
    const small = quote({ palmCount: 1, treeCount: 0 }, 100);
    expect(selected(small).ann).toBe(TREE_SHRUB.tiers.standard.monthlyFloor * 12);
    expect(small.results.tsMeta.palmAddPerVisit).toBe(0);
  });

  test('is absent with no palms', () => {
    expect(quote({}).results.tsMeta).not.toHaveProperty('palmAddPerVisit');
  });

  test('is absent when the palms were not priced', () => {
    TREE_SHRUB.routinePalmCareReserve = { perPalmAnnual: 0, minutesPerPalmVisit: 0, largePalmFactor: 1 };
    const mapped = mapV1ToLegacyShape(generateEstimate({
      homeSqFt: 2000, stories: 1, lotSqFt: 9000, bedArea: 1400, palmCount: 4,
      services: { treeShrub: { tier: 'standard', access: 'easy', treeCount: 3 } },
    }));
    expect(mapped.results.tsMeta).not.toHaveProperty('palmAddPerVisit');
  });
});
