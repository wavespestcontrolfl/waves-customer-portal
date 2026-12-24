// Owner 2026-12-24: every NEW Trelona quote counts stations at 20 ft, whatever its length came from. A saved quote never recounts.
const { priceTermiteBait } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { termiteKnobSignalForReplay } = require('../services/estimate-tree-shrub-knob-replay');

const PLAN = { system: 'trelona', plan: 'annual_monitoring' };
const quote = (extra = {}) => generateEstimate({ homeSqFt: 2000, stories: 1, lotSqFt: 8000, services: { termite: { ...PLAN } }, ...extra });
const bait = (estimate) => estimate.lineItems.find((line) => line.service === 'termite_bait');

describe('a new quote', () => {
  test.each([
    ['the square-foot formula', () => bait(quote()), 224, 12],
    ['a length staff typed', () => priceTermiteBait({}, { ...PLAN, perimeterLF: 300 }), 300, 16],
    ['a small home', () => priceTermiteBait({}, { ...PLAN, perimeterLF: 120 }), 120, 8],
  ])('counts at 20 ft on %s', (_, price, feet, stations) => {
    const line = price();
    expect([line.perimeter, line.stations, line.installation.price]).toEqual([feet, stations, stations * 30]);
    expect(line.pricingKnobs).toMatchObject({ spacingFt: 20, lineAllowanceFt: 12 });
  });

  test('evenly spread, the quoted count never leaves a gap over 20 ft on the line the stations stand on', () => {
    for (let feet = 100; feet <= 600; feet += 1) {
      const { stations } = priceTermiteBait({}, { ...PLAN, perimeterLF: feet });
      expect((feet + 12) / stations).toBeLessThanOrEqual(20);
    }
  });
});

