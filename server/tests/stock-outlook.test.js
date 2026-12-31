// The low-stock rule (owner 2026-12-22): low when the next 7 days, recent use, or what is left in the container says so.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { containerLevel, outlookEntry, lowReason } = require('../services/procurement/stock-outlook');
const { _test: { dispatchReadiness } } = require('../services/job-card');

const spot = { id: 'spot', name: 'Synthetic Spot Herbicide', inventory_unit: 'oz', inventory_on_hand: 0.1, container_size: '10 oz', low_stock_threshold: null };
const entry = (product, extra = {}) => outlookEntry({ product, packSize: null, everyday: false, ...extra });

describe('the container level', () => {
  test.each([
    ['a 50 lb bag is low at one bag', { inventory_unit: 'lb' }, '50 lb', false, 50],
    ['a bag stocked in ounces is still a bag', { inventory_unit: 'oz' }, '50 lb', false, 800],
    ['an everyday liquid is low at one jug', { inventory_unit: 'gal' }, '1 gal', true, 1],
    ['any other liquid is low at a quarter jug', { inventory_unit: 'gal' }, '2.5 gal', false, 0.625],
    ['a large liquid stocked in bare ounces is not a bag', { inventory_unit: 'oz' }, '320 oz', false, 80],
    ['no container size on file gives no level', { inventory_unit: 'gal' }, null, true, null],
    ['no stock unit gives no level', { inventory_unit: null }, '1 gal', true, null],
  ])('%s', (_name, product, packSize, everyday, expected) => {
    const level = containerLevel(product, packSize, everyday);
    if (expected == null) expect(level).toBeNull();
    else expect(level).toBeCloseTo(expected, 3);
  });
});

describe('what makes a product low', () => {
  test('a typed mark replaces the container level, and recent use can only raise it', () => {
    expect(entry({ ...spot, low_stock_threshold: '1.0000' }).lowAt).toBe(1);
    expect(entry({ ...spot, low_stock_threshold: 0 }).lowAt).toBe(0);
    expect(entry(spot, { useLimit: 4 }).lowAt).toBe(4);
    expect(entry(spot, { useLimit: 1 }).lowAt).toBe(2.5);
  });
  test('the next 7 days count stock and what is on order', () => {
    const plenty = { ...spot, inventory_on_hand: 5 };
    expect(lowReason(entry(plenty, { demand: 6 }), 5, 'oz')).toBe('upcoming');
    expect(lowReason(entry(plenty, { demand: 6, onOrder: 2 }), 5, 'oz')).toBeNull();
  });
  test('finishing a visit does not count its product twice against the older snapshot', () => {
    expect(lowReason(entry({ ...spot, inventory_on_hand: 8 }, { demand: 6 }), 4, 'oz')).toBeNull();
  });
  test('receiving what was on order does not count it twice', () => {
    const short = entry({ ...spot, inventory_on_hand: 5, low_stock_threshold: 1 }, { demand: 20, onOrder: 10 });
    expect(lowReason(short, 5, 'oz')).toBe('upcoming');
    expect(lowReason(short, 15, 'oz')).toBe('upcoming');
    expect(lowReason(short, 20, 'oz')).toBeNull();
  });
  test('stock received after the snapshot clears the warning; an uncounted product or a changed unit says nothing', () => {
    const short = entry(spot, { demand: 6 });
    expect(lowReason(short, 10, 'oz')).toBeNull();
    expect(lowReason(short, null, 'oz')).toBeNull();
    expect(lowReason(short, 0.1, 'lb')).toBeNull();
  });
});

