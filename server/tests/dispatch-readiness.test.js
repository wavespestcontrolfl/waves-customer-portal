const { _test: { dispatchReadiness }, buildSprayCheck } = require('../services/job-card');

const now = new Date('2026-09-04T13:00:00Z');
const product = { id: 'product', name: 'Synthetic liquid', inventory_on_hand: 1, inventory_unit: 'gal', low_stock_threshold: 0, default_rate_per_1000: 2, rate_unit: 'fl_oz', label_verified_at: now, max_wind_mph: 10 };
const line = { selected: true, product, planMix: { amount: 256, amountUnit: 'fl_oz' } };
const base = { facts: { serviceId: 'visit' }, now, isToday: true, lines: [line], blocks: [], tank: { calibrated: true }, sprayCheck: { hold: false, verdicts: [{ verdict: 'ok' }] } };

test('a weather caution and a stock shortage survive missing readings and a blocked plan', () => {
  const hourly = [{ startTime: now.toISOString(), windMph: 20, temperatureF: null, rainChance: null }];
  const result = dispatchReadiness({ ...base, sprayCheck: buildSprayCheck({ products: [product], hourly, now }), blocks: [{ code: 'inventory_shortage' }] });
  expect(result.issues).toEqual(expect.arrayContaining([
    { kind: 'weather', status: 'caution', label: 'Wind caution · Synthetic liquid', product: 'Synthetic liquid', words: '20 mph wind at 9 AM. No spraying above 10 mph.' },
    { kind: 'stock', status: 'hold', label: 'Short: Synthetic liquid, 1 gal left, needs 2' },
    { kind: 'plan', status: 'hold', label: 'Plan blocked' },
  ]));
});

test('stock uses inventory units; an unselected conditional product is only a reminder (owner 2026-12-22)', () => {
  const enough = { ...line, planMix: { amount: 64, amountUnit: 'fl_oz' } };
  const optional = { ...line, selected: false, product: { ...product, id: 'optional', inventory_on_hand: 0 } };
  expect(dispatchReadiness({ ...base, lines: [enough, optional] }).issues).toEqual([{ kind: 'stock', status: 'low', label: 'Out, if needed: Synthetic liquid' }]);
});

test('a product repeated by an add-on uses the same selected line as its Job Card', () => {
  const enough = { ...line, planMix: { amount: 64, amountUnit: 'fl_oz' } };
  expect(dispatchReadiness({ ...base, lines: [enough, line] }).issues).toEqual([]);
  const conditional = { ...line, selected: false };
  expect(dispatchReadiness({ ...base, lines: [conditional, enough] }).issues).toEqual([]);
});

// Owner 2026-11-19: "Stock unverified" flags only a product with no stock count; a planned amount is the protocol's.
test('a product with no stock count reads Stock unverified', () => {
  for (const change of [{ inventory_on_hand: null }, { inventory_on_hand: null, inventory_unit: 'each' }]) {
    const result = dispatchReadiness({ ...base, lines: [{ ...line, product: { ...product, ...change } }] });
    expect(result.issues).toContainEqual({ kind: 'stock', status: 'unknown', label: 'Stock unverified' });
  }
  const counted = { ...line, planMix: { amount: 64, amountUnit: 'fl_oz' } };
  const uncounted = { ...line, planMix: null, product: { ...product, id: 'uncounted', inventory_on_hand: null } };
  expect(dispatchReadiness({ ...base, lines: [counted, uncounted] }).issues).toContainEqual({ kind: 'stock', status: 'unknown', label: 'Stock unverified' });
});

test('a counted product with no planned amount or an unconvertible unit raises no stock issue', () => {
  const stockIssues = (input) => dispatchReadiness({ ...base, lines: [input] }).issues.filter((issue) => issue.kind === 'stock');
  expect(stockIssues({ ...line, planMix: null })).toEqual([]);
  expect(stockIssues({ ...line, product: { ...product, inventory_unit: 'each' } })).toEqual([]);
  expect(stockIssues({ ...line, product: { ...product, inventory_unit: null } })).toEqual([]);
});

