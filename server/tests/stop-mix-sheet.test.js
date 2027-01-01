/**
 * The mix sheet a technician reads or hears: every number is the Job tab's own, nothing is worked out, and a product the
 * sheet leaves out today never comes with an amount. Synthetic products and amounts.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/job-card', () => ({ jobCardEnabled: jest.fn(() => true), buildJobCard: jest.fn() }));
const fs = require('fs');
const path = require('path');
const jobCard = require('../services/job-card');
const { stopMixSheet, mixSheetLines } = require('../services/stop-mix-sheet');

const row = (id, over) => ({ product: `Row ${id}`, productId: id, where: 'Outside band', ...over });
const card = (over = {}) => ({ serviceLine: 'pest', pestSizing: { taurusYearly: { eligible: true, count: 1 } }, protocol: { procedure: { mixRates: [] }, addons: [] }, products: [], planBlocks: [], ...over });
const sheetOf = async (value) => { jobCard.buildJobCard.mockResolvedValueOnce(value); return stopMixSheet('visit-1'); };

beforeEach(() => { jest.clearAllMocks(); jobCard.jobCardEnabled.mockReturnValue(true); });

test('a per-gallon rate stays per gallon, with its place, limit and warnings, and no tank total', async () => {
  const sheet = await sheetOf(card({
    protocol: { procedure: { mixRates: [row('p1', { perGallon: { amount: 0.625, unit: 'fl oz' }, limit: '7 days between applications', labelWarning: 'Label rate changed' })] }, addons: [] },
    products: [{ id: 'p1', name: 'Test Spray', verdict: 'caution', verdictReason: 'Wind 14 mph at 2 PM', bestPrice: 41 }],
  }));
  expect(sheet.products).toEqual([{
    product: 'Test Spray', only_if_needed: false, amounts: ['0.625 fl oz per gallon (Outside band)'],
    limits: ['7 days between applications'], spreader: null, warnings: ['Wind 14 mph at 2 PM', 'Label rate changed'], last_same_kind: null,
  }]);
  expect(mixSheetLines(sheet)).toEqual([
    'Test Spray: 0.625 fl oz per gallon (Outside band). 7 days between applications. Wind 14 mph at 2 PM. Label rate changed.',
    "Tank amounts for this home are on the stop's Job tab.",
  ]);
  expect(JSON.stringify(sheet)).not.toContain('41');
});

test('without product warnings: when High may be used stays, and a yearly count on it goes', async () => {
  const limitsWith = async (highNote, options) => {
    jobCard.buildJobCard.mockResolvedValue(card({ protocol: { procedure: { mixRates: [row('p1', { perGallon: { amount: 0.4, unit: 'fl oz' }, highNote })] }, addons: [] }, products: [{ id: 'p1', name: 'Test Spray' }] }));
    return (await stopMixSheet('visit-1', options)).products[0].limits;
  };
  const YEARLY = 'High: twice a year at most, or once with two Low.', OFF = { productWarnings: false };
  expect(await limitsWith(YEARLY)).toContain(`High: ${YEARLY}`);
  expect(await limitsWith(YEARLY, OFF)).not.toContain(`High: ${YEARLY}`);
  expect(await limitsWith('Heavy spiders only.', OFF)).toContain('High: Heavy spiders only.');
});

test('without product warnings: a yearly limit that could not be read is still said', async () => {
  jobCard.buildJobCard.mockResolvedValue(card({ products: [{ id: 'p1', name: 'Test Spray', yearUse: { text: '2 of 2 used', alert: 'Yearly limit reached. Yearly limit could not be checked.' } }] }));
  expect((await stopMixSheet('visit-1', { productWarnings: false })).products[0].warnings).toEqual(['Yearly limit could not be checked.']);
});

test('without product warnings: no label, limit or grass line and no reason for a product left out; the weather and how to use it stay', async () => {
  jobCard.buildJobCard.mockResolvedValue(card({
    serviceLine: 'lawn', planBlocks: [{ code: 'nitrogen_blackout', message: 'Summer ban' }, { code: 'plan_unavailable', message: 'The plan could not be read' }],
    protocol: { procedure: { mixRates: [row('p1', { perGallon: { amount: 0.625, unit: 'fl oz' }, labelWarning: 'Label rate changed', calibrationWarnings: ['Truck Rig is not allowed for Test Spray.'] })] }, addons: [] },
    products: [
      { id: 'p1', name: 'Test Spray', verdict: 'caution', verdictReason: 'Wind 14 mph at 2 PM', amountNote: 'Off the plan', yearUse: { text: '2 of 2 used', alert: 'Yearly limit reached' }, governed: { rateNote: 'Wrong grass' }, lawnDose: { required: ['Water in today'] } },
      { id: 'p2', name: 'Test Bag', lawnDose: { skip: 'the yearly limit is reached' } },
    ],
  }));
  const warned = JSON.stringify(await stopMixSheet('visit-1')), quiet = await stopMixSheet('visit-1', { productWarnings: false });
  for (const text of ['Summer ban', 'Label rate changed', 'Off the plan', 'Yearly limit reached', 'Wrong grass', 'yearly limit is reached']) {
    expect(warned).toContain(text);
    expect(JSON.stringify(quiet)).not.toContain(text);
  }
  expect(quiet.products.map((product) => product.warnings)).toEqual([['Water in today', 'Wind 14 mph at 2 PM', 'Truck Rig is not allowed for Test Spray.'], []]);
  expect(quiet.products[1].amounts).toEqual(["Not in today's mix"]);
  expect(quiet.plan_warnings).toEqual(['The plan could not be read']);
});

test('a row with its own amounts for each tank says them tank by tank, never its gallon rate', async () => {
  const spiders = require('../config/protocols.json').pest.visits.find((visit) => visit.visit === 7).mixRates[0];
  const sheet = await sheetOf(card({ protocol: { procedure: { mixRates: [{ ...spiders, productId: 'p1', where: 'Webs' }] }, addons: [] }, products: [{ id: 'p1', name: 'Test Spray' }] }));
  expect(sheet.products[0].amounts).toEqual(['0.5 fl oz to 1 fl oz in 1 gal, 1.34 fl oz to 2.66 fl oz in 4 gal (Webs)']);
  expect(sheet.products[0].limits).toEqual(expect.arrayContaining(['Use only one of the products for this job, never mixed', 'High: Heavy spiders only.', 'Label: dilute only with water. Wear a respirator when you spray inside. Inside, 7 days between applications']));
});

test('a planned amount is cut and never rounded up, and nothing is said in mL', async () => {
  const sheet = await sheetOf(card({ serviceLine: 'lawn', products: [
    { id: 'a', name: 'Lawn A', planned: { amount: 1.239999, unit: 'fl_oz' }, lawnDose: { waterGal: 14.04, sqft: 7020 } },
    { id: 'b', name: 'Lawn B', planned: { amount: 100, unit: 'mL' } },
    { id: 'c', name: 'Lawn C', conditional: true, lawnDose: { rate: { ratePer1000: 0.085, unit: 'oz' }, required: ['Count first'] } },
  ] }));
  expect(sheet.products.map((p) => p.amounts)).toEqual([['1.2399 fl oz in 14 gal of water over 7,020 sq ft'], ['3.3814 fl oz'], ['0.085 oz per 1,000 sq ft']]);
  expect(JSON.stringify(sheet)).not.toMatch(/\bml\b/i);
  expect(mixSheetLines(sheet)).toContain('If needed: Lawn C. Rates are on the Job tab.');
});

test.each([
  ['the yearly limit is used up', 'Navigator SC', { eligible: false, eligibleHigh: false, count: 2 }, 'Skip today. This home has had its yearly limit'],
  ['only a weaker application would fit', 'Taurus SC', { eligible: true, eligibleHigh: false, count: 3 }, 'Skip today. This home has had its yearly limit'],
  ['the yearly count could not be read', 'Navigator SC', null, 'Skip today. The yearly count for this home could not be read'],
])('the foundation spray has no amount when %s', async (_case, name, taurusYearly, text) => {
  const sheet = await sheetOf(card({
    pestSizing: { taurusYearly }, products: [{ id: 't', name }],
    protocol: { procedure: { mixRates: [row('t', { perGallon: { amount: 0.8, unit: 'fl oz' } })] }, addons: [] },
  }));
  expect(sheet.products[0].amounts).toEqual([text]);
  expect(JSON.stringify(sheet)).not.toContain('0.8');
});

test('every line a protocol row has comes along, tied to its place when a product has several', async () => {
  const drench = row('z', { where: 'Drench, shrubs', dose: '0.2 fl oz per foot', note: 'Single plants only, never hedges', limit: 'Once a year' });
  const one = await sheetOf(card({ products: [{ id: 'z', name: 'Test Drench' }], protocol: { procedure: { mixRates: [{ ...drench, condition: 'Optional', sprayVolume: '1 gal per 1,000 sq ft' }] }, addons: [] } }));
  expect(one.products[0].limits).toEqual(['Optional', '1 gal per 1,000 sq ft', 'Single plants only, never hedges', 'Once a year']);
  const two = await sheetOf(card({ products: [{ id: 'z', name: 'Test Drench' }], protocol: { procedure: { mixRates: [drench, row('z', { where: 'Drench, trees', dose: '0.4 fl oz per inch', note: 'Never the 110-gal tank' })] }, addons: [] } }));
  expect(mixSheetLines(two)[0]).toContain('Drench, shrubs: Single plants only, never hedges. Drench, shrubs: Once a year. Drench, trees: Never the 110-gal tank.');
});

// A new kind of line in the protocol files must be shown here, or named as one that needs no words.
test('the sheet shows every field a protocol row can have', () => {
  const found = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return undefined;
    for (const item of Array.isArray(node.mixRates) ? node.mixRates : []) Object.keys(item).forEach((key) => found.add(key));
    return Object.values(node).forEach(walk);
  };
  const dir = path.join(__dirname, '../config');
  fs.readdirSync(dir).filter((file) => file.endsWith('.json')).forEach((file) => walk(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))));
  const shown = ['where', 'perGallon', 'dose', 'condition', 'sprayVolume', 'note', 'limit', 'labelRateMissing', 'tankSteps', 'oneOf', 'mixedWith', 'highNote'];
  // The product itself, its number and stand-in, where the slider opens and what each tank is for (the amounts name the tank), the side and kind (`where` says both), and the sprayers: a wrong sprayer for this truck is in the row's calibration warnings.
  const noWords = ['product', 'generic', 'epa', 'nonPesticide', 'sprayers', 'smallSprayer', 'startAt', 'tankUse', 'side', 'kind'];
  expect([...found].filter((key) => ![...shown, ...noWords].includes(key))).toEqual([]);
  expect(found.size).toBeGreaterThan(8);
});

test("an add-on's own card says all the Job tab says: what was sold, its area, limit, how often this home has had it, and safety", async () => {
  const governed = { rate: '2 lb per 1,000 sq ft', sold: 'Sold: up to 2,000 sq ft of bed', grass: null, area: 'Bed square feet treated.', limit: 'Once per 12 months', use: 'Application 2 of 1 in 12 months; last applied 2026-08-01.', safety: 'Clear weeds first', rateNote: 'Label rate not yet verified' };
  const sheet = await sheetOf(card({ products: [{ id: 'g', name: 'Bed Granule', addOnKey: 'area_addon_beds', governed, rotation: 'MOA Group 3A last used 2026-07-15', verdict: 'caution', verdictReason: 'Wind 11 mph', verdictAction: 'Check the wind at the nozzle.' }] }));
  expect(sheet.products[0]).toMatchObject({ amounts: [governed.rate], limits: [governed.sold, governed.area, governed.limit, governed.use, governed.safety], warnings: [governed.rateNote, 'Wind 11 mph', 'Check the wind at the nozzle.'], last_same_kind: 'MOA Group 3A last used 2026-07-15' });
  expect(mixSheetLines(sheet)[0]).toContain('Once per 12 months. Application 2 of 1 in 12 months; last applied 2026-08-01. Clear weeds first.');
  // The numbers behind the rate and the words that make up "sold" and "grass" need no line of their own. The sprays are named in "safety".
  const noWords = ['soldAreaNoun', 'ratePer1000', 'highestPer1000', 'rateUnit', 'requiresGrass', 'spotSprayProducts'];
  const fields = require('../config/protocols.json').area_addon.visits.flatMap((visit) => Object.keys(visit.labelFacts || {}));
  expect([...new Set(fields)].filter((key) => !(key in governed) && !noWords.includes(key))).toEqual([]);
});

test('a lawn product picked on the spot keeps its yearly limit, its conditions and its notes beside the rate', async () => {
  const spot = (over) => ({ id: 's', name: 'Spot Weed', conditional: true, lawnDose: { rate: { ratePer1000: 0.5, unit: 'fl_oz' }, conditions: ['Only on St. Augustine'], notes: ['Keep off beds'] }, ...over });
  const used = await sheetOf(card({ serviceLine: 'lawn', products: [spot({ yearUse: { text: '3 of 3 used', alert: 'Yearly limit reached.', details: ['At least 30 days between treatments'] } })] }));
  expect(used.products[0]).toMatchObject({ limits: ['3 of 3 used', 'At least 30 days between treatments'], warnings: ['Yearly limit reached.', 'Only on St. Augustine', 'Keep off beds'] });
  expect(mixSheetLines(used)[0]).toBe('If needed: Spot Weed: 0.5 fl oz per 1,000 sq ft. 3 of 3 used. At least 30 days between treatments. Yearly limit reached. Only on St. Augustine. Keep off beds.');
  const unread = await sheetOf(card({ serviceLine: 'lawn', products: [spot({ yearUse: { text: null, alert: 'Yearly limit could not be checked.', details: [] } })] }));
  expect(mixSheetLines(unread)[0]).toContain('Yearly limit could not be checked.');
});

test('a tree and shrub product held today shows the reason, another its pounds', async () => {
  const sheet = await sheetOf(card({ serviceLine: 'tree_shrub', products: [{ id: 'x', name: 'Bed Feed', conditional: true }, { id: 'y', name: 'Bed Guard', conditional: true }, { id: 'z', name: 'Palm Feed', conditional: true }],
    treeShrubPlan: { doses: [{ productId: 'x', lb: 6.2, skip: 'Too soon since the last one' }, { productId: 'y', lb: 3.4 }, { productId: 'z', basis: 'palms' }], palms: { small: 0, large: 0 } } }));
  expect(sheet.products.map((p) => p.amounts)).toEqual([['Skip today. Too soon since the last one'], ['3.4 lb'], ['Skip today. This property has no palms']]);
  expect(mixSheetLines(sheet)).toEqual(['Bed Feed: Skip today. Too soon since the last one.', 'Bed Guard: 3.4 lb.', 'Palm Feed: Skip today. This property has no palms.']);
});

test('an added service reads its own row, and a product with no amount says so', async () => {
  const sheet = await sheetOf(card({
    protocol: { procedure: { mixRates: [row('p1', { dose: 'House dose 1 tube' })] }, addons: [{ name: 'Fire ant', procedure: { mixRates: [row('p1', { dose: '2 lb per mound area' })] } }] },
    products: [{ id: 'p1', name: 'Shared Bait', addOnKey: 'fire_ant', source: 'Fire ant' }, { id: 'none', name: 'No Row' }],
  }));
  expect(sheet.products[0].amounts).toEqual(['2 lb per mound area (Outside band)']);
  expect(sheet.products[1].amounts).toEqual(['No amount on the sheet. Check the Job tab and the label.']);
});

test('an add-on booked as its own visit keeps the lines of its own protocol', async () => {
  const sheet = await sheetOf(card({
    protocol: { procedure: { mixRates: [row('p1', { dose: '2 lb per 1,000 sq ft', note: 'Certified applicator only' })] }, addons: [] },
    products: [{ id: 'p1', name: 'Yard Bait', addOnKey: 'fire_ant', source: 'Fire ant' }],
  }));
  expect(sheet.products[0]).toMatchObject({ amounts: ['2 lb per 1,000 sq ft (Outside band)'], limits: ['Certified applicator only'] });
});

test('it asks for no prices and leaves no record of the read', async () => {
  await sheetOf(card());
  const [, options] = jobCard.buildJobCard.mock.calls[0];
  expect(options.includePricing).toBe(false);
  await expect(options.deps.recordSprayRainShadow()).resolves.toBeUndefined();
});

test('a sheet with only "if needed" products gives their amounts, and a small stored rate keeps every digit', async () => {
  const sheet = await sheetOf(card({ products: [{ id: 'p1', name: 'Tank Helper', conditional: true }],
    protocol: { procedure: { mixRates: [row('p1', { perGallon: { amount: 0.0625, unit: 'fl oz' }, where: 'In the tank' })] }, addons: [] } }));
  expect(mixSheetLines(sheet)[0]).toBe('If needed: Tank Helper: 0.0625 fl oz per gallon (In the tank).');
});

test('switched off, no visit, and no products each say what to do', async () => {
  expect(mixSheetLines(await sheetOf(card()))).toEqual(["No products on this stop's sheet. Ask the office before you mix anything."]);
  expect(await sheetOf(null)).toBeNull();
  jobCard.jobCardEnabled.mockReturnValue(false);
  jobCard.buildJobCard.mockClear();
  expect(mixSheetLines(await stopMixSheet('visit-1'))).toEqual(['The mix sheet is switched off. Check the label, or ask the office.']);
  expect(jobCard.buildJobCard).not.toHaveBeenCalled();
});
