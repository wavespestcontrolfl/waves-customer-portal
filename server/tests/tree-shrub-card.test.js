// The technician's tree & shrub card: every month's products and finds, from the protocol, with the amounts of the dose plan.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tree-shrub-dose-plan', () => ({ ...jest.requireActual('../services/tree-shrub-dose-plan'), dosePlanForCard: jest.fn() }));
const { dosePlanForCard } = require('../services/tree-shrub-dose-plan');
const { withTreeShrubCard, FINDS, STOP, MOST } = require('../services/tree-shrub-card');
const { treeShrubDueReason } = require('../services/tree-shrub-completion-defaults');
const { tree_shrub: program } = require('../config/protocols.json');
const YEAR = require('../../shared/tree-shrub-year.json');

const CATALOG = [
  { id: 'snap', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175', label_url: null },
  { id: 'palm', name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer', epa_reg_number: null, label_url: null },
  { id: 'star', name: 'TriStar 8.5 SL', epa_reg_number: '8033-106-1001', label_url: '/labels/tristar.pdf' },
];
const conn = Object.assign(jest.fn((table) => (table === 'products_catalog'
  ? { where: () => ({ select: async () => CATALOG }) }
  : { where: () => ({ first: async () => { throw new Error('offline'); } }) })), { raw: (sql) => sql });
const sop = (month, programKey = 'tree_shrub') => ({ available: true, service: { programKey, month } });
const cardOf = async (month, visitId) => (await withTreeShrubCard(sop(month), conn, visitId)).treeShrub;

test('January in the library: what goes down, what treats each find, and no amounts for a home', async () => {
  const card = await cardOf('Jan');
  expect(card.home).toBeNull();
  expect(Object.entries(card.steps).map(([key, page]) => [key, page[0].title])).toEqual([['bg', 'Safety'], ['flowzone', 'Safety'], ['handSpreader', 'Safety']]);
  expect(card.spread.map(({ name, use, kind, cups, lb }) => ({ name, use, kind, cups, lb }))).toEqual([
    { name: 'Snapshot 2.5TG', use: 'Weed barrier', kind: 'beds', cups: '1 cup per 100 sq ft', lb: null },
    { name: 'LESCO 8-0-12 #511542', use: 'Palm food', kind: 'palms', cups: undefined, lb: null },
  ]);
  expect(card.finds.map(({ see, name }) => [see, name])).toEqual([
    ['Whitefly', 'TriStar 8.5 SL'], ['Mealybugs', 'TriStar 8.5 SL'], ['Aphids', 'TriStar 8.5 SL'], ['Soft scale', 'TriStar 8.5 SL'],
    ['Scale crawlers', 'TriTek 1%'], ['Mites', 'TriTek 1%'], ['Borers', 'Merit 2F'], ['Yellow new leaves, green veins', 'Sequestar 6% Fe EDDHA'],
  ]);
  const [whitefly, mealybugs, aphids] = card.finds;
  expect(whitefly).toMatchObject({ gloves: 'nitrile14', labelUrl: 'https://portal.wavespestcontrol.com/labels/tristar.pdf', rates: [{ perGallon: { amount: 0.085, amountMax: 0.165 } }] });
  expect(mealybugs.rates).toEqual([expect.objectContaining({ perGallon: { amount: 0.085, unit: 'fl oz' } })]);
  expect(aphids.rates).toEqual([expect.objectContaining({ perGallon: { amount: 0.04, unit: 'fl oz' } })]);
  expect(card.finds.find(({ key }) => key === 'tritek').gloves).toBe('laminate');
});

test('a visit has the pounds of the dose plan, or why a product is skipped today', async () => {
  dosePlanForCard.mockResolvedValue({ treeShrubPlan: { beds: { sqft: 2000, confirmed: true }, palms: { small: 2, medium: 3, large: 1 }, palmsOnFile: null,
    doses: [{ productId: 'snap', lb: 6.9, scoops: 6.5, skip: null }, { productId: 'palm', lb: 6, scoops: 6, skip: 'Too soon.' }] } });
  const card = await cardOf('Jan', 'v1');
  expect(card.home).toEqual({ beds: { sqft: 2000, confirmed: true }, palms: { small: 2, medium: 3, large: 1 }, palmsOnFile: null });
  expect(card.spread.map(({ lb, skip }) => [lb, skip])).toEqual([[6.9, null], [6, 'Too soon.']]);
  // The visit's own dates were not read: the card still opens.
  expect(card.nextDay).toBeUndefined();
});

test('every month has a card whose finds are its own products, each with a picture, an amount and when not to use it', async () => {
  for (const { month, fieldGuide } of program.visits) {
    const card = await cardOf(month);
    const keys = [...fieldGuide.routine, ...fieldGuide.conditional].map(({ key }) => key);
    expect(card.spread.every(({ picture }) => picture)).toBe(true);
    for (const find of card.finds) {
      expect(keys).toContain(find.key);
      expect(find.picture).toMatch(/^data:image/);
      expect(find.stop.length).toBeGreaterThan(0);
      expect(find.rates.length).toBeGreaterThan(0);
      expect(find.rates.every((rate) => rate.dose || rate.perGallon)).toBe(true);
      // The card mixes one spray per find, and names the plants of each of two rates.
      expect(find.rates.filter((rate) => rate.perGallon).length).toBeLessThan(2);
      expect(find.rates.every(({ where }) => where)).toBe(true);
    }
  }
  expect([...new Set(FINDS.flatMap(({ use }) => use))].sort()).toEqual(Object.keys(STOP).sort());
});

test('every limit per area in the field guide is on the card, with the same number', () => {
  const { products } = require('../config/tree-shrub-field-guide.json');
  for (const key of Object.keys(STOP)) {
    const { limits = [], mixRates } = products[key];
    const text = [...limits, ...mixRates.map(({ limit }) => limit || '')].join('\n');
    const caps = [
      ...[...text.matchAll(/at most ([\d.]+) gal of mix/g)].map(([, n]) => `${n} gal`),
      ...[...text.matchAll(/(?:year|limit)[^\n]*?([\d.]+) fl oz per 1,000 sq ft/gi)].map(([, n]) => `${n} fl oz`),
      ...[...text.matchAll(/more than ([\d.]+) lb per 100 sq ft/gi)].map(([, n]) => `${n} lb`),
      ...[...text.matchAll(/([\d.]+) fl oz(?:\/acre\/| per acre per )year/g)].map(([, n]) => `${(n / 43.56).toFixed(2)} fl oz`),
    ];
    const shown = (MOST[key] || []).map(([, value]) => value);
    expect([key, caps.filter((cap) => !shown.includes(cap))]).toEqual([key, []]);
  }
});

test('another service keeps its SOP as it is', async () => {
  const other = sop('Jan', 'pest');
  expect(await withTreeShrubCard(other, conn)).toBe(other);
});

test('the year of each plan spreads only what the spacing rules allow', () => {
  for (const months of Object.values(YEAR)) {
    const history = [];
    for (const [month, spread] of Object.entries(months)) {
      const day = `2027-${String(new Date(`${month} 1, 2027`).getMonth() + 1).padStart(2, '0')}-10`;
      const summer = /-0[6-9]-/.test(day);
      const names = { snapshot: 'Snapshot 2.5TG', palm: summer ? 'LESCO 0-0-16 Palm' : 'LESCO 8-0-12 Palm' };
      for (const product of spread) {
        // A low Snapshot rate, so this reads the 60 days and the quarter, not the yearly pounds.
        expect([month, treeShrubDueReason(product === 'palm' ? 'f8012' : product, history, day, 'p1')]).toEqual([month, null]);
        history.push({ product_name: names[product], property_id: 'p1', application_date: day, application_rate: 1, rate_unit: 'lb' });
      }
    }
  }
});
