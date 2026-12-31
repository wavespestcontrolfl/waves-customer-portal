import { describe, expect, test } from 'vitest';
import { afterSaid, amountPatches, gallonsRecord, gallonsShown, onOffPatches, ownMixPatches, strengthPatches, tankGallonsPatches } from './amount-gallons';
import { eachGallon, shownStrength } from './pest-sheet-rows';
import { yardPatches } from './mosquito-short-form';

const METHOD = 'spot_treatment';
const spray = (productId, mixRate, extra = {}) => ({ productId, name: productId, product: { name: productId }, methodInput: METHOD, dimension: 'liquid', amountUnit: 'fl_oz', totalAmount: '', active: true, sharedTank: true, tapGallons: true, mixRate: String(mixRate), ...extra });
const apply = (rows, patches) => rows.map((row) => ({ ...row, ...patches[row.productId] }));
const each = (row) => eachGallon(row, METHOD);
const read = (rows) => rows.map((row) => [Number(row.totalAmount), gallonsShown(row, each(row)), gallonsRecord(row, each(row)).sprayedGallons]);

describe('one tank by its amount or its gallons', () => {
  const start = [spray('A', 0.5), spray('B', 2)];
  const typed = apply(start, amountPatches(start, start[1], METHOD, '4'));

  test('an amount works out the gallons and the other product; none of it is recorded as sprayed', () => {
    expect(read(typed)).toEqual([[1, 2, undefined], [4, 2, undefined]]);
    expect(typed.map((row) => gallonsRecord(row, each(row)).sprayEntry)).toEqual([{ entered: 'amount', typed: [], gallons: 2 }, { entered: 'amount', typed: ['amount'], gallons: 2 }]);
  });

  test('the last one entered wins, either way round', () => {
    const tapped = apply(typed, tankGallonsPatches(typed, typed[0], each(typed[0]), { sprayedGallons: 3, gallonsOther: false }));
    expect(read(tapped)).toEqual([[1.5, 3, 3], [6, 3, 3]]);
    expect(read(apply(tapped, amountPatches(tapped, tapped[0], METHOD, '0.5')))).toEqual([[0.5, 1, undefined], [2, 1, undefined]]);
  });

  test('an amount taken out leaves nothing worked out from it', () => {
    expect(read(apply(typed, amountPatches(typed, typed[1], METHOD, '')))).toEqual([[0, null, undefined], [0, null, undefined]]);
  });

  test('another strength keeps the amount typed and works the gallons out again', () => {
    const rows = [spray('A', 1, { levels: [1, 2] }), spray('B', 2)];
    const one = apply(rows, amountPatches(rows, rows[0], METHOD, '4'));
    expect(read(apply(one, strengthPatches(one, one[0], 1, METHOD)))).toEqual([[4, 2, undefined], [4, 2, undefined]]);
  });

  test('a product put back in the tank takes its gallons, still as worked out', () => {
    const off = typed.map((row) => (row.productId === 'A' ? { ...row, active: false, totalAmount: '', workedGallons: null } : row));
    expect(read(apply(off, onOffPatches(off, off[0], METHOD)))).toEqual([[1, 2, undefined], [4, 2, undefined]]);
  });

  test('Different mix: neither works out the other, and no strength is claimed for them', () => {
    const own = apply(typed, ownMixPatches(typed, typed[0], METHOD));
    const tapped = apply(own, tankGallonsPatches(own, own[0], each(own[0]), { sprayedGallons: 1, gallonsOther: false }));
    expect(read(tapped)).toEqual([[1, 1, 1], [4, 1, 1]]);
    const more = apply(tapped, amountPatches(tapped, tapped[0], METHOD, '3'));
    expect(read(more)).toEqual([[3, 1, 1], [4, 1, 1]]);
    expect(more.map((row) => shownStrength(row, METHOD))).toEqual([{ rate: '3', rateUnit: 'fl_oz/gal' }, { rate: '4', rateUnit: 'fl_oz/gal' }]);
    expect(own.map((row) => shownStrength(row, METHOD))).toEqual([{ rate: '', rateUnit: '' }, { rate: '', rateUnit: '' }]);
    expect(read(apply(more, ownMixPatches(more, more[0], METHOD)))).toEqual([[0.5, 1, 1], [2, 1, 1]]);
  });
});

