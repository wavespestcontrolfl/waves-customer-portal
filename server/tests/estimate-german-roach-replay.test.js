'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));

const { germanRoachSoldTerms, germanRoachReplayOverrides, soldAsTwoVisitCleanout } = require('../services/estimate-german-roach-replay');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
const { extractEngineInputs } = require('../routes/estimate-public');

// Owner 2026-12-26: a new home quote is $350 for two visits; "Restaurants and saved quotes stay as they are".
const inputs = (severity) => ({ homeSqFt: 2000, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services: { germanRoach: severity ? { severity } : {} } });
const OLD_LEVELS = [['light', 350, 2], ['moderate', 450, 3], ['heavy', 550, 4]];
const soldRow = (severity, price, visits) => ({
  service: 'german_roach', name: `German Roach Cleanout Service — ${visits} Visit Program`, price, total: price, visits, severity,
  pricingModel: 'german_roach_severity_tier_cleanout',
});
const saved = (severity, price, visits) => ({ engineInputs: inputs(severity), result: { oneTime: { items: [], specItems: [soldRow(severity, price, visits)] } } });
const cleanout = (result) => result.lineItems.find((line) => line.service === 'german_roach');
const mappedCleanout = (result) => [...(result.oneTime?.items || []), ...(result.oneTime?.specItems || [])].find((row) => row.service === 'german_roach');

// A quote with no cleanout sold on it: the one cockroach treatment, never a cleanout row.
const expectTreatment = (result) => {
  expect(cleanout(result)).toBeUndefined();
  expect(result.lineItems.find((line) => line.service === 'pest_initial_roach')).toMatchObject({ price: 350, treatments: 2, label: 'Cockroach Treatment Service', pricingModel: 'cockroach_flat' });
};

describe('a new home German roach quote', () => {
  test.each([undefined, 'light', 'low', 'moderate', 'medium', 'heavy', 'high', 'severe', 'bogus'])('severity %s is the $350 Cockroach Treatment', (severity) => {
    expectTreatment(generateEstimate(inputs(severity)));
  });
  test('sold terms posted inside the service options never price', () => {
    expectTreatment(generateEstimate({ ...inputs(), services: { germanRoach: { soldTerms: { price: 1, visits: 9 } } } }));
  });
});

