import { describe, expect, test } from 'vitest';
import { pickedRows, saysUsualMix, withTalkRules } from './talk-products';

const MIX = [
  { productId: 't', name: 'Taurus SC' }, { productId: 'c', name: 'LESCO Crosscheck Plus' }, { productId: 's', name: 'LESCO 90/10 Nonionic Surfactant' },
];
const ALL = new Set(['t', 'c', 's']);
const rules = (note, { products = [], unclear = [], usualIds = ALL, rows = [] } = {}) => withTalkRules({ products, unclear }, { note, usualIds, mix: MIX, rows });
const ids = (fill) => fill.products.map((p) => p.productId);

describe('the usual', () => {
  test.each(['Did the usual outside.', 'Sprayed the usual mix.', 'We put down the house mix, ants by the door.', 'Our usual around the home', 'No ants. Did the usual.'])('"%s" is the usual', (note) => {
    expect(saysUsualMix(note)).toBe(true);
  });
  test.each(['', 'Sprayed Taurus outside.', "Didn't do the usual today.", 'Skipped the usual spray, it was raining.', 'Used gel instead of the usual.', 'More ants than usual.', 'As usual the dog was out.'])('"%s" is not', (note) => {
    expect(saysUsualMix(note)).toBe(false);
  });
  test('brings the whole mix, less Taurus at its yearly limit', () => {
    expect(ids(rules('Did the usual.'))).toEqual(['t', 'c', 's']);
    expect(ids(rules('Did the usual.', { usualIds: new Set(['c', 's']) }))).toEqual(['c', 's']);
  });
  test('keeps an amount said for one of its products', () => {
    const fill = rules('The usual, and 2 ounces of Taurus.', { products: [{ productId: 't', amount: 2, unit: 'fl_oz' }] });
    expect(fill.products.find((p) => p.productId === 't').amount).toBe(2);
    expect(ids(fill)).toEqual(['t', 'c', 's']);
  });
});

describe('surfactant', () => {
  test('comes with Crosscheck, never with Taurus alone or a gel', () => {
    expect(ids(rules('Sprayed Crosscheck.', { products: [{ productId: 'c' }] }))).toEqual(['c', 's']);
    expect(ids(rules('Sprayed Taurus.', { products: [{ productId: 't' }] }))).toEqual(['t']);
    expect(ids(rules('Used gel.', { products: [{ productId: 'gel' }] }))).toEqual(['gel']);
  });
  test('taken off by the technician, it stays off on the next read', () => {
    expect(ids(rules('Sprayed Crosscheck.', { products: [{ productId: 'c' }], rows: [{ productId: 'c' }] }))).toEqual(['c']);
  });
  test('picked from the list too', () => {
    expect(pickedRows(MIX, { id: 'c' }).map((r) => r.productId)).toEqual(['c', 's']);
    expect(pickedRows(MIX, { id: 't' }).map((r) => r.productId)).toEqual(['t']);
    expect(pickedRows(MIX, { id: 'gel' })).toBeNull();
  });
});

test('"by linear feet" and "the usual" are not left to check; a product in the same words is', () => {
  const left = (note, heard) => rules(note, { unclear: [{ heard, reason: 'unclear' }] }).unclear.length;
  expect(left('x', 'based on linear feet of the home')).toBe(0);
  expect(left('x', 'linear square feet')).toBe(0);
  expect(left('Did the usual outside', 'the usual outside')).toBe(0);
  expect(left('x', 'the Talak by linear feet')).toBe(1);
  expect(left('x', '215 linear feet')).toBe(1);
  expect(left('Did the usual and the pink stuff', 'the usual and the pink stuff')).toBe(1);
  expect(left("Didn't do the usual", 'the usual')).toBe(1);
});
