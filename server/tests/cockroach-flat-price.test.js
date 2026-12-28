'use strict';

// Owner 2026-12-27 "Just do the 350 for now": a new stand-alone cockroach treatment for a home is $350 for two visits, any home
// size. A saved quote keeps the price it was made at. The first-visit fee a pest plan adds did not change.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));

const { cockroachSoldTerms, germanRoachReplayOverrides } = require('../services/estimate-german-roach-replay');
const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { extractEngineInputs } = require('../routes/estimate-public');

const inputs = (homeSqFt = 2000, treatment = {}) => ({
  homeSqFt, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services: { pestInitialRoach: { roachType: 'regular', ...treatment } },
});
const lineOf = (result) => result.lineItems.find((line) => line.service === 'pest_initial_roach');
const mappedLine = (result) => [...(result.oneTime?.items || []), ...(result.oneTime?.specItems || [])].find((row) => row.service === 'pest_initial_roach');
const oldRow = (price, extra = {}) => ({ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price, bracketPrice: price, footprintUsed: 2000, standalone: true, roachType: 'regular', treatments: 2, ...extra });
const saved = (homeSqFt, price, extra) => ({ engineInputs: inputs(homeSqFt), result: { oneTime: { items: [oldRow(price, extra)] } } });
const OLD = [[1200, 202.5], [2000, 239], [3200, 289]];

describe('a new cockroach treatment for a home', () => {
  test.each([900, 2000, 3200, 9000])('%i sq ft is $350 for two visits, with nothing to review', (homeSqFt) => {
    expect(lineOf(generateEstimate(inputs(homeSqFt)))).toMatchObject({ price: 350, bracketPrice: 350, treatments: 2, requiresManualReview: false, manualReviewReasons: [], warnings: [] });
  });
  test('is the one thing a home is sold for German roaches too', () => {
    const german = generateEstimate({ ...inputs(), services: { germanRoach: {} } });
    const { source: _a, ...sold } = lineOf(german);
    const { source: _b, ...native } = lineOf(generateEstimate(inputs()));
    expect(sold).toEqual(native);
    expect(german.lineItems.some((line) => line.service === 'german_roach')).toBe(false);
    expect(sold).toMatchObject({ label: 'Cockroach Treatment Service', price: 350, treatments: 2, catalogServiceKey: 'cockroach_control' });
    // Gel bait is optional, so the quote does not promise it.
    expect(sold.detail).toMatch(/German roaches/);
    expect(sold.detail).not.toMatch(/bait|monitor/i);
  });
  test('asked for under both names, it is on the quote once', () => {
    const both = generateEstimate({ ...inputs(), services: { germanRoach: {}, pestInitialRoach: { roachType: 'regular' } } });
    expect(both.lineItems.filter((line) => line.service === 'pest_initial_roach')).toHaveLength(1);
  });
  test('beside a pest plan that already has a roach fee, the office is asked to look', () => {
    for (const roachType of ['german', 'regular']) {
      const both = generateEstimate({ ...inputs(), services: { pest: { frequency: 'quarterly', roachType }, germanRoach: {} } });
      expect(both.lineItems.find((line) => line.standalone).requiresManualReview).toBe(true);
    }
  });
  test('a saved cleanout beside a native-roach plan gains no new check', () => {
    const replayed = generateEstimate({ ...inputs(), germanRoachReplay: { price: 350, visits: 2 }, services: { pest: { frequency: 'quarterly', roachType: 'regular' }, germanRoach: {} } });
    expect(replayed.lineItems.find((line) => line.service === 'german_roach')).toMatchObject({ price: 350 });
    expect(replayed.pricingMetadata.manualReviewReasons || []).not.toContain('german_roach_initial_and_cleanout_both_selected');
  });
  test('an unmeasured home gets the price', () => {
    expect(lineOf(generateEstimate({ ...inputs(), buildingSizeMeasured: false }))).toMatchObject({ price: 350, requiresManualReview: false });
  });
  test('a price typed by the office still wins', () => {
    expect(lineOf(generateEstimate(inputs(2000, { priceOverride: 300 })))).toMatchObject({ price: 300, bracketPrice: 350, priceOverridden: true });
  });
  test('sold terms posted inside the service options never price', () => {
    expect(lineOf(generateEstimate(inputs(2000, { soldTerms: { price: 1 } }))).price).toBe(350);
  });
  test('a business still goes to the office for a price', () => {
    const line = lineOf(generateEstimate({ ...inputs(), propertyType: 'commercial', isCommercial: true }));
    expect(line).toBeUndefined();
  });
  test('the first-visit fee a pest plan adds keeps its price by size', () => {
    const fee = (homeSqFt, roachType) => lineOf(generateEstimate({ ...inputs(homeSqFt), services: { pest: { frequency: 'quarterly', roachType } } })).price;
    expect(OLD.map(([homeSqFt]) => fee(homeSqFt, 'regular'))).toEqual([119, 139, 169]);
    expect(OLD.map(([homeSqFt]) => fee(homeSqFt, 'german'))).toEqual([169, 199, 249]);
  });
});

