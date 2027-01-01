// The rows a bid's Draft writes on its quote for each service a bid asks for. No price stands without a person.
const { serviceRows } = require('../services/bid-desk/draft-quote');
const { COMMERCIAL_LAWN } = require('../services/pricing-engine/constants');
const site = (over) => ({ name: '', address: '', homes: null, buildings: null, turf_sqft: null, building_sqft: null, lot_sqft: null, services: [], ...over });
const read = (over) => ({ client_name: '', sites: [site(over)], one_time: [], other_work: [], not_our_work: [] });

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

test('monthly inside and quarterly outside are two rows, not the last one asked for', () => {
  const rows = serviceRows(read({ services: [{ service: 'pest', visits_per_year: 12 }, { service: 'pest', visits_per_year: 4 }, { service: 'pest', visits_per_year: null }] }));
  expect(rows.map((row) => [row.visitsPerYear, row.name])).toEqual([[12, 'Commercial Pest Control, monthly'], [4, 'Commercial Pest Control, quarterly']]);
});

test('a read saved before sites had their own lines still starts its quote', () => {
  expect(serviceRows({ property_address: '1 Sample Way', building_sqft: 20000, services: [{ service: 'pest', visits_per_year: 12 }] })).toMatchObject([{ service: 'commercial_pest', annual: expect.any(Number) }]);
});

const generate = (scope, oneTime = [], more = {}) => require('../services/estimate-proposal-generate').deriveProposalDraft({
  id: 'e1', category: 'COMMERCIAL', monthly_total: null, estimate_data: { requiresCustomQuote: true, bidRequest: { bidId: 'b1', oneTime, ...more }, result: { recurring: { services: serviceRows(scope) } } },
});

test('each site keeps its own lines and its own rough number through Generate', async () => {
  const draft = await generate({ ...read(), sites: [
    site({ name: 'North office', address: '1 Sample Way', building_sqft: 20000, services: [{ service: 'pest', visits_per_year: 12 }] }),
    site({ building_sqft: 60000, services: [{ service: 'pest', visits_per_year: 12 }, { service: 'pest', visits_per_year: 4 }] }),
  ] });
  expect(draft.monthlyLines.map((line) => [line.site, line.description, line.needsPrice, line.unitPrice])).toEqual([
    [{ name: 'North office', address: '1 Sample Way' }, 'Commercial Pest Control: 12 applications per year.', true, null],
    [{ name: 'Site 2', address: null }, 'Commercial Pest Control, monthly: 12 applications per year.', true, null],
    [{ name: 'Site 2', address: null }, 'Commercial Pest Control, quarterly: 4 applications per year.', true, null],
  ]);
  const [all, rough] = draft.warnings;
  expect(all).toBe('Type a price on each of the 3 blank lines.');
  const [north, south] = [...rough.matchAll(/(North office|Site 2), [^:]+: \$([\d,.]+\d)/g)].map((match) => Number(match[2].replace(/,/g, '')));
  expect(south).toBeGreaterThan(north);
  expect(rough).not.toContain('quarterly');
});

test('a long site list gets one sentence and its rough numbers, and every site is still a line', async () => {
  const sites = Array.from({ length: 30 }, (_, i) => site({ name: `Office ${i + 1}`, building_sqft: i ? null : 20000, services: [{ service: 'pest', visits_per_year: 12 }] }));
  const draft = await generate({ ...read(), sites });
  expect(new Set(draft.monthlyLines.map((line) => line.site.name)).size).toBe(30);
  expect(draft.warnings).toEqual(['Type a price on each of the 30 blank lines.', expect.stringMatching(/^Rough monthly numbers to check first: Office 1, Commercial Pest Control: \$[\d,.]+\.$/)]);
});

test('one or two blank lines each get their own sentence, with the site', async () => {
  const at = (name, area) => site({ name, building_sqft: area, services: [{ service: 'pest', visits_per_year: 12 }] });
  const { warnings } = await generate({ ...read(), sites: [at('North office', 20000), at('South office', null)] });
  expect(warnings).toEqual([expect.stringMatching(/^Type the monthly price for Commercial Pest Control at North office\. The rough number is \$/), 'Type the monthly price for Commercial Pest Control at South office.']);
});

