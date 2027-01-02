// The Diagnose answers (data/diagnose-answers.json): every line names a real problem, a checked amount and where it came from.
const ANSWERS = require('../data/diagnose-answers.json');
const { approvedStaffEntry } = require('../services/species-staff-entry');

const parts = ANSWERS.flatMap((row) => ['use', 'better'].filter((key) => row[key]).map((key) => [`${row.slug} ${key}`, row[key], row]));

test('has one line for each problem, and each is an approved Pest ID entry', () => {
  expect(new Set(ANSWERS.map(({ slug }) => slug)).size).toBe(ANSWERS.length);
  expect(ANSWERS.filter(({ slug }) => !approvedStaffEntry(slug)).map(({ slug }) => slug)).toEqual([]);
  expect(ANSWERS.flatMap(({ opens = [] }) => opens).filter((slug) => !approvedStaffEntry(slug))).toEqual([]);
});

test.each(ANSWERS.map((row) => [row.slug, row]))('%s says what to look for, what to do and its source', (_slug, row) => {
  expect(row.check && row.sign).toBeTruthy();
  expect(row.sources.length).toBeGreaterThan(0);
  expect(row.answer === 'use' ? row.use && row.where : row.line).toBeTruthy();
  expect(row.answer === 'use' || !row.use).toBe(true); // only a "use" line gives a technician a product
});

test.each(parts)('%s: an EPA product carries its label rate', (_name, { products, amount, label }) => {
  expect(products.length && amount).toBeTruthy();
  if (products.length > 1) expect(label).toHaveLength(products.length); // a tank mix holds each product to its own label
  [label].flat().filter(Boolean).forEach((one) => expect(one.epa && (one.quote || one.range || one.high)).toBeTruthy());
});

// Ounces per gallon or per 1,000 sq ft, for the amounts and label rates written that way.
const OUNCES = { 'fl oz': 1, oz: 1, lb: 16, 'lb.': 16, g: 1 / 28.35, pt: 16, pints: 16 };
function rateOf(low, high, unit) {
  const [, name, area] = /^(fl oz|oz|lb|g|pints|pt)\b.*?(?:per|\/) ?(.*)$/i.exec(unit) || [];
  if (!name) return null;
  const scale = [[/^100 ?gal/i, 1 / 100, 'gal'], [/^gal/i, 1, 'gal'], [/^acre/i, 1 / 43.56, 'area'], [/^1,000 sq ft/i, 1, 'area'], [/^5,000 sq ft/i, 1 / 5, 'area']].find(([test]) => test.test(area));
  return scale && { low: low * OUNCES[name] * scale[1], high: high * OUNCES[name] * scale[1], per: `${/^(fl oz|pt|pints)$/.test(name) ? 'fluid' : 'dry'} ${scale[2]}` };
}
const amountOf = (text) => { const [, low, high, unit] = /^([\d.]+)(?: to ([\d.]+))? (.*)$/.exec(text.replace(/\s*\([^)]*\)/g, '')) || []; return low ? rateOf(Number(low), Number(high || low), unit) : null; };
const oneProduct = parts.filter(([, part]) => part.label && !Array.isArray(part.label))
  .map(([name, part]) => [name, amountOf(part.amount), part.label.high ? rateOf(part.label.low ?? 0, part.label.high, part.label.unit) : null]);
const comparable = ([, ours, label]) => ours && label && ours.per === label.per;
// A tank mix shows its products' amounts in order, joined by a plus.
const mixes = parts.filter(([, part]) => Array.isArray(part.label)).flatMap(([name, part]) => part.label.map(({ epa, low, high, unit }, i) => {
  const [, from, to, ounces] = /^([\d.]+)(?: to ([\d.]+))? (fl oz|oz|g)/.exec(part.amount.replace(/\s*\([^)]*\)/g, '').split(' + ')[i]);
  return [`${name} ${epa}`, { low: Number(from), high: Number(to || from), unit: ounces }, { low: low ?? 0, high, unit: /^(fl oz|oz|g)/.exec(unit)[0] }];
}));
test('reads every tank mix from the words shown', () => { expect(mixes).toHaveLength(2); mixes.forEach(([, ours, label]) => expect(ours.unit).toBe(label.unit)); });
test('puts the flea tank down at the gallon its Tekko limit was worked out for', () => {
  const { use } = ANSWERS.find(({ slug }) => slug === 'cat-flea');
  expect(use.amount).toMatch(/ per gallon, 1 gallon per 1,000 sq ft$/); // label: 1 fl oz over 1,500 sq ft
  expect(use.repeat).toContain('first treatment only');
});
const NO_EPA = /^(Hydretain|LESCO (0-0-16|8-0-12)|Kieserite|Southern Ag Manganese|Sequestar)/; // plant food and wetting agents
const metric = parts.flatMap(([name, { amount }]) => [...amount.matchAll(/([\d.]+)(?: to ([\d.]+))? (fl oz|oz)(?: \w+)? \(([\d.]+)(?: to ([\d.]+))? (?:mL|g)\)/g)]
  .flatMap(([, low, high, unit, small, large]) => [[low, small], [high, large]].filter(([a]) => a).map(([a, b]) => [`${name} ${a} ${unit}`, a * (unit === 'oz' ? 28.35 : 29.574), Number(b)])));
