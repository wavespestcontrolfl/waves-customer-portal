// "How your price was built" facts (owner 2026-10-20): every service on the
// estimate keeps its own tile. A pest + lawn + tree & shrub + mosquito estimate
// lost Treatable lawn behind the property facts under the old six-tile cap; one-
// and two-service estimates must stay exactly as they were.
const { buildWaveGuardIntelligencePayload } = require('../routes/estimate-public');

const labels = (payload) => payload.metrics.map((metric) => metric.label);

const inputs = {
  homeSqFt: 2400,
  lotSqFt: 9000,
  lawnSqFt: 5200,
  landscapeComplexity: 'MODERATE',
  pool: 'YES',
  poolCage: 'YES',
  poolCageSize: 'MEDIUM',
  bedArea: 1800,
  treeCount: 6,
  features: { nearWater: 'YES' },
  termitePerimeterFt: 190,
};
const build = (...names) => buildWaveGuardIntelligencePayload(
  { satelliteUrl: 'https://maps.example/satellite.png' },
  { inputs, result: { recurring: { services: names.map((name) => ({ name })) } } },
);

describe('Waves AI facts keep one tile per service', () => {
  test('pest + lawn + tree & shrub + mosquito: the lawn and pool/lanai tiles survive, in today\'s order', () => {
    const payload = build('Pest Control', 'Lawn Care', 'Tree & Shrub', 'Mosquito Control');
    expect(labels(payload)).toEqual(expect.arrayContaining(['Pool/Lanai', 'Treatable lawn', 'Ornamental beds', 'Near water']));
    expect(labels(payload)).toEqual(['Home', 'Lot', 'Near water', 'Pool/Lanai', 'Ornamental beds', 'Trees/Shrubs', 'Treatable lawn']);
    expect(payload.metrics.length).toBeLessThanOrEqual(8);
  });

  test('the old cap dropped Treatable lawn for this mix (the regression this guards)', () => {
    const payload = build('Pest Control', 'Lawn Care', 'Tree & Shrub', 'Mosquito Control');
    expect(payload.metrics.find((metric) => metric.label === 'Treatable lawn')).toEqual({ label: 'Treatable lawn', value: '5,200 sq ft' });
    expect(payload.metrics.length).toBeGreaterThan(6);
  });

  test('pest + lawn + mosquito keeps Pool/Lanai and Treatable lawn', () => {
    expect(labels(build('Pest Control', 'Lawn Care', 'Mosquito Control'))).toEqual(
      ['Home', 'Lot', 'Near water', 'Pool/Lanai', 'Treatable lawn'],
    );
  });

  test('five services show every fact the card can carry (eight)', () => {
    const payload = build('Pest Control', 'Tree & Shrub', 'Mosquito Control', 'Termite Bait Stations', 'Rodent Control');
    expect(payload.metrics.length).toBeLessThanOrEqual(8);
    expect(labels(payload)).toEqual(expect.arrayContaining(['Pool/Lanai', 'Ornamental beds', 'Near water', 'Termite perimeter']));
  });

  test('one- and two-service estimates are unchanged (six-tile cap, same order)', () => {
    expect(labels(build('Pest Control'))).toEqual(['Home', 'Lot', 'Pool/Lanai', 'Complexity']);
    expect(labels(build('Pest Control', 'Lawn Care'))).toEqual(['Home', 'Lot', 'Pool/Lanai', 'Treatable lawn']);
    expect(labels(build('Pest Control', 'Tree & Shrub'))).toEqual(['Home', 'Lot', 'Pool/Lanai', 'Ornamental beds', 'Trees/Shrubs', 'Complexity']);
    expect(labels(build('Tree & Shrub', 'Mosquito Control'))).toEqual(['Home', 'Lot', 'Near water', 'Ornamental beds', 'Trees/Shrubs', 'Complexity']);
    expect(labels(build('Lawn Care'))).toEqual(['Home', 'Lot', 'Treatable lawn']);
  });
});

describe('Trees/Shrubs fact names the palms the price includes', () => {
  const fact = (tsMeta, extraInputs = {}) => buildWaveGuardIntelligencePayload({}, {
    inputs: { ...inputs, treeCount: 3, features: { shrubs: 'moderate' }, ...extraInputs },
    result: { recurring: { services: [{ name: 'Tree & Shrub' }] }, results: { tsMeta } },
  }).metrics.find((metric) => metric.label === 'Trees/Shrubs').value;

  test('priced palms sit between the trees and the shrubs', () => {
    expect(fact({ et: 3, palmCount: 4, palmCountSource: 'service_line' })).toBe('3 trees, 4 palms, Moderate shrubs');
    expect(fact({ et: 3, palmCount: 1, palmCountSource: 'service_line' })).toBe('3 trees, 1 palm, Moderate shrubs');
  });

  test('guessed trees that the priced palms replaced are left out', () => {
    const guessed = { et: 6, treeCountSource: 'density_estimate' };
    expect(fact({ ...guessed, palmCount: 4, palmCountSource: 'service_line' }, { treeCount: undefined })).toBe('4 palms, Moderate shrubs');
    expect(fact(guessed, { treeCount: undefined })).toBe('6 trees, Moderate shrubs');
    // The density word is the same guess, so it goes too.
    const heavy = { treeCount: undefined, features: { trees: 'heavy', shrubs: 'moderate' } };
    expect(fact({ ...guessed, palmCount: 4, palmCountSource: 'service_line' }, heavy)).toBe('4 palms, Moderate shrubs');
    expect(fact({}, heavy)).toBe('Heavy trees, Moderate shrubs');
  });

  test('a draft-built quote (raw engine line, no mapped result) drops them too, and so does a price that counted no trees', () => {
    const rawFact = (line) => buildWaveGuardIntelligencePayload({}, {
      inputs: { ...inputs, treeCount: undefined, features: { trees: 'heavy', shrubs: 'moderate' } },
      result: { recurring: { services: [{ name: 'Tree & Shrub' }] }, lineItems: [{ service: 'tree_shrub', palmCount: 4, palmCountSource: 'service_line', ...line }] },
    }).metrics.find((metric) => metric.label === 'Trees/Shrubs').value;
    expect(rawFact({ treeCount: 6, treeCountSource: 'density_estimate' })).toBe('4 palms, Moderate shrubs');
    expect(rawFact({ treeCount: 0, treeCountSource: 'explicit' })).toBe('4 palms, Moderate shrubs');
    expect(rawFact({ treeCount: 0, treeCountSource: 'explicit', palmCount: 0 })).toBe('Heavy trees, Moderate shrubs');
  });

  test('a count that was not priced, or a raw lookup count, is never named', () => {
    expect(fact({ et: 3, palmCount: 4, palmCountSource: 'property', pricingKnobs: {} })).toBe('3 trees, Moderate shrubs');
    expect(fact({ et: 3 }, { palmCount: 9, estimatedPalmCount: 9 })).toBe('3 trees, Moderate shrubs');
  });

  test('the count stamped on the page price is used when the stored quote carries no evidence', () => {
    const payload = buildWaveGuardIntelligencePayload({}, { inputs: { ...inputs, treeCount: 3 }, result: { recurring: { services: [{ name: 'Tree & Shrub' }] } } }, {
      pricingBundle: { frequencies: [{ perServiceTreatments: [{ service: 'tree_shrub', palmCount: 6 }] }] },
    });
    expect(payload.metrics.find((metric) => metric.label === 'Trees/Shrubs').value).toContain('6 palms');
  });
});
