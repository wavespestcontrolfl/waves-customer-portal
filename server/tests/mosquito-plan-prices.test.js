/**
 * Mosquito plan prices by lot size (owner 2026-12-25 "new prices", GATE_MOSQUITO_PLAN_PRICES): new quotes only. Quotes already made and
 * current customers keep the old prices.
 */
const { generateEstimate, priceMosquito, priceOneTimeMosquito } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals, savedLegacyMosquitoPlanPricesSignal } = require('../services/estimate-floor-signal-replay');

const HOME = { homeSqFt: 2000, stories: 1, propertyType: 'single_family' };
const input = (lotSqFt, extra = {}) => ({ ...HOME, lotSqFt, services: { mosquito: { tier: 'monthly12' } }, ...extra });
const line = (estimate) => estimate.lineItems.find((item) => item.service === 'mosquito');
const visits = (item) => Object.fromEntries(item.tiers.map((tier) => [tier.tier, tier.perVisit]));
const quote = (lotSqFt, extra) => line(generateEstimate(input(lotSqFt, extra)));
const OLD_10000 = { seasonal9: 77, monthly12: 69 };
const NEW_10000 = { seasonal9: 106, monthly12: 98 };

const gate = process.env.GATE_MOSQUITO_PLAN_PRICES;
beforeEach(() => { process.env.GATE_MOSQUITO_PLAN_PRICES = 'true'; });
afterAll(() => { if (gate === undefined) delete process.env.GATE_MOSQUITO_PLAN_PRICES; else process.env.GATE_MOSQUITO_PLAN_PRICES = gate; });

describe('a new quote', () => {
  test.each([
    [3000, 84, 76], [5000, 85, 77], [6000, 95, 87], [8000, 96, 88], [9000, 105, 97], [10000, 106, 98], [12000, 116, 108], [15000, 127, 119],
    [18000, 137, 130], [20000, 155, 148], [21780, 163, 157], [25000, 175, 168], [30000, 199, 190], [35000, 220, 211], [43560, 262, 250],
    [65340, 358, 343], [87120, 413, 413], // two acres: the one-time price ($413) is the most a visit costs
  ])('%i sq ft is $%i seasonal and $%i monthly', (lot, seasonal9, monthly12) => {
    expect(visits(quote(lot))).toEqual({ seasonal9, monthly12 });
  });

  test('a lot between two sizes is priced between them', () => {
    expect(visits(quote(11000))).toEqual({ seasonal9: 111, monthly12: 103 });
    expect(visits(priceMosquito({ lotSqFt: 1500 }, { tier: 'monthly12' }))).toEqual({ seasonal9: 84, monthly12: 76 });
  });

  test('water, trees, layout and pool still add their share, once', () => {
    expect(visits(quote(10000, { features: { nearWater: 'ON_PROPERTY', waterDistance: 'ON_PROPERTY' } }))).toEqual({ seasonal9: 117, monthly12: 108 });
    expect(visits(quote(18000, { features: { trees: 'moderate' } })).monthly12).toBe(137); // 130 x 1.05 = 136.5
  });

  test('never under the old price and never over the one-time price', () => {
    for (let lotSqFt = 1500; lotSqFt <= 87120; lotSqFt += 1070) {
      for (const features of [{}, { trees: 'heavy', complexity: 'complex', pool: true, nearWater: 'ON_PROPERTY', waterDistance: 'ON_PROPERTY' }]) {
        const property = { lotSqFt, homeSqFt: 2000, features };
        const fresh = visits(priceMosquito(property, { tier: 'monthly12' }));
        const old = visits(priceMosquito(property, { tier: 'monthly12', legacyMosquitoPlanPrices: true }));
        const oneTime = priceOneTimeMosquito(property).price;
        for (const program of ['seasonal9', 'monthly12']) {
          expect(fresh[program]).toBeGreaterThan(old[program]);
          expect(fresh[program]).toBeLessThanOrEqual(oneTime);
        }
      }
    }
  });

  test('past two acres it is the two-acre price plus $85 an acre', () => {
    expect(visits(quote(87120 + 43560))).toEqual({ seasonal9: 413 + 85, monthly12: 413 + 85 });
  });

  test('a cost or Settings change does not move the price', () => {
    const { MOSQUITO } = require('../services/pricing-engine/constants');
    const kept = [MOSQUITO.productCosts.polyzoneOz, MOSQUITO.basePrices.SMALL];
    MOSQUITO.productCosts.polyzoneOz *= 3; MOSQUITO.basePrices.SMALL = [200, 190];
    const moved = visits(quote(10000));
    [MOSQUITO.productCosts.polyzoneOz, MOSQUITO.basePrices.SMALL] = kept;
    expect(moved).toEqual(NEW_10000);
  });
});