test('one-time work alone comes in with no price, and only lawn and tree work is not taxed', async () => {
  const draft = await generate(read(), [{ family: 'lawn', label: 'Mole cricket treatment, 42 acres' }, { family: 'termite', label: 'Termite pre-treatment, Building 3' }]);
  expect(draft.monthlyLines).toEqual([]);
  expect(draft.correctiveWork.map((work) => [work.label, work.amount, work.needsPrice, work.taxable])).toEqual([
    ['Mole cricket treatment, 42 acres', null, true, false], ['Termite pre-treatment, Building 3', null, true, true],
  ]);
  expect(draft.warnings).toEqual(['Type the price for Mole cricket treatment, 42 acres.', 'Type the price for Termite pre-treatment, Building 3.']);
});

test('the agency\u2019s own price lines come in one-time, with their unit and amount and no price', async () => {
  const formLines = [{ family: 'lawn', label: 'Product cost: granular', unit: 'lb', quantity: 4200 }, { family: 'pest', label: 'Freight', unit: '', quantity: null }];
  const draft = await generate(read(), [], { formLines });
  expect(draft.correctiveWork).toBeNull();
  expect(draft.monthlyLines).toEqual([
    { family: 'lawn', description: 'Product cost: granular', unit: 'lb', quantity: 4200, frequency: 'one_time', unitPrice: null, needsPrice: true, taxable: false },
    { family: 'pest', description: 'Freight', unit: '', quantity: null, frequency: 'one_time', unitPrice: null, needsPrice: true, taxable: true },
  ]);
  expect(draft.warnings).toEqual(['Type the price for Product cost: granular.', 'Type the price for Freight.']);
});

test('beside several sites, the price lines are their own group', async () => {
  const at = (name) => site({ name, services: [{ service: 'pest', visits_per_year: 12 }] });
  const draft = await generate({ ...read(), sites: [at('North office'), at('South office')] }, [], { formLines: [{ family: 'lawn', label: 'Product cost', unit: 'lb', quantity: 10 }], formSite: 'One-time work' });
  expect(draft.monthlyLines.map((line) => line.site.name)).toEqual(['North office', 'South office', 'One-time work']);
});

test('a saved one-time line keeps the service its tax rule follows, and never as the cost family', () => {
  const { normalizeCorrectiveWork } = require('../services/estimate-proposal');
  const [saved] = normalizeCorrectiveWork([{ family: 'lawn', label: 'Mole cricket treatment', amount: 500 }]);
  expect(saved).toMatchObject({ family: 'lawn', service: null });
});

test('a bid quote someone priced in the estimator is read like any other estimate', async () => {
  const services = [{ service: 'commercial_lawn', name: 'Commercial Turf Treatment Program', visitsPerYear: 8, annual: 1200 }];
  const draft = await require('../services/estimate-proposal-generate').deriveProposalDraft({ id: 'e1', category: 'COMMERCIAL', estimate_data: { bidRequest: { bidId: 'b1', oneTime: [] }, result: { recurring: { services } } } });
  expect(draft.monthlyLines).toMatchObject([{ needsPrice: false, unitPrice: 100 }]);
});

test('Generate turns every row into a monthly line with no price, and says a person must type it', async () => {
  const { deriveProposalDraft } = require('../services/estimate-proposal-generate');
  const services = serviceRows(read({ turf_sqft: 30000, services: [{ service: 'lawn' }, { service: 'pest' }] }));
  const draft = await deriveProposalDraft({ id: 'e1', category: 'COMMERCIAL', estimate_data: { requiresCustomQuote: true, result: { recurring: { services } } } });
  expect(draft.monthlyLines.map((line) => [line.family, line.needsPrice, line.unitPrice || null])).toEqual([['lawn', true, null], ['pest', true, null]]);
  expect(draft.warnings.join(' ')).toMatch(/Type the monthly price for Commercial Turf Treatment Program. The rough number is \$/);
});
