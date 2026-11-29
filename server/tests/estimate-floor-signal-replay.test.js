/**
 * Saved floor-signal replay — the reader, and the parity that motivates it.
 *
 * The public read path (estimate-public savedFloorReplayOverrides) has threaded
 * the lawn cost floor, the lawn program minimum and the pest program floor into
 * every engine replay since #2827. serverRecomputeFromEstimateData's
 * replaySavedPricingKnobs branch did NOT, and it is the AUTHORITATIVE recompute
 * whose output callers persist — so it resolved those knobs from the live
 * globals and wrote them over the estimate's quote-time pricingMetadata stamps.
 * The next replay then read the overwritten stamps as the saved evidence.
 *
 * The parity block below is the regression guard for that; it fails on the code
 * that predates the shared module.
 */
const {
  rawEngineInputs,
  estimateLawnFloorArmed,
  savedLawnCostPlusSignal,
  savedLawnMinimumAfterDiscountSignal,
  lawnRowsShowFloorEnforcement,
  estimatePestFloorSignal,
  savedFloorReplaySignals,
} = require('../services/estimate-floor-signal-replay');

describe('savedFloorReplaySignals — tri-state', () => {
  it('threads an explicitly stamped ARMED estimate', () => {
    expect(savedFloorReplaySignals({
      result: { pricingMetadata: { lawnCostFloorArmed: true, pestProgramFloorArmed: true, pestProgramFloorPerVisit: 62.5 } },
    })).toEqual({
      useLawnCostFloor: true,
      pestProgramFloorArmed: true,
      pestProgramFloorPerVisit: 62.5,
    });
  });

  it('threads an explicitly stamped DISARMED estimate as false, not as absence', () => {
    // The distinction is load-bearing: `false` pins a quote that priced with the
    // floor off even after a global re-arm; absence would let it re-price.
    const signals = savedFloorReplaySignals({ result: { pricingMetadata: { lawnCostFloorArmed: false } } });
    expect(signals.useLawnCostFloor).toBe(false);
    expect('useLawnCostFloor' in signals).toBe(true);
  });

  it('injects NOTHING for a silent estimate (absence = replay live)', () => {
    expect(savedFloorReplaySignals({ result: {} })).toEqual({});
    expect(savedFloorReplaySignals({})).toEqual({});
  });

  it('arms from legacy stored-row enforcement evidence', () => {
    expect(savedFloorReplaySignals({
      result: { lineItems: [{ service: 'lawn_care', costFloorApplied: true }] },
    }).useLawnCostFloor).toBe(true);
  });

  it('does NOT arm from margin REPORTING fields, which ride every quote', () => {
    // The exact trap: minimumCollectedAnnualPrice / costFloorAnnual are present
    // on post-disarm quotes too, so treating them as evidence would silently
    // re-arm every new estimate.
    expect(savedFloorReplaySignals({
      result: { lineItems: [{ service: 'lawn_care', minimumCollectedAnnualPrice: 900, costFloorAnnual: 900 }] },
    })).toEqual({ lawnCostPlusList: false, lawnMinimumPerVisitAfterDiscount: 0 });
  });

  it('lawn $55 minimum after discounts: stamped quotes keep it, older lawn quotes pin 0, no lawn pins nothing', () => {
    // A quote priced under the rule replays with it.
    expect(savedLawnMinimumAfterDiscountSignal({
      result: { lineItems: [{ service: 'lawn_care' }], pricingMetadata: { lawnMinimumPerVisitAfterDiscount: 55 } },
    })).toEqual({ lawnMinimumPerVisitAfterDiscount: 55 });
    // A lawn quote saved before the rule (no stamp) keeps its old price: new quotes only.
    expect(savedLawnMinimumAfterDiscountSignal({ result: { results: { lawn: [{ v: 9 }] } } }))
      .toEqual({ lawnMinimumPerVisitAfterDiscount: 0 });
    // No lawn priced: a lawn added later takes the live minimum.
    expect(savedLawnMinimumAfterDiscountSignal({ result: { lineItems: [{ service: 'pest_control' }] } })).toEqual({});
    // A posted value is not evidence.
    expect(savedLawnMinimumAfterDiscountSignal({
      engineInputs: { lawnMinimumPerVisitAfterDiscount: 55 },
      result: { lineItems: [{ service: 'lawn_care' }] },
    })).toEqual({ lawnMinimumPerVisitAfterDiscount: 0 });
  });

  it('cost-plus list: a stamp on a priced lawn replays as stamped, with its knob snapshot', () => {
    const knobs = { listMargin: 0.5 };
    expect(savedFloorReplaySignals({
      result: { lineItems: [{ service: 'lawn_care' }], pricingMetadata: { lawnCostPlusList: true, lawnCostPlusListBasis: knobs } },
    })).toMatchObject({ lawnCostPlusList: true, lawnCostPlusListBasis: knobs });
    const off = savedFloorReplaySignals({
      result: { lineItems: [{ service: 'lawn_care' }], pricingMetadata: { lawnCostPlusList: false, lawnCostPlusListBasis: knobs } },
    });
    expect(off.lawnCostPlusList).toBe(false);
    expect('lawnCostPlusListBasis' in off).toBe(false);
  });

  it('cost-plus list: priced lawn with no stamp pins OFF; no lawn line pins nothing', () => {
    // Saved before the mode existed.
    expect(savedLawnCostPlusSignal({ result: { lineItems: [{ service: 'lawn_care' }] } })).toEqual({ lawnCostPlusList: false });
    expect(savedLawnCostPlusSignal({ result: { results: { lawn: [{ v: 9 }] } } })).toEqual({ lawnCostPlusList: false });
    // A pest-only estimate (stamped or not) never priced a lawn: a lawn added later follows the live gate.
    expect(savedLawnCostPlusSignal({ result: { lineItems: [{ service: 'pest_control' }] } })).toEqual({});
    expect(savedLawnCostPlusSignal({
      result: { lineItems: [{ service: 'pest_control' }], pricingMetadata: { lawnCostPlusList: false } },
    })).toEqual({});
    expect(savedLawnCostPlusSignal({ result: {} })).toEqual({});
    // A lawn the customer opted out of keeps its quote-time mode for the restore.
    expect(savedLawnCostPlusSignal({
      result: { pricingMetadata: { lawnCostPlusList: true } },
      serviceOptOut: { events: [{ serviceKey: 'lawn_care', included: false }] },
    })).toEqual({ lawnCostPlusList: true });
  });

  it('cost-plus list: posted options and stored inputs are not evidence', () => {
    expect(savedLawnCostPlusSignal({
      engineRequest: { options: { lawnCostPlusList: true } },
      engineInputs: { lawnCostPlusList: true, services: { lawn: { costPlusList: true } } },
      result: { lineItems: [{ service: 'lawn_care' }] },
    })).toEqual({ lawnCostPlusList: false });
  });

  it('prefers the engineRequest option over stored inputs, and the stamp over both', () => {
    const withOption = { engineRequest: { options: { useLawnCostFloor: true } } };
    expect(estimateLawnFloorArmed(withOption)).toBe(true);
    const stampWins = { ...withOption, result: { pricingMetadata: { lawnCostFloorArmed: false } } };
    expect(estimateLawnFloorArmed(stampWins)).toBe(false);
  });
});