describe('a quote already made', () => {
  const replay = (estData, extra = {}) => quote(10000, { ...savedFloorReplaySignals(estData), ...extra });
  const made = (live) => {
    process.env.GATE_MOSQUITO_PLAN_PRICES = String(live);
    const engine = generateEstimate(input(10000));
    process.env.GATE_MOSQUITO_PLAN_PRICES = 'true';
    return { engineInputs: input(10000), result: mapV1ToLegacyShape(engine), engineResult: engine };
  };
  const unstamped = (estData) => JSON.parse(JSON.stringify(estData, (key, value) => (key === 'legacyMosquitoPlanPrices' ? undefined : value)));

  test('keeps the old price on every plan it can switch to, stamped or not, whole or inputs only', () => {
    const before = made(false);
    expect(visits(line(before.engineResult))).toEqual(OLD_10000);
    for (const estData of [before, unstamped(before), { engineInputs: input(10000) }, { result: unstamped(before).result }, JSON.stringify(before)]) {
      expect(visits(replay(estData))).toEqual(OLD_10000);
    }
  });

  test('a quote made at the new price keeps it with the switch off', () => {
    const after = made(true);
    process.env.GATE_MOSQUITO_PLAN_PRICES = 'false';
    expect(visits(quote(10000))).toEqual(OLD_10000);
    expect(visits(replay(after))).toEqual(NEW_10000);
  });

  test('another service added keeps the old mosquito price; mosquito added to a quote without it is new', () => {
    expect(visits(replay(made(false), { addedServiceKeys: ['pest_control'] }))).toEqual(OLD_10000);
    const pestOnly = generateEstimate({ ...HOME, lotSqFt: 10000, services: { pest: { frequency: 'quarterly' } }, legacyMosquitoPlanPrices: true });
    const added = replay({ engineResult: pestOnly }, { addedServiceKeys: ['mosquito'] });
    expect(visits(added)).toEqual(NEW_10000);
    expect(added.legacyMosquitoPlanPrices).toBe(false);
  });

  test('the line decides over the estimate stamp, and a quote that never had mosquito pins nothing', () => {
    expect(savedLegacyMosquitoPlanPricesSignal({ engineResult: {
      pricingMetadata: { legacyMosquitoPlanPrices: true }, lineItems: [{ service: 'mosquito', perVisit: 98, annual: 1176, legacyMosquitoPlanPrices: false }],
    } })).toEqual({ legacyMosquitoPlanPrices: false });
    expect(savedLegacyMosquitoPlanPricesSignal({})).toEqual({ legacyMosquitoPlanPrices: undefined });
  });
});

test('one-time and commercial mosquito do not read the switch', () => {
  const others = () => {
    const oneTime = generateEstimate({ ...HOME, lotSqFt: 20000, services: { oneTimeMosquito: {} } }).lineItems;
    const commercial = generateEstimate({ ...HOME, lotSqFt: 20000, propertyType: 'commercial', services: { mosquito: { tier: 'monthly12' } } }).lineItems;
    return [...oneTime, ...commercial].map(({ service, price, annual }) => [service, price, annual]);
  };
  const on = others();
  process.env.GATE_MOSQUITO_PLAN_PRICES = 'false';
  expect(others()).toEqual(on);
  expect(on).toHaveLength(2);
});
