// The Price Match week and the owner's decisions, through PostgreSQL. Every price here is made up.
const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const list = require('../models/migrations/20261224130000_price_match_list');
const actedAt = require('../models/migrations/20261224132000_price_match_list_acted_at');
const itemSize = require('../models/migrations/20261224141000_price_match_list_item_size');
const { loadWeek, decide, clearMatched, mondayNote } = require('../services/price-scan/my-list');
const { runInvoiceCheck } = require('../services/price-scan/invoice-check');
const { checkGenerics } = require('../services/price-scan/generic-check');
const { runPriceWatch } = require('../services/price-scan/price-watch');
const { loadProgramHistory } = require('../services/procurement/siteone-programs-check');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/price-scan/invoice-check', () => ({ runInvoiceCheck: jest.fn() }));
jest.mock('../services/price-scan/generic-check', () => ({ checkGenerics: jest.fn(async () => ({ pairs: [], possible: [] })) }));
jest.mock('../services/price-scan/price-watch', () => ({ runPriceWatch: jest.fn() }));
jest.mock('../services/procurement/siteone-programs-check', () => ({ loadProgramHistory: jest.fn(async () => [{ takenAt: '2026-12-01T14:00:00Z', points: { available: 2000 } }]) }));

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const DAY = 86400000;

const finding = (key, extra = {}) => ({
  key, name: key, latest: { price: 100, on: '2026-12-20' }, lowest: { price: 90, on: '2026-06-01' }, risePerUnit: 0, overpaidPerUnit: 20, yearlySaving: 200,
  best: { price: 80, vendor: 'Seller', generic: null, action: 'buy', shipping: null }, ...extra,
});
const watched = (itemNumber, extra = {}) => ({
  itemNumber, name: itemNumber, price: 64, readOn: '2026-12-27', boughtInYear: 1, first: { price: 50, on: '2026-06-01' }, last: { price: 60, on: '2026-12-10' },
  quote: { price: 60, expiresOn: '2026-12-02', ended: true }, up: { quote: 4, first: 14, last: 4 }, ...extra,
});