test('a product back in a tank follows its mix, whichever way that was switched while it was off', () => {
  const rows = [spray('A', 0.5, { sprayedGallons: 2, totalAmount: '1' }), spray('B', 2, { active: false, ownMix: true, rateInput: '', totalAmount: '9' })];
  const back = apply(rows, onOffPatches(rows, rows[1], METHOD));
  expect(back[1]).toMatchObject({ active: true, ownMix: false, rateInput: '2', sprayedGallons: 2 });
  expect(Number(back[1].totalAmount)).toBe(4);
});

test('a surfactant taken off stays off when a different Crosscheck mix is changed, and comes back in it', () => {
  const house = (productId, name, extra) => ({ productId, name, product: { name }, methodInput: 'perimeter_spray', dimension: 'liquid', amountUnit: 'fl_oz', plannedGallons: 2, active: true, totalAmount: '1.25', ...extra });
  const rows = [house('c', 'LESCO Crosscheck Plus', { ownMix: true }), house('s', 'LESCO 90/10 Nonionic Surfactant', { active: false, totalAmount: '0.125' })];
  const tapped = tankGallonsPatches(rows, rows[0], { amount: 0.625, unit: 'fl_oz' }, { sprayedGallons: 1, gallonsOther: false });
  expect(Object.keys(tapped)).toEqual(['c']);
  const next = apply(rows, tapped);
  expect(onOffPatches(next, next[1], 'perimeter_spray').s).toMatchObject({ active: true, ownMix: true, sprayedGallons: 1 });
});

test('Crosscheck taken off and back brings the surfactant back at the gallons its amount says', () => {
  const house = (productId, name, extra) => ({ productId, name, product: { name }, methodInput: 'perimeter_spray', dimension: 'liquid', amountUnit: 'fl_oz', plannedGallons: 2, active: true, ...extra });
  let rows = [house('c', 'LESCO Crosscheck Plus', { totalAmount: '1.25', sprayedGallons: 2 }), house('s', 'LESCO 90/10 Nonionic Surfactant', { active: false, totalAmount: '0.125', sprayedGallons: 2 })];
  const tap = (patches) => { rows = apply(rows, patches); };
  tap(amountPatches(rows, rows[0], 'perimeter_spray', '0.625'));
  rows = rows.map((row) => (row.productId === 's' ? { ...row, active: false, totalAmount: '0.125', sprayedGallons: 2, workedGallons: null } : row));
  tap(onOffPatches(rows, rows[0], 'perimeter_spray'));
  tap(onOffPatches(rows, rows[0], 'perimeter_spray'));
  expect(rows[0]).toMatchObject({ active: true, totalAmount: '0.625', amountTyped: true });
  expect(rows[1]).toMatchObject({ active: true, sprayedGallons: '', workedGallons: 1 });
  expect(Number(rows[1].totalAmount)).toBeCloseTo(0.063, 2);
});

test('Crosscheck typed first on a blank re-service puts its surfactant on the visit', () => {
  const house = (productId, name) => ({ productId, name, product: { name }, methodInput: 'perimeter_spray', dimension: 'liquid', amountUnit: 'fl_oz', tapGallons: true, active: false, totalAmount: '' });
  const rows = [house('c', 'LESCO Crosscheck Plus'), house('s', 'LESCO 90/10 Nonionic Surfactant')];
  // One character at a time, as it is typed.
  const next = ['0', '0.', '0.6', '0.62', '0.625', '1.25'].reduce((now, text) => apply(now, amountPatches(now, now[0], 'perimeter_spray', text)), rows);
  expect(next.map((row) => [row.active, Number(row.totalAmount), row.sprayedGallons])).toEqual([[true, 1.25, ''], [true, 0.125, '']]);
  // One taken off stays off when the amount is corrected.
  const off = next.map((row) => (row.productId === 's' ? { ...row, active: false } : row));
  expect(amountPatches(off, off[0], 'perimeter_spray', '0.625').s).toBeUndefined();
});

