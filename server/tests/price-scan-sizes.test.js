// The size an item's name states. The names are the shapes our invoices and catalog really use.
jest.mock('../models/db', () => jest.fn());
const { ouncesIn, sizesIn } = require('../services/price-scan/invoice-check');

test.each([
  ['Dominion 2L 27.5 oz', 27.5],
  ['Dominion 2L 1 gal', 128],
  ['Atrazine 4L', null],
  ['Dylox 6.2 G Granular Insecticide', null],
  ['DYLOX 6.2 G CONTACT GRANULAR INSECTICIDE 30 LB. BAG', 480],
  ['Arena 0.25G Clothianidin Systemic Granular Insecticide', null],
  ['Ima-Jet 1 L', 33.81],
  ['Ima-Jet 10 1 L', 33.81],
  ['Propizol 1,000 mL', 33.81],
  ['Bait gel 30 g', 1.06],
  ['Herbicide 1 Gallon (128 fl oz)', 128],
  ['Bait Station', null],
])('%s', (title, ounces) => {
  if (ounces == null) expect(ouncesIn(title)).toBeNull();
  else expect(ouncesIn(title)).toBeCloseTo(ounces, 1);
});

test('two sizes in one name are no single size', () => {
  expect(sizesIn('Growth Regulator 16 oz or 32 oz')).toEqual([16, 32]);
  expect(ouncesIn('Growth Regulator 16 oz or 32 oz')).toBeNull();
});
