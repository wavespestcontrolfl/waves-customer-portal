import { describe, expect, test } from 'vitest';
import { entryRecord, fromDraft, gallonsEntry, heirOf, mixOn, pastLawn, recordedSqft, sizeKept, sqftBox, stampEntries, withEntries, withGallonsArea } from './lawn-spray-entry';

const row = (productId, category, extra = {}) => ({ productId, product: { category, name: productId }, method: 'broadcast_spray', ...extra });

describe('what is entered for a tank', () => {
  const before = [row('A', 'herbicide', { treatedSqft: '1500' }), row('B', 'herbicide'), row('E', 'fungicide')];
  const areas = (after) => stampEntries(before, after).map(({ productId, treatedSqft }) => [productId, treatedSqft]);

  test('stays when the product it was entered on leaves, and only for that tank', () => {
    expect(areas(before.slice(1))).toEqual([['B', '1500'], ['E', undefined]]);
    expect(areas([{ ...before[0], treatedSqft: '' }, ...before.slice(1)])).toEqual([['A', ''], ['B', undefined], ['E', undefined]]);
    expect(areas([before[1], { ...before[2], treatedSqft: '900' }])).toEqual([['B', '1500'], ['E', '900']]);
  });

  test('a product that moves to a tank with gallons picked takes those', () => {
    const spot = row('S', 'herbicide', { method: 'spot_treatment', sprayedGallons: 2 });
    const moving = row('A', 'herbicide', { sprayedGallons: 4, totalAmount: 4, amountPicked: true, amountEntered: true });
    const [moved, stays] = stampEntries([moving, spot], [{ ...moving, method: 'spot_treatment' }, spot]);
    expect(moved).toMatchObject({ sprayedGallons: '', totalAmount: '', amountEntered: false });
    expect(stays).toEqual(spot);
  });

  test('a mix of its own stays as entered when its method changes, unless its new tank has another product', () => {
    const own = row('A', 'herbicide', { ownMix: true, entered: 'gallons', enteredSeq: 2, sprayedGallons: 4, totalAmount: '3', amountEntered: true });
    const spot = { ...own, method: 'spot_treatment' };
    expect(stampEntries([own], [spot])[0]).toMatchObject({ ownMix: true, totalAmount: '3', sprayedGallons: 4 });
    const other = row('S', 'herbicide', { method: 'spot_treatment', sprayedGallons: 2, entered: 'gallons', enteredSeq: 1 });
    expect(stampEntries([own, other], [spot, other])[0]).toMatchObject({ ownMix: false, totalAmount: '' });
  });

  test('the same number entered again still counts as the last entry', () => {
    const [first] = stampEntries([row('A', 'herbicide')], [row('A', 'herbicide', { totalAmount: '3', amountPicked: true })]);
    const [then] = stampEntries([first], [{ ...first, treatedSqft: '900' }]);
    const [again] = stampEntries([then], [{ ...then, totalAmount: '3', entering: 'amount' }]);
    expect([first, then, again].map(({ entered, enteredSeq }) => [entered, enteredSeq])).toEqual([['amount', 1], ['sqft', 2], ['amount', 3]]);
    expect(again).not.toHaveProperty('entering');
  });
});