describe('the moved readers keep their contracts', () => {
  it('rawEngineInputs prefers engineInputs, falls back to inputs, else null', () => {
    expect(rawEngineInputs({ engineInputs: { a: 1 }, inputs: { b: 2 } })).toEqual({ a: 1 });
    expect(rawEngineInputs({ inputs: { b: 2 } })).toEqual({ b: 2 });
    expect(rawEngineInputs({})).toBeNull();
    expect(rawEngineInputs(null)).toBeNull();
  });

  it('lawnRowsShowFloorEnforcement counts only ENFORCEMENT stamps', () => {
    expect(lawnRowsShowFloorEnforcement([{ costFloorApplied: true }])).toBe(true);
    expect(lawnRowsShowFloorEnforcement([{ pricingSource: 'COST_FLOOR' }])).toBe(true);
    expect(lawnRowsShowFloorEnforcement([{ prov: { costFloorApplied: true } }])).toBe(true);
    expect(lawnRowsShowFloorEnforcement([{ minimumCollectedAnnualPrice: 900 }])).toBe(false);
    expect(lawnRowsShowFloorEnforcement([])).toBe(false);
  });

  it('estimatePestFloorSignal derives per-visit from client-fallback rows via the cadence discount', () => {
    // floorPa 510 at 6 apps ⇒ 510 / 0.85 = 600
    expect(estimatePestFloorSignal({
      result: { lineItems: [{ service: 'pest_control', floorPa: 510, apps: 6 }] },
    })).toEqual({ armed: true, perVisit: 600 });
    expect(estimatePestFloorSignal({ result: {} })).toEqual({ armed: null, perVisit: null });
  });
});