test.each(metric)('%s and its metric amount agree, never over', (_name, exact, shown) => {
  expect(shown).toBeLessThanOrEqual(exact);
  expect(shown).toBeGreaterThan(exact * 0.96);
});
test('every pesticide has its label rate', () => {
  expect(parts.filter(([, { products, label }]) => !label && !NO_EPA.test(products[0])).map(([name]) => name)).toEqual([]);
});

// An acre rate comes to a rounded number of ounces, so an amount may sit 3% under its label. It is never over: the slack here is the
// arithmetic's own.
test.each([...oneProduct.filter(comparable), ...mixes])('%s stays inside its label', (_name, ours, label) => {
  expect(ours.high).toBeLessThanOrEqual(label.high * 1.0005);
  expect(ours.low).toBeGreaterThanOrEqual(label.low * 0.97);
});

// Rates by the trunk, hedge, spot or yard, and labels kept as words, were read by hand. A new one joins this list only after the same.
test('holds every amount it cannot compare to the one read by hand', () => {
  expect(Object.fromEntries(parts.filter(([name]) => oneProduct.some((one) => one[0] === name && !comparable(one))).map(([, part, row]) => [row.slug, part.amount]))).toEqual({
    'yellow-nutsedge': '0.0305 oz (0.86 g) per 1,000 sq ft',
    'palm-aphid': '1.92 fl oz per gallon',
    'royal-palm-bug': '7 g per inch of trunk width at chest height',
    'palm-leaf-spots': '0.551 fl oz (16.2 mL) per 1,000 sq ft',
    'tea-scale': '0.4 fl oz per foot of shrub height',
    'florida-wax-scale': '0.4 fl oz per foot of shrub height',
    'cycad-aulacaspis-scale': '0.4 fl oz per foot of cycad height',
    'ficus-whitefly': '0.5 oz (14 g) per foot of hedge height for every 100 ft of hedge',
    'spiraling-whitefly': '6 g per inch of trunk width at chest height',
    anthracnose: '0.06 oz (1.7 g) per gallon',
    'leaf-spot-fungi': '0.06 oz (1.7 g) per gallon',
    'oleander-caterpillar': '2 tsp per gallon',
    'ghost-ant': '0.5 g per spot along the trail',
    'white-footed-ant': '0.5 g per spot along the trail',
    'pharaoh-ant': '0.5 g per spot along the trail',
    'german-cockroach': '3 spots (0.5 g each) per 10 linear ft',
    'paper-wasp': 'Spray until the nest is wet, from 6 to 15 ft',
    yellowjacket: '3 grams per square yard at nest entrance',
    silverfish: 'up to 2 oz per 10 ft in cracks and voids',
  });
});

test('keeps products off the lawns and pests their labels leave out', () => {
  const use = (slug) => ANSWERS.find((row) => row.slug === slug).use;
  expect(use('white-footed-ant').products).not.toContain('Taurus SC'); // not on that label
  expect(ANSWERS.filter(({ slug, answer }) => /termite/.test(slug) && answer !== 'adam')).toEqual([]);
  expect(parts.filter(([, { products }]) => /Fusilade|Recognition/.test(products.join()))).toEqual([]); // the bermuda removal step's own
});

