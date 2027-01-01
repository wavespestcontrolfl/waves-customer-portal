/**
 * Bird boxes at $225 standard, $295 tile or high, $395 custom (owner 2027-01-01 "225, 295, 395", GATE_BIRD_BOX_PRICES): new quotes only.
 * Every quote already made keeps $150 / $210 / $250.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals } = require('../services/estimate-floor-signal-replay');

const GATE = 'GATE_BIRD_BOX_PRICES';
const GATES = [GATE, 'GATE_SEAL_SPOT_PRICE_175', 'GATE_EXCLUSION_PRICING_V2', 'GATE_EXCLUSION_WHOLE_HOME', 'GATE_EXCLUSION_ROOF_STYLE_PRICING'];
const saved = GATES.map((key) => process.env[key]);
beforeEach(() => { for (const key of GATES) process.env[key] = 'true'; });
afterAll(() => GATES.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }));

const input = (exclusion, extra = {}) => ({
  homeSqFt: 2000, footprint: 2000, lotSqFt: 7500, stories: 1, propertyType: 'single_family', roofType: 'shingle',
  services: { exclusion: { pricingVersion: 'v2', waiveInspection: true, ...exclusion } }, ...extra,
});
const rows = (estimate) => estimate.lineItems.filter((line) => line.service === 'rodent_exclusion');
const total = (estimate) => rows(estimate).filter((line) => line.component !== 'inspect_fee').reduce((sum, line) => sum + line.price, 0);
const price = (exclusion, extra) => total(generateEstimate(input(exclusion, extra)));
const BOXES = { standardBirdBoxes: 2, tileHighBirdBoxes: 1, customBirdBoxes: 1 };
const OLD = 2 * 150 + 210 + 250;
const NEW = 2 * 225 + 295 + 395;

test.each([
  [{ standardBirdBoxes: 1 }, 225, 195], [{ standardBirdBoxes: 2 }, 450, 300], [{ tileHighBirdBoxes: 1 }, 295, 210],
  [{ customBirdBoxes: 1 }, 395, 250], [BOXES, NEW, OLD],
])('a new quote for %j is $%i, and $%i with the switch off', (boxes, on, off) => {
  expect(price(boxes)).toBe(on);
  process.env[GATE] = 'false';
  expect(price(boxes)).toBe(off);
});

test('the row names the prices it charges', () => {
  const detail = rows(generateEstimate(input(BOXES))).map((line) => line.detail).join(' ');
  for (const part of ['$225', '$295', '$395+']) expect(detail).toContain(part);
});

test('spots and mesh do not read the switch', () => {
  const kept = () => [price({ standardWireMeshPoints: 3 }), price({ meshSoftLF: 20, meshConcreteLF: 10 }), price({ sealScope: 'whole_home', standardWireMeshPoints: 20 })];
  const on = kept();
  process.env[GATE] = 'false';
  expect(kept()).toEqual(on);
});

describe('a quote already made', () => {
  const { extractEngineInputs, invalidateSendSnapshotPricingBundle } = require('../routes/estimate-public');
  const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
  const reopened = (estData) => total(generateEstimate(extractEngineInputs(estData)));
  const made = (live) => {
    process.env[GATE] = String(live);
    const engineResult = generateEstimate(input(BOXES));
    process.env[GATE] = 'true';
    return { engineInputs: input(BOXES), engineResult };
  };
  const unstamped = (estData) => JSON.parse(JSON.stringify(estData, (key, value) => (key === 'legacyBirdBoxPrices' ? undefined : value)));
  const send = (estData) => buildEstimateSendSnapshot({ id: 'est-1', status: 'sending', estimate_data: estData }, () => new Date('2027-01-02T12:00:00Z'), { delivered: false });

  test('keeps the old prices, stamped or not, whole or inputs only, sent or resent', async () => {
    const before = made(false);
    expect(total(before.engineResult)).toBe(OLD);
    const inputsOnly = { engineInputs: input(BOXES) };
    const dropped = { ...inputsOnly, sendSnapshot: { pricingBundle: { frequencies: [] } } };
    invalidateSendSnapshotPricingBundle(dropped);
    for (const estData of [before, unstamped(before), inputsOnly, dropped]) expect(reopened(estData)).toBe(OLD);
    expect(reopened({ ...before, engineInputs: { ...before.engineInputs, operatorAdjustmentsAllowed: false } })).toBe(OLD);
    const sent = await send(inputsOnly);
    expect(sent.sendSnapshot.legacyBirdBoxPrices).toBe(true);
    expect(reopened({ ...inputsOnly, sendSnapshot: sent.sendSnapshot })).toBe(OLD);
  });

  test('a quote made at the new prices keeps them when the switch goes off, in every saved shape', async () => {
    const after = made(true);
    const legacy = { engineInputs: input(BOXES), result: mapV1ToLegacyShape(after.engineResult) };
    const sent = await send(after);
    expect(sent.sendSnapshot.legacyBirdBoxPrices).toBe(false);
    const snapshotOnly = { engineInputs: input(BOXES), sendSnapshot: sent.sendSnapshot };
    const rowsOnly = JSON.parse(JSON.stringify(legacy));
    delete rowsOnly.result.pricingMetadata;
    delete rowsOnly.result.lineItems;
    process.env[GATE] = 'false';
    for (const estData of [after, legacy, snapshotOnly, rowsOnly]) {
      expect(savedFloorReplaySignals(estData).legacyBirdBoxPrices).toBe(false);
      expect(reopened(estData)).toBe(NEW);
    }
  });

  test('a quote made at $175 a spot before the bird box prices keeps both', () => {
    const between = unstamped(made(false));
    expect(savedFloorReplaySignals(between)).toMatchObject({ legacySealSpotPrice: false, legacyBirdBoxPrices: true });
    expect(reopened(between)).toBe(OLD);
  });

  test('a staff or technician revision keeps its prices; sealing added to a quote takes today\'s', () => {
    const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
    const revised = (estData, posted = {}) => total(generateEstimate(
      applyUnchangedRevisionPricingKnobs({ ...input(BOXES), ...posted }, estData, { status: 'sent', pricing_authority: 'SERVER' })));
    const technician = { operatorAdjustmentsAllowed: false };
    const [before, after] = [made(false), made(true)];
    for (const kept of [before, unstamped(before), { inputs: { svcExclusion: true } }]) {
      expect(revised(kept, { legacyBirdBoxPrices: false })).toBe(OLD);
      expect(revised(kept, technician)).toBe(OLD);
    }
    expect(price(BOXES, { ...technician, legacyBirdBoxPrices: true })).toBe(NEW);
    expect(revised({ engineInputs: { services: { pest: { frequency: 'quarterly' } } } })).toBe(NEW);
    process.env[GATE] = 'false';
    expect(revised(after)).toBe(NEW);
    expect(revised(after, technician)).toBe(NEW);
  });

  test('adding a service keeps the bird box price', async () => {
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const engineInputs = { ...input(BOXES), services: { pest: { frequency: 'quarterly', version: 'v1', roachType: 'none' }, ...input(BOXES).services }, operatorAdjustmentsAllowed: false };
    const sealing = async (madeLive, now) => {
      process.env[GATE] = String(madeLive);
      const result = mapV1ToLegacyShape(generateEstimate(engineInputs));
      process.env[GATE] = String(now);
      const revision = await buildEstimateServiceRevisionDraft({ id: `est-${madeLive}-${now}`, status: 'sent', estimate_data: { inputs: engineInputs, engineInputs, result } }, 'Seasonal Mosquito');
      const { items, specItems } = revision.draftEstimateData.result.oneTime;
      return [].concat(items, specItems).filter((row) => /exclusion/i.test(row?.service || row?.name || '')).map((row) => row.price);
    };
    // The plan's 15% off a one-time line applies to both.
    expect(await sealing(false, true)).toContain(OLD * 0.85);
    expect(await sealing(true, false)).toContain(NEW * 0.85);
  });

  test('the staff form is told which prices a saved quote is on', () => {
    const { savedBirdBoxRates } = require('../services/pricing-engine/bird-box-prices');
    const shown = (estData, row = { status: 'sent' }) => savedBirdBoxRates({ ...row, estimate_data: estData })?.standard;
    const none = { engineInputs: { services: { flea: {} } } };
    expect([made(false), unstamped(made(false)), made(true), none].map((estData) => shown(estData))).toEqual([150, 150, 225, undefined]);
    expect(shown(made(false), { status: 'draft', pricing_authority: 'CLIENT_FALLBACK' })).toBeUndefined();
  });
});