describe('a saved German roach quote keeps what it was sold with', () => {
  test.each(OLD_LEVELS)('%s stays $%i with %i visits when the customer opens or accepts it', (severity, price, visits) => {
    const line = cleanout(generateEstimate(extractEngineInputs(saved(severity, price, visits))));
    expect(line).toMatchObject({ price, total: price, visits, severity, label: `German Roach Cleanout Service — ${visits} Visit Program` });
  });

  test.each(OLD_LEVELS)('%s stays $%i with %i visits when staff re-save it or it is replayed', async (severity, price, visits) => {
    const stored = saved(severity, price, visits);
    for (const deps of [{ replaySavedPricingKnobs: true }, { storedEstimateData: stored, storedEstimateRow: { status: 'draft', pricing_authority: 'SERVER' } }]) {
      const out = await serverRecomputeFromEstimateData(JSON.parse(JSON.stringify(stored)), {
        ...deps, needsSync: () => false, syncConstantsFromDB: async () => {},
      });
      expect(out.recomputed).toBe(true);
      expect(mappedCleanout(out.serverResult)).toMatchObject({ price, visits });
    }
  });

  test('the staff preview of a revision reads the same terms, and drops a posted copy', () => {
    const v1 = { ...inputs(), germanRoachReplay: { price: 1, visits: 1 } };
    applyUnchangedRevisionPricingKnobs(v1, saved('moderate', 450, 3), { status: 'sent' });
    expect(cleanout(generateEstimate(v1))).toMatchObject({ price: 450, visits: 3 });
    const fresh = { ...inputs(), germanRoachReplay: { price: 1, visits: 1 } };
    applyUnchangedRevisionPricingKnobs(fresh, null);
    expectTreatment(generateEstimate(fresh));
  });

  test('a technician walk-up preview over a saved quote reads the same terms, from a trusted row only', async () => {
    const { keepIntakePriceLists } = require('../services/estimate-tree-shrub-knob-replay');
    const db = require('../models/db');
    const preview = async (row) => {
      db.mockImplementationOnce(() => ({ where: () => ({ first: async () => ({ ...row, estimate_data: saved('heavy', 550, 4) }) }) }));
      const v1 = inputs();
      await keepIntakePriceLists(v1, 'e1');
      return generateEstimate(v1);
    };
    expect(cleanout(await preview({ status: 'draft', pricing_authority: 'SERVER' }))).toMatchObject({ price: 550, visits: 4 });
    expectTreatment(await preview({ status: 'draft', pricing_authority: 'CLIENT_FALLBACK' }));
  });

  test('an unsent draft the browser priced sets no price on a revision', async () => {
    const planted = saved('heavy', 888, 1);
    const row = { status: 'draft', pricing_authority: 'CLIENT_FALLBACK' };
    const v1 = inputs();
    applyUnchangedRevisionPricingKnobs(v1, planted, row);
    expectTreatment(generateEstimate(v1));
    const out = await serverRecomputeFromEstimateData(JSON.parse(JSON.stringify(planted)), {
      storedEstimateData: planted, storedEstimateRow: row, needsSync: () => false, syncConstantsFromDB: async () => {},
    });
    expect(mappedCleanout(out.serverResult)).toBeUndefined();
    expect(out.serverResult.oneTime.items).toContainEqual(expect.objectContaining({ service: 'pest_initial_roach', price: 350, treatments: 2 }));
  });

  test('a row with no severity (the program before the levels) keeps its own price and visits', () => {
    const stored = { engineInputs: inputs(), engineResult: { lineItems: [{ service: 'german_roach', name: 'German Roach Cleanout — 3 Visit Program', price: 421, total: 521 }] } };
    expect(germanRoachSoldTerms(stored)).toEqual({ price: 521, visits: 3, severity: null });
    expect(cleanout(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price: 521, total: 521, visits: 3 });
  });

  test.each([
    ['no service key', { name: 'German Roach Cleanout Service — 3 Visit Program', price: 450 }, 450, 3],
    ['the cockroach wording', { name: 'German Cockroach Cleanout — 4 Visit Program', price: 550 }, 550, 4],
    ['its price under amount', { name: 'German Roach Cleanout Service — 4 Visit Program', amount: 550 }, 550, 4],
    ['its visits in the detail', { service: 'german_roach', price: 500, detail: '3 visit program' }, 500, 3],
    ['its visits in the short detail', { service: 'german_roach', price: 500, det: 'Three visits, two weeks apart' }, 500, 3],
    ['its visits in the display name', { service: 'german_roach', price: 500, displayName: 'German Roach 4-Visit Cleanout' }, 500, 4],
  ])('an older row with %s keeps its price and visits', (_shape, row, price, visits) => {
    const stored = { engineInputs: inputs(), result: { oneTime: { items: [row] } } };
    expect(cleanout(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price, visits });
  });
  test('a first-visit knockdown or a restaurant row by name is not a home cleanout', () => {
    for (const row of [{ service: 'pest_initial_roach', name: 'Initial German Roach Knockdown', price: 450 }, { name: 'Commercial German Roach Cleanout', price: 650 }]) {
      expect(germanRoachSoldTerms({ result: { oneTime: { items: [row] } } })).toBeNull();
    }
  });

  test('a staff price raise is read under, so it is not added twice', () => {
    const raised = { ...soldRow('moderate', 500, 3), enginePrice: 450, engineTotal: 450 };
    expect(germanRoachSoldTerms({ result: { oneTime: { specItems: [raised] } } })).toMatchObject({ price: 450, visits: 3 });
  });

  test('inputs with no stored price keep the level they name; a parked or missing row takes the home price', () => {
    expect(germanRoachSoldTerms({ engineInputs: inputs('moderate') })).toEqual({ price: 450, visits: 3, severity: 'moderate' });
    expect(germanRoachSoldTerms({ engineInputs: inputs() })).toBeNull();
    for (const empty of [{ result: {} }, { engineResult: { lineItems: [] } }, { result: { oneTime: { items: [] } }, engineResult: {} }]) {
      const stored = { engineInputs: inputs('heavy'), ...empty };
      expect(cleanout(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price: 550, visits: 4 });
    }
    // A result that sold other services, or that the server repriced to nothing, says the cleanout was taken off.
    const pestOnly = { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', mo: 40, annual: 480 }] } };
    expect(germanRoachSoldTerms({ engineInputs: inputs('heavy'), result: pestOnly })).toBeNull();
    expect(germanRoachSoldTerms({ engineInputs: inputs('heavy'), result: {}, pricingAuthorityAtLock: 'SERVER' })).toBeNull();
    const parked = { engineInputs: inputs(), result: { oneTime: { specItems: [{ service: 'german_roach', price: null, quoteRequired: true }] } } };
    expect(germanRoachSoldTerms(parked)).toBeNull();
    expectTreatment(generateEstimate(extractEngineInputs(parked)));
  });

  test('a saved request that picked German roaches by type keeps its level, priced the way the request is read', async () => {
    const request = (options) => ({ engineRequest: { profile: { homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'Single Family' }, selectedServices: ['ROACH'], options } });
    const heavy = request({ roachType: 'GERMAN', germanRoachSeverity: 'heavy' });
    expect(germanRoachSoldTerms(heavy)).toEqual({ price: 550, visits: 4, severity: 'heavy' });
    expect(germanRoachSoldTerms(request({ roachType: 'GERMAN' }))).toBeNull();
    expect(germanRoachSoldTerms(request({ roachType: 'REGULAR', germanRoachSeverity: 'heavy' }))).toBeNull();
    const out = await serverRecomputeFromEstimateData(JSON.parse(JSON.stringify(heavy)), {
      replaySavedPricingKnobs: true, needsSync: () => false, syncConstantsFromDB: async () => {},
    });
    expect(mappedCleanout(out.serverResult)).toMatchObject({ price: 550, visits: 4 });
    const conn = (table) => ({ where: () => ({ first: async () => (table === 'estimates' ? { estimate_data: heavy } : { property_type: 'single_family' }) }) });
    expect(await soldAsTwoVisitCleanout(conn, { customer_id: 'c1', source_estimate_id: 'e1' })).toBe(false);
  });

  test('the key is always set, so a copy inside stored or posted inputs never prices', () => {
    const planted = { engineInputs: { ...inputs(), germanRoachReplay: { price: 1, visits: 1 } }, result: { oneTime: { items: [] } } };
    expect(germanRoachReplayOverrides(planted)).toHaveProperty('germanRoachReplay', undefined);
    expectTreatment(generateEstimate(extractEngineInputs(planted)));
    const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
    expect(sanitizeClientIdentityFields({ homeSqFt: 1, germanRoachReplay: { price: 1 } })).toEqual({ homeSqFt: 1 });
  });

  test('a new quote survives its own save and replay unchanged', () => {
    const mapped = mapV1ToLegacyShape(generateEstimate(inputs()));
    expectTreatment(generateEstimate(extractEngineInputs({ engineInputs: inputs(), result: mapped })));
  });

  test('a cleanout sold at the one price before it became Cockroach Treatment stays a cleanout', () => {
    const row = { ...soldRow(undefined, 350, 2), pricingModel: 'german_roach_flat_cleanout' };
    const line = cleanout(generateEstimate(extractEngineInputs({ engineInputs: inputs(), result: { oneTime: { items: [], specItems: [row] } } })));
    expect(line).toMatchObject({ price: 350, visits: 2, label: 'German Roach Cleanout Service — 2 Visit Program' });
  });

  test('a restaurant row never pins a home price', () => {
    expect(germanRoachSoldTerms({ result: { oneTime: { specItems: [{ service: 'german_roach', price: 650, visits: 4, isCommercial: true }] } } })).toBeNull();
  });
});

describe('which booked cleanout owes one free visit 2', () => {
  const conn = (rows) => (table) => ({ where: () => ({ first: async () => rows[table] || null }) });
  const visit = { customer_id: 'c1', source_estimate_id: 'e1', estimated_price: 350 };
  const estimate = (row) => ({ estimates: { estimate_data: { result: { oneTime: { specItems: [row] } } } } });

  test.each([['light', 350, 2, true], ['moderate', 450, 3, false], ['heavy', 550, 4, false]])('sold %s at $%i with %i visits: %s', async (severity, price, visits, owed) => {
    expect(await soldAsTwoVisitCleanout(conn(estimate(soldRow(severity, price, visits))), visit)).toBe(owed);
  });
  test('a linked estimate must prove two visits, whatever price the visit carries', async () => {
    const unpriced = { ...visit, estimated_price: null };
    const inputsOnly = (severity) => ({ estimates: { estimate_data: { engineInputs: inputs(severity) } }, customers: { property_type: 'single_family' } });
    expect(await soldAsTwoVisitCleanout(conn(inputsOnly('heavy')), unpriced)).toBe(false);
    expect(await soldAsTwoVisitCleanout(conn(inputsOnly()), unpriced)).toBe(true);
    expect(await soldAsTwoVisitCleanout(conn({ ...inputsOnly('light'), customers: { property_type: 'commercial' } }), unpriced)).toBe(false);
    expect(await soldAsTwoVisitCleanout(conn(estimate({ service: 'german_roach', price: null, quoteRequired: true })), unpriced)).toBe(false);
    expect(await soldAsTwoVisitCleanout(conn({ estimates: { estimate_data: { result: { oneTime: { items: [] } } } } }), visit)).toBe(false);
    expect(await soldAsTwoVisitCleanout(conn({}), visit)).toBe(false);
  });
  test('an inputs-only commercial quote owes none, whatever the customer record says', async () => {
    const rows = (extra) => ({ estimates: { estimate_data: { engineInputs: { ...inputs(), ...extra } } }, customers: { property_type: null } });
    expect(await soldAsTwoVisitCleanout(conn(rows({})), visit)).toBe(true);
    expect(await soldAsTwoVisitCleanout(conn(rows({ isCommercial: true })), visit)).toBe(false);
    for (const propertyType of ['commercial', 'restaurant']) expect(await soldAsTwoVisitCleanout(conn(rows({ propertyType })), visit)).toBe(false);
    const request = (propertyType) => ({ estimates: { estimate_data: { engineRequest: { profile: { propertyType }, options: { germanRoachCleanoutSelected: true } } } } });
    expect(await soldAsTwoVisitCleanout(conn(request('single_family')), visit)).toBe(true);
    expect(await soldAsTwoVisitCleanout(conn(request('restaurant')), visit)).toBe(false);
  });
  test('a row with no price yet, or a commercial one by any marker, owes none', async () => {
    for (const row of [{ quoteRequired: true, price: null }, { requiresCustomQuote: true }, { price: 0 }, { commercialPricingMode: 'auto_estimate' }]) {
      expect(await soldAsTwoVisitCleanout(conn(estimate({ service: 'german_roach', price: 350, visits: 2, ...row })), visit)).toBe(false);
    }
    const commercial = { estimates: { estimate_data: { isCommercial: true, result: { oneTime: { specItems: [soldRow('light', 350, 2)] } } } } };
    expect(await soldAsTwoVisitCleanout(conn(commercial), visit)).toBe(false);
  });
  test('a restaurant quote owes none, and neither does a cleanout with no quote, whatever its price', async () => {
    for (const row of [{ isCommercial: true }, { name: 'Commercial German Roach Cleanout — 2 Visit Program' }]) {
      expect(await soldAsTwoVisitCleanout(conn(estimate({ service: 'german_roach', price: 650, visits: 2, ...row })), visit)).toBe(false);
    }
    for (const price of [null, 0, 200, 350, 450]) {
      expect(await soldAsTwoVisitCleanout(conn({ customers: { property_type: 'single_family' } }), { customer_id: 'c1', estimated_price: price })).toBe(false);
    }
  });
});
