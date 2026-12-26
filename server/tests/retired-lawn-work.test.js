/**
 * Waves does not do lawn top dressing or dethatching (owner 2026-12-26). Old
 * saved inputs that still name them are ignored, never an error; the few
 * expired quotes that priced one still show their saved line; and someone who
 * asks reaches the office as a lawn question with no price.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockDispatch = jest.fn();
jest.mock('../services/llm/call', () => ({
  ...jest.requireActual('../services/llm/call'),
  dispatchWithFallback: (...args) => mockDispatch(...args),
}));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const {
  estimateSellsRetiredLawnWork, retiredSaleKeyForLabel, RETIRED_SALE_SERVICE_KEYS,
} = require('../services/pricing-engine/retired-sale-catalog');
const { leadServiceDisplay } = require('../utils/lead-service-display');
const { inferServiceLine } = require('../utils/service-line-infer');

const HOME = {
  homeSqFt: 2000, stories: 1, lotSqFt: 9000, measuredTurfSf: 4500, propertyType: 'single_family', grassType: 'st_augustine',
};
const OLD_INPUTS = [
  { topDressing: { depth: 'eighth', lawnSqFt: 3000 } },
  { topDressing: true },
  { dethatching: { lawnSqFt: 4500, cleanupLevel: 'light', access: 'easy' } },
  { dethatching: true },
];

describe('old saved inputs', () => {
  test.each(OLD_INPUTS)('%j alone prices nothing and does not throw', (services) => {
    const estimate = generateEstimate({ ...HOME, services });
    expect(estimate.lineItems).toEqual([]);
    expect(() => mapV1ToLegacyShape(estimate)).not.toThrow();
  });

  test.each(OLD_INPUTS)('%j beside other work changes no other line or total', (services) => {
    const others = { lawn: { track: 'st_augustine', lawnFreq: 9 }, plugging: { area: 800, spacing: 12 } };
    const kept = generateEstimate({ ...HOME, services: others });
    const withOld = generateEstimate({ ...HOME, services: { ...others, ...services } });
    expect(kept.lineItems.map((l) => l.service)).toContain('plugging');
    expect(withOld.lineItems).toEqual(kept.lineItems);
    expect(withOld.summary).toEqual(kept.summary);
  });
});

describe('the expired quotes that priced one', () => {
  const row = (service, name, price) => ({ service, name, price });

  test.each([
    ['top_dressing', 'Top Dressing'], ['dethatching', 'Dethatching'],
  ])('a saved %s line keeps its name and price through the mapper', (service, name) => {
    const mapped = mapV1ToLegacyShape({ lineItems: [row(service, name, 250)], summary: { oneTimeTotal: 250 }, property: {} });
    const lines = [...mapped.oneTime.items, ...mapped.oneTime.specItems];
    expect(lines.find((l) => l.service === service)).toMatchObject({ name: expect.stringMatching(new RegExp(name, 'i')), price: 250 });
  });

  test.each([
    ['a mapped result', { result: { oneTime: { items: [row('top_dressing', 'Top Dressing', 250)] } } }],
    ['a spec row', { result: { oneTime: { specItems: [row('dethatching', 'Dethatching', 165)] } } }],
    ['a nested breakdown', { result: { results: { oneTime: { items: [row('lawn', 'x', 250)].map((r) => ({ ...r, label: 'Lawn Top Dressing' })) } } } }],
    ['raw engine lines', { engineResult: { lineItems: [row('dethatching', 'Dethatching', 165)] } }],
  ])('%s is recognized, so the customer cannot reopen it', (_label, data) => {
    expect(estimateSellsRetiredLawnWork(data)).toBe(true);
  });

  test('a line a revision removed no longer counts: only the shown container is read', () => {
    const revised = { result: { oneTime: { items: [row('plugging', 'Plugging', 400)] } }, engineResult: { lineItems: [row('dethatching', 'Dethatching', 165)] } };
    expect(estimateSellsRetiredLawnWork(revised)).toBe(false);
  });

  test('plugging, lawn care and an empty quote are not', () => {
    expect(estimateSellsRetiredLawnWork({ result: { oneTime: { items: [row('plugging', 'Plugging', 400)] } } })).toBe(false);
    expect(estimateSellsRetiredLawnWork({ result: { recurring: { services: [row('lawn_care', 'Lawn Care', 60)] } } })).toBe(false);
    expect(estimateSellsRetiredLawnWork(null)).toBe(false);
  });
});

describe('nobody can sell or book one', () => {
  test.each(['top_dressing', 'dethatching'])('%s is a retired catalog key', (key) => {
    expect(RETIRED_SALE_SERVICE_KEYS.has(key)).toBe(true);
  });

  test.each(['Lawn Top Dressing', 'topdressing', 'Dethatching', 'de-thatch the yard', 'dehatching', 'power raking', 'thatch removal'])(
    '"%s" is a retired label', (label) => { expect(retiredSaleKeyForLabel(label)).toMatch(/^(top_dressing|dethatching)$/); },
  );

  test.each(['Lawn Plugging Service', 'Core Aeration', 'Lawn Care Service', 'Thatch check'])(
    '"%s" is not', (label) => { expect(retiredSaleKeyForLabel(label)).toBeNull(); },
  );
});

describe('someone who asks', () => {
  test.each(['Top Dressing', 'Dethatching'])('a "%s" lead shows as a lawn request, not as that service', (text) => {
    const shown = leadServiceDisplay(text, {});
    expect(shown).toMatch(/lawn/i);
    expect(shown).not.toMatch(/dress|thatch/i);
    expect(inferServiceLine(text)).toBe('lawn');
  });

  test.each(['Do you do top dressing?', 'how much to dethatch my yard'])('the text "%s" goes to the office with no service matched', async (body) => {
    const { classifyServiceIntent } = require('../services/sms-service-intent');
    const intent = await classifyServiceIntent(body);
    expect(intent?.interest ?? null).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});
