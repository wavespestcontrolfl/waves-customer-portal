/**
 * A customer already on a plan pays at least $149 for a one-time pest or mosquito visit (owner 2026-12-28), new quotes only. Everyone else,
 * and every quote already made, keeps the $199 minimum.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals } = require('../services/estimate-floor-signal-replay');
const { extractEngineInputs, invalidateSendSnapshotPricingBundle } = require('../routes/estimate-public');
const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');

const GATE = 'GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP';
const gateBefore = process.env[GATE];
beforeEach(() => { process.env[GATE] = 'true'; });
afterAll(() => { if (gateBefore === undefined) delete process.env[GATE]; else process.env[GATE] = gateBefore; });

const MEMBER = { priorQualifyingServices: ['pest_control'], recurringCustomer: true };
const OLD = { legacyOneTimePestMin199: true, legacyOneTimeMosquitoMin199: true };
const BOTH = { oneTimePest: {}, oneTimeMosquito: {} };
const input = (services, extra = {}) => ({
  homeSqFt: 2000, footprint: 2000, lotSqFt: 7000, stories: 1, propertyType: 'single_family', services, ...extra,
});
const prices = (estimate) => ['one_time_pest', 'one_time_mosquito'].map((service) => estimate.lineItems.find((line) => line.service === service)?.price);
const quote = (services, extra) => prices(generateEstimate(input(services, extra)));

describe('a new quote', () => {
  test('gives a plan customer the full 15% off', () => {
    expect(quote(BOTH, MEMBER)).toEqual([197, 169]);
    expect(quote(BOTH, { ...MEMBER, homeSqFt: 800, footprint: 800 })).toEqual([184, 169]);
  });

  test('costs a customer with no plan what it did, at every size', () => {
    for (const size of [600, 800, 1500, 2000, 3000, 5500, 9000]) {
      for (const lotSqFt of [3000, 7000, 12000, 30000, 80000]) {
        const home = { homeSqFt: size, footprint: size, lotSqFt };
        const now = quote(BOTH, home);
        expect(now).toEqual(quote(BOTH, { ...home, ...OLD }));
        expect(Math.min(...now)).toBeGreaterThanOrEqual(199);
      }
    }
  });

  test('costs a customer buying a first plan on the same quote what it did', () => {
    const cart = { pest: { frequency: 'quarterly' }, ...BOTH };
    expect(quote(cart)).toEqual([212, 199]);
    expect(quote(cart, OLD)).toEqual([212, 199]);
  });

  test('never goes under $149, whatever the discount', () => {
    const { WAVEGUARD } = require('../services/pricing-engine/constants');
    const perk = WAVEGUARD.recurringCustomerOneTimePerk;
    WAVEGUARD.recurringCustomerOneTimePerk = 0.5;
    try { expect(quote(BOTH, MEMBER)).toEqual([149, 149]); } finally { WAVEGUARD.recurringCustomerOneTimePerk = perk; }
  });

  test('raising the Settings minimums does not move it', () => {
    const { ONE_TIME } = require('../services/pricing-engine/constants');
    const [pest, mosquito] = [ONE_TIME.pest.floor, ONE_TIME.mosquito.floor];
    ONE_TIME.pest.floor = 260;
    ONE_TIME.mosquito.floor = 260;
    try { expect(quote(BOTH, MEMBER)).toEqual([197, 169]); } finally {
      ONE_TIME.pest.floor = pest; ONE_TIME.mosquito.floor = mosquito;
    }
  });
});

test('an apartment visit has the same two minimums', () => {
  const { priceOneTimePestUnitBand } = require('../services/pricing-engine/service-pricing');
  const price = (recurringPrice, options) => priceOneTimePestUnitBand({}, { band: { band: 'studio_1br', recurringPrice }, ...options }).price;
  expect([202.4, 217.8, 239.8].map((band) => price(band, {}))).toEqual([202.4, 217.8, 239.8]);
  const member = { isRecurringCustomer: true };
  expect([202.4, 217.8, 239.8].map((band) => price(band, member))).toEqual([199, 199, 203.83]);
  expect([202.4, 217.8, 239.8].map((band) => price(band, { ...member, planCustomerMinimum: true }))).toEqual([172.04, 185.13, 203.83]);
});

describe('a quote already made', () => {
  const asked = input(BOTH, MEMBER);
  const without = (value) => JSON.parse(JSON.stringify(value, (key, entry) => (key in OLD ? undefined : entry)));
  const made = (old) => ({ engineInputs: asked, engineResult: generateEstimate(old ? { ...asked, ...OLD } : asked) });
  const reopened = (estData) => prices(generateEstimate(extractEngineInputs(estData)));
  const send = (estData) => buildEstimateSendSnapshot({ id: 'est-1', status: 'sending', estimate_data: estData }, () => new Date('2026-12-28T12:00:00Z'), { delivered: false });

  test('keeps $199, stamped or not, whole, mapped or inputs only, sent or resent, and by a technician', async () => {
    const before = made(true);
    expect(prices(before.engineResult)).toEqual([199, 199]);
    const mapped = { engineInputs: asked, result: mapV1ToLegacyShape(before.engineResult) };
    const inputsOnly = { engineInputs: asked };
    const dropped = { ...inputsOnly, sendSnapshot: { pricingBundle: { frequencies: [] } } };
    invalidateSendSnapshotPricingBundle(dropped);
    for (const estData of [before, without(before), mapped, without(mapped)]) expect(reopened(estData)).toEqual([199, 199]);
    // With inputs alone the older pest rules price it too (2.2x, then above the plan's first visit).
    for (const estData of [inputsOnly, dropped]) expect(reopened(estData)).toEqual([212, 199]);
    expect(reopened({ ...before, engineInputs: { ...asked, operatorAdjustmentsAllowed: false } })).toEqual([199, 199]);
    const sent = await send(without(before));
    expect(sent.sendSnapshot).toMatchObject(OLD);
    expect(reopened({ ...inputsOnly, sendSnapshot: sent.sendSnapshot })).toEqual([199, 199]);
  });

  test('a quote made at the new minimum keeps it in every saved shape', async () => {
    const after = made(false);
    const mapped = { engineInputs: asked, result: mapV1ToLegacyShape(after.engineResult) };
    const rowsOnly = JSON.parse(JSON.stringify(mapped));
    delete rowsOnly.result.pricingMetadata;
    delete rowsOnly.result.lineItems;
    const sent = await send(after);
    const snapshotOnly = { engineInputs: asked, sendSnapshot: sent.sendSnapshot };
    for (const estData of [after, mapped, rowsOnly, snapshotOnly]) expect(reopened(estData)).toEqual([197, 169]);
  });

  test('a revision keeps the minimum of a visit it had, and a visit added to it takes today\'s', () => {
    const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
    const revised = (estData, posted = {}) => prices(generateEstimate(
      applyUnchangedRevisionPricingKnobs({ ...asked, ...posted }, estData, { status: 'sent', pricing_authority: 'SERVER' })));
    for (const kept of [made(true), without(made(true))]) {
      expect(revised(kept, { legacyOneTimePestMin199: false, legacyOneTimeMosquitoMin199: false })).toEqual([199, 199]);
      expect(revised(kept, { operatorAdjustmentsAllowed: false })).toEqual([199, 199]);
    }
    const pestOnly = input({ oneTimePest: {} }, MEMBER);
    const older = { engineInputs: pestOnly, engineResult: generateEstimate({ ...pestOnly, ...OLD }) };
    expect(revised(older)).toEqual([199, 169]);
    // Saved again, each visit still replays its own minimum.
    const added = generateEstimate({ ...asked, ...savedFloorReplaySignals(older), addedServiceKeys: ['one_time_mosquito'],
      ...require('../services/estimate-floor-signal-replay').dropAddedServiceRules({ ...savedFloorReplaySignals(older), addedServiceKeys: ['one_time_mosquito'] }) });
    expect(prices(added)).toEqual([199, 169]);
    expect(reopened({ engineInputs: asked, engineResult: added })).toEqual([199, 169]);
  });

  test('a posted stamp cannot choose the minimum', () => {
    const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
    const posted = { ...asked, ...OLD };
    const cleaned = sanitizeClientIdentityFields(posted) || posted;
    expect(Object.keys(cleaned).filter((key) => key in OLD)).toEqual([]);
  });
});