describe('a saved cockroach quote keeps its price', () => {
  test.each(OLD)('%i sq ft stays $%d when the customer opens or accepts it', (homeSqFt, price) => {
    expect(lineOf(generateEstimate(extractEngineInputs(saved(homeSqFt, price))))).toMatchObject({ price, treatments: 2 });
  });
  test.each(OLD)('%i sq ft stays $%d when staff re-save it or it is replayed', async (homeSqFt, price) => {
    const stored = saved(homeSqFt, price);
    for (const deps of [{ replaySavedPricingKnobs: true }, { storedEstimateData: stored, storedEstimateRow: { status: 'sent' } }]) {
      const out = await serverRecomputeFromEstimateData(JSON.parse(JSON.stringify(stored)), { ...deps, needsSync: () => false, syncConstantsFromDB: async () => {} });
      expect(mappedLine(out.serverResult).price).toBe(price);
    }
  });
  test('a website quote, whose rows keep only a name and a price, stays as sold', () => {
    const stored = { engineInputs: inputs(), engineResult: { lineItems: [{ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price: 239 }] } };
    expect(lineOf(generateEstimate(extractEngineInputs(stored))).price).toBe(239);
  });
  test('a quote that kept only its inputs prices by size as before', () => {
    for (const [homeSqFt, price] of OLD) expect(lineOf(generateEstimate(extractEngineInputs({ engineInputs: inputs(homeSqFt) }))).price).toBe(price);
    const request = { engineRequest: { selectedServices: ['ROACH'], options: { roachType: 'REGULAR' } } };
    expect(cockroachSoldTerms(request)).toEqual({ sized: true });
    expect(cockroachSoldTerms({ engineRequest: { selectedServices: ['ROACH'], options: { roachType: 'GERMAN' } } })).toBeNull();
  });
  test('an office price on an old quote stays, and taking it off goes back to the old list price', () => {
    const stored = saved(2000, 200, { bracketPrice: 239, priceOverridden: true });
    expect(cockroachSoldTerms(stored)).toEqual({ price: 239, sized: true });
    stored.engineInputs = inputs(2000, { priceOverride: 200 });
    expect(lineOf(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price: 200, bracketPrice: 239 });
  });
  test('a new quote survives its own save and replay unchanged', () => {
    const mapped = mapV1ToLegacyShape(generateEstimate(inputs(3200)));
    expect(lineOf(generateEstimate(extractEngineInputs({ engineInputs: inputs(3200), result: mapped })))).toMatchObject({ price: 350, treatments: 2 });
  });
  test('an unmeasured home is not held for its size on any replay of a new quote', async () => {
    const unmeasured = { ...inputs(), buildingSizeMeasured: false };
    const mapped = mapV1ToLegacyShape(generateEstimate(unmeasured));
    const compact = { lineItems: [{ service: 'pest_initial_roach', name: 'Cockroach Treatment Service', price: 350 }] };
    for (const stored of [{ engineInputs: unmeasured, result: mapped }, { engineInputs: unmeasured, engineResult: compact }]) {
      expect(lineOf(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price: 350, requiresManualReview: false, manualReviewReasons: [] });
    }
    const out = await serverRecomputeFromEstimateData({ engineInputs: unmeasured, result: mapped }, { replaySavedPricingKnobs: true, needsSync: () => false, syncConstantsFromDB: async () => {} });
    expect(mappedLine(out.serverResult)).toMatchObject({ price: 350, requiresManualReview: false });
  });
  test('a quote sold by size with a guessed size keeps its review', () => {
    const stored = { engineInputs: { ...inputs(), buildingSizeMeasured: false }, result: { oneTime: { items: [oldRow(239)] } } };
    expect(lineOf(generateEstimate(extractEngineInputs(stored)))).toMatchObject({ price: 239, requiresManualReview: true });
  });
  test("a pest plan's first-visit fee never sets the price of a treatment added later", () => {
    const plan = { engineInputs: { ...inputs(), services: { pest: { frequency: 'quarterly', roachType: 'regular' } } } };
    for (const row of [oldRow(139, { standalone: false, autoFiredFromRecurringPest: true }), { service: 'pest_initial_roach', price: 139 }]) {
      expect(cockroachSoldTerms({ ...plan, result: { oneTime: { items: [row] } } })).toBeNull();
    }
  });
  test('a posted copy of the sold price never prices', () => {
    expect(sanitizeClientIdentityFields({ homeSqFt: 1, cockroachReplay: { price: 1 } })).toEqual({ homeSqFt: 1 });
    expect(germanRoachReplayOverrides({ engineInputs: { homeSqFt: 1, services: {}, cockroachReplay: { price: 1 } } })).toHaveProperty('cockroachReplay', undefined);
    const fresh = { ...inputs(), cockroachReplay: { price: 1 } };
    applyUnchangedRevisionPricingKnobs(fresh, null);
    expect(lineOf(generateEstimate(fresh)).price).toBe(350);
  });
});