test('without a planned amount, a count at or under zero is red and the low mark is not (owner 2026-12-21)', () => {
  const stockIssues = (change) => dispatchReadiness({ ...base, lines: [{ ...line, planMix: null, product: { ...product, ...change } }] })
    .issues.filter((issue) => issue.kind === 'stock');
  expect(stockIssues({ inventory_on_hand: 0 })).toEqual([{ kind: 'stock', status: 'hold', label: 'Out of stock: Synthetic liquid' }]);
  expect(stockIssues({ inventory_on_hand: -38.25 })).toEqual([{ kind: 'stock', status: 'hold', label: 'Out of stock: Synthetic liquid' }]);
  expect(stockIssues({ inventory_on_hand: 1, low_stock_threshold: 2 })).toEqual([{ kind: 'stock', status: 'low', label: 'Low stock: Synthetic liquid, 1 gal left' }]);
});

describe('the stock label names the products (owner 2026-12-21)', () => {
  const jug = (name, onHand, change = {}) => ({ selected: true, planMix: null, product: { ...product, id: name, name, inventory_on_hand: onHand, inventory_unit: 'fl_oz', low_stock_threshold: 128, ...change } });
  const labels = (...lines) => dispatchReadiness({ ...base, lines }).issues.map((issue) => [issue.status, issue.label]);

  test('one low product carries what is left; a second shares the line; more are counted', () => {
    expect(labels(jug('Crosscheck', 128))).toEqual([['low', 'Low stock: Crosscheck, 128 fl oz left']]);
    expect(labels(jug('Crosscheck', 128), jug('Taurus', 20))).toEqual([['low', 'Low stock: Crosscheck, Taurus']]);
    expect(labels(jug('Crosscheck', 128), jug('Taurus', 20), jug('Tekko', 3), jug('Antapex', 1))).toEqual([['low', 'Low stock: Crosscheck, Taurus and 2 more']]);
    // A counted item has no unit word.
    expect(labels(jug('Bait gel', 3, { inventory_unit: 'each' }))).toEqual([['low', 'Low stock: Bait gel, 3 left']]);
  });

  test('out and short each get their line, and low stays quiet beside them', () => {
    const short = { ...jug('Celsius', 10), planMix: { amount: 25.25, amountUnit: 'fl_oz' } };
    expect(labels(jug('Taurus', 0), short, jug('Crosscheck', 128))).toEqual([
      ['hold', 'Out of stock: Taurus'],
      ['hold', 'Short: Celsius, 10 fl oz left, needs 25.25'],
    ]);
  });

  test('a product on two cards of one visit (a host line and an add-on) is named once', () => {
    expect(labels(jug('Snapshot', 0), { ...jug('Snapshot', 0), hosted: true, addOnKey: 'area_addon_bed' })).toEqual([['hold', 'Out of stock: Snapshot']]);
  });

  test('a visit with no planned amount is short when the jug cannot fill one 4-gallon tank', () => {
    const tank = (onHand, change) => ({ ...jug('Crosscheck', onHand), tankNeed: { amount: 2.5, unit: 'fl_oz' }, ...change });
    expect(labels(tank(1))).toEqual([['hold', 'Short: Crosscheck, 1 fl oz left, needs 2.5']]);
    // Exactly one tank is enough: low, not short.
    expect(labels(tank(2.5))).toEqual([['low', 'Low stock: Crosscheck, 2.5 fl oz left']]);
    expect(labels(tank(0))).toEqual([['hold', 'Out of stock: Crosscheck']]);
    // The plan's own amount decides when there is one, and an "if needed" product is only a reminder.
    expect(labels(tank(2, { planMix: { amount: 1.5, amountUnit: 'fl_oz' } }))).toEqual([['low', 'Low stock: Crosscheck, 2 fl oz left']]);
    expect(labels(tank(1, { selected: false }))).toEqual([['low', 'Low, if needed: Crosscheck, 1 fl oz left']]);
  });
});

test('another day says nothing about weather (owner 2026-12-21)', () => {
  const enough = { ...line, planMix: { amount: 64, amountUnit: 'fl_oz' } };
  const sprayCheck = { hold: false, verdicts: [{ verdict: 'unknown' }] };
  expect(dispatchReadiness({ ...base, lines: [enough], sprayCheck, isToday: false }).issues).toEqual([]);
  expect(dispatchReadiness({ ...base, lines: [enough], sprayCheck }).issues).toEqual([{ kind: 'weather', status: 'unknown', label: 'Weather unknown' }]);
});

