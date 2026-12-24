const { planAsks, withYearlySaving, answerKey } = require('../services/price-scan/asks');

const match = (product, price, { spend = 1000, vendor = 'DoMyOwn', base = 100, shipping } = {}) => withYearlySaving({
  product,
  baseline: { vendor: 'SiteOne', price: base, quantity: '1 gal' },
  competitor: { vendor, price, quantity: '1 gal', source_url: `https://x/${product}`, shipping: shipping || { amount: 0, basis: 'free' } },
}, spend);
const names = (list) => list.map((m) => m.product);
const plan = (matches, past = {}, answered = new Set()) => planAsks(matches, { open: [], settled: [], ...past }, answered);

describe('planAsks', () => {
  test('a sent ask is not asked again for a corrected shipping note or a small price move', () => {
    const settled = [match('Cyper TC', 80)];
    const again = [match(' cyper tc ', 79), match('Cyper TC', 70, { shipping: { amount: 9, basis: 'estimated' } })];
    for (const m of again) expect(plan([m], { settled })).toEqual({ duplicates: 1, top: [], rest: [] });
  });

  test('it is asked again when the saving grows by 3 cents on the dollar', () => {
    const settled = [match('Cyper TC', 80)];
    expect(names(plan([match('Cyper TC', 76)], { settled }).top)).toEqual(['Cyper TC']);
  });

  test('at most five, each worth $50 a year or more, biggest first; the others go to the second list', () => {
    const list = [1, 2, 3, 4, 5, 6].map((n) => match(`P${n}`, 90, { spend: n * 1000 }));
    const result = plan([...list, match('Tiny', 90, { spend: 490 })]);
    expect(names(result.top)).toEqual(['P6', 'P5', 'P4', 'P3', 'P2']);
    expect(names(result.rest)).toEqual(['P1', 'Tiny']);
  });

  test('a small item alone does not make a new list', () => {
    expect(plan([match('Tiny', 90, { spend: 490 })])).toEqual({ duplicates: 0, top: [], rest: [] });
  });

  test('nothing new: the waiting list stays as it is', () => {
    expect(plan([match('A', 80)], { open: [{ id: 1, matches: [match('A', 80)] }] }).top).toEqual([]);
  });

  test('several open lists become one, even with nothing new', () => {
    const open = [{ id: 1, matches: [match('A', 80)] }, { id: 2, matches: [match('A', 80), match('B', 80)] }];
    expect(names(plan([match('A', 80)], { open }).top)).toEqual(['A', 'B']);
  });

  test('a new item joins what is still waiting; an item its seller no longer sells for less drops off', () => {
    const open = [{ id: 1, matches: [match('Unread', 80), match('Gone', 80), match('Again', 80)] }];
    const answered = new Set([answerKey('Gone', 'DoMyOwn'), answerKey('Unread', 'Solutions')]);
    const result = plan([match('New', 70), match('Again', 79)], { open }, answered);
    expect(names(result.top)).toEqual(['New', 'Again', 'Unread']);
    expect(result.duplicates).toBe(1);
  });
});