describe('replay PARITY — the read path and the authoritative recompute agree', () => {
  const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');

  // A quote that priced with the lawn cost floor ARMED and a pest program floor,
  // carrying the engine's own stamps. The live globals are irrelevant here: what
  // matters is that both replays hand the engine the same saved state.
  const stampedEstimate = () => ({
    engineInputs: { services: { lawn: { track: 'st_augustine' }, pest: { apps: 4, version: 'v1' } } },
    result: {
      pricingMetadata: {
        lawnCostFloorArmed: true,
        pestProgramFloorArmed: true,
        pestProgramFloorPerVisit: 62.5,
      },
    },
  });

  it('serverRecomputeFromEstimateData threads every saved floor signal the read path threads', async () => {
    const seen = [];
    await serverRecomputeFromEstimateData(stampedEstimate(), {
      replaySavedPricingKnobs: true,
      needsSync: () => false,
      syncConstantsFromDB: async () => {},
      generateEstimate: (input) => { seen.push(input); return { lineItems: [] }; },
      mapV1ToLegacyShape: () => ({ recurring: { services: [] } }),
      translateV2CallToV1Input: null,
    });

    expect(seen).toHaveLength(1);
    const threaded = seen[0];
    const expected = savedFloorReplaySignals(stampedEstimate());
    // Every signal the shared reader resolves reaches generateEstimate. Before
    // the shared module this branch injected only the tree-shrub knobs and the
    // commercial arming, so all three of these were undefined and the engine
    // resolved them from the live globals — then stamped the live state back
    // over the quote's own, permanently.
    for (const [key, value] of Object.entries(expected)) {
      expect(threaded[key]).toBe(value);
    }
    expect(threaded.useLawnCostFloor).toBe(true);
    expect(threaded.pestProgramFloorArmed).toBe(true);
    expect(threaded.pestProgramFloorPerVisit).toBe(62.5);
  });

  it('a silent estimate still injects nothing on the recompute path', async () => {
    const seen = [];
    await serverRecomputeFromEstimateData(
      { engineInputs: { services: { lawn: { track: 'st_augustine' } } }, result: {} },
      {
        replaySavedPricingKnobs: true,
        needsSync: () => false,
        syncConstantsFromDB: async () => {},
        generateEstimate: (input) => { seen.push(input); return { lineItems: [] }; },
        mapV1ToLegacyShape: () => ({ recurring: { services: [] } }),
        translateV2CallToV1Input: null,
      },
    );
    expect('useLawnCostFloor' in seen[0]).toBe(false);
    expect('pestProgramFloorArmed' in seen[0]).toBe(false);
  });

  it('does not thread saved knobs when the caller has NOT declared a persisted replay', async () => {
    // Browser-controlled estimateData on a create/revision save must never
    // override DB-authoritative config.
    const seen = [];
    await serverRecomputeFromEstimateData(stampedEstimate(), {
      needsSync: () => false,
      syncConstantsFromDB: async () => {},
      generateEstimate: (input) => { seen.push(input); return { lineItems: [] }; },
      mapV1ToLegacyShape: () => ({ recurring: { services: [] } }),
      translateV2CallToV1Input: null,
    });
    expect('useLawnCostFloor' in seen[0]).toBe(false);
  });
});

describe('savedLegacyLawnMinRaiseListSignal — lawn $55/application minimum shown honestly (owner 2026-11-28)', () => {
  const { savedLegacyLawnMinRaiseListSignal } = require('../services/estimate-floor-signal-replay');
  const lawnQuote = (pricingMetadata) => ({ engineResult: { lineItems: [{ service: 'lawn_care', annual: 516 }], pricingMetadata } });

  test('a quote saved Nov 6-28 (minimum saved, no stamp) keeps the inflated list', () => {
    expect(savedLegacyLawnMinRaiseListSignal(lawnQuote({ lawnMinimumPerVisitAfterDiscount: 55 }))).toEqual({ legacyLawnMinRaiseList: true });
    expect(savedFloorReplaySignals(lawnQuote({ lawnMinimumPerVisitAfterDiscount: 55 })).legacyLawnMinRaiseList).toBe(true);
  });

  test('a new quote stamps false and is never frozen by the saved minimum', () => {
    const fresh = lawnQuote({ lawnMinimumPerVisitAfterDiscount: 55, legacyLawnMinRaiseList: false });
    expect(savedLegacyLawnMinRaiseListSignal(fresh)).toEqual({ legacyLawnMinRaiseList: false });
  });

  test('an explicit true stamp wins; a quote saved before the minimum existed pins nothing', () => {
    expect(savedLegacyLawnMinRaiseListSignal(lawnQuote({ lawnMinimumPerVisitAfterDiscount: 0, legacyLawnMinRaiseList: true }))).toEqual({ legacyLawnMinRaiseList: true });
    // Priced with no stamp = predates the rule (same freeze as every rule stamp); nothing priced = nothing pinned.
    expect(savedLegacyLawnMinRaiseListSignal(lawnQuote({ lawnMinimumPerVisitAfterDiscount: 0 })).legacyLawnMinRaiseList).toBe(true);
    expect(savedLegacyLawnMinRaiseListSignal({}).legacyLawnMinRaiseList).toBeUndefined();
  });
});
