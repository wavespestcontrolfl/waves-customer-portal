/**
 * Mosquito plan prices by lot size (owner 2026-12-25 "new prices", GATE_MOSQUITO_PLAN_PRICES): new quotes only. Quotes already made and
 * current customers keep the old prices.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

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

  test('the line shows the table price and the yard factor it charged, a Settings factor with a fraction included', () => {
    const { MOSQUITO } = require('../services/pricing-engine/constants');
    const line = quote(10000, { features: { trees: 'moderate' } });
    expect([line.tier, line.basePrice, line.pressureMultiplier]).toEqual([line.tier, line.tier === 'monthly12' ? 98 : 106, 1.05]);
    // The same 15% made two ways is one price.
    expect([{ trees: 'heavy' }, { trees: 'moderate', complexity: 'complex' }].map((features) => visits(quote(30000, { features })).monthly12)).toEqual([219, 219]);
    const kept = MOSQUITO.pressureFactors.trees_moderate;
    MOSQUITO.pressureFactors.trees_moderate = 0.075;
    try {
      expect(visits(quote(20000, { features: { trees: 'moderate' } })).monthly12).toBe(159); // 148 x 1.075 = 159.1
    } finally {
      MOSQUITO.pressureFactors.trees_moderate = kept;
    }
  });

  test('water, trees, layout and pool still add their share, once', () => {
    expect(visits(quote(10000, { features: { nearWater: 'ON_PROPERTY', waterDistance: 'ON_PROPERTY' } }))).toEqual({ seasonal9: 117, monthly12: 108 });
    expect(visits(quote(18000, { features: { trees: 'moderate' } })).monthly12).toBe(137); // 130 x 1.05 = 136.5
  });

  test('a yard is held for staff at the cap on its own factor, not on the lot size the table already prices', () => {
    const { MOSQUITO } = require('../services/pricing-engine/constants');
    const kept = MOSQUITO.pressureCap;
    MOSQUITO.pressureCap = 1.2;
    try {
      const held = (extra) => quote(30000, { features: { trees: 'heavy' }, ...extra }).manualReviewReasons || [];
      expect(held()).not.toContain('pressure_cap_reached');
      expect(held({ features: { trees: 'heavy', complexity: 'complex' } })).toContain('pressure_cap_reached');
    } finally {
      MOSQUITO.pressureCap = kept;
    }
  });

  test('never under the old price and never over the one-time price', () => {
    for (let lotSqFt = 1500; lotSqFt < 199000; lotSqFt += 1070) { // on past two acres, where $85 an acre starts slower than the one-time price's steps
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
    expect(visits(quote(90000))).toEqual({ seasonal9: 413, monthly12: 413 }); // 419, held to the one-time price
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

  test('a staff revision keeps the price list of the mosquito plan it holds, either way the switch goes, and prices added mosquito new', () => {
    const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
    const revised = (estData, posted = {}) => visits(line(generateEstimate(
      applyUnchangedRevisionPricingKnobs({ ...input(10000), ...posted }, estData, { status: 'sent', pricing_authority: 'SERVER' }))));
    const technician = { operatorAdjustmentsAllowed: false };
    const [before, after] = [made(false), made(true)];
    const pest = { ...HOME, lotSqFt: 10000, services: { pest: { frequency: 'quarterly' } }, legacyMosquitoPlanPrices: true };
    const { recurring, results } = unstamped(before).result;
    const named = (name) => ({ result: { recurring: { ...recurring, services: [{ name, mo: 69 }] } } });
    const oldest = [{ result: { recurring } }, { result: { results: { mq: results.mq } } }, named('Monthly Mosquito Program (12 visits)'), named('Seasonal Mosquito Program (9 visits)'),
      { result: { results: { recurring: { services: [{ name: 'Mosquito', mo: 69 }] } } } },
      ...[{ services: [{ key: 'mosquito' }], frequencies: [{ monthly: 69 }] }, { services: [{ key: 'bundle', isRecurring: true, memberKeys: ['pest_control', 'mosquito'] }], frequencies: [{ monthly: 120 }] }, { frequencies: [{ monthly: 69, included: [{ label: 'Monthly Mosquito Program (12 visits)' }] }] }]
        .map((pricingBundle) => ({ sendSnapshot: { pricingBundle } }))];
    for (const kept of [before, unstamped(before), ...oldest]) {
      expect(revised(kept, { legacyMosquitoPlanPrices: false })).toEqual(OLD_10000);
      expect(revised(kept, technician)).toEqual(OLD_10000);
    }
    expect(visits(quote(10000, { ...technician, legacyMosquitoPlanPrices: true }))).toEqual(NEW_10000);
    // One-time mosquito work on the saved page is not a plan.
    for (const page of [{ services: [{ key: 'mosquito', isRecurring: false }], oneTimeTotal: 150 }, { frequencies: [{ monthly: 60, included: [{ key: 'one_time_mosquito', label: 'One-time mosquito treatment' }] }] }]) {
      expect(revised({ sendSnapshot: { pricingBundle: page } })).toEqual(NEW_10000);
    }
    expect(revised({ engineInputs: pest, engineResult: generateEstimate(pest) })).toEqual(NEW_10000);
    process.env.GATE_MOSQUITO_PLAN_PRICES = 'false';
    expect(revised(after)).toEqual(NEW_10000);
    expect(revised(after, technician)).toEqual(NEW_10000);
  });

  test('a technician\'s walk-up preview shows the price its save will keep', async () => {
    const db = require('../models/db');
    const { keepIntakePriceLists } = require('../services/estimate-tree-shrub-knob-replay');
    const preview = async (row, id = 'est-1') => {
      db.mockImplementation(() => { const q = { where: () => q, first: async () => row }; return q; });
      const posted = { ...input(10000), operatorAdjustmentsAllowed: false };
      await keepIntakePriceLists(posted, id);
      return visits(line(generateEstimate(posted)));
    };
    const saved = { status: 'draft', pricing_authority: 'SERVER', estimate_data: made(false) };
    expect(await preview(saved)).toEqual(OLD_10000);
    expect(await preview({ ...saved, pricing_authority: 'CLIENT_FALLBACK' })).toEqual(NEW_10000);
    expect(await preview(saved, null)).toEqual(NEW_10000);
  });

  test('the line decides over the estimate stamp, and a quote that never had mosquito pins nothing', () => {
    expect(savedLegacyMosquitoPlanPricesSignal({ engineResult: {
      pricingMetadata: { legacyMosquitoPlanPrices: true }, lineItems: [{ service: 'mosquito', perVisit: 98, annual: 1176, legacyMosquitoPlanPrices: false }],
    } })).toEqual({ legacyMosquitoPlanPrices: false });
    expect(savedLegacyMosquitoPlanPricesSignal({})).toEqual({ legacyMosquitoPlanPrices: undefined });
  });
});

describe('every path a sent quote or a current customer takes', () => {
  const { extractEngineInputs, invalidateSendSnapshotPricingBundle } = require('../routes/estimate-public');
  const reopened = (estData) => visits(line(generateEstimate(extractEngineInputs(estData))));
  const sold = () => ({ engineInputs: input(10000) }); // no stamp: made before these prices

  test('opened, resent, or with its saved page dropped, an old quote keeps its price', async () => {
    const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
    expect(reopened(sold())).toEqual(OLD_10000);
    expect(reopened({ ...sold(), engineInputs: { ...input(10000), operatorAdjustmentsAllowed: false } })).toEqual(OLD_10000); // a technician's quote
    const dropped = { ...sold(), sendSnapshot: { pricingBundle: { frequencies: [] } } };
    invalidateSendSnapshotPricingBundle(dropped);
    expect(reopened(dropped)).toEqual(OLD_10000);
    const sent = await buildEstimateSendSnapshot({ id: 'est-1', status: 'sending', estimate_data: sold() }, () => new Date('2026-12-26T12:00:00Z'), { delivered: false });
    expect(sent.sendSnapshot.legacyMosquitoPlanPrices).toBe(true);
    expect(reopened({ ...sold(), sendSnapshot: sent.sendSnapshot })).toEqual(OLD_10000);
  });

  test('mosquito a customer adds to a technician quote takes today\'s price; mosquito already on it keeps its own', async () => {
    const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
    const estData = { engineInputs: { ...input(10000), operatorAdjustmentsAllowed: false } };
    const generated = [];
    const reprice = async (addedServiceKeys) => {
      const out = await serverRecomputeFromEstimateData(JSON.parse(JSON.stringify(estData)), {
        replaySavedPricingKnobs: true, addedServiceKeys, needsSync: () => false, withTrustedCatalogPricing: async (value) => value,
        generateEstimate: (value) => { generated.push(generateEstimate(value)); return generated[generated.length - 1]; },
      });
      expect(out.recomputed).toBe(true);
      return visits(line(generated.pop()));
    };
    expect(await reprice([])).toEqual(OLD_10000);
    expect(await reprice(['mosquito'])).toEqual(NEW_10000);
  });

  test('a new quote sent at the new price is stamped with it', async () => {
    const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
    const fresh = { engineInputs: input(10000), engineResult: generateEstimate(input(10000)) };
    const sent = await buildEstimateSendSnapshot({ id: 'est-2', status: 'sending', estimate_data: fresh }, () => new Date('2026-12-26T12:00:00Z'), { delivered: false });
    expect(sent.sendSnapshot.legacyMosquitoPlanPrices).toBe(false);
    process.env.GATE_MOSQUITO_PLAN_PRICES = 'false';
    expect(reopened({ engineInputs: input(10000), sendSnapshot: sent.sendSnapshot })).toEqual(NEW_10000);
  });

  test('the yearly rate review compares a customer with the prices they bought from', async () => {
    const { replayEstimate } = require('../services/rate-review')._private;
    const deps = { pricingEngine: { generateEstimate }, engineSynced: true, translateV2CallToV1Input: null };
    const review = async (estData) => visits(line((await replayEstimate({ id: 'e', estimate_data: estData }, { familyKey: 'mosquito', cadence: 'monthly' }, deps)).result));
    expect(await review(sold())).toEqual(OLD_10000);
    expect(await review({ ...sold(), engineResult: generateEstimate(input(10000)) })).toEqual(NEW_10000);
  });
});

describe('the price answers in the customer app', () => {
  const { buildCustomerPricingResponse } = require('../services/customer-pricing-ai');
  const nextMonth = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const customer = {
    id: 'cust-1', active: true, waveguard_tier: 'Bronze', monthly_rate: 55, property_sqft: 2200, lot_sqft: 10000, lawn_type: 'St. Augustine',
    address_line1: '123 Gulf Dr', city: 'Sarasota', state: 'FL', zip: '34236',
  };
  const db = (serviceType, soldEstimate) => (table) => {
    const rows = { 'scheduled_services as visit': soldEstimate ? [{ estimate_data: soldEstimate }] : [], customers: [customer], scheduled_services: [{ id: 'v1', service_type: serviceType, scheduled_date: nextMonth, status: 'scheduled', is_recurring: true }] }[table] || [];
    const q = { select: () => rows, limit: () => rows, first: () => rows[0] || null, columnInfo: () => (table === 'scheduled_services' ? { is_recurring: {} } : {}) };
    for (const chained of ['where', 'whereNotIn', 'orWhereNull', 'leftJoin', 'joinRaw', 'whereIn', 'orderBy']) q[chained] = () => q;
    return q;
  };
  const ask = async (owned, prompt, live, soldEstimate) => {
    process.env.GATE_MOSQUITO_PLAN_PRICES = String(live);
    return (await buildCustomerPricingResponse({ db: db(owned, soldEstimate), propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }), prompt, customer })).options;
  };

  test('a current mosquito customer adding pest sees the same numbers with the switch on or off', async () => {
    const off = await ask('Mosquito Control', 'I am interested in adding pest control', false);
    expect(off.length).toBeGreaterThan(0);
    expect(await ask('Mosquito Control', 'I am interested in adding pest control', true)).toEqual(off);
  });

  test('a mosquito customer is modeled on the price list the plan was sold from', async () => {
    process.env.GATE_MOSQUITO_PLAN_PRICES = 'true';
    const spy = jest.spyOn(require('../services/pricing-engine'), 'generateEstimate');
    const modeled = async (soldEstimate) => {
      spy.mockClear();
      await ask('Mosquito Control', 'I am interested in adding pest control', true, soldEstimate);
      return [...new Set(spy.mock.calls.map(([input]) => input.legacyMosquitoPlanPrices))];
    };
    const sold = (legacy) => ({ result: generateEstimate({ ...HOME, lotSqFt: 10000, legacyMosquitoPlanPrices: legacy, services: { mosquito: { tier: 'monthly12' } } }) });
    expect(await modeled(sold(false))).toEqual([false]);
    expect(await modeled(sold(true))).toEqual([true]);
    expect(await modeled(undefined)).toEqual([true]);
    spy.mockRestore();
  });

  test('a pest customer asking for mosquito sees the new price', async () => {
    const monthly = async (live) => (await ask('Quarterly Pest Control', 'I am interested in adding mosquito service', live)).find((o) => o.serviceKey === 'mosquito').monthly;
    expect(await monthly(true)).toBeGreaterThan(await monthly(false));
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