describe('a lawn plan says why it lists nothing (owner 2026-12-21)', () => {
  const enough = { ...line, planMix: { amount: 64, amountUnit: 'fl_oz' } };
  const issues = (change) => dispatchReadiness({ ...base, lines: [], ...change }).issues;
  const blocks = [{ code: 'missing_lawn_area' }];

  test('the reason stands alone, in place of "No products resolved" and "Plan blocked"', () => {
    expect(issues({ blocks, lawnGrass: { state: 'missing', title: 'No lawn size on file' } }))
      .toEqual([{ kind: 'plan', status: 'hold', label: 'No lawn size on file' }]);
    expect(issues({ blocks: [{ code: 'alternate_address' }] })).toEqual([{ kind: 'plan', status: 'hold', label: 'Visit is at another address' }]);
  });

  test('a block with no known reason keeps today\'s wording', () => {
    expect(issues({ blocks: [{ code: 'plan_unavailable' }] }).map((issue) => issue.label)).toEqual(['No products resolved', 'Plan blocked']);
    expect(issues({ lines: [enough], blocks: [{ code: 'nitrogen_blackout' }], lawnGrass: { state: 'saved', title: null } }))
      .toEqual([{ kind: 'plan', status: 'hold', label: 'Plan blocked' }]);
  });

  test('the plan\'s own stock block is not said twice', () => {
    const empty = { ...enough, product: { ...product, inventory_on_hand: 0 } };
    expect(issues({ lines: [empty], blocks: [{ code: 'inventory_depleted' }] })).toEqual([{ kind: 'stock', status: 'hold', label: 'Out of stock: Synthetic liquid' }]);
    expect(issues({ lines: [empty], blocks: [{ code: 'inventory_depleted' }, { code: 'nitrogen_blackout' }] }).map((issue) => issue.label)).toEqual(['Out of stock: Synthetic liquid', 'Plan blocked']);
    // A stock block for a product the card does not carry still shows.
    expect(issues({ lines: [enough], blocks: [{ code: 'inventory_depleted' }] })).toEqual([{ kind: 'plan', status: 'hold', label: 'Plan blocked' }]);
  });
});

test('the rig is never a readiness issue; only a missing carrier from BOTH sources is, and only for an area-rate tank mix (owner ruling 2026-09-07)', () => {
  const dilution = { ...line, planMix: null, product: { ...product, default_rate_per_1000: null, default_rate: '1', default_unit: 'fl_oz/gal' } };
  const summary = (input, tank) => dispatchReadiness({ ...base, lines: [input], tank });
  const noCarrier = { calibrated: false, source: null };
  expect(summary(dilution, noCarrier).issues.some(issue => issue.kind === 'carrier')).toBe(false);
  expect(summary({ ...dilution, planMix: { ratePer1000: 2 } }, noCarrier).issues).toContainEqual({ kind: 'carrier', status: 'unknown', label: 'No carrier rate' });
  expect(summary({ ...dilution, planMix: { ratePer1000: 2 } }, { calibrated: true, source: 'protocol_default' }).issues.some(issue => issue.kind === 'carrier')).toBe(false);
});

describe('the phone row gets each low product by itself (owner 2026-12-22)', () => {
  const jug = (name, onHand, change = {}) => ({ selected: true, planMix: null, product: { ...product, id: name, name, inventory_on_hand: onHand, inventory_unit: 'fl_oz', low_stock_threshold: 128 }, ...change });
  const tiles = (...lines) => dispatchReadiness({ ...base, lines }).stock.map((tile) => [tile.name, tile.status, tile.note]);

  test('out and short come first and red, low says what is left, and enough is left out', () => {
    expect(tiles(jug('Crosscheck', 128), jug('Celsius', 10, { planMix: { amount: 25.25, amountUnit: 'fl_oz' } }), jug('Taurus', 0), jug('Plenty', 900))).toEqual([
      ['Celsius', 'hold', '10 fl oz left, needs 25.25'], ['Taurus', 'hold', 'Out of stock'], ['Crosscheck', 'low', 'Low stock, 128 fl oz left'],
    ]);
  });

  test('the bar is what is left against what is needed, else against four times the low mark', () => {
    const shares = (...lines) => dispatchReadiness({ ...base, lines }).stock.map((tile) => tile.share);
    expect(shares(jug('Taurus', 0))).toEqual([0]);
    expect(shares(jug('Celsius', 10, { planMix: { amount: 40, amountUnit: 'fl_oz' } }))).toEqual([0.25]);
    expect(shares(jug('Crosscheck', 128))).toEqual([0.25]);
    expect(shares(jug('Busy', 200, { outlook: { unit: 'fl_oz', onHand: 200, onOrder: 0, need: 400, lowAt: 64 } }))).toEqual([0.5]);
    expect(shares(jug('Blindside', 64, { selected: false }))).toEqual([0.125]);
  });

  test('an "if needed" product is never red, and one the visit also plans is said once', () => {
    expect(tiles(jug('Blindside', 0, { selected: false }))).toEqual([['Blindside', 'low', 'If needed: out of stock']]);
    expect(tiles(jug('Snapshot', 20), jug('Snapshot', 20, { hosted: true, addOnKey: 'area_addon_bed', selected: false }))).toEqual([['Snapshot', 'low', 'Low stock, 20 fl oz left']]);
    expect(tiles(jug('Snapshot', 0), jug('Snapshot', 0, { hosted: true, addOnKey: 'area_addon_bed' }))).toEqual([['Snapshot', 'hold', 'Out of stock']]);
  });
});