describe('a saved quote', () => {
  const replay = (stored) => bait(quote({ termitePricingKnobs: termiteKnobSignalForReplay(stored) }));

  test('sold at 15 ft keeps its count, setup and yearly price', () => {
    const line = JSON.parse(JSON.stringify(bait(quote())));
    delete line.pricingKnobs.spacingFt;
    delete line.pricingKnobs.lineAllowanceFt;
    const replayed = replay({ lineItems: [{ ...line, stations: 15 }] });
    expect([replayed.stations, replayed.installation.price, replayed.annual]).toEqual([15, 450, 299]);
    // Saved again, it carries the spacing it was sold on.
    expect(replay({ lineItems: [replayed] }).stations).toBe(15);
  });

  test('sold at 20 ft replays at 20 ft, from the raw line or the admin envelope', () => {
    const line = JSON.parse(JSON.stringify(bait(quote())));
    const { pricingKnobs, plan, system, stations } = line;
    for (const stored of [{ lineItems: [line] }, { results: { tmBait: { pricingKnobs, plan, selectedSystem: system, sta: stations, ti: 360 } } }]) {
      expect(termiteKnobSignalForReplay(stored)).toMatchObject({ spacingFt: 20, lineAllowanceFt: 12 });
      expect(replay(stored).stations).toBe(12);
    }
  });

  // Before the plan stamp, a termite line named no plan: removing the service must still keep the count it was sold on.
  test.each([['a new removal', false], ['a removal recorded before this rule', true]])('with no plan name keeps its count when termite is removed and added back: %s', async (_, older) => {
    const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
    const { captureServiceOptOutProvenance, termiteRestoreProvenance, applyServiceOptOutToEstimateData } = require('../services/estimate-service-opt-out');
    const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const engineRequest = { profile: { homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family' }, selectedServices: ['PEST', 'TERMITE_BAIT'], options: {} };
    const engineInputs = translateV2CallToV1Input(engineRequest.profile, engineRequest.selectedServices, engineRequest.options);
    const sold = generateEstimate({ ...engineInputs, termitePricingKnobs: { system: 'trelona', stationCost: 24 } });
    const { stations, installation } = bait(sold);
    expect(stations).toBe(15);
    const result = JSON.parse(JSON.stringify(mapV1ToLegacyShape(sold), (key, value) => (key === 'plan' || key === 'pricingKnobs' ? undefined : value)));
    const data = { engineRequest, engineInputs, result };
    const baseline = JSON.stringify(data);

    const captured = captureServiceOptOutProvenance(data, 'termite_bait');
    const { removedInputs } = applyServiceOptOutToEstimateData(data, { serviceKey: 'termite_bait', included: false });
    data.result = (await serverRecomputeFromEstimateData(data, { replaySavedPricingKnobs: true })).serverResult;
    data.serviceOptOut = { baseline };
    const provenance = termiteRestoreProvenance(data, older ? {} : captured);
    expect(applyServiceOptOutToEstimateData(data, { serviceKey: 'termite_bait', included: true, removedInputs, provenance }).ok).toBe(true);
    const restored = await serverRecomputeFromEstimateData(data, { replaySavedPricingKnobs: true, termitePricingKnobsForRestore: provenance.termitePricingKnobs });
    expect(bait(restored.rawEngineResult)).toMatchObject({ stations: 15, installation: { price: installation.price } });
  });

  test('keeps its count and yearly price when another service is added to it', async () => {
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const engineInputs = { homeSqFt: 2500, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services: { termite: { ...PLAN } } };
    const engineResult = JSON.parse(JSON.stringify(generateEstimate({ ...engineInputs, termitePricingKnobs: { system: 'trelona', stationCost: 24 } })));
    const line = bait(engineResult);
    delete line.pricingKnobs.spacingFt;
    delete line.pricingKnobs.lineAllowanceFt;
    expect([line.stations, line.installation.price, line.annual]).toEqual([17, 510, 349]);
    const draft = await buildEstimateServiceRevisionDraft({ id: 'e1', estimate_data: { engineInputs, engineResult } }, 'pest_control');
    expect(draft.status).toBe('priced');
    expect(draft.draftEstimateData.result.results.tmBait).toMatchObject({ sta: 17, ti: 510 });
  });

  test.each([['nothing else', {}], ['an empty result', { result: {} }], ['an empty line list', { engineResult: { lineItems: [] } }]])('that kept only its inputs and %s replays at 15 ft', (_, rest) => {
    const { extractEngineInputs } = require('../routes/estimate-public');
    const engineInputs = { homeSqFt: 2500, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services: { termite: { ...PLAN } } };
    const replayed = bait(generateEstimate(extractEngineInputs({ engineInputs, ...rest })));
    expect([replayed.stations, replayed.installation.price, replayed.annual]).toEqual([17, 510, 349]);
    expect(termiteKnobSignalForReplay({ engineInputs, engineResult: generateEstimate({ ...engineInputs, services: { pest: { frequency: 'quarterly' } } }) })).toBeNull();
    expect(termiteKnobSignalForReplay({ engineInputs: { services: { pest: {} } } })).toBeNull();
  });

  test('that names termite only in its plan rows replays at 15 ft', () => {
    const { extractEngineInputs } = require('../routes/estimate-public');
    const engineInputs = { homeSqFt: 2500, stories: 1, lotSqFt: 9000, propertyType: 'single_family', services: { termite: { ...PLAN } } };
    const result = { recurring: { services: [{ service: 'termite_bait', name: 'Termite Bait', mo: 29.08, perTreatment: 349, visitsPerYear: 1 }] }, oneTime: { items: [{ service: 'termite_bait_installation', price: 510 }] } };
    expect(bait(generateEstimate(extractEngineInputs({ engineInputs, result }))).stations).toBe(17);
  });

  test('with a leftover termite line from an older version prices newly requested termite as a new quote', async () => {
    const { buildEstimateServiceRevisionDraft } = require('../services/estimate-add-service-request');
    const home = { homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family' };
    const engineInputs = { ...home, services: { pest: { frequency: 'quarterly' } } };
    const engineResult = generateEstimate({ ...home, services: { termite: { system: 'trelona' } }, termitePricingKnobs: { system: 'trelona', plan: 'quarterly', stationCost: 24 } });
    const draft = await buildEstimateServiceRevisionDraft({ id: 'e1', estimate_data: { engineInputs, engineResult } }, 'termite_bait');
    expect(draft.status).toBe('priced');
    expect(draft.draftEstimateData.result.results.tmBait).toMatchObject({ plan: 'annual_monitoring', sta: 12, ti: 360 });
  });

  test('on Advance stays at 10 ft', () => {
    expect(priceTermiteBait({}, { system: 'advance', perimeterLF: 224 }).stations).toBe(23);
    expect(priceTermiteBait({}, { system: 'advance', perimeterLF: 224, knobs: { system: 'advance', stationCost: 13.16 } }).stations).toBe(23);
  });
});

test('the tech protocol says 20 ft, and to place more stations than quoted when a gap would pass it', () => {
  const text = JSON.stringify(require('../config/protocols.json').termite);
  expect(text).toContain('never leave a gap over 20 ft');
  expect(text).toContain('needs more stations than the quote says, place them');
  expect(text).not.toMatch(/15 ft apart/);
});
