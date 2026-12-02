/**
 * Owner 2026-12-02: Pre-slab large-slab rules (GATE_PRESLAB_LARGE_RULES) and replay parity.
 *
 * Covers:
 *  - Gate OFF: exact legacy prices/hours/flat $170 extended warranty across 100..13,500 sq ft.
 *  - Gate ON: <=5,000 sf treatment prices unchanged; >2,500 sf extended warranty scaling;
 *    >5,000 sf rig-paced labor curve (2,200 sf/hr, 16h cap) + $0.12/sf treatment floor
 *    (scaled proportionally by builder volume discounts, respecting custom floor overrides).
 *  - Non-blocking >5,000 sf advisory: warnings ONLY, never manualReviewReasons or quoteRequired.
 *  - Replay invariance across GATE_PRESLAB_LARGE_RULES flips (pre-gate quotes stay pre-gate,
 *    post-gate quotes stay post-gate, freezeSnapshotRuleStamps pins the era, and
 *    applyUnchangedRevisionPricingKnobs preserves pre-slab on unrelated edits while repricing
 *    when pre-slab inputs change).
 *  - Server/client pre-slab parity across residential & commercial properties.
 */

'use strict';

jest.mock('../models/db', () => jest.fn());

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const { generateEstimate, pricePreSlabTermiticide } = require('../services/pricing-engine');
const { serverRecomputeFromEstimateData, sanitizeClientIdentityFields } = require('../services/admin-estimate-persistence');
const { freezeSnapshotRuleStamps } = require('../services/estimate-floor-signal-replay');
const {
  preSlabLargeRulesSignalForReplay,
  termiticideReplayOverrides,
  applyUnchangedRevisionPricingKnobs,
} = require('../services/estimate-tree-shrub-knob-replay');

