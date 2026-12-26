/**
 * Spot sealing repairs at $175 a spot (owner 2026-12-25 "175", GATE_SEAL_SPOT_PRICE_175): new spot-repair quotes only. Whole-home seals and
 * every quote already made keep the older $75 / $150 spots.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals } = require('../services/estimate-floor-signal-replay');

const GATES = ['GATE_SEAL_SPOT_PRICE_175', 'GATE_EXCLUSION_PRICING_V2', 'GATE_EXCLUSION_WHOLE_HOME', 'GATE_EXCLUSION_ROOF_STYLE_PRICING'];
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

describe('a new spot repair', () => {
  test.each([[1, 195], [2, 350], [3, 525], [4, 700], [7, 1225]])('%i spots are $%i, on the ground or the roof', (count, expected) => {
    expect(price({ standardWireMeshPoints: count })).toBe(expected);
    expect(price({ advancedWireMeshPoints: count })).toBe(expected);
  });

  test('a roof spot on a two-story or tile home keeps $225, and $337.50 when it is both', () => {
    expect(price({ advancedWireMeshPoints: 2 }, { stories: 2 })).toBe(450);
    expect(price({ advancedWireMeshPoints: 2, roofStyle: 'flat_tile' })).toBe(450);
    expect(price({ advancedWireMeshPoints: 2, roofStyle: 'flat_tile' }, { stories: 2 })).toBe(675);
    expect(price({ standardWireMeshPoints: 2, advancedWireMeshPoints: 1 }, { stories: 2 })).toBe(350 + 225);
  });

  test('the row names the rate it charges', () => {
    const detail = (exclusion, extra) => rows(generateEstimate(input(exclusion, extra)))[0].detail;
    expect(detail({ standardWireMeshPoints: 2, advancedWireMeshPoints: 1 })).toContain('2 standard @ $175/pt, 1 roof/high @ $175/pt');
    expect(detail({ advancedWireMeshPoints: 2 }, { stories: 2 })).toContain('@ $225.00/pt');
  });
});

test('whole-home seals, bird boxes and mesh do not read the switch', () => {
  const kept = () => [
    price({ sealScope: 'whole_home', standardWireMeshPoints: 3 }),
    price({ sealScope: 'whole_home', standardWireMeshPoints: 20, advancedWireMeshPoints: 4 }),
    price({ standardBirdBoxes: 2, tileHighBirdBoxes: 1, meshSoftLF: 20, meshConcreteLF: 10 }),
  ];
  const on = kept();
  expect(on[1]).toBe(20 * 75 + 4 * 150);
  process.env.GATE_SEAL_SPOT_PRICE_175 = 'false';
  expect(kept()).toEqual(on);
});

describe('a quote already made', () => {
  const { extractEngineInputs, invalidateSendSnapshotPricingBundle } = require('../routes/estimate-public');
  const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
  const SPOTS = { standardWireMeshPoints: 3, advancedWireMeshPoints: 1 };
  const reopened = (estData) => total(generateEstimate(extractEngineInputs(estData)));
  const made = (live) => {
    process.env.GATE_SEAL_SPOT_PRICE_175 = String(live);
    const engineResult = generateEstimate(input(SPOTS));
    process.env.GATE_SEAL_SPOT_PRICE_175 = 'true';
    return { engineInputs: input(SPOTS), engineResult };
  };
  const unstamped = (estData) => JSON.parse(JSON.stringify(estData, (key, value) => (key === 'legacySealSpotPrice' ? undefined : value)));
  const send = (estData) => buildEstimateSendSnapshot({ id: 'est-1', status: 'sending', estimate_data: estData }, () => new Date('2026-12-26T12:00:00Z'), { delivered: false });

  test('keeps $75 and $150 spots, stamped or not, whole or inputs only, sent or resent', async () => {
    const before = made(false);
    expect(total(before.engineResult)).toBe(375);
    const inputsOnly = { engineInputs: input(SPOTS) };
    const dropped = { ...inputsOnly, sendSnapshot: { pricingBundle: { frequencies: [] } } };
    invalidateSendSnapshotPricingBundle(dropped);
    for (const estData of [before, unstamped(before), inputsOnly, dropped]) expect(reopened(estData)).toBe(375);
    const byTechnician = { ...before, engineInputs: { ...before.engineInputs, operatorAdjustmentsAllowed: false } };
    expect(reopened(byTechnician)).toBe(375);
    const sent = await send(inputsOnly);
    expect(sent.sendSnapshot.legacySealSpotPrice).toBe(true);
    expect(reopened({ ...inputsOnly, sendSnapshot: sent.sendSnapshot })).toBe(375);
  });

  test('a quote made at $175 keeps it when the switch goes off: its stamp survives as false in every saved shape', async () => {
    const after = made(true);
    expect(total(after.engineResult)).toBe(700);
    const legacy = { engineInputs: input(SPOTS), result: mapV1ToLegacyShape(after.engineResult) };
    const sent = await send(after);
    expect(sent.sendSnapshot.legacySealSpotPrice).toBe(false);
    const snapshotOnly = { engineInputs: input(SPOTS), sendSnapshot: sent.sendSnapshot };
    process.env.GATE_SEAL_SPOT_PRICE_175 = 'false';
    for (const estData of [after, legacy, snapshotOnly, JSON.stringify(after)]) {
      expect(savedFloorReplaySignals(estData).legacySealSpotPrice).toBe(false);
    }
    for (const estData of [after, legacy, snapshotOnly]) expect(reopened(estData)).toBe(700);
    // Only the mapped rows kept the stamp: the estimate's own was dropped on a later save.
    const rowsOnly = JSON.parse(JSON.stringify(legacy));
    delete rowsOnly.result.pricingMetadata;
    delete rowsOnly.result.lineItems;
    expect(savedFloorReplaySignals(rowsOnly).legacySealSpotPrice).toBe(false);
    expect(reopened(rowsOnly)).toBe(700);
  });

  test('a staff or technician revision keeps the price it was quoted at; sealing added to a quote takes today\'s', () => {
    const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
    const revised = (estData, posted = {}) => total(generateEstimate(
      applyUnchangedRevisionPricingKnobs({ ...input(SPOTS), ...posted }, estData, { status: 'sent', pricing_authority: 'SERVER' })));
    const technician = { operatorAdjustmentsAllowed: false };
    const [before, after] = [made(false), made(true)];
    const oldest = { result: { oneTime: { items: [{ name: 'Rodent Exclusion — Wire Mesh Points', price: 375 }] } } };
    const row = { component: 'wire_mesh_points', price: 375 };
    const older = [
      { result: { results: { oneTime: { items: [{ service: 'rodent_exclusion', ...row }] } } } },
      { result: { oneTime: { specItems: [{ serviceKey: 'exclusion_v2', ...row }] } } },
      { sendSnapshot: { pricingBundle: { oneTimeBreakdown: { items: [{ service: 'rodent_exclusion', label: 'Rodent Exclusion', amount: 375 }] } } } },
      { inputs: { svcExclusion: true, exclStandardPoints: 3 } },
      { result: { specItems: [{ name: 'Rodent Exclusion (3 points)', price: 375 }] } },
      { result: { results: { oneTime: { specItems: [{ name: 'Rodent Exclusion', price: 375 }] } } } },
    ];
    for (const kept of [before, unstamped(before), oldest, ...older]) {
      expect(revised(kept, { legacySealSpotPrice: false })).toBe(375);
      expect(revised(kept, technician)).toBe(375);
    }
    expect(price(SPOTS, { ...technician, legacySealSpotPrice: true })).toBe(700);
    expect(revised({ engineInputs: { services: { pest: { frequency: 'quarterly' } } } })).toBe(700);
    process.env.GATE_SEAL_SPOT_PRICE_175 = 'false';
    expect(revised(after)).toBe(700);
    expect(revised(after, technician)).toBe(700);
  });

  test('a technician quote keeps its price through the page\'s frequency choices and when a service is added', async () => {
    const { buildPricingBundle } = require('../routes/estimate-public');
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const services = { pest: { frequency: 'quarterly', version: 'v1', roachType: 'none' }, ...input(SPOTS).services };
    const engineInputs = { ...input(SPOTS), services, operatorAdjustmentsAllowed: false };
    const quoted = async (madeLive, now) => {
      process.env.GATE_SEAL_SPOT_PRICE_175 = String(madeLive);
      const result = mapV1ToLegacyShape(generateEstimate(engineInputs));
      process.env.GATE_SEAL_SPOT_PRICE_175 = String(now);
      const estimate = { id: `est-${madeLive}-${now}`, status: 'sent', estimate_data: { inputs: engineInputs, engineInputs, result } };
      const bundle = await buildPricingBundle({ ...estimate, estimate_data: { engineInputs } }); // inputs only: the page prices it live
      const revision = await buildEstimateServiceRevisionDraft(estimate, 'Seasonal Mosquito');
      const sealing = [].concat(revision.draftEstimateData.result.oneTime.items, revision.draftEstimateData.result.oneTime.specItems)
        .filter((row) => /exclusion/i.test(row?.service || row?.name || '')).map((row) => [row.component, row.price]);
      return { page: bundle.frequencies.map((choice) => choice.oneTimeTotal), sealing };
    };
    const [older, olderNow] = [await quoted(false, false), await quoted(false, true)];
    expect(older.page.length).toBeGreaterThan(1);
    expect(older.sealing.length).toBeGreaterThan(0);
    expect(olderNow).toEqual(older);
    const newer = await quoted(true, true);
    expect(newer.sealing).not.toEqual(older.sealing);
    expect((await quoted(true, false)).sealing).toEqual(newer.sealing);
  });

  test('the staff form is told which price a saved quote is on', () => {
    const { savedSealSpotPrice } = require('../services/pricing-engine/seal-spot-price');
    const none = { engineInputs: { services: { flea: {} } } };
    const shown = (estData, row = { status: 'sent' }) => savedSealSpotPrice({ ...row, estimate_data: estData });
    expect([made(false), unstamped(made(false)), made(true), none].map((estData) => shown(estData))).toEqual([0, 0, 175, undefined]);
    expect(shown(made(false), { status: 'draft', pricing_authority: 'CLIENT_FALLBACK' })).toBeUndefined(); // its re-save takes today's price
  });

  test('a quote with no sealing on it pins nothing before it is priced', () => {
    expect(savedFloorReplaySignals({ engineInputs: { services: { flea: {} } } }).legacySealSpotPrice).toBeUndefined();
  });
});

test('the public price note names the price new quotes charge', () => {
  const { _internals } = require('../services/pricing-engine/public-ranges');
  const note = () => _internals.buildRows().rows.find((row) => row.key === 'rodent_exclusion').notes;
  expect(note()).toContain('spot repair $175 a point, roof point on a two-story home $225');
  process.env.GATE_SEAL_SPOT_PRICE_175 = 'false';
  expect(note()).toContain('standard point $75, advanced/roof point $150, plus 50% on a two-story home');
});
