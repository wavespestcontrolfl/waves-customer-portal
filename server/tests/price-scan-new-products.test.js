// What EPA's record must say before a product we do not carry can stand beside ours. Synthetic records in EPA's own shape.
const { factsOf, isLike, saleNameOf } = require('../services/price-scan/new-products');

const record = (fields = {}) => ({
  items: [{
    eparegno: '1234-56', productname: 'ZORVEX SC TERMITICIDE/INSECTICIDE', product_status: 'Active', cancel_flag: 'No', rup_yn: 'No',
    formulations: [{ formulation: 'Soluble Concentrate' }], active_ingredients: [{ pc_code: '111111', active_ing: 'Zorvexin', active_ing_percent: 9.1 }], altbrandnames: [],
    pests: ['ANTS', 'TICKS', 'SPIDERS', 'WASPS'].map((pest) => ({ pest })), sites: [{ site: 'BUILDINGS' }, { site: 'PATIOS' }], ...fields,
  }],
});
const facts = (fields) => factsOf(record(fields), '1234-56');
const active = (pct, pc = '111111') => ({ pc_code: pc, active_ing: 'Zorvexin', active_ing_percent: pct });

describe('is it like ours', () => {
  test.each([
    ['the same product', {}, true],
    ['one EPA files as another liquid', { formulations: [{ formulation: 'Emulsifiable Concentrate' }] }, true],
    ['a strength that is the same rounded', { active_ingredients: [active(9.2)] }, true],
    ['a form only its name states', { formulations: [], productname: 'QUILL 9.1SC' }, true],
    ['another strength', { active_ingredients: [active(9.8)] }, false],
    ['no strength stated', { active_ingredients: [active(null)] }, false],
    ['another ingredient', { active_ingredients: [active(9.1, '222222')] }, false],
    ['one ingredient more', { active_ingredients: [active(9.1), active(1, '222222')] }, false],
    ['granules', { formulations: [{ formulation: 'Granular' }] }, false],
    ['capsules EPA files as a concentrate', { productname: 'QUILL 9.1 CS' }, false],
    ['a form nobody states', { formulations: [], productname: 'QUILL' }, false],
    ['a cancelled one', { product_status: 'Inactive' }, false],
    ['restricted use, when ours is not', { rup_yn: 'Yes' }, false],
    ['fewer than half of our pests', { pests: [{ pest: 'ANTS' }] }, false],
    ['none of our places', { sites: [{ site: 'SHIPS' }] }, false],
    ['no pests in the record', { pests: [] }, false],
  ])('%s', (_name, fields, expected) => { expect(isLike(facts(), facts(fields))).toBe(expected); });

  test('for a lawn product, a label without lawns does not count', () => {
    const lawn = facts({ sites: [{ site: 'BUILDINGS' }, { site: 'ORNAMENTAL LAWNS AND TURF' }] });
    expect(isLike(lawn, facts())).toBe(false);
    expect(isLike(lawn, lawn)).toBe(true);
  });
  test('an empty or doubled answer is no record', () => {
    expect(factsOf({ items: [] }, '1234-56')).toBeNull();
    expect(factsOf({ items: [...record().items, ...record().items] }, '1234-56')).toBeNull();
  });
});

test.each([
  [{ productname: 'WISDOM (R) TC FLOWABLE' }, 'WISDOM TC FLOWABLE'],
  [{ productname: 'A1111.02', altbrandnames: [{ altbrandname: 'Ternate SC' }] }, 'Ternate SC'],
  [{ productname: 'ZORVEXIN 9.1% FL INSECT CONCENTRATE' }, null], // anybody's
  [{ productname: 'ZORVEX 9.1SC SELECT' }, 'ZORVEX 9.1SC SELECT'], // a brand cut from the chemical's name
  [{ productname: 'F-2010' }, null],
])('the name a shop could sell it under: %j', (fields, name) => { expect(saleNameOf(facts(fields))).toBe(name); });
