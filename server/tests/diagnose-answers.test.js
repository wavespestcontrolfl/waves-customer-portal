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
test('names every amount this test cannot compare by itself', () => {
  expect(oneProduct.filter((one) => !comparable(one)).map(([name]) => name.split(' ')[0])).toEqual([
    'yellow-nutsedge', 'palm-aphid', 'royal-palm-bug', 'palm-leaf-spots', 'tea-scale',
    'florida-wax-scale', 'cycad-aulacaspis-scale', 'ficus-whitefly', 'spiraling-whitefly', 'anthracnose',
    'leaf-spot-fungi', 'oleander-caterpillar', 'ghost-ant', 'white-footed-ant', 'pharaoh-ant',
    'german-cockroach', 'paper-wasp', 'yellowjacket', 'silverfish',
  ]);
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
  expect(lawn).toContain('Dylox 6.2 G: spreader visits only');
  expect(lawn).toContain('At most 2 applications per lawn per calendar year');
  parts.filter(([, { products }]) => products.includes('Dylox 6.2 G Granular Insecticide')).forEach(([, { limits }]) => expect(limits).toContain('2 a year on a lawn at most'));
  expect(use('large-patch').repeat).toContain('2 in a row at most');
  // Bermuda removal is a paid step of the lawn program with its own mix, so Diagnose never gives one.
  expect(ANSWERS.find(({ slug }) => slug === 'bermudagrass')).toMatchObject({ answer: 'adam', line: expect.stringContaining('bermuda removal add-on, in April and June') });
  ['doveweed', 'purple-nutsedge', 'yellow-nutsedge', 'crabgrass'].forEach((slug) => expect(use(slug).limits).toContain('No rain or watering for 24 hours after'));
  parts.filter(([, { products }]) => products.includes('Taurus SC')).forEach(([, { limits }]) => expect(limits).toContain('2 a year at a home at most'));
  const spot = ANSWERS.find(({ slug }) => slug === 'mole-cricket');
  expect(lawn).toContain('A spot is baited once a year, at 3 lb');
  expect([spot.where, spot.use.repeat]).toEqual(['On the tunnels only, late in the day, on dry grass.', 'Once a year on each spot']);
});
