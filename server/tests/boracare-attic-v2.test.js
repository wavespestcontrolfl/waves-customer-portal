'use strict';

const { priceBoraCare } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const {
  boraCareKnobSignalForReplay,
  applyUnchangedRevisionPricingKnobs,
} = require('../services/estimate-tree-shrub-knob-replay');
const { boraCareAtticV2Live } = require('../config/feature-gates');

describe('Bora-Care attic v2 (GATE_BORACARE_ATTIC_V2)', () => {
  const prevGate = process.env.GATE_BORACARE_ATTIC_V2;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_BORACARE_ATTIC_V2;
    else process.env.GATE_BORACARE_ATTIC_V2 = prevGate;
  });

  test('gate reader is strict === "true" and dark by default', () => {
    delete process.env.GATE_BORACARE_ATTIC_V2;
    expect(boraCareAtticV2Live()).toBe(false);
    process.env.GATE_BORACARE_ATTIC_V2 = '1';
    expect(boraCareAtticV2Live()).toBe(false);
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';
    expect(boraCareAtticV2Live()).toBe(true);
  });

  test('gate OFF keeps legacy 275 sq ft/gal pricing identical', () => {
    delete process.env.GATE_BORACARE_ATTIC_V2;
    const est = generateEstimate({
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'preventative',
          atticHeight: 'tall',
          atticDifficulty: 'difficult',
        },
      },
    });
    const line = est.lineItems.find((r) => r.service === 'bora_care');
    expect(line).toBeTruthy();
    expect(line.gallons).toBe(6);
    expect(line.price).toBe(1500);
    expect(line.pricingKnobs.atticV2).toBeUndefined();
  });

  test('gate ON prices 1,521 sq ft attic accurately across curative/preventative, height, and difficulty', () => {
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';

    const run = (opts) => {
      const est = generateEstimate({
        services: { boraCare: { atticSqFt: 1521, ...opts } },
      });
      return est.lineItems.find((r) => r.service === 'bora_care');
    };

    const curStd = run({ treatmentType: 'curative', atticHeight: 'standard', atticDifficulty: 'standard' });
    expect(curStd.gallons).toBe(7);
    expect(curStd.woodSurfaceSqFt).toBe(5324);
    expect(curStd.finishedGallons).toBeCloseTo(13.31, 2);
    expect(curStd.price).toBe(1724);
    expect(curStd.pricingKnobs.atticV2).toBe(true);

    const curTall = run({ treatmentType: 'curative', atticHeight: 'tall', atticDifficulty: 'standard' });
    expect(curTall.gallons).toBe(9);
    expect(curTall.woodSurfaceSqFt).toBe(6845);
    expect(curTall.finishedGallons).toBeCloseTo(17.11, 2);
    expect(curTall.price).toBe(2152);

    const curTallDiff = run({ treatmentType: 'curative', atticHeight: 'tall', atticDifficulty: 'difficult' });
    expect(curTallDiff.gallons).toBe(9);
    expect(curTallDiff.laborHrs).toBe(4.9);
    expect(curTallDiff.price).toBe(2262);

    const prevStd = run({ treatmentType: 'preventative', atticHeight: 'standard', atticDifficulty: 'standard' });
    expect(prevStd.gallons).toBe(3);
    expect(prevStd.price).toBe(907);

    const prevTall = run({ treatmentType: 'preventative', atticHeight: 'tall', atticDifficulty: 'standard' });
    expect(prevTall.gallons).toBe(3);
    expect(prevTall.price).toBe(926);

    const prevTallDiff = run({ treatmentType: 'preventative', atticHeight: 'tall', atticDifficulty: 'difficult' });
    expect(prevTallDiff.gallons).toBe(3);
    expect(prevTallDiff.price).toBe(1035);
  });

  test('v2 uses 1x actual wood surface for flat wall/surface-only jobs', () => {
    const wallCur = priceBoraCare({}, {
      atticV2: true,
      surfaceLinearFt: 100,
      surfaceHeightFt: 8,
      treatmentType: 'curative',
    });
    expect(wallCur.woodSurfaceSqFt).toBe(800);
    expect(wallCur.finishedGallons).toBe(2);
    expect(wallCur.gallons).toBe(1);
    expect(wallCur.price).toBe(341);

    const tinyWall = priceBoraCare({}, {
      atticV2: true,
      surfaceLinearFt: 10,
      surfaceHeightFt: 6,
      treatmentType: 'preventative',
    });
    expect(tinyWall.gallons).toBe(1);
    expect(tinyWall.price).toBeGreaterThanOrEqual(150);
  });

  test('invalid v2 enum values default safely and raise manual review reasons', () => {
    const res = priceBoraCare(1521, {
      atticV2: true,
      treatmentType: 'fog',
      atticHeight: 'huge',
      atticDifficulty: 'impossible',
    });
    expect(res.treatmentType).toBe('curative');
    expect(res.atticHeight).toBe('standard');
    expect(res.atticDifficulty).toBe('standard');
    expect(res.requiresManualReview).toBe(true);
    expect(res.manualReviewReasons).toEqual(expect.arrayContaining([
      'invalid_boracare_treatment_type_defaulted',
      'invalid_boracare_attic_height_defaulted',
      'invalid_boracare_attic_difficulty_defaulted',
    ]));
  });

  test('replay preserves pre-gate estimates when gate turns ON and V2 estimates when gate turns OFF', () => {
    // 1. Pre-gate estimate created with gate OFF
    delete process.env.GATE_BORACARE_ATTIC_V2;
    const legacyEst = generateEstimate({ services: { boraCare: { atticSqFt: 1521 } } });
    const legacyLine = legacyEst.lineItems.find((r) => r.service === 'bora_care');
    expect(legacyLine.price).toBe(1500);

    // Flip gate ON and replay pre-gate estimate
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';
    const legacyKnobs = boraCareKnobSignalForReplay({ engineResult: legacyEst });
    const replayedLegacy = generateEstimate({
      services: { boraCare: { atticSqFt: 1521 } },
      boraCarePricingKnobs: legacyKnobs,
    });
    expect(replayedLegacy.lineItems.find((r) => r.service === 'bora_care').price).toBe(1500);

    // 2. V2 estimate created with gate ON
    const v2Est = generateEstimate({
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'curative',
          atticHeight: 'tall',
          atticDifficulty: 'difficult',
        },
      },
    });
    const v2Line = v2Est.lineItems.find((r) => r.service === 'bora_care');
    expect(v2Line.price).toBe(2262);

    // Flip gate OFF and replay V2 estimate
    delete process.env.GATE_BORACARE_ATTIC_V2;
    const v2Knobs = boraCareKnobSignalForReplay({ engineResult: v2Est });
    const replayedV2 = generateEstimate({
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'curative',
          atticHeight: 'tall',
          atticDifficulty: 'difficult',
        },
      },
      boraCarePricingKnobs: v2Knobs,
    });
    expect(replayedV2.lineItems.find((r) => r.service === 'bora_care').price).toBe(2262);
  });

  test('staff revision re-prices when V2 options change and preserves price when unchanged', () => {
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';
    const v2Est = generateEstimate({
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'curative',
          atticHeight: 'tall',
          atticDifficulty: 'standard',
        },
      },
    });
    const storedData = {
      engineInputs: {
        services: {
          boraCare: {
            atticSqFt: 1521,
            treatmentType: 'curative',
            atticHeight: 'tall',
            atticDifficulty: 'standard',
          },
        },
      },
      engineResult: v2Est,
    };

    // Unchanged Bora-Care on revision -> preserves knobs
    const unchangedInput = {
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'curative',
          atticHeight: 'tall',
          atticDifficulty: 'standard',
        },
      },
    };
    applyUnchangedRevisionPricingKnobs(unchangedInput, storedData, { pricing_authority: 'SERVER' });
    expect(unchangedInput.boraCarePricingKnobs).toBeTruthy();

    // Changed treatmentType -> does NOT reuse stale knobs
    const changedInput = {
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'preventative',
          atticHeight: 'tall',
          atticDifficulty: 'standard',
        },
      },
    };
    applyUnchangedRevisionPricingKnobs(changedInput, storedData, { pricing_authority: 'SERVER' });
    expect(changedInput.boraCarePricingKnobs).toBeUndefined();
  });

  test('counts tank refills from unrounded finished gallons (4,801 wood sq ft = 12.0025 gal -> 4 tanks)', () => {
    // 1,371.714... attic sq ft * 3.5 = 4,801 wood sq ft -> 12.0025 finished gal (rounds to 12.00 for display)
    const exact12 = priceBoraCare(1371.4285714, { atticV2: true, treatmentType: 'curative', atticHeight: 'standard' });
    const over12 = priceBoraCare(1371.72, { atticV2: true, treatmentType: 'curative', atticHeight: 'standard' });
    expect(over12.finishedGallons).toBe(12);
    expect(over12.laborHrs).toBeGreaterThan(exact12.laborHrs);
    expect(over12.price).toBeGreaterThan(exact12.price);
  });

  test('db-bridge syncs Bora-Care attic v2 overrides from onetime_boracare and resets when removed', async () => {
    const { syncConstantsFromDB } = require('../services/pricing-engine/db-bridge');
    const constants = require('../services/pricing-engine/constants');
    const makeDb = (rows) => {
      const fn = (table) => {
        if (table === 'pricing_config') return { select: () => Promise.resolve(rows) };
        return { select: () => Promise.resolve([]) };
      };
      fn.schema = { hasTable: async (t) => t === 'pricing_config' };
      return fn;
    };

    try {
      await syncConstantsFromDB(makeDb([
        {
          config_key: 'onetime_boracare',
          data: {
            gal_cost: 91.98,
            wood_multiplier_tall: 5.0,
            difficulty_labor_multiplier: 1.5,
          },
        },
      ]));
      expect(constants.SPECIALTY.boraCare.atticV2.woodMultiplierTall).toBe(5.0);
      expect(constants.SPECIALTY.boraCare.atticV2.difficultyLaborMultiplier).toBe(1.5);

      // Removing the overrides from onetime_boracare restores immutable defaults
      await syncConstantsFromDB(makeDb([{ config_key: 'onetime_boracare', data: { gal_cost: 91.98 } }]));
      expect(constants.SPECIALTY.boraCare.atticV2.woodMultiplierTall).toBe(4.5);
      expect(constants.SPECIALTY.boraCare.atticV2.difficultyLaborMultiplier).toBe(1.4);
    } finally {
      await syncConstantsFromDB(makeDb([{ config_key: 'onetime_boracare', data: { gal_cost: 91.98 } }]));
    }
  });

  test('gate-off revision omitting V2 fields still preserves stored V2 quote verbatim', () => {
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';
    const v2Est = generateEstimate({
      services: {
        boraCare: {
          atticSqFt: 1521,
          treatmentType: 'curative',
          atticHeight: 'tall',
          atticDifficulty: 'difficult',
        },
      },
    });
    expect(v2Est.lineItems.find((l) => l.service === 'bora_care').price).toBe(2262);
    const storedData = {
      engineInputs: {
        services: {
          boraCare: {
            atticSqFt: 1521,
            treatmentType: 'curative',
            atticHeight: 'tall',
            atticDifficulty: 'difficult',
          },
        },
      },
      engineResult: v2Est,
    };

    // Roll back gate: client omits V2 fields on an unrelated revision
    delete process.env.GATE_BORACARE_ATTIC_V2;
    const revInput = { services: { boraCare: { atticSqFt: 1521 } } };
    applyUnchangedRevisionPricingKnobs(revInput, storedData, { pricing_authority: 'SERVER' });
    expect(revInput.boraCarePricingKnobs).toBeTruthy();
    expect(revInput.boraCarePricingKnobs.atticV2).toBe(true);
    const repriced = generateEstimate(revInput);
    expect(repriced.lineItems.find((l) => l.service === 'bora_care').price).toBe(2262);
  });

  test('rawWoodSqFt uses 1x direct wood surface (no attic floor multiplier) and direct priceBoraCare reads live gate', () => {
    process.env.GATE_BORACARE_ATTIC_V2 = 'true';
    // Direct call without explicit atticV2 flag (matches public-ranges.js) reads live gate
    const atticFloor = priceBoraCare({ atticSqFt: 1521 });
    expect(atticFloor.pricingKnobs.atticV2).toBe(true);
    expect(atticFloor.woodSurfaceSqFt).toBe(5324);

    // Already-measured rawWoodSqFt is NOT multiplied by 3.5x or 4.5x (top-level or nested measurements)
    const rawWood = priceBoraCare({ rawWoodSqFt: 2400 }, { treatmentType: 'curative', atticHeight: 'tall' });
    expect(rawWood.woodSurfaceSqFt).toBe(2400);
    expect(rawWood.finishedGallons).toBe(6);
    expect(rawWood.gallons).toBe(3);

    const nestedRawWood = priceBoraCare({}, { measurements: { rawWoodSqFt: 2400 }, treatmentType: 'curative', atticHeight: 'tall' });
    expect(nestedRawWood.woodSurfaceSqFt).toBe(2400);
    expect(nestedRawWood.price).toBe(rawWood.price);
  });
});