test('the Truck page lists each product once, with both applications added up in stock units', () => {
  const addOn = (planMix) => ({ ...line, hosted: true, addOnKey: 'bed', planMix });
  const products = (lines) => dispatchReadiness({ ...base, lines }).products;
  expect(products([line])).toEqual([{ productId: 'product', name: 'Synthetic liquid', need: 2, unit: 'gal' }]);
  expect(products([line, addOn({ amount: 64, amountUnit: 'fl_oz' })])).toEqual([expect.objectContaining({ need: 2.5 })]);
  expect(products([line, line])).toEqual([expect.objectContaining({ need: 2 })]);
  expect(products([line, addOn(null)])).toEqual([expect.objectContaining({ need: null })]);
  expect(products([{ ...line, selected: false }])).toEqual([]);
});

test('a one-time lawn visit nobody picked a treatment for is red (owner 2026-12-26)', () => {
  const issuesFor = (oneTimeLawn) => dispatchReadiness({ ...base, lines: [{ ...line, planMix: null }], facts: { serviceId: 'visit', oneTimeLawn } }).issues;
  expect(issuesFor({ treatment: null })).toEqual([{ kind: 'treatment', status: 'hold', label: 'No treatment picked' }]);
  expect(issuesFor({ treatment: 'weed' })).toEqual([]);
  expect(issuesFor(null)).toEqual([]);
});

describe('the lawn tank on the Truck page', () => {
  const liquid = (id, ratePer1000, carrier = 2, over = {}) => ({ selected: true, product: { ...product, id, name: id }, planMix: { ratePer1000, amount: ratePer1000 * 7.5, amountUnit: 'fl_oz', areaFactor: 1, treatedSqft: 7500, carrierGallons: carrier * 7.5, ...over } });
  const tanks = (lines, mixingOrder) => dispatchReadiness({ ...base, lines, mixingOrder }).tanks;

  test("each whole-lawn product is at the plan's own strength, in mixing order: 330 and 27.5 fl oz in 110 gal", () => {
    const [tank, ...others] = tanks([liquid('micros', 6), liquid('dithiopyr', 0.5)], [{ productId: 'dithiopyr', step: 1 }, { productId: 'micros', step: 2 }]);
    expect(others).toEqual([]);
    expect(tank).toEqual({ gallons: 15, products: [{ productId: 'dithiopyr', name: 'dithiopyr', perGallon: 0.25, unit: 'fl oz' }, { productId: 'micros', name: 'micros', perGallon: 3, unit: 'fl oz' }] });
    expect(tank.products.map(({ perGallon }) => perGallon * 110)).toEqual([27.5, 330]);
  });

  test('products sprayed in different amounts of water are never one tank', () => {
    expect(tanks([liquid('micros', 6), liquid('wettable', 0.4, 4)]).map(({ gallons, products }) => [gallons, products.map(({ name }) => name)])).toEqual([[15, ['micros']], [30, ['wettable']]]);
  });

  test('a spreader product, a spot, a step of its own, one not chosen and a lawn with no size stay out', () => {
    const granular = { ...liquid('fertilizer', 3), product: { ...product, id: 'g', application_method: 'granular' } };
    expect(tanks([granular, liquid('spot', 1, 2, { areaFactor: 0.1 }), { ...liquid('removal', 1), bermudaStep: true }, { ...liquid('optional', 1), selected: false }, liquid('unmeasured', 6, 2, { amount: null, carrierGallons: null, treatedSqft: null })])).toEqual([]);
  });
});
