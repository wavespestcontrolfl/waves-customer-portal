// The Diagnose answers (data/diagnose-answers.json): every line names a real problem, a checked amount and where it came from.
const ANSWERS = require('../data/diagnose-answers.json');
const { approvedStaffEntry } = require('../services/species-staff-entry');

const parts = ANSWERS.flatMap((row) => ['use', 'better', 'ownerUse'].filter((key) => row[key]).map((key) => [`${row.slug} ${key}`, row[key], row]));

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
  if (label) expect(label.epa && (label.quote || label.range || label.high)).toBeTruthy();
});

// Ounces per gallon or per 1,000 sq ft, for the amounts and label rates written that way.
const OUNCES = { 'fl oz': 1, oz: 1, lb: 16, 'lb.': 16, g: 1 / 28.35, pt: 16, pints: 16 };
function rateOf(low, high, unit) {
  const [, name, area] = /^(fl oz|oz|lb|g|pints|pt)\b.*?(?:per|\/) ?(.*)$/i.exec(unit) || [];
  if (!name) return null;
  const scale = [[/^100 ?gal/i, 1 / 100, 'gal'], [/^gal/i, 1, 'gal'], [/^acre/i, 1 / 43.56, 'area'], [/^1,000 sq ft/i, 1, 'area'], [/^5,000 sq ft/i, 1 / 5, 'area']].find(([test]) => test.test(area));
  return scale && { low: low * OUNCES[name] * scale[1], high: high * OUNCES[name] * scale[1], per: scale[2] };
}
const amountOf = (text) => { const [, low, high, unit] = /^([\d.]+)(?: to ([\d.]+))? (.*)$/.exec(text.replace(/\s*\([^)]*\)/g, '')) || []; return low ? rateOf(Number(low), Number(high || low), unit) : null; };
const compared = parts.map(([name, part]) => [name, part, amountOf(part.amount), part.label?.high ? rateOf(part.label.low ?? 0, part.label.high, part.label.unit) : null])
  .filter(([, , ours, label]) => ours && label && ours.per === label.per);

test('most amounts are compared with their label here', () => { expect(compared.length).toBeGreaterThan(30); });
test.each(compared)('%s stays inside its label', (_name, _part, ours, label) => {
  expect(ours.high).toBeLessThanOrEqual(label.high * 1.01);
});

test('keeps products off the lawns and pests their labels leave out', () => {
  const use = (slug) => ANSWERS.find((row) => row.slug === slug).use;
  expect(use('bermudagrass').notGrass).toEqual(['bahia', 'bermuda']);
  const celsius = parts.filter(([, part, row]) => part.products.includes('Celsius WG') && row.answer === 'use');
  expect(celsius.length).toBeGreaterThan(0);
  celsius.forEach(([, part]) => expect(part.notGrass).toContain('bahia'));
  expect(use('white-footed-ant').products).not.toContain('Taurus SC'); // not on that label
  expect(ANSWERS.filter(({ slug, answer }) => /termite/.test(slug) && answer !== 'adam')).toEqual([]);
  // Fusilade II alone kills St. Augustine.
  expect(parts.filter(([, { products }]) => products.length === 1 && /Fusilade/.test(products[0]))).toEqual([]);
});