describeDb('the Price Match week through PostgreSQL', () => {
  const schema = `price_list_${randomUUID().replace(/-/g, '')}`;
  const now = new Date('2026-12-28T11:00:00Z');
  let knex;
  const week = (at = now) => loadWeek({ conn: knex, now: at });
  const names = (rows) => rows.map((row) => row.name);

  function setFindings(findings, { lines = [], endingSoon = [], saved = [], family = [] } = {}) {
    runInvoiceCheck.mockResolvedValue({
      from: '2026-11-29', to: '2026-12-28', spent: 1000, overpaid: 30, overpaidPct: 0.03, saved: 50, savedFrom: '2026-12-24', savedByItem: new Map(saved), familyOf: new Map([...saved.map(([key]) => [key, key]), ...family]),
      top: findings.slice(0, 5), rest: findings.slice(5), checkItems: [], skipped: [], items: findings,
    });
    runPriceWatch.mockResolvedValue({ readOn: '2026-12-27', read: lines.length, lines, wentUp: lines, endingSoon, notRead: [] });
  }

  beforeAll(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 2 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    await list.up(knex);
    await actedAt.up(knex);
    await itemSize.up(knex);
    await itemSize.up(knex); // a second run changes nothing
  }, 30000);
  beforeEach(() => knex('price_match_list').del());
  afterAll(async () => {
    if (!knex) return;
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('the Monday note says of each generic we bought whether it is cheaper, and of the others only when that changed', async () => {
    setFindings([]);
    const price = (delivered) => ({ delivered, pack: '1 qt', store: 'Seller', rate: delivered / 32, per: 'oz' });
    const pair = (generic, extra) => ({ brand: 'Zorvex SC', generic, on: true, bought: true, verdict: 'cheaper', brandPrice: price(100), genericPrice: price(80), lessPct: 0.2, ...extra });
    const dearer = { verdict: 'not_cheaper', genericPrice: price(110), lessPct: -0.1 };
    checkGenerics.mockResolvedValueOnce({
      pairs: [pair('Good'), pair('Dear', dearer), pair('Unread', { verdict: 'no_price', genericPrice: null, lessPct: null }), pair('Settled', { bought: false }), pair('Settled off', { ...dearer, bought: false, on: false }),
        pair('Now dear', { ...dearer, bought: false }), pair('Now good', { bought: false, on: false })],
      possible: [{ product: 'Brindle', possible: 'Copycat', price: price(50), possiblePrice: price(25), lessPct: 0.5 }],
      found: [{ product: 'Brindle', found: 'NEWCOMER SC', registration: '1234-56', price: price(50), foundPrice: { ...price(40), estimated: true, checkSeller: true }, lessPct: 0.2, same: 'Zorvexin 9.1%', form: 'liquid', pests: [3, 4], places: [1, 5] }],
    });
    const lines = await mondayNote({ conn: knex, now });
    expect(lines.slice(lines.indexOf('Generics:'))).toEqual(['Generics:',
      'Good is 20% cheaper than Zorvex SC: $80.00 for 1 qt at Seller ($2.50 an ounce), against $100.00 for 1 qt at Seller ($3.13 an ounce)',
      'Dear is not cheaper than Zorvex SC: $110.00 for 1 qt at Seller ($3.44 an ounce), against $100.00 for 1 qt at Seller ($3.13 an ounce). Do not use it',
      'Unread: not proven cheaper than Zorvex SC, no price for it. Do not use it yet',
      'Now dear is not cheaper than Zorvex SC: $110.00 for 1 qt at Seller ($3.44 an ounce), against $100.00 for 1 qt at Seller ($3.13 an ounce). Do not use it',
      'Now good is 20% cheaper than Zorvex SC: $80.00 for 1 qt at Seller ($2.50 an ounce), against $100.00 for 1 qt at Seller ($3.13 an ounce). It is switched off: you can switch it back on',
      '', 'Possible new generics, for you to approve:',
      'Copycat could stand in for Brindle, 50% less: $25.00 for 1 qt at Seller ($0.78 an ounce), against $50.00 for 1 qt at Seller ($1.56 an ounce). Not approved',
      'NEWCOMER SC (EPA 1234-56), which we do not carry, could stand in for Brindle, 20% less an ounce: $40.00 for 1 qt at Seller ($1.25 an ounce), shipping is an estimate, against $50.00 for 1 qt at Seller ($1.56 an ounce). '
        + 'Same zorvexin 9.1%, liquid. Its label names 3 of the 4 pests and 1 of the 5 places on ours. We do not know this seller: check it first. The price is a lead, not proof. Florida registration not checked. Read its label rates first. Not approved']);
  });

  test('a finding says to buy a generic only for the very offer the check calls cheaper; a warning to check the item stays', async () => {
    const url = 'https://example.com/quillmark';
    const said = async (action, best = {}, cheaperOffers = [{ store: 'Seller', url, rate: 2.5, per: 'oz' }], on = true) => {
      setFindings([finding('A', { productId: 'b1', best: { price: 80, rate: 2.5, per: 'oz', vendor: 'Seller', url, generic: 'Quillmark SC', action, shipping: null, ...best } })]);
      checkGenerics.mockResolvedValueOnce({ possible: [], pairs: [{ brandId: 'b1', genericId: 'g1', generic: 'Quillmark SC', on, cheaperOffers }] });
      return (await week()).week[0].best.action;
    };
    expect(await said('buy')).toBe('buy');
    expect(await said('buy', { rate: 2.7 })).toBe('ask_match'); // not the price the check saw
    expect(await said('buy', { vendor: 'Other', url: 'https://example.net/quillmark' })).toBe('ask_match'); // another store's
    expect(await said('buy', {}, [])).toBe('ask_match');
    expect(await said('buy', {}, undefined, false)).toBe('ask_match'); // the pair is switched off
    expect(await said('check_item', {}, [])).toBe('check_item');
  });

  test('a decision keeps its item off the week and the next one takes its place', async () => {
    setFindings([...'ABCDEF'].map((key) => finding(key)).concat(finding('small', { yearlySaving: 12 })));
    expect(names((await week()).week)).toEqual(['A', 'B', 'C', 'D', 'E']);
    await decide({ key: 'A', name: 'A', status: 'asked', seenPrice: 100, wantedPrice: 80 }, { conn: knex, now, by: 'Owner' });
    const after = await week();
    expect(names(after.week)).toEqual(['B', 'C', 'D', 'E', 'F']);
    expect(names(after.rest)).toEqual(['small']);
    expect(after.myList).toMatchObject([{ key: 'A', status: 'asked', seenPrice: 100, wantedPrice: 80, priceNow: null }]);
  });

  test('a row of his list names its catalog product, for its picture; one that is not in the catalog names none', async () => {
    setFindings([finding('41', { productId: 41 }), finding('title:loosebag')]);
    await decide({ key: '41', name: 'In the catalog', status: 'open', seenPrice: 100 }, { conn: knex, now, by: 'Owner' });
    await decide({ key: 'title:loosebag', name: 'Loose bag', status: 'open', seenPrice: 100 }, { conn: knex, now, by: 'Owner' });
    const rows = (await week()).myList;
    expect(rows.find((row) => row.key === '41')).toMatchObject({ name: 'In the catalog', productId: 41 });
    expect(rows.find((row) => row.key === 'title:loosebag')).toMatchObject({ name: 'Loose bag', productId: null });
  });

  test('a skipped item stays away for 90 days, unless we pay more than then', async () => {
    setFindings([finding('A')]);
    await decide({ key: 'A', name: 'A', status: 'skipped', seenPrice: 100 }, { conn: knex, now });
    expect((await week()).week).toEqual([]);
    expect((await week()).myList).toEqual([]);
    expect(names((await week(new Date(now.getTime() + 91 * DAY))).week)).toEqual(['A']);
    setFindings([finding('A', { latest: { price: 101, on: '2026-12-27' } })]); // bought before he skipped it
    expect((await week()).week).toEqual([]);
    setFindings([finding('A', { latest: { price: 101, on: '2026-12-29' } })]);
    expect(names((await week(new Date(now.getTime() + 2 * DAY))).week)).toEqual(['A']);
  });

  test('a second decision replaces the first; a request without an item or a known status saves nothing', async () => {
    await decide({ key: 'A', name: 'A', status: 'open' }, { conn: knex, now });
    await decide({ key: 'A', name: 'A', status: 'bought', seenPrice: 'x' }, { conn: knex, now });
    expect(await decide({ key: 'A', name: 'A', status: 'paid' }, { conn: knex, now })).toBeNull();
    expect(await decide({ status: 'open', name: 'A' }, { conn: knex, now })).toBeNull();
    expect(await knex('price_match_list').select('status', 'seen_price')).toEqual([{ status: 'bought', seen_price: null }]);
  });

  test('a rise is said once: not again when it is one of the week or he decided about it', async () => {
    setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { key: 'p1', size: '32', up: { quote: 0, first: 14, last: 4 } }), watched('Q-2'), watched('Q-3')] });
    await decide({ key: 'item:Q-2', name: 'Q-2', itemNumber: 'Q-2', status: 'skipped', seenPrice: 64 }, { conn: knex, now });
    expect((await week()).watch.wentUp.map((line) => line.itemNumber)).toEqual(['Q-3']);
  });

  test('only purchases since he acted count as saved by the list, also after he skips the item later', async () => {
    const saved = (on, dollars) => ({ on, dollars });
    setFindings([], { saved: [['A', [saved('2026-12-26', 5), saved('2026-12-28', 30)]], ['B', [saved('2026-12-28', 20)]]] });
    await decide({ key: 'A', name: 'A', status: 'bought' }, { conn: knex, now });
    await decide({ key: 'B', name: 'B', status: 'skipped' }, { conn: knex, now });
    expect(await week()).toMatchObject({ saved: 50, savedFromList: 30, points: { available: 2000, readOn: '2026-12-01' } });
    await decide({ key: 'A', name: 'A', status: 'skipped' }, { conn: knex, now: new Date(now.getTime() + DAY) });
    expect((await week()).savedFromList).toBe(30);
  });

  test('a decision on the generic counts what was saved on the brand, once', async () => {
    const saved = [['brand', [{ on: '2026-12-28', dollars: 12 }]]];
    setFindings([], { saved, family: [['generic', 'brand']], lines: [watched('ZX-1', { key: 'brand' })] });
    await decide({ key: 'generic', name: 'Generic', status: 'bought' }, { conn: knex, now });
    expect((await week()).savedFromList).toBe(12);
    await decide({ key: 'brand', name: 'Brand', status: 'asked' }, { conn: knex, now });
    expect((await week()).savedFromList).toBe(12);
    setFindings([], { saved, family: [['generic', 'brand']] }); // SiteOne's price was not read for a while
    expect((await week()).savedFromList).toBe(12);
  });

  test('a purchase of another size does not count as saved by the decision, a generic of that size does', async () => {
    const saved = [['brand', [{ on: '2026-12-28', dollars: 12, size: '32' }, { on: '2026-12-28', dollars: 5, size: '16' }]]];
    setFindings([], { saved });
    await decide({ key: 'brand', name: 'Quart', size: 'null|32', status: 'bought' }, { conn: knex, now });
    expect((await week()).savedFromList).toBe(12);
    await decide({ key: 'brand', name: 'Pint', size: 'null|16', status: 'bought' }, { conn: knex, now });
    expect((await week()).savedFromList).toBe(17);
  });

  test('one of two items with the same name clears: the note keeps the other on the list', async () => {
    const earlier = new Date(now.getTime() - 7 * DAY);
    for (const size of ['32', '16']) await decide({ key: 'p1', name: 'Zorvex', size, status: 'asked', wantedPrice: 60 }, { conn: knex, now: earlier });
    setFindings([], { lines: [watched('ZX-1', { key: 'p1', size: '16', price: 60, boughtInYear: 0 }), watched('ZX-2', { key: 'p1', size: '32', price: 70, boughtInYear: 0 })] });
    const note = await mondayNote({ conn: knex, now });
    expect(note).toContain('Zorvex: asking Mark, wanted $60.00, SiteOne shows $70.00');
    expect(note.slice(-2)).toEqual(['Back to the price you wanted:', 'Zorvex']);
  });

  test('a finding whose price rose again since we bought it says so', async () => {
    setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { key: 'p1', size: '32', price: 109, last: { price: 100, on: '2026-12-20' } })] });
    expect((await mondayNote({ conn: knex, now })).join('\n')).toMatch(/p1: paid \$100\.00, SiteOne asks \$109\.00 now/);
  });

  test('without an item number, another size of the product does not clear the item', async () => {
    await decide({ key: 'p1', name: 'Quart', size: '32', status: 'asked', seenPrice: 100, wantedPrice: 80 }, { conn: knex, now: new Date(now.getTime() - DAY) });
    const pint = watched('PINT', { key: 'p1', size: '16', price: 50, readOn: '2026-12-28' });
    setFindings([finding('p1', { size: '32' })], { lines: [pint] });
    const read = await week();
    expect(read.myList).toMatchObject([{ name: 'Quart', priceNow: null }]);
    expect(await clearMatched(read, { conn: knex, now })).toEqual([]);
    setFindings([finding('p1', { size: '32' })], { lines: [pint, watched('QUART', { key: 'p1', size: '32', price: 79, readOn: '2026-12-28' })] });
    expect(await clearMatched(await week(), { conn: knex, now })).toMatchObject([{ name: 'Quart' }]);
  });

  test('two sizes of one product have a decision each, and one never hides or replaces the other', async () => {
    const quart = { key: 'p1', name: 'Quart', size: '32' };
    const pint = { key: 'p1', name: 'Pint', size: '16' };
    await decide({ ...quart, status: 'asked', wantedPrice: 80, note: 'Told Mark' }, { conn: knex, now });
    setFindings([finding('p1', { size: '16' })]);
    expect(names((await week()).week)).toEqual(['p1']);
    await decide({ ...pint, status: 'skipped' }, { conn: knex, now });
    const saved = () => knex('price_match_list').orderBy('name').select('name', 'status', 'item_number', 'note', 'acted_at');
    expect(await saved()).toEqual([
      { name: 'Pint', status: 'skipped', item_number: null, note: null, acted_at: null }, { name: 'Quart', status: 'asked', item_number: null, note: 'Told Mark', acted_at: now }]);
    await decide({ ...quart, itemNumber: 'ZX-2', status: 'open' }, { conn: knex, now }); // its number is known now: still one row
    await decide({ ...quart, status: 'bought' }, { conn: knex, now });
    expect(await saved()).toMatchObject([{ name: 'Pint', status: 'skipped' }, { name: 'Quart', status: 'bought', item_number: 'ZX-2' }]);
    await expect(itemSize.down(knex)).rejects.toThrow(/price_match_list_item_uq/); // an undo drops no decision
    expect(await saved()).toHaveLength(2);
  });

  test('one SiteOne number sold two ways keeps a decision for each', async () => {
    const single = { key: 'p1', name: 'Single', itemNumber: 'ZX-1', size: 'null|16' };
    await decide({ ...single, status: 'asked', wantedPrice: 80, note: 'Told Mark' }, { conn: knex, now });
    await decide({ ...single, name: 'Case', size: 'null|zorvex CS', status: 'skipped' }, { conn: knex, now });
    await decide({ key: 'item:ZX-1', name: 'Listing', itemNumber: 'ZX-1', status: 'open' }, { conn: knex, now }); // a unit we never bought it in
    const saved = () => knex('price_match_list').orderBy('name').select('name', 'status', 'note');
    expect(await saved()).toEqual([
      { name: 'Case', status: 'skipped', note: null }, { name: 'Listing', status: 'open', note: null }, { name: 'Single', status: 'asked', note: 'Told Mark' }]);
    await decide({ ...single, size: 'zorvexol|16', status: 'bought' }, { conn: knex, now }); // the same single, by its generic
    expect(await saved()).toMatchObject([{ name: 'Case' }, { name: 'Listing' }, { name: 'Single', status: 'bought' }]);
  });

  test('a price read before our last purchase is not the price of today', async () => {
    const last = { price: 100, on: '2026-12-28' };
    await decide({ key: 'p1', name: 'Quart', itemNumber: 'ZX-1', size: '32', status: 'asked', wantedPrice: 65 }, { conn: knex, now: new Date(now.getTime() - 7 * DAY) });
    const line = watched('ZX-1', { key: 'p1', size: '32', last });
    setFindings([], { lines: [line] });
    const read = await week();
    expect(read.myList).toMatchObject([{ priceNow: null }]);
    expect(await clearMatched(read, { conn: knex, now })).toEqual([]);
    setFindings([], { lines: [{ ...line, readOn: '2026-12-28' }] });
    expect(await clearMatched(await week(), { conn: knex, now })).toMatchObject([{ name: 'Quart' }]);
  });

  test('two taps at once are one row', async () => {
    const tap = () => decide({ key: 'p1', name: 'Quart', size: '32', status: 'open' }, { conn: knex, now });
    await Promise.all([tap(), tap()]);
    expect(await knex('price_match_list').pluck('name')).toEqual(['Quart']);
  });

  test('a listing SiteOne sells another way, or only on request, does not clear the item', async () => {
    await decide({ key: 'p1', name: 'Quart', itemNumber: 'ZX-2', size: '32', status: 'asked', wantedPrice: 80 }, { conn: knex, now });
    for (const extra of [{ key: null, size: null }, { key: 'p1', size: '32', byRequest: true }]) {
      setFindings([], { lines: [watched('ZX-2', { price: 50, readOn: '2026-12-28', ...extra })] });
      expect((await week()).myList).toMatchObject([{ priceNow: null }]);
    }
  });

  test('points kept from an earlier month show no reading day', async () => {
    loadProgramHistory.mockResolvedValueOnce([{ takenAt: '2026-12-01T14:00:00Z', points: { available: 900, carriedForward: true } }]);
    setFindings([]);
    expect((await week()).points).toEqual({ available: 900, readOn: null });
  });

  test('a finding carries its item number, so its decision knows the price of today', async () => {
    const last = { price: 100, on: '2026-12-20' };
    setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { key: 'p1', size: '32', last }), watched('ZX-2', { key: 'p1', size: '16' })] });
    const [found] = (await week()).week;
    expect(found.itemNumber).toBe('ZX-1');
    await decide({ ...found, status: 'asked', wantedPrice: 60 }, { conn: knex, now });
    const after = await week();
    expect(after.myList).toMatchObject([{ itemNumber: 'ZX-1', priceNow: 64, readOn: '2026-12-27' }]);
    expect(after.watch.wentUp.map((line) => line.itemNumber)).toEqual(['ZX-2']); // another size is still news
  });

  test('an item we do not track is off the news once he decided about it', async () => {
    setFindings([finding('title:quill')], { lines: [watched('Q-1', { key: 'title:quill', up: { quote: 0, first: 14, last: 4 } })] });
    expect((await week()).watch.wentUp).toEqual([]); // it is one of the week
    await decide({ key: 'title:quill', name: 'Quill', status: 'skipped', seenPrice: 100 }, { conn: knex, now });
    expect(await week()).toMatchObject({ week: [], watch: { wentUp: [] } });
  });

  test('a cleared item stays away until a later price is above the wanted one', async () => {
    setFindings([finding('A')]);
    await decide({ key: 'A', name: 'A', status: 'cleared', seenPrice: 100, wantedPrice: 80 }, { conn: knex, now: new Date(now.getTime() - 3 * DAY) });
    expect((await week()).week).toEqual([]); // the old invoice is still the last one
    setFindings([finding('A', { latest: { price: 90, on: '2026-12-27' } })]);
    expect(names((await week()).week)).toEqual(['A']);
  });

  test('a wanted price he changed meanwhile is not cleared by the old one', async () => {
    const before = new Date(now.getTime() - 7 * DAY);
    await decide({ key: 'zx', name: 'Zorvex', itemNumber: 'ZX-1', status: 'asked', wantedPrice: 65 }, { conn: knex, now: before });
    setFindings([], { lines: [watched('ZX-1')] });
    const read = await week();
    await decide({ key: 'zx', name: 'Zorvex', itemNumber: 'ZX-1', status: 'asked', wantedPrice: 50 }, { conn: knex, now });
    expect(await clearMatched(read, { conn: knex, now })).toEqual([]);
    expect(await knex('price_match_list').select('status', 'wanted_price')).toEqual([{ status: 'asked', wanted_price: '50.00' }]);
  });

  test('an item on the list is cleared once SiteOne shows the wanted price, and the note says so once', async () => {
    await decide({ key: 'zx', name: 'Zorvex', itemNumber: 'ZX-1', status: 'asked', wantedPrice: 60 }, { conn: knex, now: new Date(now.getTime() - 7 * DAY) });
    setFindings([], { lines: [watched('ZX-1')] });
    expect(await mondayNote({ conn: knex, now })).toEqual(expect.arrayContaining(['On your list:', 'Zorvex: asking Mark, wanted $60.00, SiteOne shows $64.00']));
    setFindings([], { lines: [watched('ZX-1', { price: 60, up: { quote: null, first: 10, last: null } })] });
    expect((await mondayNote({ conn: knex, now })).slice(-2)).toEqual(['Back to the price you wanted:', 'Zorvex']);
    expect(await knex('price_match_list').pluck('status')).toEqual(['cleared']);
    setFindings([]);
    expect(await mondayNote({ conn: knex, now })).toEqual([]);
  });

  test('a cleared item is back when SiteOne asks more than the wanted price, before we buy again', async () => {
    await decide({ key: 'p1', name: 'p1', size: '32', status: 'cleared', seenPrice: 100, wantedPrice: 80 }, { conn: knex, now: new Date(now.getTime() - 3 * DAY) });
    const at = (price) => setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { key: 'p1', size: '32', price, last: { price: 100, on: '2026-12-20' }, up: { quote: 0, first: 0, last: 0 } })] });
    at(80);
    expect((await week()).week).toEqual([]);
    at(90);
    expect(names((await week()).week)).toEqual(['p1']);
  });

  test('a skipped item stays away at the price it was skipped at, and is back above it', async () => {
    const at = (price) => setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { key: 'p1', size: '32', price, last: { price: 100, on: '2026-12-20' }, up: { quote: 0, first: 0, last: 10 } })] });
    await decide({ key: 'p1', name: 'p1', size: '32', status: 'skipped', seenPrice: 110 }, { conn: knex, now: new Date(now.getTime() - 3 * DAY) });
    at(110);
    expect((await week()).week).toEqual([]);
    at(112);
    expect(names((await week()).week)).toEqual(['p1']);
  });

  test("a price over Mark's is said with the week's item, or stays in the news when the item does not know its listing", async () => {
    const over = { key: 'p1', size: '32', price: 90, quote: { price: 80, expiresOn: '2026-12-02', ended: true }, up: { quote: 10, first: 0, last: 0 } };
    setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { ...over, last: { price: 100, on: '2026-12-20' } })] });
    expect((await week()).watch.wentUp).toEqual([]);
    expect(await mondayNote({ conn: knex, now })).toContain("p1: paid $100.00, SiteOne asks $90.00 now, over Mark's $80.00, the same is $80.00 at Seller. About $200 a year");
    setFindings([finding('p1', { size: '32' })], { lines: [watched('ZX-1', { ...over, last: { price: 95, on: '2026-11-20' } })] });
    expect((await week()).watch.wentUp.map((line) => line.itemNumber)).toEqual(['ZX-1']);
  });

  test('two different decisions at the same moment keep the time he acted', async () => {
    for (let i = 0; i < 12; i += 1) {
      const tap = (status) => decide({ key: `race-${i}`, name: 'Quart', status }, { conn: knex, now });
      await Promise.all([tap('asked'), tap('skipped')]);
    }
    expect(await knex('price_match_list').whereNull('acted_at')).toEqual([]);
  });

  test('the note says what to do, and never says buy for a generic we may only ask to match', async () => {
    setFindings([
      finding('Zorvex SC', { best: { price: 88, vendor: 'SiteOne', generic: 'Quillmark SC', action: 'ask_match', shipping: null }, risePerUnit: 10 }),
      finding('Bait', { best: { price: 80, vendor: 'Seller', generic: null, action: 'buy', shipping: { amount: 9, basis: 'estimate' } } }),
    ], { lines: [watched('ZX-1'), watched('Q-2', { boughtInYear: 0 })] });
    expect(await mondayNote({ conn: knex, now })).toEqual([
      'SiteOne invoices since 2026-11-29: $1000.00 before tax, $30.00 (3.0%) over the best price we know.',
      '', 'This week:',
      'Zorvex SC: paid $100.00, up from $90.00, Quillmark SC is $88.00 at SiteOne. Ask Mark to match it. About $200 a year',
      'Bait: paid $100.00, the same is $80.00 at Seller (shipping is an estimate). About $200 a year',
      '', 'Went up at SiteOne:',
      "ZX-1: $64.00 now, last paid $60.00, first paid $50.00, Mark's sheet $60.00, ended 2026-12-02",
    ]);
  });
});
