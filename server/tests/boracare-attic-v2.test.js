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
});
