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
    for (const m of again) expect(plan([m], { settled })).toEqual({ duplicates: 1, top: [], rest: [], retire: false });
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
    expect(plan([match('Tiny', 90, { spend: 490 })])).toEqual({ duplicates: 0, top: [], rest: [], retire: false });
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

  test('an open ask that is no longer true changes the list, also with nothing new', () => {
    const open = [{ id: 1, matches: [match('Gone', 80), match('Still', 80)] }];
    const answered = new Set([answerKey('Gone', 'DoMyOwn'), answerKey('Still', 'DoMyOwn')]);
    expect(plan([match('Still', 80)], { open }, answered)).toMatchObject({ top: [{ product: 'Still' }], retire: false });
    expect(plan([], { open }, answered)).toMatchObject({ top: [], retire: true });
    expect(plan([], { open })).toMatchObject({ top: [], retire: false }); // nobody answered: it stays
    // A seller that went from 20% to 12% cheaper: the list must say 12%.
    const dearer = plan([match('Still', 88), match('Gone', 80)], { open }, answered);
    expect(dearer.top.find((m) => m.product === 'Still').competitor.price).toBe(88);
  });

  test('a better quote waits for its own seller; a weaker one from another seller does not replace it', () => {
    const open = [{ id: 1, matches: [match('A', 80)] }];
    const found = [match('A', 90, { vendor: 'Solutions' }), match('New', 70)];
    const result = plan(found, { open }, new Set([answerKey('A', 'Solutions')]));
    expect(result.top.map((m) => [m.product, m.competitor.vendor])).toEqual([['New', 'DoMyOwn'], ['A', 'DoMyOwn']]);
  });

  test('exactly 3 cents more off each dollar is enough to ask again', () => {
    expect(names(plan([match('A', 71)], { settled: [match('A', 74)] }).top)).toEqual(['A']);
  });

  test('an open ask from before yearly sums keeps its place', () => {
    const { yearlySaving, ...old } = match('Old', 80);
    expect(yearlySaving).toBe(200);
    expect(names(plan([match('New', 70)], { open: [{ id: 1, matches: [old] }] }).top)).toEqual(['New', 'Old']);
  });

  test('an open ask is refreshed when its own seller is no longer cheaper, or its yearly worth crosses $50 or $100', () => {
    const open = [{ id: 1, matches: [match('A', 90)] }]; // $100 a year
    const answered = new Set([answerKey('A', 'DoMyOwn'), answerKey('A', 'Solutions')]);
    expect(plan([match('A', 90, { vendor: 'Solutions' })], { open }, answered).top[0].competitor.vendor).toBe('Solutions');
    expect(plan([match('A', 90, { spend: 900 })], { open }, answered).top[0].yearlySaving).toBe(90);
    expect(plan([match('A', 90, { spend: 400 })], { open }, answered)).toMatchObject({ top: [], retire: true });
    expect(plan([match('A', 90, { spend: 1100 })], { open }, answered)).toMatchObject({ top: [], retire: false });
  });

  test('an open ask that was sent or turned down on another list comes off', () => {
    const settled = [match('Sent', 80)];
    expect(plan([], { open: [{ id: 1, matches: [match('Sent', 80)] }], settled })).toMatchObject({ top: [], retire: true });
    expect(names(plan([], { open: [{ id: 1, matches: [match('Sent', 80), match('Other', 80)] }], settled }).top)).toEqual(['Other']);
  });

  test('an open ask from before yearly sums takes this run\'s worth', () => {
    const { yearlySaving, ...old } = match('Old', 65);
    expect(yearlySaving).toBe(350);
    const past = { open: [{ id: 1, matches: [old] }] };
    const answered = new Set([answerKey('Old', 'DoMyOwn')]);
    expect(plan([match('Old', 65)], past, answered).top[0].yearlySaving).toBe(350);
    expect(plan([match('Old', 65, { spend: 100 })], past, answered)).toMatchObject({ top: [], retire: true });
  });

  test('the same saving at other prices is not the same ask: Mark must read the prices of today', () => {
    const past = { open: [{ id: 1, matches: [match('A', 80)] }] };
    const dearer = match('A', 120, { base: 150 });
    expect(plan([dearer], past, new Set([answerKey('A', 'DoMyOwn')])).top).toEqual([dearer]);
  });
});
