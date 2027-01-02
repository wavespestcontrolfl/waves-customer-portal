import { describe, expect, test } from 'vitest';
import { pickedRows, saysUsualMix, withTalkRules } from './talk-products';

const MIX = [
  { productId: 't', name: 'Taurus SC' }, { productId: 'c', name: 'LESCO Crosscheck Plus' }, { productId: 's', name: 'LESCO 90/10 Nonionic Surfactant' },
];
const ALL = new Set(['t', 'c', 's']);
const rules = (note, { products = [], unclear = [], usualIds = ALL, rows = [] } = {}) => withTalkRules({ products, unclear }, { note, usualIds, mix: MIX, rows });
const ids = (fill) => fill.products.map((p) => p.productId);

describe('the usual', () => {
  test.each(['Did the usual outside.', 'Sprayed the usual mix.', 'We put down the house mix, ants by the door.', 'Our usual around the home', 'No ants. Did the usual.', 'Same as last time, did the usual.', 'The usual, no ants seen.'])('"%s" is the usual', (note) => {
    expect(saysUsualMix(note)).toBe(true);
  });
  test.each(['', 'Sprayed Taurus outside.', "Didn't do the usual today.", 'Skipped the usual spray, it was raining.', 'Used gel instead of the usual.', 'More ants than usual.', 'As usual the dog was out.', 'Last time I did the usual. Today only Advion.', 'The usual was not used.', "The usual mix wasn't needed today.", 'Will do the usual next visit.', 'If it dries up do the usual.', 'We usually put down the house mix.', 'Need to do the usual tomorrow.'])('"%s" is not', (note) => {
    expect(saysUsualMix(note)).toBe(false);
  });
  test('brings the whole mix, less Taurus at its yearly limit', () => {
    expect(ids(rules('Did the usual.'))).toEqual(['t', 'c', 's']);
    expect(ids(rules('Did the usual.', { usualIds: new Set(['c', 's']) }))).toEqual(['c', 's']);
  });
  test.each([
    ['The usual, but no Taurus today.', ['c', 's']], ['Did the usual without the Crosscheck.', ['t']], ['The usual except Taurus.', ['c', 's']],
    ['Did the usual, skipped the surfactant.', ['t', 'c']], ['Did the usual. No Taurus this time.', ['c', 's']],
    ['Did the usual except the back yard.', ['t', 'c', 's']], ['The usual minus the pink stuff.', []],
  ])('"%s" leaves out what it says to', (note, want) => { expect(ids(rules(note))).toEqual(want); });
  // The server's reader can still answer with a product that was only named as left out, or ask about it.
  test.each([
    'The usual except Taurus.', 'Did the usual minus the Taurus.', 'Did the usual, left out the Taurus.', 'Did the usual, but no Taurus today.',
    'Did the usual. Taurus was not needed.', 'Did the usual, ran out of Taurus.', "Did the usual, Taurus wasn't used.",
  ])('"%s" drops Taurus and asks nothing', (note) => {
    const out = rules(note, { products: [{ productId: 't', amount: null }], unclear: [{ heard: 'Taurus', reason: 'negated_product' }, { heard: note.split('.')[0], reason: 'product_not_heard' }] });
    expect(ids(out)).toEqual(['c', 's']);
    expect(out.unclear.filter((item) => item.heard === 'Taurus')).toEqual([]);
  });
  test.each([
    'Used Taurus outside, no Taurus inside.', 'Did not see ants so used Taurus.', 'No ants today sprayed Taurus.', 'Did the usual. No Taurus inside.',
  ])('"%s" keeps Taurus', (note) => {
    expect(ids(rules(note, { products: [{ productId: 't', amount: null }] }))).toContain('t');
  });
  test.each([
    ['Did the usual today. Will not use Crosscheck next visit.', ['t', 'c', 's']],
    ['Did the usual. Last time we did not use Taurus.', ['t', 'c', 's']],
    ['Did the usual. Next visit, no Taurus.', ['t', 'c', 's']],
    ['Did the usual. Won’t use Taurus next time.', ['t', 'c', 's']],
    ['Did the usual. No Taurus today, will use it next visit.', ['c', 's']],
    ['Did the usual. Could not use Taurus.', ['c', 's']],
    ['Did the usual. Skipped Taurus until next visit.', ['c', 's']],
    ['Did the usual. Will use Taurus next visit. Skipped Taurus.', ['c', 's']],
  ])('only what was left out today is left out: %s', (note, want) => {
    expect(rules(note, {}).products.map((product) => product.productId)).toEqual(want);
    expect(rules(note, { rows: MIX }).kept.map((row) => row.productId)).toEqual(want);
  });
  test('"same as last time" is kept for a spot product, and not for the house mix, which is sized', () => {
    const products = ['t', 'gel'].map((productId) => ({ productId, amount: null, sameAsLast: true }));
    expect(rules('Taurus and Advion gel, same as last time.', { products }).products.map((p) => [p.productId, p.sameAsLast])).toEqual([['t', false], ['gel', true]]);
  });
  test('a product already on the sheet comes off, unless the technician set its amount: then it is asked about', () => {
    const note = 'Did the usual, but no Taurus today.';
    const auto = rules(note, { rows: MIX });
    expect(auto.dropped).toEqual(['t']);
    expect(auto.kept.map((row) => row.productId)).toEqual(['c', 's']);
    const own = rules(note, { rows: [{ ...MIX[0], amountPicked: true }, MIX[1], MIX[2]] });
    expect(own.dropped).toEqual([]);
    expect(own.unclear).toEqual([{ heard: 'Taurus SC', reason: 'negated_product' }]);
    expect(rules('Did the usual, no Crosscheck.', { rows: MIX }).dropped).toEqual(['c', 's']);
  });
  test('a product left out that the note does not make clear is still asked about', () => {
    const unclear = [{ heard: 'the pink stuff', reason: 'unknown_product' }];
    expect(rules('Did the usual, no Taurus, and the pink stuff.', { unclear }).unclear).toEqual(unclear);
  });
  test('Crosscheck named with "no surfactant" comes alone', () => {
    expect(ids(rules('Sprayed Crosscheck, no surfactant.', { products: [{ productId: 'c' }] }))).toEqual(['c']);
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

describe('the mix on the sheet', () => {
  const opened = MIX.map((row) => ({ ...row, active: true, fromMix: true }));
  const taurus = { productId: 't', heard: 'Taurus', amount: null };
  const crosscheck = { productId: 'c', heard: 'Crosscheck', amount: null };
  const kept = (note, more) => rules(note, { rows: opened, ...more }).kept.map((row) => row.productId);

  test.each(['Ants by the door.', 'Did the usual.', "Didn't see the usual spiders.", 'Will not do the usual next visit.'])('"%s" leaves it on', (note) => {
    expect(kept(note)).toEqual(['t', 'c', 's']);
  });
  test.each(["Didn't do the usual.", 'The usual was not used.', 'Skipped the usual spray, it was raining.'])('"%s" takes it off', (note) => {
    expect(kept(note)).toEqual([]);
  });
  test('naming part of it takes the rest off; the surfactant stays with Crosscheck', () => {
    expect(kept('Sprayed Taurus.', { products: [taurus] })).toEqual(['t']);
    expect(kept('Sprayed Crosscheck.', { products: [crosscheck] })).toEqual(['c', 's']);
    expect(kept('Sprayed Crosscheck, no surfactant.', { products: [crosscheck] })).toEqual(['c']);
  });
  test('an amount the technician set by hand stays, and so does a product they added', () => {
    const rows = [opened[0], { ...opened[1], amountPicked: true }, { productId: 'g', name: 'Advion Ant Bait Gel', active: true, added: true }];
    expect(kept('Sprayed Taurus.', { products: [taurus], rows })).toEqual(['t', 'c', 'g']);
  });
});

describe('Navigator in the mix, and a Taurus bottle named', () => {
  const mix = [{ productId: 'n', name: 'Navigator SC' }, MIX[1], MIX[2]];
  const catalog = [{ id: 'n', name: 'Navigator SC' }, { id: 't', name: 'Taurus SC' }, { id: 'gel', name: 'Advion Ant Bait Gel' }];
  const opened = mix.map((row) => ({ ...row, active: true, fromMix: true }));
  const read = (note, products, rows = opened) => withTalkRules({ products, unclear: [] }, { note, usualIds: new Set(['n', 'c', 's']), mix, rows, catalog });
  const taurus = { productId: 't', heard: 'Taurus', amount: 2, unit: 'fl_oz' };
  const onSheet = (out) => [...out.kept.map((row) => row.productId), ...out.products.map((p) => p.productId)];

  test('"Used 2 ounces of Taurus" records Taurus alone, never Navigator beside it', () => {
    expect(onSheet(read('Used 2 fluid ounces of Taurus outside.', [taurus]))).toEqual(['t']);
  });
  test('the usual with Taurus is the usual with Taurus in place of Navigator', () => {
    expect(onSheet(read('Did the usual with 2 ounces of Taurus.', [taurus]))).toEqual(['c', 's', 't']);
    expect(onSheet(read('Did the usual with 2 ounces of Taurus.', [taurus], [])).sort()).toEqual(['c', 's', 't']);
  });
  test('both named, both stay', () => {
    expect(onSheet(read('Navigator in front, 2 ounces of Taurus in back.', [{ productId: 'n', amount: null }, taurus]))).toEqual(['n', 'n', 't']);
  });
  test('a Navigator amount set by hand is asked about, and one the technician picked stays', () => {
    const own = read('Used 2 ounces of Taurus.', [taurus], [{ ...opened[0], amountPicked: true }]);
    expect([own.dropped, own.unclear]).toEqual([[], [{ heard: 'Navigator SC', reason: 'negated_product' }]]);
    expect(onSheet(read('Used 2 ounces of Taurus.', [taurus], [{ productId: 'n', name: 'Navigator SC', active: true, added: true }]))).toEqual(['n', 't']);
  });
  test('a gel leaves Navigator on', () => {
    expect(read('Used gel.', [{ productId: 'gel' }]).dropped).toEqual([]);
  });
});
