/** Approved annual-plan pricing and config, without an estimate selection path. */
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
const { TERMITE } = require('../services/pricing-engine/constants');
const { priceTermiteBait, termiteAnnualPlanFeeForStations } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { syncConstantsFromDB } = require('../services/pricing-engine/db-bridge');
const { validatePricingConfigData, normalizeIncomingConfigData } = require('../routes/admin-pricing-config');
const originalPlan = { ...TERMITE.annualPlan };
afterEach(() => { Object.assign(TERMITE.annualPlan, originalPlan); });

function planDb(data) {
  const db = (table) => {
    const query = {
      select: jest.fn(async () => (table === 'pricing_config' ? [{ config_key: 'termite_annual_plan', data }] : [])),
      orderBy: jest.fn(() => query),
      then: (resolve) => resolve([]),
    };
    return query;
  };
  db.schema = { hasTable: jest.fn(async () => true) };
  return db;
}

test('annual program prices approved setup and annual brackets with one visit', () => {
  const quote = (sqft) => priceTermiteBait({ homeSqFt: sqft, lotSqFt: 8000 }, { system: 'trelona', plan: 'annual_protection' });
  const twelve = quote(2000);
  expect(twelve).toMatchObject({ plan: 'annual_protection', stations: 12, annual: 299, perApp: 299, visitsPerYear: 1, ownership: 'plan', stationsOwnedBy: 'waves' });
  expect(twelve.installation).toMatchObject({ kind: 'setup', price: 360, retailValue: 522 });
  expect(twelve.setup).toMatchObject({ price: 360, tierDiscountable: false });
  expect(quote(3500)).toMatchObject({ stations: 16, annual: 349, installation: { price: 480 } });
  expect(termiteAnnualPlanFeeForStations(10)).toBe(249);
  expect(termiteAnnualPlanFeeForStations(21)).toBe(399);
});

test('a posted annual option remains quarterly with the gate unset in this pricing-only slice', () => {
  const priorGate = process.env.GATE_TERMITE_ANNUAL_PLAN;
  delete process.env.GATE_TERMITE_ANNUAL_PLAN;
  try {
    const result = generateEstimate({
      homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family',
      services: { termite: { system: 'trelona', plan: 'annual_protection' } },
    });
    const line = result.lineItems.find((item) => item.service === 'termite_bait');
    expect(line).toMatchObject({ plan: 'quarterly', visitsPerYear: 4, annual: 288, installation: { kind: 'install', price: 522 } });
  } finally {
    if (priorGate === undefined) delete process.env.GATE_TERMITE_ANNUAL_PLAN;
    else process.env.GATE_TERMITE_ANNUAL_PLAN = priorGate;
  }
});

test('captured annual knobs preserve a priced quote after live config moves', () => {
  const property = { homeSqFt: 2000, lotSqFt: 8000 };
  const before = priceTermiteBait(property, { system: 'trelona', plan: 'annual_protection' });
  Object.assign(TERMITE.annualPlan, { setupPerStation: 35, annualBase: 279, annualStep: 60 });
  const replay = priceTermiteBait(property, { system: 'trelona', plan: 'annual_protection', knobs: before.pricingKnobs });
  expect(replay.installation.price).toBe(before.installation.price);
  expect(replay.annual).toBe(before.annual);
  expect(priceTermiteBait(property, { system: 'trelona', plan: 'annual_protection' }).annual).toBe(339);
});

test('the two lowest matched prices come from Settings only: they sync, unset when removed, and typos are refused', async () => {
  expect(originalPlan).toMatchObject({ matchMinWithPest: null, matchMinAlone: null });
  await syncConstantsFromDB(planDb({ match_min_with_pest: 205, match_min_alone: 235 }));
  expect(TERMITE.annualPlan).toMatchObject({ matchMinWithPest: 205, matchMinAlone: 235 });
  await syncConstantsFromDB(planDb({ annual_base: 249 }));
  expect(TERMITE.annualPlan).toMatchObject({ matchMinWithPest: null, matchMinAlone: null });
  expect(validatePricingConfigData('termite_annual_plan', { match_min_with_pest: 205, match_min_alone: 235 }, null)).toEqual({ ok: true });
  for (const bad of [{ match_min_alone: 0 }, { match_min_with_pest: null }, { match_min_with_pest: 205.5, match_min_alone: 235 }, { matchMinAlone: 235 },
    // With pest above without it, or only one of the two: dropping pest would lower the price.
    { match_min_with_pest: 240, match_min_alone: 235 }, { match_min_alone: 235 }, { match_min_with_pest: 205 }]) {
    expect(validatePricingConfigData('termite_annual_plan', bad, null).ok).toBe(false);
  }
});