describe('the schedule bar', () => {
  const labels = (lines) => dispatchReadiness({ facts: { serviceId: 'v' }, now: new Date(), isToday: true, lines, blocks: [], tank: { calibrated: true }, sprayCheck: { verdicts: [{ verdict: 'ok' }] } })
    .issues.map((issue) => [issue.status, issue.label]);
  const line = (product, extra = {}) => ({ selected: true, planMix: null, product, outlook: entry(product), ...extra });
  const optional = (product, extra = {}) => line(product, { selected: false, ...extra });

  test('an "if needed" product that is nearly out is said, never in red', () => {
    expect(labels([optional(spot)])).toEqual([['low', 'Low, if needed: Synthetic Spot Herbicide, 0.1 oz left']]);
    expect(labels([optional({ ...spot, inventory_on_hand: 0 })])).toEqual([['low', 'Out, if needed: Synthetic Spot Herbicide']]);
    expect(labels([optional({ ...spot, inventory_on_hand: 9 })])).toEqual([]);
    expect(labels([optional({ ...spot, inventory_on_hand: null })])).toEqual([]);
  });
  test('a product the visit already plans is said once', () => {
    expect(labels([line(spot), optional(spot, { addOnKey: 'bed', hosted: true })])).toEqual([['low', 'Low stock: Synthetic Spot Herbicide, 0.1 oz left']]);
  });
  test('a coming shortage says what the week needs', () => {
    const product = { ...spot, inventory_on_hand: 5 };
    expect(labels([line(product, { outlook: entry(product, { demand: 6 }) })])).toEqual([['low', 'Low stock: Synthetic Spot Herbicide, 5 oz left, next 7 days need 6']]);
  });
});

test('a visit finishing while the snapshot is built: stock comes from the same read as the visits', async () => {
  const booked = { ...spot, inventory_on_hand: 10, low_stock_threshold: 1 };
  jest.resetModules();
  jest.doMock('../services/procurement/weekly-buy-list', () => ({ readUpcomingDemand: async () => new Map([['spot', { demand: 6, onHand: 4, onOrder: 0 }]]) }));
  jest.doMock('../services/procurement/reorder-limit-suggestions', () => ({ buildReorderLimitSuggestions: async () => ({ products: [] }) }));
  jest.doMock('../services/inventory-order-sizes', () => ({ ...jest.requireActual('../services/inventory-order-sizes'), loadVerifiedPackSizes: async () => ({}) }));
  const catalog = { where: () => catalog, orderBy: () => catalog, select: async () => [booked] };
  const outlook = require('../services/procurement/stock-outlook');
  const built = await outlook.buildStockOutlook({ knex: () => catalog });
  expect(outlook.lowReason(built.get('spot'), 4, 'oz')).toBe('upcoming');
});

describe('the shared snapshot', () => {
  const flush = () => new Promise((resolve) => { setImmediate(resolve); });
  const reader = (build) => {
    jest.resetModules();
    const { currentStockOutlook } = require('../services/procurement/stock-outlook');
    return (minutes, readMark = async () => 'same') => currentStockOutlook({ build, readMark, nowMs: 1e12 + minutes * 60000 });
  };
  test('one build serves every reader for an hour, and a failed rebuild keeps the last snapshot', async () => {
    const first = new Map();
    const build = jest.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('down'));
    const at = reader(build);
    expect(await Promise.all([at(0), at(0)])).toEqual([null, null]);
    await flush();
    expect(await at(59)).toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
    await at(61);
    await flush();
    expect(await at(62)).toBe(first);
    expect(build).toHaveBeenCalledTimes(2);
  });
  test('a stock change rebuilds at once, one made during a build starts another, and a failed check waits for the hour', async () => {
    let finish;
    const build = jest.fn().mockResolvedValueOnce(new Map()).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(new Map());
    const at = reader(build);
    await at(0);
    await flush();
    await at(1, async () => 'corrected');
    await at(2, async () => 'corrected again');
    expect(build).toHaveBeenCalledTimes(2);
    finish(new Map());
    await flush();
    await at(3, async () => 'corrected again');
    await flush();
    expect(build).toHaveBeenCalledTimes(3);
    await at(4, async () => { throw new Error('down'); });
    expect(build).toHaveBeenCalledTimes(3);
  });
  test('a job that can wait gets the first snapshot, and an error when there is none, never an empty one', async () => {
    jest.resetModules();
    const { stockOutlookOnceRead } = require('../services/procurement/stock-outlook');
    const readMark = async () => 'same';
    await expect(stockOutlookOnceRead({ build: async () => { throw new Error('down'); }, readMark })).rejects.toThrow('could not be read');
    const first = new Map();
    expect(await stockOutlookOnceRead({ build: async () => first, readMark })).toBe(first);
  });
  test('a first build that failed is tried again at the next read', async () => {
    const outlook = new Map();
    const build = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(outlook);
    const at = reader(build);
    await at(0);
    await flush();
    expect(await at(1)).toBeNull();
    await flush();
    expect(await at(2)).toBe(outlook);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
