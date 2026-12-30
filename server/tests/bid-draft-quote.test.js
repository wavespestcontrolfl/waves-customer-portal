// The rows a bid's Draft writes on its quote for each service a bid asks for. No price stands without a person.
const { serviceRows } = require('../services/bid-desk/draft-quote');
const { COMMERCIAL_LAWN } = require('../services/pricing-engine/constants');
const read = (over) => ({ turf_sqft: null, building_sqft: null, lot_sqft: null, services: [], ...over });

test('prices a service only from a size the buyer wrote, and always marks it for review', () => {
  const [lawn, pest, trees] = serviceRows(read({ turf_sqft: 30000, services: [{ service: 'lawn' }, { service: 'pest' }, { service: 'tree_shrub' }] }));
  expect(lawn).toMatchObject({ service: 'commercial_lawn', visitsPerYear: COMMERCIAL_LAWN.programVisits, requiresManualReview: true });
  expect(lawn.annual).toBeGreaterThan(0);
  expect(pest).toMatchObject({ service: 'commercial_pest', annual: null, requiresManualReview: true });
  expect(trees).toMatchObject({ service: 'commercial_tree_shrub', annual: null, requiresManualReview: true });
});

test('a visit count that is not ours is kept as asked, with no price', () => {
  expect(serviceRows(read({ turf_sqft: 30000, services: [{ service: 'lawn', visits_per_year: 6 }] }))[0]).toMatchObject({ visitsPerYear: 6, annual: null });
});

test('a service asked for twice is one row', () => {
  expect(serviceRows(read({ services: [{ service: 'pest' }, { service: 'pest' }] }))).toHaveLength(1);
});

test('Generate turns every row into a monthly line with no price, and says a person must type it', async () => {
  const { deriveProposalDraft } = require('../services/estimate-proposal-generate');
  const services = serviceRows(read({ turf_sqft: 30000, services: [{ service: 'lawn' }, { service: 'pest' }] }));
  const draft = await deriveProposalDraft({ id: 'e1', category: 'COMMERCIAL', estimate_data: { requiresCustomQuote: true, result: { recurring: { services } } } });
  expect(draft.monthlyLines.map((line) => [line.family, line.needsPrice, line.unitPrice || null])).toEqual([['lawn', true, null], ['pest', true, null]]);
  expect(draft.warnings.join(' ')).toMatch(/Type the monthly price for Commercial Turf Treatment Program. The rough number is \$/);
});
