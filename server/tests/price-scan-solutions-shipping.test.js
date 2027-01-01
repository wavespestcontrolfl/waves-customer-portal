// What Solutions charges for shipping, read from its page. Every figure is from its real pages and its cart, 2027-01-01.
const { withShipping } = require('../services/price-scan/adapters/solutions');
const { offerFromSnapshot, packsOfSnapshot } = require('../services/price-scan/extract');
const { rankCandidates } = require('../services/price-scan/compare');
const { knownIn } = require('../services/price-scan/google-sellers');

const size = (label, price, freight, more = {}) => ({ size: label, price, freight, availabilityRaw: 'InStock', ...more });
const page = (min, max, ...variants) => ({ title: 'Zorvex', deliveredText: `$98.00 | Min : ${min} - Max : ${max}`, variants: variants.map((one) => ({ of: variants.length, ...one })) });
const shipping = (...args) => withShipping(page(...args)).variants.map((one) => one.shipping && [one.shipping.amount, one.shipping.basis]);
const DEMAND = [size('0.8 Ounce', 5.56, '0'), size('32 Ounce', 96.56, '0'), size('8 Ounce', 33.63, '0')];

describe('shipping on a Solutions page', () => {
  test('one size: in the price without a star, added in the cart with one', () => {
    expect(shipping('98', '98', size('78 Ounce', 98, '1'))).toEqual([[0, 'free']]);
    expect(shipping('116.25', '116.25', size('2.5 Gallon', 99.25, '0'))).toEqual([[17, 'flat']]);
    expect(shipping('133', '133', size('50 Pound', 108, '0'))).toEqual([[25, 'flat']]);
  });
  test('several sizes: only what the page proves is firm, the rest is an estimate', () => {
    expect(shipping('9.18', '103.56', ...DEMAND)).toEqual([[3.62, 'flat'], [7, 'estimated'], [7, 'estimated']]);
    expect(shipping('9.18', '1,103.56', size('0.8 Ounce', 5.56, '0'), size('32 Ounce', 1096.56, '0'))).toEqual([[3.62, 'flat'], [7, 'flat']]);
  });
  test('two sizes that could each be the lowest prove nothing', () => {
    expect(shipping('12', '15', size('8 Ounce', 9, '0'), size('16 Ounce', 10, '0'))).toEqual([[5, 'estimated'], [5, 'estimated']]);
  });
  test('a sold-out size, no range or an unknown flag leaves the old guess', () => {
    expect(shipping('9.18', '103.56', DEMAND[0], { ...DEMAND[1], availabilityRaw: 'OutOfStock' })).toEqual([undefined, undefined]);
    expect(withShipping({ variants: [size('1 Pound', 8.41, '0')] }).variants[0].shipping).toBeUndefined();
    expect(shipping('9', '9', size('1 Pound', 8.41, undefined))).toEqual([undefined]);
    expect(withShipping({ title: 'x' }).variants).toEqual([]);
  });
  test('a range with no size read, or not every size, proves nothing and the page is still read', () => {
    expect(withShipping(page('9.18', '103.56')).variants).toEqual([]);
    expect(shipping('9.18', '103.56', { ...DEMAND[0], of: 3 }, { ...DEMAND[2], of: 3 })).toEqual([undefined, undefined]);
  });
  test('reaches the delivered price that is compared, for our size and the others', () => {
    const snapshot = withShipping(page('9.18', '103.56', ...DEMAND));
    const offer = offerFromSnapshot(snapshot, { target: { per: 'oz', amount: 0.8 } });
    const source = { vendor: 'Solutions Pest & Lawn', source_url: 'https://www.solutionsstores.com/x' };
    expect(rankCandidates([{ ...offer, ...source }])[0]).toMatchObject({ landedPrice: 9.18, shipping: { basis: 'flat' } });
    expect(packsOfSnapshot(snapshot).map((pack) => [pack.price, pack.shipping.amount])).toEqual(expect.arrayContaining([[96.56, 7], [5.56, 3.62]]));
  });
});

test('a Google seller is known by the name or web address of a store on our list, and nothing looser', () => {
  const isKnown = knownIn([{ name: 'Google Shopping' }, { name: 'Solutions Pest & Lawn', website: 'https://www.solutionsstores.com' }, { name: 'DoMyOwn', website: 'https://www.domyown.com/' }, { name: 'Walmart Business', website: 'https://business.walmart.com' }, { name: 'Home Depot', website: null }]);
  expect(['DoMyOwn.com', 'Solutions Pest & Lawn', 'solutionsstores.com', 'The Home Depot'].map(isKnown)).toEqual([true, true, true, true]);
  expect(['TikTok Shop', 'Bones and baths pet care', 'Desertcart Norway', 'Walmart - DoMyOwn', 'DoMyOwn Deals', 'Google Shopping', '', null].map(isKnown)).toEqual(Array(8).fill(false));
});