test('a product back in a planned mosquito tank takes the plan, not the amount of an old mix', () => {
  const tank = (id, rate, extra) => spray(id, rate, { kind: 'tank', plannedGallons: 2, totalAmount: String(rate * 2), ...extra });
  const rows = [tank('A', 0.5), tank('B', 1, { active: false, ownMix: true, rateInput: '', totalAmount: '1', amountTyped: true })];
  const back = apply(rows, onOffPatches(rows, rows[1], METHOD))[1];
  expect(back).toMatchObject({ active: true, ownMix: false, totalAmount: '2', amountTyped: false, sprayedGallons: '' });
});

test('a spoken amount stands when a different mix is switched off', () => {
  const rows = [spray('A', 0.5, { sharedTank: false, ownMix: true, saidOnLine: true, plannedGallons: 4, totalAmount: '1', amountFilled: '1|fl_oz' })];
  expect(read(apply(rows, ownMixPatches(rows, rows[0], METHOD)))).toEqual([[1, 2, undefined]]);
});

test('a house product added at its catalog strength keeps that through a different mix and a typed amount', () => {
  const row = { ...spray('t', 0, { sharedTank: false, tapGallons: false }), name: 'Taurus SC', product: { name: 'Taurus SC' }, mixRate: '0.2' };
  const on = apply([row], ownMixPatches([row], row, METHOD));
  expect(each(apply(on, ownMixPatches(on, on[0], METHOD))[0]).amount).toBe(0.2);
  const typed = apply([row], amountPatches([row], row, METHOD, '0.4'));
  expect(read(typed)).toEqual([[0.4, 2, undefined]]);
});

test('an added spray keeps its amount as typed in a different mix', () => {
  const row = spray('A', 1, { sharedTank: false, tapGallons: false, amountByHand: true, totalAmount: '3' });
  expect(ownMixPatches([row], row, METHOD).A).toMatchObject({ ownMix: true, amountTyped: true });
});

describe('an amount a note gave', () => {
  const house = (productId, name, extra) => ({ productId, name, product: { name }, methodInput: 'perimeter_spray', dimension: 'liquid', amountUnit: 'fl_oz', plannedGallons: 2, active: true, saidOnLine: true, ...extra });
  const before = [house('c', 'LESCO Crosscheck Plus', { totalAmount: '1.25' }), house('s', 'LESCO 90/10 Nonionic Surfactant', { totalAmount: '0.125' })];
  const said = [{ ...before[0], totalAmount: '0.625', amountFilled: '0.625|fl_oz', plannedGallons: null }, before[1]];

  test('takes the surfactant with it', () => {
    const after = afterSaid(before, said);
    expect(after[1]).toMatchObject({ workedGallons: 1, sprayedGallons: '', active: true });
    expect(Number(after[1].totalAmount)).toBeCloseTo(0.063, 2);
  });

  test('leaves an amount entered by hand, and nothing moves when the note is the same', () => {
    const own = [said[0], { ...said[1], totalAmount: '0.2', amountTyped: true }];
    expect(afterSaid(before, own)[1].totalAmount).toBe('0.2');
    expect(afterSaid(said, said)).toBe(said);
  });
});