describe('working out the other two', () => {
  const water = { plannedCarrierGalPer1000: 2, waterKnown: true };
  const one = (extra, strength = { per1000: 1 }) => withGallonsArea(withEntries([row('A', 'herbicide', { ...water, ...extra })], () => strength))[0];

  test('the owner\'s own numbers: 1 fl oz and 2 gallons per 1,000 sq ft make 1.5 fl oz, 3 gallons and 1,500 sq ft the same answer', () => {
    expect(one({ entered: 'amount', totalAmount: '1.5' }).treatedSqft).toBe(1500);
    expect(one({ entered: 'gallons', sprayedGallons: 3 }).treatedSqft).toBe(1500);
    expect(entryRecord(one({ entered: 'amount', totalAmount: '1.5', amountEntered: true }))).toEqual({ entered: 'amount', typed: ['amount'], gallons: 3, estimatedSqft: 1500 });
  });

  test('no water on file: gallons give no square feet; an amount still does, from its rate; no rate gives neither', () => {
    expect(one({ entered: 'gallons', sprayedGallons: 3, waterKnown: false }).treatedSqft).toBe('');
    expect(entryRecord(one({ entered: 'amount', totalAmount: '1.5', amountEntered: true, waterKnown: false }))).toEqual({ entered: 'amount', typed: ['amount'], estimatedSqft: 1500 });
    expect(one({ entered: 'amount', totalAmount: '1.5' }, null).areaWorked).toBeUndefined();
  });

  test('an amount with no rate on file is kept as entered, and no size is made up for it', () => {
    const [kept, mate] = withEntries([row('A', 'herbicide', { entered: 'amount', enteredSeq: 1, totalAmount: '3', amountEntered: true }), row('B', 'herbicide')], () => null);
    expect(entryRecord(kept)).toEqual({ entered: 'amount', typed: ['amount'] });
    expect(mate.tankEntry).toBeUndefined();
  });

  test('the size an amount came to stays whole when its product comes off, and is not the next one\'s own amount', () => {
    const rates = { A: { per1000: 1 }, B: { per1000: 0.028 } };
    const strength = ({ productId }) => rates[productId];
    const tank = withEntries([row('A', 'herbicide', { ...water, entered: 'amount', enteredSeq: 1, totalAmount: '0.125' }), row('B', 'herbicide', water)], strength);
    const shown = tank.map((item) => ({ ...item, totalAmount: item.totalAmount || 0.004 }));
    const heir = heirOf(shown, shown[0]);
    const [kept] = withEntries([{ ...row('B', 'herbicide', water), entered: 'amount', enteredSeq: 2, ...sizeKept(tank[0]) }], strength);
    expect(heir?.productId).toBe('B');
    // An amount that came to no size (no rate on file) hands nothing on.
    const sizeless = [{ ...shown[0], areaWorked: false, treatedSqft: '' }, shown[1]];
    expect(heirOf(sizeless, sizeless[0])).toBeNull();
    expect(kept.treatedSqft).toBe(125);
    expect(entryRecord(kept)).toEqual({ entered: 'amount', typed: [], gallons: 0.25, estimatedSqft: 125 });
  });

  test('worked-out feet past the lawn are past the rate however little, however many, and by each typed amount\'s own size', () => {
    const over = (extra) => pastLawn({ areaWorked: true, treatedSqft: 5200, tankEntry: 'gallons', ...extra }, { per1000: 1 }, 5000);
    expect([over(), over({ treatedSqft: 600000 }), over({ treatedSqft: 5000.0000001 }), over({ areaWorked: false })]).toEqual([1.04, 120, 0, 0]);
    expect([over({ typedAmount: true, totalAmount: 6 }), over({ typedAmount: true, totalAmount: 6.5 })]).toEqual([1.2, 1.3]);
  });

  test('gallons entered leave an amount typed and fill in the others; with none typed, all of it goes back to the usual', () => {
    const tank = (own) => [row('A', 'herbicide', { ownMix: true, entered: 'amount', enteredSeq: 2, totalAmount: own, amountEntered: !!own }), row('B', 'herbicide', { ownMix: true, totalAmount: '3', amountEntered: true, amountCarried: true })]
      .map((item) => ({ row: { ...item, tankEntry: 'mix', typedAmount: !!item.amountEntered && !item.amountCarried }, strong: true }));
    const after = (own) => {
      const entries = tank(own);
      const next = entries.map((entry) => ({ ...entry.row, ...gallonsEntry(entry, entries, { sprayedGallons: 4, gallonsOther: false }) }));
      return withEntries(next, () => ({ perGallon: 2 }));
    };
    expect(after('1').map((item) => [item.totalAmount, item.ownMix, item.sprayedGallons])).toEqual([['1', true, 4], ['8', true, 4]]);
    expect(after('').map((item) => [item.totalAmount, item.ownMix, item.sprayedGallons])).toEqual([['', false, 4], ['', false, 4]]);
  });

  test('a product that leaves its tank does not take along a number that was replaced', () => {
    const A = row('A', 'herbicide', { entered: 'amount', enteredSeq: 1, totalAmount: '3', amountEntered: true, amountPicked: true });
    const B = row('B', 'herbicide', { entered: 'amount', enteredSeq: 2, totalAmount: '1', amountEntered: true, amountPicked: true });
    const moved = (a, b) => stampEntries([a, b], [{ ...a, method: 'spot_treatment' }, b])[0];
    expect(moved(A, B)).toMatchObject({ totalAmount: '', entered: '' });
    expect(moved({ ...A, enteredSeq: 3 }, B)).toMatchObject({ totalAmount: '3', entered: 'amount' });
  });

  test('gallons picked for a tank go with whichever product leaves it, and a mix of its own keeps them exact', () => {
    const picked = (id, enteredSeq) => row(id, 'herbicide', { ...water, entered: 'gallons', enteredSeq, sprayedGallons: 4 });
    const [A, B] = [picked('A', 1), picked('B', 2)];
    expect(stampEntries([A, B], [{ ...A, method: 'spot_treatment' }, B])[0].sprayedGallons).toBe(4);
    expect(stampEntries([A, B], [A, { ...B, method: 'spot_treatment' }])[1].sprayedGallons).toBe(4);
    // The gallons picked before the square feet are no part of them.
    const [stale, area] = [{ ...A, entered: 'sqft', treatedSqft: '1500' }, { ...B, entered: 'sqft', treatedSqft: '1500', sprayedGallons: '' }];
    expect(stampEntries([stale, area], [{ ...stale, method: 'spot_treatment' }, area])[0].treatedSqft).toBe('1500');
    const typed = { ...A, tankEntry: 'gallons', sprayedGallons: '10.4', gallonsOther: true };
    expect(mixOn({ row: typed, shown: {} })).toMatchObject({ sprayedGallons: '10.4', gallonsOther: true, treatedSqft: '' });
  });

  test('a product added to a different mix stays in it when the first one leaves', () => {
    const A = row('A', 'herbicide', { ownMix: true, entered: 'gallons', enteredSeq: 1, sprayedGallons: 4 });
    const both = stampEntries([A], [A, row('B', 'herbicide')]);
    expect(both[1].ownMix).toBe(true);
    expect(stampEntries(both, [both[1]])[0].ownMix).toBe(true);
  });

  test('a different mix keeps its gallons when the product they were entered on leaves, whatever was entered after them', () => {
    const A = row('A', 'herbicide', { ownMix: true, entered: 'amount', enteredSeq: 2, sprayedGallons: 4, totalAmount: '3', amountEntered: true });
    const B = row('B', 'herbicide', { ownMix: true, entered: 'amount', enteredSeq: 3, totalAmount: '2', amountEntered: true });
    expect(stampEntries([A, B], [B])[0]).toMatchObject({ sprayedGallons: 4, totalAmount: '2' });
  });

  test('an amount typed for a product stands when it is spread instead of sprayed; gallons do not', () => {
    const spread = (extra) => { const was = row('A', 'fertilizer', { enteredSeq: 1, ...extra }); return stampEntries([was], [{ ...was, method: 'granular_broadcast' }])[0]; };
    expect(spread({ entered: 'amount', totalAmount: '12', amountEntered: true })).toMatchObject({ entered: 'amount', totalAmount: '12' });
    expect(spread({ entered: 'gallons', sprayedGallons: 4 })).toMatchObject({ entered: '', sprayedGallons: '' });
  });

  test('an older draft with an amount and a size entered apart keeps both', () => {
    const old = row('A', 'herbicide', { ...water, totalAmount: '8', amountEntered: true, treatedSqft: '1500' });
    expect(one(fromDraft(old))).toMatchObject({ totalAmount: '8', treatedSqft: '1500', tankEntry: 'mix' });
    for (const plain of [{ ...old, entered: 'amount' }, { ...old, treatedSqft: '' }, { ...old, treatedSqft: '', sprayedGallons: 4 }, { ...old, amountEntered: false }]) expect(fromDraft(plain)).toBe(plain);
  });

  test('two amounts said for one tank that disagree on its size are a mix of their own, with no square feet', () => {
    const said = (id, totalAmount) => row(id, 'herbicide', { ...water, entered: 'amount', enteredSeq: 1, totalAmount });
    const size = (a, b) => withEntries([said('A', a), said('B', b)], () => ({ per1000: 1 })).map(({ tankEntry, treatedSqft }) => [tankEntry, treatedSqft]);
    expect(size('2', '2.1')).toEqual([['amount', 2000], ['amount', 2000]]);
    expect(size('2', '4')).toEqual([['mix', ''], ['mix', '']]);
  });

  test('worked-out feet are shown rounded and "about", and recorded as they are, never past the lawn', () => {
    const area = (sqft) => ({ treatedSqft: sqft, areaWorked: true, tankEntry: 'amount' });
    expect([37, 512, 1512.5].map((sqft) => sqftBox(area(sqft), null, 5000).about)).toEqual(['about 35', 'about 510', 'about 1,500']);
    expect([recordedSqft(area(1512.5), 1512.5, 5000), recordedSqft(area(8000), 8000, 5000)]).toEqual([1513, 5000]);
    expect([sqftBox(area(5200), null, 5000).over, sqftBox(area(5300), null, 5000).over]).toEqual([false, true]);
  });
});