test('DB overlay resets removed knobs and the admin validator bounds edits', async () => {
  await expect(syncConstantsFromDB(planDb({ setup_per_station: 35, annual_base: 279, annual_step: 60, bracket_stations: 4, bracket_floor: 8 }))).resolves.toBe(true);
  expect(TERMITE.annualPlan).toMatchObject({ setupPerStation: 35, annualBase: 279, annualStep: 60, bracketStations: 4, bracketFloor: 8 });
  await expect(syncConstantsFromDB(planDb({ annual_base: 259 }))).resolves.toBe(true);
  expect(TERMITE.annualPlan).toMatchObject({ setupPerStation: 30, annualBase: 259, annualStep: 50, bracketStations: 5, bracketFloor: 10 });
  expect(normalizeIncomingConfigData('termite_annual_plan', { setupPerStation: 35 })).toEqual({ setup_per_station: 35 });
  expect(validatePricingConfigData('termite_annual_plan', { setup_per_station: 30, annual_base: 249, annual_step: 50, bracket_stations: 5, bracket_floor: 10 }, null)).toEqual({ ok: true });
  expect(validatePricingConfigData('termite_annual_plan', { annual_step: -1 }, null).ok).toBe(false);
  expect(validatePricingConfigData('termite_annual_plan', [], null).ok).toBe(false);
});