test('keeps to our own yearly limits where they are tighter than the label', () => {
  const { rateSteps } = require('../config/label-rate-steps');
  const lawn = require('../config/lawn-protocol-v13.json').st_augustine.safety_rules.join(' ');
  const use = (slug) => ANSWERS.find((row) => row.slug === slug).use;
  const low = rateSteps('Celsius WG')[0].ratePer1000;
  expect(use('doveweed').limits).toContain(`only one low spray (${low} oz) is left`);
  expect(use('doveweed').repeat).toContain('at the low rate only');
  expect(lawn).toContain('Dylox 420 SL (EPA 5481-643-101563): chinch bugs as the backup after Arena, and large grubs. 6.9 fl oz per 1,000 sq ft');
  ['large-patch', 'gray-leaf-spot', 'take-all-root-rot'].forEach((slug) => expect(use(slug).repeat).toContain('with a fungicide from another group'));
  expect(ANSWERS.find(({ slug }) => slug === 'chinch-bug').where).toContain('Look for live bugs first');
  // Bermuda removal is a paid step of the lawn program with its own mix, so Diagnose never gives one.
  expect(ANSWERS.find(({ slug }) => slug === 'bermudagrass')).toMatchObject({ answer: 'adam', line: expect.stringContaining('bermuda removal add-on, in April and June') });
  ['doveweed', 'purple-nutsedge', 'yellow-nutsedge', 'crabgrass'].forEach((slug) => expect(use(slug).limits).toContain('No rain or watering for 24 hours after'));
  parts.filter(([, { products }]) => products.includes('Taurus SC')).forEach(([, { limits }]) => expect(limits).toMatch(/2 a year at a home at most.*Navigator and Termidor/));
  // Read from the caps the finish sheet holds, so a line cannot drift from them.
  const [neonic] = require('../config/tree-shrub-neonic-caps').NEONIC_CAPS;
  const safari = neonic.products.find(({ shortName }) => shortName === 'Safari').perAcreYear / 43.56;
  ['ficus-whitefly', 'spiraling-whitefly'].forEach((slug) => expect(use(slug).limits).toContain(`${safari.toFixed(1)} g per 1,000 sq ft of beds a year at most, Zylam counted with it`));
  parts.filter(([, { products }]) => products.includes('Safari 20 SG')).forEach(([, , { never }]) => expect(never).toMatch(/Never treat a (plant|palm) in bloom/));
  parts.filter(([, { products }]) => products.includes('Headway Fungicide')).forEach(([, { limits }]) => expect(limits).toContain('23.75 fl oz per 1,000 sq ft a year at most'));
  ['sri-lankan-weevil', 'millipede'].forEach((slug) => expect(use(slug).limits).toMatch(/1 fl oz per 1,000 sq ft a year at most.*all bifenthrin together/));
  expect(use('sri-lankan-weevil').repeat).toContain('Once more a year at most');
  expect(use('millipede').repeat).toContain('Not on grass again this year');
  expect(use('mole-cricket').limits).toMatch(/mid June through July only.*1 fl oz per 1,000 sq ft a year at most, all bifenthrin together/);
  expect(use('mole-cricket').limits).toContain('Water it in right away, up to 1/2 inch');
  expect(use('mole-cricket').repeat).toBe('Once in June and once in July'); // 0.5 fl oz twice is the whole year
  expect(lawn).toContain('At most 1 fl oz per 1,000 sq ft of lawn a calendar year, all bifenthrin together, mounds included');
  expect([use('white-grub').products, use('white-grub').repeat]).toEqual([['Arena 50 WDG'], 'Once a year, chinch bugs and grubs together']);
  expect(use('white-grub').limits).toContain('Dylox 420 SL, 6.9 fl oz per 1,000 sq ft in 2 gal, watered in the same day');
});

test('the products added for these answers carry the name and label each answer was checked against', () => {
  const { PRODUCTS } = require('../models/migrations/20261227190000_diagnose_products_hidden');
  const numbers = new Map(PRODUCTS.map((product) => [product.name, product.epa_reg_number]));
  const named = ANSWERS.flatMap(({ use, better }) => [use, better].filter(Boolean)).flatMap((part) => part.products.map((name, i) => [name, [part.label].flat()[i]])).filter(([name]) => numbers.has(name));
  expect(named.map(([name]) => name).sort()).toEqual(['Extinguish Plus', 'Kieserite', 'PT Wasp-Freeze II']);
  named.forEach(([name, label]) => expect([name, label?.epa]).toEqual([name, numbers.get(name)]));
});
test('8-0-12 under a palm is the visit card\'s amount for each palm size, inside the county nitrogen limit', () => {
  const { use } = ANSWERS.find(({ slug }) => slug === 'magnesium-deficiency-palm');
  const amounts = [...use.amount.matchAll(/(\d+|½) lb/g)].map(([, lb]) => (lb === '½' ? 0.5 : Number(lb)));
  expect(amounts).toEqual(require('../../shared/palm-feed-sizes.json').map(({ lb }) => lb));
});