function loadClientEstimateEngine() {
  const enginePath = path.resolve(__dirname, '../../client/src/lib/estimateEngine.js');
  const out = esbuild.buildSync({
    stdin: {
      contents: fs.readFileSync(enginePath, 'utf8'),
      resolveDir: path.dirname(enginePath),
      sourcefile: 'estimateEngine.js',
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const savedGateEnv = process.env.GATE_PRESLAB_LARGE_RULES;
const savedCommOnetimeEnv = process.env.GATE_COMMERCIAL_ONETIME_SCOPED;

afterEach(() => {
  if (savedGateEnv === undefined) {
    delete process.env.GATE_PRESLAB_LARGE_RULES;
  } else {
    process.env.GATE_PRESLAB_LARGE_RULES = savedGateEnv;
  }
  if (savedCommOnetimeEnv === undefined) {
    delete process.env.GATE_COMMERCIAL_ONETIME_SCOPED;
  } else {
    process.env.GATE_COMMERCIAL_ONETIME_SCOPED = savedCommOnetimeEnv;
  }
});

describe('Pre-Slab Gate OFF legacy behavior', () => {
  beforeEach(() => {
    delete process.env.GATE_PRESLAB_LARGE_RULES;
  });

  test('small through 13,500 sf keeps legacy treatment prices, 5h labor cap, and flat $170 extended warranty', () => {
    const slabs = [100, 1000, 2500, 5000, 8600, 10000, 13500];
    expect(slabs.map((sf) => pricePreSlabTermiticide({ slabSqFt: sf }, { productKey: 'termidor_sc', labelConfirmed: true }).price))
      .toEqual([198, 513, 1087, 2044, 3339, 3813, 4998]);
    expect(slabs.map((sf) => pricePreSlabTermiticide({ slabSqFt: sf }, { productKey: 'talstar_p', labelConfirmed: true }).price))
      .toEqual([191, 361, 510, 579, 820, 884, 1044]);
    expect(slabs.map((sf) => pricePreSlabTermiticide({ slabSqFt: sf }, { productKey: 'taurus_sc', labelConfirmed: true }).price))
      .toEqual([191, 361, 701, 1271, 2011, 2269, 2913]);

    const large = pricePreSlabTermiticide(
      { slabSqFt: 13500 },
      { productKey: 'termidor_sc', warranty: 'extended', labelConfirmed: true },
    );
    expect(large.laborHrs).toBe(5);
    expect(large.warrantyExtendedPrice).toBe(170);
    expect(large.treatmentPrice).toBe(4998);
    expect(large.price).toBe(5168);
    expect(large.preSlabLargeRules).toBe(false);
    expect(large.largeSlabFloorApplied).toBe(false);
  });
});

describe('GATE_PRESLAB_LARGE_RULES ON large-slab accuracy', () => {
  beforeEach(() => {
    process.env.GATE_PRESLAB_LARGE_RULES = 'true';
  });

  test('<=5,000 sf treatment prices match Gate OFF across all products', () => {
    for (const sf of [100, 1000, 2500, 5000]) {
      for (const productKey of ['termidor_sc', 'taurus_sc', 'talstar_p']) {
        const onRes = pricePreSlabTermiticide({ slabSqFt: sf }, { productKey, labelConfirmed: true });
        const offRes = pricePreSlabTermiticide({ slabSqFt: sf }, { productKey, labelConfirmed: true, preSlabLargeRules: false });
        expect(onRes.treatmentPrice).toBe(offRes.treatmentPrice);
        expect(onRes.laborHrs).toBe(offRes.laborHrs);
        expect(onRes.largeSlabFloorApplied).toBe(false);
      }
    }
  });

  test('extended 5-yr warranty scales above 2,500 sf ($170 + $50 per 1,000 sf rounded up)', () => {
    expect(pricePreSlabTermiticide({ slabSqFt: 2500 }, { warranty: 'extended', labelConfirmed: true }).warrantyExtendedPrice).toBe(170);
    expect(pricePreSlabTermiticide({ slabSqFt: 2501 }, { warranty: 'extended', labelConfirmed: true }).warrantyExtendedPrice).toBe(220);
    expect(pricePreSlabTermiticide({ slabSqFt: 3000 }, { warranty: 'extended', labelConfirmed: true }).warrantyExtendedPrice).toBe(220);
    expect(pricePreSlabTermiticide({ slabSqFt: 5000 }, { warranty: 'extended', labelConfirmed: true }).warrantyExtendedPrice).toBe(320);
    expect(pricePreSlabTermiticide({ slabSqFt: 13500 }, { warranty: 'extended', labelConfirmed: true }).warrantyExtendedPrice).toBe(720);
  });

  test('labor curve above 5,000 sf paces at 2,200 sf/hr and caps at 16h', () => {
    expect(pricePreSlabTermiticide({ slabSqFt: 5000 }, { labelConfirmed: true }).laborHrs).toBe(3.83);
    expect(pricePreSlabTermiticide({ slabSqFt: 6750 }, { labelConfirmed: true }).laborHrs).toBe(4.63);
    expect(pricePreSlabTermiticide({ slabSqFt: 10000 }, { labelConfirmed: true }).laborHrs).toBe(6.11);
    expect(pricePreSlabTermiticide({ slabSqFt: 13500 }, { labelConfirmed: true }).laborHrs).toBe(7.7);
    expect(pricePreSlabTermiticide({ slabSqFt: 35000 }, { labelConfirmed: true }).laborHrs).toBe(16);
  });

  test('Crosscheck Plus >5,000 sf enforces $0.12/sf floor before volume and proportional scaled floor after volume', () => {
    const c8600 = pricePreSlabTermiticide({ slabSqFt: 8600 }, { productKey: 'talstar_p', labelConfirmed: true });
    expect(c8600.treatmentPrice).toBe(1032);
    expect(c8600.largeSlabFloorApplied).toBe(true);

    const c10000 = pricePreSlabTermiticide({ slabSqFt: 10000 }, { productKey: 'talstar_p', labelConfirmed: true });
    expect(c10000.treatmentPrice).toBe(1200);
    expect(c10000.largeSlabFloorApplied).toBe(true);

    const c13500 = pricePreSlabTermiticide({ slabSqFt: 13500 }, { productKey: 'talstar_p', labelConfirmed: true });
    expect(c13500.treatmentPrice).toBe(1620);
    expect(c13500.largeSlabFloorApplied).toBe(true);

    const c13500Five = pricePreSlabTermiticide({ slabSqFt: 13500 }, { productKey: 'talstar_p', volumeDiscount: '5plus', labelConfirmed: true });
    expect(c13500Five.treatmentPrice).toBe(1458);

    const c13500Ten = pricePreSlabTermiticide({ slabSqFt: 13500 }, { productKey: 'talstar_p', volumeDiscount: '10plus', labelConfirmed: true });
    expect(c13500Ten.treatmentPrice).toBe(1377);

    // Custom floor override retains precedence if supplied.
    const overridden = pricePreSlabTermiticide(
      { slabSqFt: 13500 },
      { productKey: 'talstar_p', customFloorBeforeVolumeDiscount: 510, customFloorAfterVolumeDiscount: 510, labelConfirmed: true },
    );
    expect(overridden.largeSlabFloorApplied).toBe(false);
  });

  test('size alone never triggers manual review or quoteRequired (warnings ONLY)', () => {
    const res = pricePreSlabTermiticide({ slabSqFt: 13500 }, { productKey: 'termidor_sc', labelConfirmed: true });
    expect(res.quoteRequired).toBe(false);
    expect(res.requiresManualReview).toBe(false);
    expect(res.manualReviewReasons).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/Large slab \(>5,000 sq ft\)/);
  });
});

describe('Pre-Slab replay invariance across gate flips and staff revisions', () => {
  beforeEach(() => {
    process.env.GATE_COMMERCIAL_ONETIME_SCOPED = 'true';
  });

  const realRecompute = (data, deps = {}) => serverRecomputeFromEstimateData(data, {
    needsSync: () => false,
    priorQualifyingServices: [],
    recurringCustomer: false,
    ...deps,
  });

  const basePreSlabEngineInputs = (overrides = {}) => ({
    homeSqFt: 2000,
    lotSqFt: 10000,
    propertyType: 'commercial',
    services: {
      preSlabTermiticide: {
        slabSqFt: 13500,
        productKey: 'talstar_p',
        warranty: 'extended',
        volumeDiscount: 'none',
        jobContext: 'standalone',
        labelConfirmed: true,
        bifenthrinLabelBottle: 'lesco_crosscheck_plus',
        ...(overrides.preSlab || {}),
      },
      ...(overrides.extraServices || {}),
    },
  });

  test('pre-gate saved quote replays byte-identically when GATE_PRESLAB_LARGE_RULES flips ON', async () => {
    delete process.env.GATE_PRESLAB_LARGE_RULES;
    const inputs = basePreSlabEngineInputs();
    const saved = await realRecompute({ engineInputs: inputs });
    const storedEstimateData = {
      engineInputs: inputs,
      engineResult: saved.rawEngineResult,
      result: saved.serverResult,
    };

    expect(saved.serverResult.oneTime.total).toBe(1044 + 170); // 1,214
    expect(preSlabLargeRulesSignalForReplay(storedEstimateData)).toBe(false);

    // Now flip gate ON
    process.env.GATE_PRESLAB_LARGE_RULES = 'true';

    // Fresh quote under live gate charges new large rules ($1,620 + $720 = $2,340)
    const freshLive = await realRecompute({ engineInputs: inputs });
    expect(freshLive.serverResult.oneTime.total).toBe(1620 + 720);

    // Replaying stored quote with replaySavedPricingKnobs keeps pre-gate total ($1,214)
    const replayed = await realRecompute(storedEstimateData, { replaySavedPricingKnobs: true });
    expect(replayed.serverResult.oneTime.total).toBe(1044 + 170);
    const replayedLine = replayed.rawEngineResult.lineItems.find((li) => li.service === 'pre_slab_termiticide');
    expect(replayedLine.preSlabLargeRules).toBe(false);
    expect(replayedLine.laborHrs).toBe(5);
    expect(replayedLine.warrantyExtendedPrice).toBe(170);
    expect(replayedLine.treatmentPrice).toBe(1044);

    // Client cannot forge preSlabLargeRulesReplay on a fresh unstored save
    const sanitized = sanitizeClientIdentityFields({ ...inputs, preSlabLargeRulesReplay: false });
    expect(sanitized.preSlabLargeRulesReplay).toBeUndefined();
  });

  test('post-gate saved quote replays byte-identically when GATE_PRESLAB_LARGE_RULES rolls back OFF', async () => {
    process.env.GATE_PRESLAB_LARGE_RULES = 'true';
    const inputs = basePreSlabEngineInputs({ preSlab: { productKey: 'termidor_sc' } });
    const saved = await realRecompute({ engineInputs: inputs });
    const storedEstimateData = {
      engineInputs: inputs,
      engineResult: saved.rawEngineResult,
      result: saved.serverResult,
    };

    expect(saved.serverResult.oneTime.total).toBe(5176 + 720);
    expect(preSlabLargeRulesSignalForReplay(storedEstimateData)).toBe(true);

    // Roll gate back OFF
    delete process.env.GATE_PRESLAB_LARGE_RULES;

    const replayed = await realRecompute(storedEstimateData, { replaySavedPricingKnobs: true });
    expect(replayed.serverResult.oneTime.total).toBe(5176 + 720);
    const replayedLine = replayed.rawEngineResult.lineItems.find((li) => li.service === 'pre_slab_termiticide');
    expect(replayedLine.preSlabLargeRules).toBe(true);
    expect(replayedLine.laborHrs).toBe(7.7);
    expect(replayedLine.warrantyExtendedPrice).toBe(720);
  });

  test('freezeSnapshotRuleStamps pins preSlabLargeRules onto sendSnapshot', () => {
    delete process.env.GATE_PRESLAB_LARGE_RULES;
    const est = generateEstimate(basePreSlabEngineInputs());
    const data = { engineResult: est, sendSnapshot: {} };
    freezeSnapshotRuleStamps(data);
    expect(data.sendSnapshot.preSlabLargeRules).toBe(false);
    expect(termiticideReplayOverrides({ sendSnapshot: data.sendSnapshot }).preSlabLargeRulesReplay).toBe(false);

    // Quote without pre-slab returns null signal (does not pin preSlabLargeRulesReplay)
    expect(preSlabLargeRulesSignalForReplay({ engineResult: { lineItems: [] }, sendSnapshot: {} })).toBeNull();
  });

  test('applyUnchangedRevisionPricingKnobs preserves pre-gate era on unrelated edits and reprices when pre-slab inputs change', async () => {
    delete process.env.GATE_PRESLAB_LARGE_RULES;
    const initialInputs = basePreSlabEngineInputs();
    const saved = await realRecompute({ engineInputs: initialInputs });
    const storedData = {
      engineInputs: initialInputs,
      engineResult: saved.rawEngineResult,
      result: saved.serverResult,
    };

    process.env.GATE_PRESLAB_LARGE_RULES = 'true';

    // Unrelated edit (e.g. adding wasp service): pre-slab keeps $1,214
    const revisedUnchanged = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ extraServices: { wasp: { nestCount: 1 } } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(revisedUnchanged.preSlabLargeRulesReplay).toBe(false);
    const unchangedEngine = generateEstimate(revisedUnchanged);
    const unchangedPs = unchangedEngine.lineItems.find((li) => li.service === 'pre_slab_termiticide');
    expect(unchangedPs.price).toBe(1044 + 170);

    // Changing slabSqFt drops pin and prices under live gate ($1,620 + $720)
    const revisedSqFt = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { slabSqFt: 13501 } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(revisedSqFt.preSlabLargeRulesReplay).toBeUndefined();

    // Changing productKey or omitted productKey vs stored talstar_p drops pin
    const revisedProd = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { productKey: 'termidor_sc' } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(revisedProd.preSlabLargeRulesReplay).toBeUndefined();

    const omittedProd = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { productKey: undefined } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(omittedProd.preSlabLargeRulesReplay).toBeUndefined();

    // Changing warranty drops pin
    const revisedWarranty = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { warranty: 'basic' } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(revisedWarranty.preSlabLargeRulesReplay).toBeUndefined();

    // Changing volumeDiscount drops pin
    const revisedVol = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { volumeDiscount: '5plus' } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(revisedVol.preSlabLargeRulesReplay).toBeUndefined();

    // Equivalent Admin V2 field aliases ('EXTENDED' / 'NONE' / 'talak' -> talstar_p) DO preserve
    const aliasUnchanged = applyUnchangedRevisionPricingKnobs(
      basePreSlabEngineInputs({ preSlab: { productKey: 'talak', warranty: 'EXTENDED', volumeDiscount: 'NONE' } }),
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(aliasUnchanged.preSlabLargeRulesReplay).toBe(false);

    // P1 revision measurement order: property buildingSlabSqFt (5,000) must not override manual preSlab.slabSqFt (13,500)
    const propertyPlusManual = applyUnchangedRevisionPricingKnobs(
      { ...basePreSlabEngineInputs(), buildingSlabSqFt: 5000 },
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(propertyPlusManual.preSlabLargeRulesReplay).toBe(false);

    const changedManualVsProperty = applyUnchangedRevisionPricingKnobs(
      { ...basePreSlabEngineInputs({ preSlab: { slabSqFt: 14000 } }), buildingSlabSqFt: 5000 },
      storedData,
      { status: 'sent', pricing_authority: 'SERVER' },
    );
    expect(changedManualVsProperty.preSlabLargeRulesReplay).toBeUndefined();
  });

  test('P0 security: nested client preSlabLargeRules boolean is stripped and cannot bypass live gate or replay pin', async () => {
    process.env.GATE_PRESLAB_LARGE_RULES = 'true';
    const forgedInputs = basePreSlabEngineInputs({ preSlab: { preSlabLargeRules: false } });

    // Both generateEstimate and serverRecomputeFromEstimateData must reject the nested boolean
    const direct = generateEstimate(forgedInputs);
    const directPs = direct.lineItems.find((li) => li.service === 'pre_slab_termiticide');
    expect(directPs.preSlabLargeRules).toBe(true);
    expect(directPs.price).toBe(1620 + 720);

    const recomputed = await realRecompute({ engineInputs: forgedInputs });
    expect(recomputed.serverResult.oneTime.total).toBe(1620 + 720);

    const sanitized = sanitizeClientIdentityFields(structuredClone(forgedInputs));
    expect(sanitized.services.preSlabTermiticide.preSlabLargeRules).toBeUndefined();

    // Nested true cannot override a pre-gate false replay pin either
    const forgedReplay = generateEstimate({
      ...basePreSlabEngineInputs({ preSlab: { preSlabLargeRules: true } }),
      preSlabLargeRulesReplay: false,
    });
    const replayPs = forgedReplay.lineItems.find((li) => li.service === 'pre_slab_termiticide');
    expect(replayPs.preSlabLargeRules).toBe(false);
    expect(replayPs.price).toBe(1044 + 170);
  });
});

describe('Client estimateEngine pre-slab matches server across products, commercial properties, and gate states', () => {
  const clientEngine = loadClientEstimateEngine();

  test('commercial pre-slab honors commercialOneTimeScoped gate (OFF = commercial_pest manual quote on both; ON = auto-priced)', () => {
    delete process.env.GATE_COMMERCIAL_ONETIME_SCOPED;
    const serverOff = generateEstimate({
      homeSqFt: 2000,
      lotSqFt: 10000,
      propertyType: 'commercial',
      services: { preSlab: { slabSqFt: 13500, productKey: 'termidor_sc', labelConfirmed: true } },
    });
    const clientOff = clientEngine.calculateEstimate({
      propertyType: 'Commercial',
      commercialOneTimeScoped: false,
      svcPreslab: true,
      preslabSqft: 13500,
      preslabProductKey: 'termidor_sc',
      preslabLabelConfirmed: true,
    });
    expect(serverOff.lineItems.some((l) => l.service === 'pre_slab_termiticide')).toBe(false);
    expect(serverOff.lineItems.some((l) => l.service === 'commercial_pest' && l.quoteRequired === true)).toBe(true);
    expect(clientOff.oneTime.items).toEqual([]);
    expect(clientOff.specItems.some((l) => l.service === 'commercial_pest' && l.quoteRequired === true)).toBe(true);

    process.env.GATE_COMMERCIAL_ONETIME_SCOPED = 'true';
    const serverOn = generateEstimate({
      homeSqFt: 2000,
      lotSqFt: 10000,
      propertyType: 'commercial',
      services: { preSlab: { slabSqFt: 13500, productKey: 'termidor_sc', warranty: 'basic', labelConfirmed: true } },
    });
    const clientOn = clientEngine.calculateEstimate({
      propertyType: 'Commercial',
      commercialOneTimeScoped: true,
      svcPreslab: true,
      preslabSqft: 13500,
      preslabProductKey: 'termidor_sc',
      preslabWarranty: 'BASIC',
      preslabLabelConfirmed: true,
    });
    const sLine = serverOn.lineItems.find((l) => l.service === 'pre_slab_termiticide');
    const cLine = clientOn.oneTime.items.find((l) => l.service === 'pre_slab_termiticide');
    expect(sLine.price).toBe(cLine.price);
    expect(cLine.isCommercial).toBe(true);
  });

  test.each([false, true])('client and server match across 2,500 / 5,000 / 8,600 / 13,500 sf (preSlabLargeRules=%s)', (largeRules) => {
    for (const sf of [2500, 5000, 8600, 13500]) {
      for (const productKey of ['termidor_sc', 'taurus_sc', 'talstar_p']) {
        for (const warranty of ['BASIC', 'EXTENDED']) {
          for (const vol of ['NONE', '5', '10']) {
            const serverVol = vol === '5' ? '5plus' : vol === '10' ? '10plus' : 'none';
            const jobContext = vol === 'NONE' ? 'standalone' : 'builderBatch';
            const serverRes = pricePreSlabTermiticide(
              { slabSqFt: sf },
              {
                productKey,
                ...(productKey === 'taurus_sc' ? { customContainerCost: 86.63 } : {}),
                warranty: warranty.toLowerCase(),
                volumeDiscount: serverVol,
                jobContext,
                labelConfirmed: true,
                preSlabLargeRules: largeRules,
              },
            );
            const clientEst = clientEngine.calculateEstimate({
              propertyType: 'Commercial',
              commercialOneTimeScoped: true,
              svcPreslab: true,
              preslabSqft: sf,
              preslabProductKey: productKey,
              preslabWarranty: warranty,
              preslabVolume: vol,
              preslabJobContext: jobContext,
              preslabLabelConfirmed: true,
              preSlabLargeRules: largeRules,
              urgency: 'NONE',
              isAfterHours: false,
            });
            const ps = clientEst.oneTime.items.find((item) => item.service === 'pre_slab_termiticide');
            expect(ps).toBeTruthy();
            expect(ps.price).toBe(serverRes.price);
            expect(ps.warrAdd).toBe(serverRes.warrantyExtendedPrice);
            expect(ps.laborHrs).toBe(serverRes.laborHrs);
            expect(ps.largeSlabFloorApplied).toBe(serverRes.largeSlabFloorApplied);
          }
        }
      }
    }
  });
});