describe('sliding station setup (owner 2026-12-24: $30 each for the first 8, $27 for each after)', () => {
  const quoteFor = (stations, extra = {}) => priceTermiteBait(
    { homeSqFt: 2000, lotSqFt: 8000 },
    { system: 'trelona', plan: 'annual_monitoring', perimeterLF: stations * 20 - 12, ...extra },
  );
  const setupOf = (line) => [line.stations, line.installation.price];

  test.each([[8, 240, 240], [10, 294, 300], [12, 348, 360], [15, 429, 450], [18, 510, 540], [20, 564, 600]])(
    '%i stations: $%i with the setting on, $%i before it', (stations, sliding, flat) => {
      expect(setupOf(quoteFor(stations))).toEqual([stations, flat]);
      TERMITE.annualPlan.setupPerStationAfter = 27;
      const line = quoteFor(stations);
      expect(setupOf(line)).toEqual([stations, sliding]);
      expect(line.setup).toMatchObject({ price: sliding, perStation: 30, firstStations: 8, perStationAfter: 27 });
      expect(line.pricingKnobs).toMatchObject({ setupPerStation: 30, setupFirstStations: 8, setupPerStationAfter: 27 });
    },
  );

  // Both stored shapes: the raw engine line and the mapped envelope Admin saves.
  const saved = (line) => [
    { engineResult: { lineItems: [line] } },
    { result: { results: { tmBait: { sta: line.stations, ti: line.installation.price, plan: line.plan, pricingKnobs: line.pricingKnobs } } } },
  ].map((data) => JSON.parse(JSON.stringify(data)));
  const { termiteKnobSignalForReplay } = require('../services/estimate-tree-shrub-knob-replay');
  const replay = (data) => quoteFor(20, { knobs: termiteKnobSignalForReplay(data) });

  test('a quote sold before the slide replays $30 flat and its own yearly price after every setting moves', () => {
    const sold = quoteFor(20);
    delete sold.pricingKnobs.setupFirstStations;
    delete sold.pricingKnobs.setupPerStationAfter;
    Object.assign(TERMITE.annualPlan, { setupPerStationAfter: 27, annualStep: 10, bracketFloor: 8, bracketStations: 1 });
    expect([quoteFor(20).installation.price, quoteFor(20).annual]).toEqual([564, 369]);
    for (const data of saved(sold)) {
      expect([replay(data).installation.price, replay(data).annual]).toEqual([600, 349]);
    }
  });

  test('a quote sold on the slide keeps it after the settings go back to flat', () => {
    TERMITE.annualPlan.setupPerStationAfter = 27;
    const sold = quoteFor(20);
    Object.assign(TERMITE.annualPlan, originalPlan);
    for (const data of saved(sold)) expect(replay(data).installation.price).toBe(564);
  });

  test('a yearly stamp missing any key takes the code default, never the live setting', () => {
    Object.assign(TERMITE.annualPlan, { setupPerStation: 35, setupPerStationAfter: 27, annualBase: 279, annualStep: 10, bracketFloor: 8, bracketStations: 1 });
    for (const knobs of [{}, { plan: 'annual_monitoring' }, { plan: 'annual_monitoring', annualStep: null, bracketFloor: null, setupPerStationAfter: null }]) {
      const line = quoteFor(20, { knobs: { ...knobs, ...(knobs.plan ? { system: 'trelona', stationCost: 24, spacingFt: 20, lineAllowanceFt: 12 } : {}) } });
      expect(line.annual).toBe(termiteAnnualPlanFeeForStations(line.stations, { annualBase: 249, annualStep: 50, bracketStations: 5, bracketFloor: 10 }));
      expect(line.installation.price).toBe(line.stations * 30);
    }
  });

  test.each([
    ['no first rate', { setupPerStation: undefined }], ['a garbled first rate', { setupPerStation: 'x' }],
    ['no first-station count', { setupFirstStations: undefined }], ['a garbled count', { setupFirstStations: 'eight' }],
    ['no second rate', { setupPerStationAfter: undefined }], ['a true second rate', { setupPerStationAfter: true }],
    ['a text second rate', { setupPerStationAfter: '27' }], ['a blank second rate', { setupPerStationAfter: '' }],
  ])('a stamp with %s replays flat, never half a slide', (_name, broken) => {
    const stamp = { ...quoteFor(20).pricingKnobs, setupPerStation: 30, setupFirstStations: 8, setupPerStationAfter: 27 };
    expect(quoteFor(20, { knobs: stamp }).installation.price).toBe(564);
    expect(quoteFor(20, { knobs: { ...stamp, ...broken } }).installation.price).toBe(600);
  });

  test('Settings: the two new values sync, reset when removed, and refuse 0 and blanks', async () => {
    await syncConstantsFromDB(planDb({ setup_per_station: 30, setup_first_stations: 8, setup_per_station_after: 27 }));
    expect(TERMITE.annualPlan).toMatchObject({ setupFirstStations: 8, setupPerStationAfter: 27 });
    await syncConstantsFromDB(planDb({ setup_per_station: 35 }));
    expect(TERMITE.annualPlan.setupPerStationAfter).toBeNull();
    expect(quoteFor(20).installation.price).toBe(700);
    expect(validatePricingConfigData('termite_annual_plan', { setup_first_stations: 8, setup_per_station_after: 27 }, null)).toEqual({ ok: true });
    for (const bad of [{ setup_first_stations: 0 }, { setup_first_stations: 8.0000000001 }, { setup_per_station_after: 0 }, { setup_per_station_after: null }, { setup_per_station_after: '' }, { setupPerStationAfter: 27 }]) {
      expect(validatePricingConfigData('termite_annual_plan', bad, null).ok).toBe(false);
    }
    expect(normalizeIncomingConfigData('termite_annual_plan', { setupPerStationAfter: 27 })).toEqual({ setup_per_station_after: 27 });
  });

  test('the setup line names both rates only when a station pays the second one', () => {
    const { termiteInstallDetailText } = require('../services/pricing-engine/line-price-raises');
    expect(termiteInstallDetailText(quoteFor(12), true)).toBe('12 stations · $30 per station · Waves-owned');
    TERMITE.annualPlan.setupPerStationAfter = 27;
    expect(termiteInstallDetailText(quoteFor(12), true)).toBe('12 stations · $30 each for the first 8, $27 for each after · Waves-owned');
    expect(termiteInstallDetailText(quoteFor(8), true)).toBe('8 stations · $30 per station · Waves-owned');
  });
});
