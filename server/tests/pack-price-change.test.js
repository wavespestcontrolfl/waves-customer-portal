// Inventory > Approvals compares a new price with the saved one per unit, so a bigger pack at a better
// price is not shown as a price rise.
const { packPriceChange, packUnitPrices } = require('../services/product-costing');

const at = (price, quantity, more) => ({ price, quantity, ...more });

test.each([
  ['a bigger pack that costs less per gallon', at(40, '1 gal'), at(90, '2.5 gal'), { percent: -10, unit: 'gallon' }],
  ['the same pack at a higher price', at('8.00', '1 gal'), at('10.00', '1 gal'), { percent: 25, unit: 'gallon' }],
  ['the same price per pound in another pack', at(20, '10 lb'), at(100, '50 lb'), { percent: 0, unit: 'pound' }],
  ['weight against volume', at(16, '1 lb'), at(9, '8 fl oz'), null],
  ['pounds against grams', at(45.36, '1 lb'), at(20, '100 g'), { percent: 100, unit: 'gram' }],
  ['a multipack', at(30, '4 x 30 g'), at(15, '30 g'), { percent: 100, unit: 'gram' }],
  ['plain ounces on both sides', at(32, '32 oz'), at(16, '20 oz'), { percent: -20, unit: 'ounce' }],
  ['counted items', at(20, '20 dunks'), at(4.5, '6 dunks'), { percent: -25, unit: 'dunk' }],
])('%s', (_, saved, offered, expected) => {
  expect(packPriceChange(saved, offered)).toEqual(expected);
});

test.each([
  ['the new pack is unknown', at(40, '1 gal'), at(90, null)],
  ['the saved pack is unknown', at(40, null), at(90, '2.5 gal')],
  ['one is counted and one is weighed', at(40, '12 count'), at(90, '5 lb')],
  ['plain ounces meet a gallon and nothing says liquid', at(40, '32 oz'), at(90, '1 gal')],
  ['cases meet single items', at(40, '1 case'), at(90, '12 count')],
  ['the saved pack no longer matches its own unit price', at(40, '1 gal', { referencePerOz: 5 }), at(90, '2.5 gal')],
])('no comparison when %s', (_, saved, offered) => {
  expect(packPriceChange(saved, offered)).toBeNull();
});

test('a liquid product reads plain ounces as fluid ounces', () => {
  expect(packPriceChange(at(32, '32 oz'), at(64, '1 gal'), { isLiquid: true })).toEqual({ percent: -50, unit: 'gallon' });
});

// Screens lead with cost per unit, not the pack price (owner 2026-12-29).
test.each([
  ['a jug', 507.96, '1 gal', { isLiquid: true }, [{ unit: 'fl-oz', pricePerUnit: 3.968438 }, { unit: 'qt', pricePerUnit: 126.99 }, { unit: 'gal', pricePerUnit: 507.96 }]],
  ['a counted pack', 31.25, '12 count', {}, [{ unit: 'each', pricePerUnit: 2.604167 }]],
  ['a pack named by its item', 167.5, '25 cartridges', {}, [{ unit: 'each', pricePerUnit: 6.7 }]],
  ['a case, which is not a single item', 40, '2 case', {}, [{ unit: 'case', pricePerUnit: 20 }]],
  ['no size on file', 20, null, {}, null],
  ['no price', null, '12 count', {}, null],
  ['a size that no longer matches its own unit price', 40, '1 gal', { referencePerOz: 5 }, null],
])('cost per unit of %s', (_, price, quantity, opts, expected) => {
  expect(packUnitPrices(price, quantity, opts)).toEqual(expected);
});