test('another strength replaces the one last saved, and an amount a note gave stands through it', () => {
  const start = [spray('A', 10, { levels: [10, 20], mixedAt: { amount: 10 } }), spray('B', 1)];
  const typedB = apply(start, amountPatches(start, start[1], METHOD, '1.5'));
  const stronger = apply(typedB, strengthPatches(typedB, typedB[0], 1, METHOD));
  expect(stronger[0].mixedAt).toBeNull();
  expect(read(apply(stronger, tankGallonsPatches(stronger, stronger[0], each(stronger[0]), { sprayedGallons: 2, gallonsOther: false })))).toEqual([[40, 2, 2], [2, 2, 2]]);

  const said = afterSaid(start, start.map((row) => (row.productId === 'A' ? { ...row, mixedAt: null, saidOnLine: true, totalAmount: '25', amountFilled: '25|fl_oz' } : row)));
  expect(read(said)).toEqual([[25, 2.5, undefined], [2.5, 2.5, undefined]]);
  expect(read(apply(said, strengthPatches(said, said[0], 1, METHOD)))).toEqual([[25, 1.25, undefined], [1.25, 1.25, undefined]]);
});

test('gallons picked after a spoken amount are what another strength goes by', () => {
  const row = spray('A', 10, { sharedTank: false, levels: [10, 20], saidOnLine: true, totalAmount: '25', amountFilled: '25|fl_oz' });
  const [picked] = apply([row], tankGallonsPatches([row], row, each(row), { sprayedGallons: 2, gallonsOther: false }));
  const [stronger] = apply([picked], strengthPatches([picked], picked, 1, METHOD));
  expect(read([stronger])).toEqual([[40, 2, 2]]);
  // The record takes the row's own rate box.
  expect([shownStrength(stronger, METHOD), stronger.rateInput]).toEqual([null, '20']);
});

test('a spoken amount works nothing out for a strength left blank on purpose', () => {
  const row = { ...spray('t', '', { sharedTank: false, saidOnLine: true, tapGallons: false, totalAmount: '0.8', amountFilled: '0.8|fl_oz' }), name: 'Taurus SC', product: { name: 'Taurus SC' } };
  expect(afterSaid([{ ...row, totalAmount: '', amountFilled: '' }], [row])[0]).toMatchObject({ totalAmount: '0.8', tapGallons: false });
});

test('a worked-out tank stays as it was through a different mix switched on and off', () => {
  const rows = [spray('A', 1.1, { kind: 'tank', plannedGallons: 2, totalAmount: '1.65', workedGallons: 1.5 })];
  const on = apply(rows, ownMixPatches(rows, rows[0], METHOD));
  expect(gallonsRecord(on[0], each(on[0])).sprayEntry).toEqual({ entered: 'mix', typed: [] });
  expect(apply(on, ownMixPatches(on, on[0], METHOD))[0]).toMatchObject({ totalAmount: '1.65', workedGallons: 1.5, sprayedGallons: '' });
});

test('a product with no strength on file, in a tank with others, keeps its own amount', () => {
  const rows = [spray('A', 0.5), spray('B', 1, { tapGallons: false, mixRate: '', totalAmount: '3' })];
  const typed = apply(rows, amountPatches(rows, rows[0], METHOD, '1'));
  expect(typed.map((row) => row.totalAmount)).toEqual(['1', '3']);
  expect(gallonsRecord(typed[1], each(typed[1]))).toEqual({});
  expect(apply(typed, amountPatches(typed, typed[0], METHOD, '')).map((row) => row.totalAmount)).toEqual(['', '3']);
});

test('an amount typed after a spoken one is the one another strength goes by', () => {
  const rows = [spray('A', 10, { levels: [10, 20, 30], saidOnLine: true, totalAmount: '25', amountFilled: '25|fl_oz' }), spray('B', 1)];
  const typed = apply(rows, amountPatches(rows, rows[1], METHOD, '1.5'));
  const at = (now, level) => apply(now, strengthPatches(now, now[0], level, METHOD));
  expect(read(at(at(typed, 1), 2))).toEqual([[45, 1.5, undefined], [1.5, 1.5, undefined]]);
});

test('a stronger Taurus mix of its own records how strong it was', () => {
  const taurus = spray('Taurus SC', 0.4, { sharedTank: false, ownMix: true, totalAmount: '0.8', amountTyped: true, sprayedGallons: 1 });
  expect(shownStrength(taurus, 'perimeter_spray')).toEqual({ rate: '0.8', rateUnit: 'fl_oz/gal' });
});

