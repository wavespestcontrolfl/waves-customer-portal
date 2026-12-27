/**
 * Weekly buy list alert (procurement/weekly-buy-alert.js): the alert text, one
 * alert for everyone's list and what else is low, the Monday-to-Saturday life of each
 * alert (raise, ring again only on growth, refresh quietly, close, end of week),
 * and a failure that surfaces. A fake notifier and a fake alert store stand in
 * for the notification service; the SQL of the real store is in
 * weekly-buy-alert-postgres.test.js.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/admin-alert-episodes', () => ({ raiseAdminAlertWithReopen: jest.fn(async () => ({ id: 'n1' })), openAdminAlertKeys: jest.fn(), closeAdminAlertKeys: jest.fn() }));

const { runWeeklyBuyList, wholeOf, specFor, detailFor, whyFor, growth } = require('../services/procurement/weekly-buy-alert');
const { composeAdminAlert } = require('../services/admin-alert-compose');

const item = (over = {}) => ({
  productId: 'p1', name: 'Synthetic Liquid', needQty: 3.1, unit: 'gal', onHand: 1.2, shortQty: 1.9,
  packs: 1, packLabel: '2.5 gal', estCostCents: 10700, vendorName: 'Synthetic Supply', reasons: ['lawn_plan'], ...over,
});
const entry = (over = {}) => ({
  technicianId: 'tech-a', technicianName: 'Alex Sample', supplyStore: 'Synthetic Supply North',
  items: [item()], estTotalCents: 10700, notes: [], warnings: [], ...over,
});
const empty = { technicianId: null, technicianName: null, supplyStore: null, items: [], estTotalCents: null, notes: [], warnings: [] };
const listOf = (technicians, over = {}) => ({ weekStart: '2026-12-07', weekEnd: '2026-12-12', fromDate: '2026-12-07', technicians, unassigned: empty, warnings: [], ...over });

// A fake alert store: rows by key, plus the open keys the sync closes.
function fakeIo({ standing = {}, open = [] } = {}) {
  const closed = [];
  return {
    closed,
    standing: jest.fn(async (key) => standing[key] || null),
    openKeys: jest.fn(async () => open),
    close: jest.fn(async (keys, reason) => { closed.push([keys, reason]); return keys.length; }),
  };
}
const detail = (group, over) => { const list = listOf([group], over); return detailFor(wholeOf(list), list); };
const notifier = () => jest.fn(async () => ({ id: 'n1' }));
const stated = (items, extra = {}) => ({ open: true, cleared: false, weeklyBuy: { signature: 'old', items, ...extra } });

describe('alert text', () => {
  test('a synthetic week reads as one headline, one sentence and a full body', () => {
    const list = listOf([entry({ notes: ['Synthetic Liquid: stock not counted, treated as none on hand.'], warnings: ['1 lawn visit has no lawn plan'] })]);
    const { spec, key } = specFor(list.technicians[0], list);
    const composed = composeAdminAlert(spec); // throws when the headline or why break the alert rules
    expect(key).toBe('weekly-buy:all:2026-12-07');
    expect(composed.headline).toBe("Inventory — buy supplies, week of Dec 7");
    expect(composed.why).toBe('1 product to buy, preferred store Synthetic Supply North, about $107.00; 1 warning to check.');
    expect(detail(list.technicians[0])).toBe([
      'Week: Dec 7 to Dec 12',
      '',
      'For Alex Sample',
      'Preferred store: Synthetic Supply North (each line names the vendor its pack and price come from)',
      '1 x 2.5 gal Synthetic Liquid from Synthetic Supply (need 3.1 gal, on hand 1.2 gal)',
      'Estimated total: $107.00',
      'Notes:',
      '- Synthetic Liquid: stock not counted, treated as none on hand.',
      'Check:',
      '- 1 lawn visit has no lawn plan',
    ].join('\n'));
  });

  test('a recheck says where its count starts; a held, unpriced, shipped and spare-floor line each read plainly', () => {
    const group = entry({ items: [
      item({ name: 'Held Fert', packs: 0, packLabel: null, estCostCents: null, unit: 'lb', needQty: 60, onHand: 0, shortQty: 60 }),
      item({ productId: 'p2', name: 'No Price', packs: null, packLabel: null, estCostCents: null, shortQty: 4, needQty: 4, onHand: 0 }),
      item({ productId: 'p3', name: 'House Liquid', packs: 2, packLabel: '1 gal', reasons: ['pest_mix', 'spare_floor'] }),
    ] });
    const text = detail(group, { fromDate: '2026-12-09' });
    expect(text).toContain('Week: Dec 7 to Dec 12, counted from Dec 9');
    expect(text).toContain('HOLD Held Fert: short 60 lb (need 60 lb, on hand 0 lb); N/P fertilizer blackout, not bought');
    expect(text).toContain('No Price: buy about 4 gal, no pack or price on file from Synthetic Supply (need 4 gal, on hand 0 gal)');
    expect(text).toContain('2 x 1 gal House Liquid from Synthetic Supply (need 3.1 gal, on hand 1.2 gal, includes one extra pack so one pack of it is left after the week)');
  });

  test('deal callout distinguishes clean delivered prices from + shipping/hazmat promos', () => {
    const cleanDeal = item({ activeDeal: { kind: 'promo_price', vendorName: 'SiteOne', deliveredPerUnit: 0.75, plusShipping: false, unit: 'fl_oz', endsAt: '2026-12-15' } });
    const plusShipDeal = item({ productId: 'p2', activeDeal: { kind: 'promo_price', vendorName: 'Veseris', deliveredPerUnit: 1, plusShipping: true, unit: 'fl_oz', endsAt: '2026-12-20' } });
    const text = detail(entry({ items: [cleanDeal, plusShipDeal] }));
    expect(text).toContain('Deal: SiteOne $0.75/fl_oz delivered, ends 2026-12-15');
    expect(text).toContain('Deal: Veseris $1/fl_oz + shipping/hazmat, ends 2026-12-20');
  });

  test('the headline fits 60 characters for a long first name and for unassigned visits; the sentence fits 110', () => {
    const long = entry({ technicianName: 'Maximilianoalexandrovich Sample', supplyStore: 'A Synthetic Supply Store With A Very Long Branch Name Nobody Would Type' });
    for (const group of [long, { ...empty, items: [item()], estTotalCents: 5 }]) {
      const list = listOf([group]);
      const composed = composeAdminAlert(specFor(group, list).spec);
      expect(composed.headline.length).toBeLessThanOrEqual(60);
      expect(whyFor(group).length).toBeLessThanOrEqual(110);
    }
    expect(specFor({ ...empty, items: [item()] }, listOf([])).key).toBe('weekly-buy:all:2026-12-07');
  });

  test('a store name that would break the alert rules is left out of the sentence, not the body', () => {
    const group = entry({ supplyStore: 'Synthetic Supply Inc. North Branch' });
    expect(whyFor(group)).not.toMatch(/Inc\./);
    expect(detail(group)).toContain('Preferred store: Synthetic Supply Inc. North Branch');
  });

  test('activeDeal appends a live deal callout to the body line and leaves non-deal items untouched', () => {
    const withPromo = entry({
      items: [item({ activeDeal: { kind: 'promo_price', vendorName: 'SiteOne', deliveredPerUnit: 0.62, unit: 'fl_oz', endsAt: '2026-12-15' } })],
    });
    const text = detail(withPromo);
    expect(text).toContain('— Deal: SiteOne $0.62/fl_oz delivered, ends 2026-12-15');
  });
});

describe('Monday run', () => {
  test('raises ONE alert with a part for each technician who has something to buy or a warning, none for an empty one', async () => {
    const notify = notifier();
    const io = fakeIo();
    const list = listOf([
      entry(), entry({ technicianId: 'tech-b', technicianName: 'Blake Sample', items: [], estTotalCents: null, warnings: ['2 visits need products with no set amount, so check those by hand'] }),
      entry({ technicianId: 'tech-c', technicianName: 'Casey Sample', items: [], estTotalCents: null }),
    ]);
    const result = await runWeeklyBuyList({ list, io, notify });
    expect(result).toMatchObject({ weekStart: '2026-12-07', raised: 1, unchanged: 0, closed: 0 });
    expect(notify).toHaveBeenCalledTimes(1);
    const [category, title, why, opts] = notify.mock.calls[0];
    expect(category).toBe('system');
    expect(title).toBe("Inventory — buy supplies, week of Dec 7");
    expect(why).toMatch(/1 product to buy/);
    expect(opts).toMatchObject({
      bell: true, dedupeKey: 'weekly-buy:all:2026-12-07', refreshOnDedupe: true, link: '/admin/schedule?cart=1',
      metadata: { subject: { type: 'check', id: 'weekly-buy:all:2026-12-07' }, doneWhen: 'supplies_bought', who: 'person', weeklyBuy: { weekStart: '2026-12-07', items: [{ productId: 'p1', packs: 1, shortQty: 1.9 }] } },
    });
    expect(opts.ringOnRefresh()).toBe(true);
    expect(opts.detail).toContain('For Alex Sample\nPreferred store');
    expect(opts.detail).toContain('For Blake Sample\n');
    expect(opts.detail).not.toContain('Casey');
  });

  test('nothing to buy and no warning: no alert at all', async () => {
    const notify = notifier();
    const result = await runWeeklyBuyList({ list: listOf([entry({ items: [], estTotalCents: null })]), io: fakeIo(), notify });
    expect(notify).not.toHaveBeenCalled();
    expect(result).toMatchObject({ raised: 0, closed: 0 });
  });

  test('closes the alerts of earlier weeks', async () => {
    const io = fakeIo({ open: ['weekly-buy:tech-a:2026-11-30', 'weekly-buy:unassigned:2026-11-30', 'weekly-buy:all:2026-12-07'] });
    const result = await runWeeklyBuyList({ list: listOf([entry()]), io, notify: notifier() });
    expect(io.closed).toEqual([[['weekly-buy:tech-a:2026-11-30', 'weekly-buy:unassigned:2026-11-30'], 'week_over']]); // this week's stays
    expect(result.closed).toBe(2);
  });

  test('a rerun with the same list does nothing', async () => {
    const group = entry();
    const first = notifier();
    await runWeeklyBuyList({ list: listOf([group]), io: fakeIo(), notify: first });
    const sent = first.mock.calls[0][3].metadata.weeklyBuy;
    const second = notifier();
    const result = await runWeeklyBuyList({ list: listOf([group]), io: fakeIo({ standing: { 'weekly-buy:all:2026-12-07': { open: true, cleared: false, weeklyBuy: sent } } }), notify: second });
    expect(second).not.toHaveBeenCalled();
    expect(result.unchanged).toBe(1);
  });
});

describe('held lines, partial totals and a check-only list', () => {
  const held = (over = {}) => item({ productId: 'f1', name: 'Held Fert', packs: 0, packLabel: null, estCostCents: null, unit: 'lb', needQty: 60, onHand: 0, shortQty: 60, ...over });

  test('a fertilizer-blackout hold is not a product to buy: the sentence counts it apart and the headline says check', () => {
    const group = entry({ items: [held()], estTotalCents: null });
    const list = listOf([group]);
    expect(whyFor(group)).toBe('1 held for the fertilizer blackout.');
    expect(composeAdminAlert(specFor(group, list).spec).headline).toBe("Inventory — check supplies, week of Dec 7");
    // beside a real purchase it stays a purchase list, and the count of products to buy leaves the hold out
    const mixed = entry({ items: [item(), held()] });
    expect(whyFor(mixed)).toBe('1 product to buy, preferred store Synthetic Supply North, about $107.00; 1 held for the fertilizer blackout.');
    expect(composeAdminAlert(specFor(mixed, list).spec).headline).toMatch(/buy supplies/);
  });

  test('a line with no price makes the total partial, in the sentence and the body', () => {
    const group = entry({ items: [item(), item({ productId: 'p2', name: 'No Price', packs: null, packLabel: null, estCostCents: null })], unpricedLines: 1 });
    expect(whyFor(group)).toBe('2 products to buy, preferred store Synthetic Supply North, about $107.00, 1 unpriced.');
    expect(detail(group)).toContain('Estimated total: $107.00; 1 line has no price, so the total leaves it out');
    const none = entry({ items: [item({ packs: null, packLabel: null, estCostCents: null })], estTotalCents: null, unpricedLines: 1 });
    expect(detail(none)).toContain('Estimated total: 1 line has no price, so the total leaves it out');
  });

  test('a priced line whose price row carries a shipping charge says "plus shipping", on the line and in the total', () => {
    const group = entry({ items: [item({ plusShipping: true })], estTotalCents: 10700, shippingLines: 1 });
    expect(detail(group)).toContain('Estimated total: $107.00 plus shipping');
    expect(detail(group)).toMatch(/Synthetic Supply, plus shipping \(/);
    expect(whyFor(group)).toBe('1 product to buy, preferred store Synthetic Supply North, about $107.00 plus shipping.');
  });

  test('a line priced from another branch says so', () => {
    const group = entry({ items: [item({ otherBranch: true })] });
    expect(detail(group)).toMatch(/Synthetic Supply, price not from the store's branch \(/);
  });

  test('a line with no pack or price still says its price is not from the store\'s branch', () => {
    const group = entry({ items: [item({ packs: null, packLabel: null, estCostCents: null, otherBranch: true })], estTotalCents: null, unpricedLines: 1 });
    expect(detail(group)).toContain("no pack or price on file from Synthetic Supply, price not from the store's branch (");
  });

  test('a held line that is new does not ring a recheck; a held-only list still raises its check alert once', async () => {
    const group = entry({ items: [item(), held()] });
    expect(growth(group, [{ productId: 'p1', packs: 1, shortQty: 1.9 }])).toBe(false);
    const notify = notifier();
    const result = await runWeeklyBuyList({ list: listOf([entry({ items: [held()], estTotalCents: null })]), io: fakeIo(), notify });
    expect(result.raised).toBe(1);
    expect(notify.mock.calls[0][1]).toBe("Inventory — check supplies, week of Dec 7");
  });
});

describe('numbers say their unit and source', () => {
  test('already ordered is shown in the stock unit, and a line from another vendor than the store names it', () => {
    const group = entry({ items: [item({ onOrder: 2, vendorName: 'Other Supply' })] });
    expect(detail(group)).toContain('1 x 2.5 gal Synthetic Liquid from Other Supply (need 3.1 gal, on hand 1.2 gal, already ordered 2 gal)');
  });
});

describe('a list-wide warning is never dropped', () => {
  const KEY = 'weekly-buy:all:2026-12-07';
  const taurusWarning = 'Taurus SC yearly counts could not be read, so Taurus is left out of every pest visit this week.';

  test('a list with nothing short but a warning keeps its alert: it is raised, and a standing alert is not closed as "nothing is short"', async () => {
    const group = entry({ items: [], estTotalCents: null, warnings: [taurusWarning] });
    const raised = notifier();
    expect((await runWeeklyBuyList({ list: listOf([group]), io: fakeIo(), notify: raised })).raised).toBe(1);
    expect(raised.mock.calls[0][1]).toBe("Inventory — check supplies, week of Dec 7");
    expect(raised.mock.calls[0][3].detail).toContain(`Check:\n- ${taurusWarning}`);
    const io = fakeIo({ standing: { [KEY]: { open: true, cleared: false, weeklyBuy: { signature: 'old', items: [{ productId: 'p1', packs: 1, packLabel: '2.5 gal', shortQty: 1.9 }] } } }, open: [KEY] });
    const result = await runWeeklyBuyList({ list: listOf([group]), io, notify: notifier() });
    expect(io.closed).toEqual([]);
    expect(result.closed).toBe(0);
  });

  test('the warning shows once in the body (it is on the group, not appended again from the list)', () => {
    const group = entry({ warnings: [taurusWarning] });
    const text = detail(group, { warnings: [taurusWarning] });
    expect(text.split(taurusWarning)).toHaveLength(2);
  });
});

describe('the writer is given a version of what the alert states, so a change the text does not show still refreshes', () => {
  const versionOf = async (group) => {
    const notify = notifier();
    await runWeeklyBuyList({ list: listOf([group]), io: fakeIo(), notify });
    return notify.mock.calls[0][3].dedupeVersion;
  };

  test('the same list has the same version; a shortage growing inside the rounding, or a product swapped for another with the same name, has another', async () => {
    const base = await versionOf(entry());
    expect(await versionOf(entry())).toBe(base);
    expect(await versionOf(entry({ items: [item({ shortQty: 1.900004 })] }))).not.toBe(base);
    expect(await versionOf(entry({ items: [item({ productId: 'p9' })] }))).not.toBe(base);
  });
});

describe('a warning with nothing to buy is content on its own, and rings once', () => {
  const KEY = 'weekly-buy:all:2026-12-07';
  const shelf = 'No pack size on file for Synthetic Liquid, so the spare cannot be worked out.';
  const group = () => entry({ items: [], estTotalCents: null, warnings: [shelf] });

  test('with nothing to buy and nothing else to say, the list still raises a check alert', async () => {
    const notify = notifier();
    expect((await runWeeklyBuyList({ list: listOf([group()]), io: fakeIo(), notify })).raised).toBe(1);
    expect(notify.mock.calls[0][1]).toBe("Inventory — check supplies, week of Dec 7");
    expect(notify.mock.calls[0][3].detail).toContain(`Check:\n- ${shelf}`);
  });

  test('the next day it writes nothing (no daily ring); appearing on a standing alert refreshes quietly', async () => {
    const first = notifier();
    await runWeeklyBuyList({ list: listOf([group()]), io: fakeIo(), notify: first });
    const stored = first.mock.calls[0][3].metadata.weeklyBuy;
    const again = notifier();
    const result = await runWeeklyBuyList({ list: listOf([group()], { fromDate: '2026-12-09' }), io: fakeIo({ standing: { [KEY]: { open: true, cleared: false, weeklyBuy: stored } }, open: [KEY] }), notify: again });
    expect(again).not.toHaveBeenCalled();
    expect(result.unchanged).toBe(1);
    // a buy alert already standing: the warning joins its text without a ring
    const buying = entry();
    const bought = notifier();
    await runWeeklyBuyList({ list: listOf([buying]), io: fakeIo(), notify: bought });
    const standing = { open: true, cleared: false, weeklyBuy: bought.mock.calls[0][3].metadata.weeklyBuy };
    const joined = notifier();
    await runWeeklyBuyList({ list: listOf([{ ...buying, warnings: [shelf] }]), io: fakeIo({ standing: { [KEY]: standing }, open: [KEY] }), notify: joined });
    expect(joined.mock.calls[0][3].ringOnRefresh()).toBe(false);
  });
});

describe('alerts are written on the connection the run reads and closes through', () => {
  const episodes = require('../services/admin-alert-episodes');
  beforeEach(() => episodes.raiseAdminAlertWithReopen.mockClear());

  test('a plain knex: one transaction on it for the alert, the writer gets that transaction', async () => {
    const trx = { id: 'trx-1' };
    const knex = Object.assign(jest.fn(), { transaction: jest.fn(async (fn) => fn(trx)) });
    await runWeeklyBuyList({ knex, list: listOf([entry(), entry({ technicianId: 'tech-b', technicianName: 'Blake Sample' })]), io: fakeIo() });
    expect(knex.transaction).toHaveBeenCalledTimes(1);
    expect(episodes.raiseAdminAlertWithReopen).toHaveBeenCalledTimes(1);
    expect(episodes.raiseAdminAlertWithReopen.mock.calls.every((call) => call[3].trx === trx)).toBe(true);
  });

  test('a transaction the caller already holds is the one written on, with no new transaction', async () => {
    const held = Object.assign(jest.fn(), { isTransaction: true, transaction: jest.fn() });
    await runWeeklyBuyList({ knex: held, list: listOf([entry()]), io: fakeIo() });
    expect(held.transaction).not.toHaveBeenCalled();
    expect(episodes.raiseAdminAlertWithReopen.mock.calls[0][3].trx).toBe(held);
  });

  test('an injected notifier is used as given', async () => {
    const notify = notifier();
    await runWeeklyBuyList({ knex: Object.assign(jest.fn(), { transaction: jest.fn() }), list: listOf([entry()]), io: fakeIo(), notify });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(episodes.raiseAdminAlertWithReopen).not.toHaveBeenCalled();
  });
});

describe('amounts are rounded for display only', () => {
  test('a small pest-mix amount in gallons shows four places, a larger one two', () => {
    const group = entry({ items: [item({ needQty: 0.0586, shortQty: 0.0586, onHand: 0.01, unit: 'gal' })] });
    expect(detail(group)).toContain('(need 0.0586 gal, on hand 0.01 gal)');
    const big = entry({ items: [item({ needQty: 1234.5678, onHand: 0 })] });
    expect(detail(big)).toContain('need 1234.57 gal');
  });
});

describe('growth compares like with like', () => {
  const prior = (over) => [{ productId: 'p1', packs: 2, packLabel: '2.5 gal', shortQty: 4, ...over }];
  const now = (over) => entry({ items: [item({ packs: 2, packLabel: '2.5 gal', shortQty: 4, ...over })] });

  test('same pack size: packs decide', () => {
    expect(growth(now({ packs: 3 }), prior())).toBe(true);
    expect(growth(now({ packs: 2 }), prior())).toBe(false);
    expect(growth(now({ packs: 1 }), prior())).toBe(false);
  });

  test('a pack that became unknown with the same demand does not ring; with more demand it does', () => {
    expect(growth(now({ packs: null, packLabel: null, estCostCents: null, shortQty: 4 }), prior())).toBe(false);
    expect(growth(now({ packs: null, packLabel: null, estCostCents: null, shortQty: 4.5 }), prior())).toBe(true);
  });

  test('a pack that became known with the same demand does not ring, and does not hide growth', () => {
    const unknown = prior({ packs: null, packLabel: null });
    expect(growth(now({ packs: 1, packLabel: '1 gal', shortQty: 4 }), unknown)).toBe(false); // one big pack count is not "more"
    expect(growth(now({ packs: 9, packLabel: '1 gal', shortQty: 4 }), unknown)).toBe(false); // packs of a new size are not compared with nothing
    expect(growth(now({ packs: 1, packLabel: '1 gal', shortQty: 5 }), unknown)).toBe(true);
  });

  test('a different pack size compares the short amount, not the pack count', () => {
    expect(growth(now({ packs: 4, packLabel: '1 gal', shortQty: 4 }), prior())).toBe(false);
    expect(growth(now({ packs: 1, packLabel: '5 gal', shortQty: 6 }), prior())).toBe(true);
  });

  test('a product that was held and is now to buy is a new product', () => {
    expect(growth(now({ packs: 1 }), prior({ packs: 0, packLabel: null }))).toBe(true);
  });

  test('a ring is never suppressed when a new product becomes short, and a quiet refresh never rings', async () => {
    const KEY = 'weekly-buy:all:2026-12-07';
    const standing = { open: true, cleared: false, weeklyBuy: { signature: 'old', items: prior() } };
    const grown = notifier();
    await runWeeklyBuyList({ list: listOf([entry({ items: [item({ packs: 2, packLabel: '2.5 gal', shortQty: 4 }), item({ productId: 'p9', name: 'Newly Short' })] })]), io: fakeIo({ standing: { [KEY]: standing }, open: [KEY] }), notify: grown });
    expect(grown.mock.calls[0][3].ringOnRefresh()).toBe(true);
    const quiet = notifier();
    await runWeeklyBuyList({ list: listOf([entry({ items: [item({ packs: null, packLabel: null, estCostCents: null, shortQty: 4 })], estTotalCents: null })]), io: fakeIo({ standing: { [KEY]: standing }, open: [KEY] }), notify: quiet });
    expect(quiet.mock.calls[0][3].ringOnRefresh()).toBe(false);
  });
});

describe('a corrected store, label or price refreshes the text without a ring', () => {
  const KEY = 'weekly-buy:all:2026-12-07';
  // What the first run stored, then the same list after one text-only correction.
  async function recheckAfter(change) {
    const first = notifier();
    await runWeeklyBuyList({ list: listOf([entry()]), io: fakeIo(), notify: first });
    const stored = first.mock.calls[0][3].metadata.weeklyBuy;
    const notify = notifier();
    const group = change(entry());
    const result = await runWeeklyBuyList({
      list: listOf([group], { fromDate: '2026-12-09' }), notify,
      io: fakeIo({ standing: { [KEY]: { open: true, cleared: false, weeklyBuy: stored } }, open: [KEY] }),
    });
    return { result, notify };
  }

  test.each([
    ['the supply store', (g) => ({ ...g, supplyStore: 'Synthetic Supply South' })],
    ['the pack label', (g) => ({ ...g, items: [item({ packLabel: '1 gal' })] })],
    ['the price', (g) => ({ ...g, items: [item({ estCostCents: 9900 })], estTotalCents: 9900 })],
    ['a note', (g) => ({ ...g, notes: ['A new note.'] })],
    ['a warning', (g) => ({ ...g, warnings: ['1 lawn visit has no lawn plan'] })],
  ])('%s: the open alert is rewritten and does not ring', async (_label, change) => {
    const { result, notify } = await recheckAfter(change);
    expect(result.refreshed).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][3].ringOnRefresh()).toBe(false);
  });

  test('the moving "counted from" day alone changes nothing', async () => {
    const { result, notify } = await recheckAfter((g) => g);
    expect(notify).not.toHaveBeenCalled();
    expect(result.unchanged).toBe(1);
  });
});

describe('daily recheck', () => {
  const KEY = 'weekly-buy:all:2026-12-07';
  const priorItems = [{ productId: 'p1', packs: 1, shortQty: 1.9 }];
  const recheck = (group, standing) => {
    const notify = notifier();
    const io = fakeIo({ standing: { [KEY]: standing }, open: [KEY] });
    return runWeeklyBuyList({ list: listOf([group], { fromDate: '2026-12-09' }), io, notify }).then((result) => ({ result, notify, io }));
  };

  test('more packs than last stated: the alert updates and rings again', async () => {
    const { result, notify } = await recheck(entry({ items: [item({ packs: 2, shortQty: 3.5 })] }), stated(priorItems));
    expect(result.rang_again).toBe(1);
    expect(notify.mock.calls[0][3].ringOnRefresh()).toBe(true);
  });

  test('a new short product: rings again', async () => {
    const { result, notify } = await recheck(entry({ items: [item(), item({ productId: 'p2', name: 'Second Liquid' })] }), stated(priorItems));
    expect(result.rang_again).toBe(1);
    expect(notify.mock.calls[0][3].ringOnRefresh()).toBe(true);
  });

  test('the same list: nothing is written and nothing rings', async () => {
    const group = entry();
    const raised = notifier();
    await runWeeklyBuyList({ list: listOf([group]), io: fakeIo(), notify: raised });
    const { result, notify } = await recheck(group, { open: true, cleared: false, weeklyBuy: raised.mock.calls[0][3].metadata.weeklyBuy });
    expect(notify).not.toHaveBeenCalled();
    expect(result.unchanged).toBe(1);
  });

  test('fewer packs than last stated: the text updates quietly, no ring', async () => {
    const { result, notify } = await recheck(entry({ items: [item({ packs: 1, shortQty: 0.4 })] }), stated([{ productId: 'p1', packs: 2, shortQty: 3.5 }]));
    expect(result.refreshed).toBe(1);
    expect(notify.mock.calls[0][3].ringOnRefresh()).toBe(false);
  });

  test('nothing short any more: the alert closes', async () => {
    const { result, io, notify } = await recheck(entry({ items: [], estTotalCents: null }), stated(priorItems));
    expect(notify).not.toHaveBeenCalled();
    expect(io.closed).toEqual([[[KEY], 'count_zero']]);
    expect(result.closed).toBe(1);
  });

  test('a person\'s Done on a standing list stays done; growth brings it back', async () => {
    const done = { open: false, cleared: false, weeklyBuy: { signature: 'old', items: priorItems } };
    expect((await recheck(entry(), done)).notify).not.toHaveBeenCalled();
    const grown = await recheck(entry({ items: [item({ packs: 3, shortQty: 6 })] }), done);
    expect(grown.notify).toHaveBeenCalledTimes(1);
    expect(grown.notify.mock.calls[0][3].ringOnRefresh()).toBe(true);
  });

  test('an alert this module closed (nothing was short) rings as a comeback when something is short again', async () => {
    const { result, notify } = await recheck(entry(), { open: false, cleared: true, weeklyBuy: { signature: 'old', items: [] } });
    expect(result.raised).toBe(1);
    expect(notify.mock.calls[0][3].ringOnRefresh()).toBe(true);
  });

  test('growth compares what was stated: packs, or the short amount when no pack could be read', () => {
    expect(growth(entry(), priorItems)).toBe(false);
    expect(growth(entry(), [])).toBe(true);
    expect(growth(entry({ items: [item({ packs: null, shortQty: 5 })] }), [{ productId: 'p1', packs: null, shortQty: 4 }])).toBe(true);
    expect(growth(entry({ items: [item({ packs: null, shortQty: 4 })] }), [{ productId: 'p1', packs: null, shortQty: 4 }])).toBe(false);
  });
});

describe('failures surface', () => {
  test('an alert that did not persist fails the run, after earlier weeks are closed', async () => {
    const io = fakeIo({ open: ['weekly-buy:all:2026-11-30'] });
    await expect(runWeeklyBuyList({ list: listOf([entry()]), io, notify: jest.fn(async () => null) })).rejects.toThrow(/weekly-buy:all:2026-12-07: weekly buy list alert not persisted/);
    expect(io.closed).toEqual([[['weekly-buy:all:2026-11-30'], 'week_over']]);
  });

  test('a notifier that throws fails the run', async () => {
    await expect(runWeeklyBuyList({ list: listOf([entry()]), io: fakeIo(), notify: jest.fn(async () => { throw new Error('notify down'); }) })).rejects.toThrow(/notify down/);
    // The per-technician alerts it would have replaced stay up.
    const old = fakeIo({ open: ['weekly-buy:tech-a:2026-12-07'] });
    await expect(runWeeklyBuyList({ list: listOf([entry()]), io: old, notify: jest.fn(async () => null) })).rejects.toThrow(/not persisted/);
    expect(old.close).not.toHaveBeenCalled();
  });
});

describe('one alert with what else is low and what cannot be judged', () => {
  const lowItem = (over = {}) => item({ productId: 'low1', name: 'Spot Herbicide', packs: 1, packLabel: '10 oz', needQty: 0, onHand: 0.11, shortQty: 2.4, estCostCents: 5000, reasons: ['low_stock'], why: '0.11 oz left, low at 2.5 oz', ...over });
  const lowStock = (items) => ({ items, estTotalCents: 5000, unpricedLines: 0, shippingLines: 0, notes: [], warnings: [] });
  const missing = [{ name: 'No Count', lacks: ['count', 'container size'] }];
  const run = async (list, io = fakeIo()) => {
    const notify = notifier();
    return { result: await runWeeklyBuyList({ list, io, notify }), notify, io };
  };

  test('low products and missing details join the technicians\' lists, in one count and one total', async () => {
    const { notify } = await run(listOf([entry()], { lowStock: lowStock([lowItem()]), missing }));
    expect(notify).toHaveBeenCalledTimes(1);
    const [, title, why, opts] = notify.mock.calls[0];
    expect(title).toBe('Inventory — buy supplies, week of Dec 7');
    expect(why).toBe('2 products to buy, preferred store Synthetic Supply North, about $157.00; 1 missing details.');
    expect(opts.detail).toContain('Also low\n1 x 10 oz Spot Herbicide from Synthetic Supply (0.11 oz left, low at 2.5 oz)\nEstimated total: $50.00');
    expect(opts.detail).toContain('- No Count: no count, no container size');
  });

  test('low products alone raise it; missing details alone do not', async () => {
    expect((await run(listOf([], { lowStock: lowStock([lowItem()]), missing: [] }))).result.raised).toBe(1);
    expect((await run(listOf([], { lowStock: { ...lowStock([]), estTotalCents: null }, missing }))).notify).not.toHaveBeenCalled();
  });

  test('a newly low product rings again; the same product moving onto a technician\'s list, or a change in missing details, does not', async () => {
    const first = await run(listOf([entry()], { lowStock: lowStock([lowItem()]), missing: [] }));
    const standing = fakeIo({ standing: { 'weekly-buy:all:2026-12-07': { open: true, cleared: false, weeklyBuy: first.notify.mock.calls[0][3].metadata.weeklyBuy } } });
    const again = async (list) => (await run(list, standing)).notify.mock.calls[0][3].ringOnRefresh();
    expect(await again(listOf([entry()], { lowStock: lowStock([lowItem(), lowItem({ productId: 'low2', name: 'Newly Low' })]), missing: [] }))).toBe(true);
    expect(await again(listOf([entry({ items: [item(), lowItem({ reasons: ['lawn_plan'], why: undefined })] })], { lowStock: lowStock([]), missing: [] }))).toBe(false);
    expect(await again(listOf([entry()], { lowStock: lowStock([lowItem()]), missing }))).toBe(false);
  });

  test('two technicians short of the same product: one product, its packs added up', () => {
    const list = listOf([entry(), entry({ technicianId: 'tech-b', technicianName: 'Blake Sample', supplyStore: 'Other Store', items: [item({ packs: 2 })] })]);
    expect(wholeOf(list).items).toMatchObject([{ productId: 'p1', packs: 3, packLabel: '2.5 gal' }]);
    expect(whyFor(wholeOf(list))).toBe('1 product to buy, about $214.00.');
  });

  test('a low item that can wait says for which sale, a real deal wins over it, and the list names the sale near', () => {
    const waitFor = { name: "Presidents' Day", from: '2026-02-13', to: '2026-02-16' };
    const deal = { kind: 'deal_email', vendorName: 'Synthetic Supply', subject: 'Sale', endsAt: null };
    const text = (items, over) => { const list = listOf([], { lowStock: lowStock(items), missing: [], ...over }); return detailFor(wholeOf(list), list); };
    expect(text([lowItem({ waitFor })])).toContain("(0.11 oz left, low at 2.5 oz) — can wait for Presidents' Day sales, about Feb 13");
    expect(text([lowItem({ waitFor, activeDeal: deal })])).not.toContain('can wait');
    const near = { saleDay: '2026-02-09T12:00:00Z' };
    expect(text([lowItem()], near)).toContain("\n\nPresidents' Day sales usually start about Feb 13. Check the store's price before you buy.");
    expect(text([lowItem()], { saleDay: '2026-03-09T12:00:00Z' })).not.toContain('sales usually');
    expect(text([lowItem({ packs: 0 })], near)).not.toContain('sales usually');
  });

  test('the per-technician alerts of this week close when the one alert replaces them; a long missing list is cut', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ name: `P${i}`, lacks: ['count'] }));
    const { io, notify } = await run(listOf([entry()], { missing: many }), fakeIo({ open: ['weekly-buy:tech-a:2026-12-07', 'weekly-buy:all:2026-12-07'] }));
    expect(io.closed).toEqual([[['weekly-buy:tech-a:2026-12-07'], 'count_zero']]);
    expect(notify.mock.calls[0][3].detail).toMatch(/- P11: no count\nand 3 more$/);
  });
});