test('a different mix in teaspoons records its strength in fluid ounces, as its amount is sent', () => {
  const row = spray('A', 1, { ownMix: true, amountUnit: 'tsp', totalAmount: '6', sprayedGallons: 2 });
  expect(shownStrength(row, METHOD)).toEqual({ rate: '0.5', rateUnit: 'fl_oz/gal' });
});

test('switching to a different mix and back leaves a planned mosquito tank as it was', () => {
  const start = [spray('A', 0.75, { kind: 'tank', sharedTank: false, plannedGallons: 1.5, totalAmount: '1.12' })];
  const on = apply(start, ownMixPatches(start, start[0], METHOD));
  expect(apply(on, ownMixPatches(on, on[0], METHOD))[0]).toMatchObject({ totalAmount: '1.12', ownMix: false });
});

test('leaving a different mix with no gallons keeps the amount typed last', () => {
  const start = [spray('A', 0.5), spray('B', 2)];
  let rows = apply(start, ownMixPatches(start, start[0], METHOD));
  rows = apply(rows, amountPatches(rows, rows[0], METHOD, '1.1'));
  rows = apply(rows, amountPatches(rows, rows[1], METHOD, '3'));
  expect(read(apply(rows, ownMixPatches(rows, rows[0], METHOD)))).toEqual([[0.75, 1.5, undefined], [3, 1.5, undefined]]);
});

test('the product whose amount was typed comes back with it, and another strength still follows it', () => {
  const start = [spray('A', 10, { levels: [10, 20] }), spray('B', 1)];
  let rows = apply(start, amountPatches(start, start[0], METHOD, '25'));
  rows = apply(rows, onOffPatches(rows, rows[0], METHOD));
  // Without it, the other keeps its gallons at another strength.
  const alone = apply(rows, strengthPatches(rows, rows[0], 1, METHOD));
  expect(read(alone)[1]).toEqual([2.5, 2.5, undefined]);
  rows = apply(rows, onOffPatches(rows, rows[0], METHOD));
  expect(rows[0]).toMatchObject({ amountTyped: true, totalAmount: '25' });
  expect(read(apply(rows, strengthPatches(rows, rows[0], 1, METHOD)))).toEqual([[25, 1.25, undefined], [1.25, 1.25, undefined]]);
});

test('no strength on file, or more Taurus than the house tank takes: no gallons are worked out', () => {
  expect(gallonsShown(spray('X', 1, { totalAmount: '4', amountTyped: true }), null)).toBeNull();
  const taurus = spray('Taurus SC', 0.4, { sharedTank: false, amountTyped: true });
  expect(gallonsShown({ ...taurus, totalAmount: '0.8' }, each(taurus))).toBe(2);
  expect(gallonsShown({ ...taurus, totalAmount: '9' }, each(taurus))).toBeNull();
});

test('grams and fluid ounces in one tank, neither a house mix line', () => {
  const perGallon = (id, mixRate, extra) => spray(id, mixRate, { tapGallons: false, product: { name: id, default_unit: extra.amountUnit }, ...extra });
  const rows = [perGallon('Antapex', 10, { dimension: 'weight', amountUnit: 'g', product: { name: 'Antapex', default_rate_per_1000: 10, rate_unit: 'g/gal', default_unit: 'g/gal' } }), perGallon('Gentrol IGR', 1, { amountUnit: 'fl_oz', product: { name: 'Gentrol IGR', default_rate_per_1000: 1, rate_unit: 'fl oz/gal', default_unit: 'fl oz/gal' } })];
  const typed = apply(rows, amountPatches(rows, rows[0], METHOD, '5'));
  expect(read(typed)).toEqual([[5, 0.5, undefined], [0.5, 0.5, undefined]]);
});

test('another yard size leaves a tank whose gallons were worked out from an amount', () => {
  const rows = [spray('A', 1, { kind: 'tank', totalAmount: '2', workedGallons: 2 })];
  expect(yardPatches(rows, 9000, 'start').A).not.toHaveProperty('totalAmount');
});
