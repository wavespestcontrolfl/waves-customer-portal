/**
 * General Pest & One-Time Pest gated pricing rules (owner 2026-12-02 "all rec")
 * and residential >20,000 sq ft manual-review safety guard:
 *   1. GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP (dark): exempts existing WaveGuard
 *      recurring members from the $99-inclusive Visit-1 clamp on one-time pest
 *      while keeping the $199 one-time floor.
 *   2. GATE_PEST_LARGE_HOME_BRACKETS (dark): raises 3,000 / 4,000 / 5,500 sq ft
 *      new pest footprint brackets from +6/+10/+16 to +12/+20/+32 ($124/$132/$144
 *      quarterly at $112 base), continuing +$8/1,000 sq ft smoothly above 5,500.
 *   3. Always-on residential >20,000 sq ft safety guard on pricePestControl: sets
 *      requiresManualReview=true, pricingConfidence='low', and
 *      'residential_pest_footprint_over_20000' without changing <=20k prices or
 *      breaking numeric pricing continuity above 20k.
 *   4. Replay invariance + client estimateEngine.js preview parity.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const path = require('path');
const esbuild = require('esbuild');
const constants = require('../services/pricing-engine/constants');
const { generateEstimate } = require('../services/pricing-engine');
const { pricePestControl, priceOneTimePest } = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const {
  savedFloorReplaySignals,
  freezeSnapshotRuleStamps,
  pestLargeHomeBracketsSignal,
  oneTimePestMemberPerkUnclampSignal,
} = require('../services/estimate-floor-signal-replay');
const { CLIENT_IDENTITY_FIELDS, sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { lawnV2FeatureFlags, pestLargeHomeBracketsLive, oneTimePestMemberPerkUnclampLive } = require('../config/feature-gates');

const PERK_GATE = 'GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP';
const LARGE_GATE = 'GATE_PEST_LARGE_HOME_BRACKETS';

let clientEngineCache = null;
function loadClientEstimateEngine() {
  if (clientEngineCache) return clientEngineCache;
  const entry = path.join(__dirname, '../../client/src/lib/estimateEngine.js');
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', out.outputFiles[0].text);
  fn(require, mod, mod.exports);
  clientEngineCache = mod.exports;
  return clientEngineCache;
}

const baseInput = (homeSqFt, services, extra = {}) => ({
  homeSqFt,
  lotSqFt: 9000,
  stories: 1,
  yearBuilt: 2020,
  services,
  ...extra,
});
const findLine = (res, svc) => res.lineItems.find((l) => l.service === svc);

describe('General Pest gated rules, >20k guard, replay, and client parity', () => {
  const prevPerk = process.env[PERK_GATE];
  const prevLarge = process.env[LARGE_GATE];

  afterEach(() => {
    if (prevPerk === undefined) delete process.env[PERK_GATE];
    else process.env[PERK_GATE] = prevPerk;
    if (prevLarge === undefined) delete process.env[LARGE_GATE];
    else process.env[LARGE_GATE] = prevLarge;
  });

  test('new gates default OFF (dark) and require strict true', () => {
    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];
    expect(oneTimePestMemberPerkUnclampLive()).toBe(false);
    expect(pestLargeHomeBracketsLive()).toBe(false);
    expect(lawnV2FeatureFlags().oneTimePestMemberPerkUnclamped).toBeUndefined();
    expect(lawnV2FeatureFlags().pestLargeHomeBrackets).toBeUndefined();

    process.env[PERK_GATE] = '1';
    process.env[LARGE_GATE] = 'on';
    expect(oneTimePestMemberPerkUnclampLive()).toBe(false);
    expect(pestLargeHomeBracketsLive()).toBe(false);

    process.env[PERK_GATE] = 'true';
    process.env[LARGE_GATE] = 'true';
    expect(oneTimePestMemberPerkUnclampLive()).toBe(true);
    expect(pestLargeHomeBracketsLive()).toBe(true);
    expect(lawnV2FeatureFlags()).toMatchObject({
      oneTimePestMemberPerkUnclamped: true,
      pestLargeHomeBrackets: true,
    });
  });

  test('GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP: OFF preserves Visit-1 clamp; ON gives full 15% perk down to $199 floor', () => {
    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];

    const off2000 = priceOneTimePest({ footprint: 2000 }, { isRecurringCustomer: true });
    expect(off2000.recurringIncentiveClampApplied).toBe(true);
    expect(off2000.price).toBe(212);
    expect(off2000.oneTimePestMemberPerkUnclamped).toBe(false);

    process.env[PERK_GATE] = 'true';
    // At 1,200 sf (Q=$102): list = max(184, 221) = $221; 15% off = $188 -> $199 floor (unclamped from $202 Visit-1 + $1)
    const on1200 = priceOneTimePest({ footprint: 1200 }, { isRecurringCustomer: true });
    expect(on1200.price).toBe(199);
    expect(on1200.recurringIncentiveClampApplied).toBe(false);
    expect(on1200.oneTimePestMemberPerkUnclamped).toBe(true);

    // At 2,000 sf (Q=$112): list = $232; 15% off = $197 -> $199 floor (vs clamped $212)
    const on2000 = priceOneTimePest({ footprint: 2000 }, { isRecurringCustomer: true });
    expect(on2000.price).toBe(199);
    expect(on2000.recurringIncentiveClampApplied).toBe(false);

    // At 10,000 sf (Q=$164): list = max(295, 289) = $295; 15% off = $251 (vs $264 Visit-1 + $1)
    const on10000 = priceOneTimePest({ footprint: 10000 }, { isRecurringCustomer: true });
    expect(on10000.price).toBe(251);
    expect(on10000.recurringIncentiveClampApplied).toBe(false);

    // Non-members remain unaffected and cannot undercut Visit 1 + $1
    const nonMember = priceOneTimePest({ footprint: 2000 }, { isRecurringCustomer: false });
    expect(nonMember.price).toBe(232);
    expect(nonMember.recurringIncentiveClampApplied).toBe(false);

    // Mixed quote (quarterly + one-time pest) for a NEW customer with no prior plan MUST stay clamped ($212, not $199)
    const mixedNew = generateEstimate(baseInput(2000, {
      pest: { frequency: 'quarterly' },
      oneTimePest: { urgency: 'NONE' },
    }));
    const mixedNewOt = findLine(mixedNew, 'one_time_pest');
    expect(mixedNewOt.price).toBe(212);
    expect(mixedNewOt.recurringIncentiveClampApplied).toBe(true);

    // Verified existing member (priorQualifyingServices): the full 15% off, down to the plan customer's $149 minimum
    const existingMember = generateEstimate({
      ...baseInput(2000, { oneTimePest: { urgency: 'NONE' } }),
      priorQualifyingServices: ['lawn_care'],
    });
    const memberOt = findLine(existingMember, 'one_time_pest');
    expect(memberOt.price).toBe(197);
    expect(memberOt.recurringIncentiveClampApplied).toBe(false);
  });

  test('GATE_PEST_LARGE_HOME_BRACKETS: OFF keeps +6/+10/+16; ON raises 3k/4k/5.5k to $124/$132/$144 and continues +$8/1k above 5.5k', () => {
    delete process.env[LARGE_GATE];
    expect(pricePestControl({ footprint: 2500 }, { frequency: 'quarterly' }).basePrice).toBe(115);
    expect(pricePestControl({ footprint: 3000 }, { frequency: 'quarterly' }).basePrice).toBe(118);
    expect(pricePestControl({ footprint: 4000 }, { frequency: 'quarterly' }).basePrice).toBe(122);
    expect(pricePestControl({ footprint: 5500 }, { frequency: 'quarterly' }).basePrice).toBe(128);
    expect(pricePestControl({ footprint: 8000 }, { frequency: 'quarterly' }).basePrice).toBe(148);

    process.env[LARGE_GATE] = 'true';
    expect(pricePestControl({ footprint: 2500 }, { frequency: 'quarterly' }).basePrice).toBe(115);
    expect(pricePestControl({ footprint: 3000 }, { frequency: 'quarterly' }).basePrice).toBe(124);
    expect(pricePestControl({ footprint: 4000 }, { frequency: 'quarterly' }).basePrice).toBe(132);
    expect(pricePestControl({ footprint: 5500 }, { frequency: 'quarterly' }).basePrice).toBe(144);
    expect(pricePestControl({ footprint: 6500 }, { frequency: 'quarterly' }).basePrice).toBe(152);
    expect(pricePestControl({ footprint: 8000 }, { frequency: 'quarterly' }).basePrice).toBe(164);

    // Bi-monthly and monthly follow quarterly smoothly
    const q55 = pricePestControl({ footprint: 5500 }, { frequency: 'bimonthly' });
    expect(q55.basePrice).toBe(144);
    expect(q55.perApp).toBe(Math.round(144 * constants.PEST.frequencyDiscounts.v2.bimonthly * 100) / 100);
    expect(q55.pestLargeHomeBrackets).toBe(true);
  });

  test('always-on residential >20,000 sq ft safety guard triggers manual review without breaking numeric continuity', () => {
    const atLimit = pricePestControl({ footprint: 20000 }, { frequency: 'quarterly', pestLargeHomeBrackets: false });
    expect(atLimit.manualReviewReasons).not.toContain('residential_pest_footprint_over_20000');

    const over = pricePestControl({ footprint: 58081 }, { frequency: 'quarterly', pestLargeHomeBrackets: false });
    expect(over.requiresManualReview).toBe(true);
    expect(over.pricingConfidence).toBe('low');
    expect(over.manualReviewReasons).toContain('residential_pest_footprint_over_20000');
    expect(over.lowConfidenceReasons).toContain('residential_pest_footprint_over_20000');
    expect(over.warnings.some((w) => w.includes('20,000 sq ft'))).toBe(true);
    expect(Number.isFinite(over.basePrice)).toBe(true);
    expect(over.basePrice).toBeGreaterThan(200);
  });

  test('replay invariance across gate flips for pre-gate unstamped quotes and post-gate stamped quotes', () => {
    expect(CLIENT_IDENTITY_FIELDS).toEqual(expect.arrayContaining([
      'pestLargeHomeBracketsReplay',
      'oneTimePestMemberPerkUnclampedReplay',
    ]));
    expect(sanitizeClientIdentityFields({
      pestLargeHomeBracketsReplay: true,
      oneTimePestMemberPerkUnclampedReplay: true,
    })).toEqual({});

    // Non-pest estimate gets null from both signals so sendSnapshot stays clean
    const nonPest = { engineInputs: { services: { exclusion: {} } }, engineResult: { lineItems: [{ service: 'rodent_exclusion', price: 500 }] } };
    expect(pestLargeHomeBracketsSignal(nonPest)).toBeNull();
    expect(oneTimePestMemberPerkUnclampSignal(nonPest)).toBeNull();

    // Gate OFF quote saved & mapped -> later replay with gates ON keeps OFF prices
    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];
    const soldOffEngine = generateEstimate(baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true }));
    expect(findLine(soldOffEngine, 'pest_control').basePrice).toBe(122);
    expect(findLine(soldOffEngine, 'one_time_pest').price).toBe(222); // Q=122 + 99 + 1 clamp
    const soldOffSaved = { engineInputs: baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true }), engineResult: soldOffEngine, result: mapV1ToLegacyShape(soldOffEngine) };

    process.env[PERK_GATE] = 'true';
    process.env[LARGE_GATE] = 'true';
    const replaySignalsOff = savedFloorReplaySignals(soldOffSaved);
    expect(replaySignalsOff.pestLargeHomeBracketsReplay).toBe(false);
    expect(replaySignalsOff.oneTimePestMemberPerkUnclampedReplay).toBe(false);
    const replayedOff = generateEstimate({ ...soldOffSaved.engineInputs, ...replaySignalsOff, savedEstimateReplay: true });
    expect(findLine(replayedOff, 'pest_control').basePrice).toBe(122);
    expect(findLine(replayedOff, 'one_time_pest').price).toBe(222);

    // Pre-gate unstamped historical pest quote (no line stamps) also stays OFF when gates turn ON
    const preGateSaved = {
      engineInputs: baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true }),
      result: { results: { pest: { pa: 122, apps: 4, ann: 488, mo: 40.67 }, oneTime: [{ service: 'one_time_pest', price: 222 }] } },
    };
    const preGateSignals = savedFloorReplaySignals(preGateSaved);
    expect(preGateSignals.pestLargeHomeBracketsReplay).toBe(false);
    expect(preGateSignals.oneTimePestMemberPerkUnclampedReplay).toBe(false);

    // Gate ON quote saved -> later replay with gates OFF keeps ON prices
    const soldOnInput = baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true });
    const soldOnEngine = generateEstimate(soldOnInput);
    expect(findLine(soldOnEngine, 'pest_control').basePrice).toBe(132);
    expect(findLine(soldOnEngine, 'one_time_pest').price).toBe(216); // max(238, 254)=254 * 0.85 = 216
    const snapCopy = { engineInputs: soldOnInput, engineResult: soldOnEngine, sendSnapshot: { pricingBundle: { services: [] } } };
    freezeSnapshotRuleStamps(snapCopy);
    expect(snapCopy.sendSnapshot.pestLargeHomeBrackets).toBe(true);
    expect(snapCopy.sendSnapshot.oneTimePestMemberPerkUnclamped).toBe(true);

    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];
    const replaySignalsOn = savedFloorReplaySignals({ engineInputs: soldOnInput, result: mapV1ToLegacyShape(soldOnEngine) });
    expect(replaySignalsOn.pestLargeHomeBracketsReplay).toBe(true);
    expect(replaySignalsOn.oneTimePestMemberPerkUnclampedReplay).toBe(true);
    const replayedOn = generateEstimate({ ...soldOnInput, ...replaySignalsOn, savedEstimateReplay: true });
    expect(findLine(replayedOn, 'pest_control').basePrice).toBe(132);
    expect(findLine(replayedOn, 'one_time_pest').price).toBe(216);

    // Conflicting result vs stale engineResult containers: authoritative container wins cleanly
    const revisedFalseStaleTrue = {
      result: { lineItems: [{ service: 'pest_control', perApp: 122, pestLargeHomeBrackets: false }, { service: 'one_time_pest', price: 222, pestLargeHomeBrackets: false, oneTimePestMemberPerkUnclamped: false }] },
      engineResult: { lineItems: [{ service: 'pest_control', perApp: 132, pestLargeHomeBrackets: true }, { service: 'one_time_pest', price: 216, pestLargeHomeBrackets: true, oneTimePestMemberPerkUnclamped: true }] },
    };
    expect(pestLargeHomeBracketsSignal(revisedFalseStaleTrue)).toBe(false);
    expect(oneTimePestMemberPerkUnclampSignal(revisedFalseStaleTrue)).toBe(false);

    // Bare top-level stamped rows (without result/engineResult wrapper) also preserve true stamps
    expect(pestLargeHomeBracketsSignal({ service: 'pest_control', pestLargeHomeBrackets: true })).toBe(true);
    expect(oneTimePestMemberPerkUnclampSignal({ service: 'one_time_pest', pestLargeHomeBrackets: true, oneTimePestMemberPerkUnclamped: true })).toBe(true);

    // compactLineItem in lead-estimate-automation preserves both stamps across gate flips
    const { compactLineItem } = require('../services/lead-estimate-automation');
    const compactedLines = soldOnEngine.lineItems.map(compactLineItem);
    const compactedSaved = {
      engineInputs: soldOnInput,
      engineResult: { summary: soldOnEngine.summary, lineItems: compactedLines },
    };
    const compactedReplay = savedFloorReplaySignals(compactedSaved);
    expect(compactedReplay.pestLargeHomeBracketsReplay).toBe(true);
    expect(compactedReplay.oneTimePestMemberPerkUnclampedReplay).toBe(true);
    const replayedCompacted = generateEstimate({ ...soldOnInput, ...compactedReplay, savedEstimateReplay: true });
    expect(findLine(replayedCompacted, 'pest_control').basePrice).toBe(132);
    expect(findLine(replayedCompacted, 'one_time_pest').price).toBe(216);
  });

  test('client estimateEngine.js matches server for pestLargeHomeBrackets and oneTimePestMemberPerkUnclamped', () => {
    const { calculateEstimate } = loadClientEstimateEngine();
    for (const [sqft, large, member] of [
      [2000, false, true],
      [2000, true, true],
      [4000, false, false],
      [4000, true, false],
      [4000, true, true],
      [5500, true, true],
    ]) {
      const serverRes = generateEstimate({
        homeSqFt: sqft,
        lotSqFt: 9000,
        stories: 1,
        yearBuilt: 2020,
        recurringCustomer: member,
        pestLargeHomeBracketsReplay: large,
        oneTimePestMemberPerkUnclampedReplay: member ? true : false,
        services: { pest: { frequency: 'quarterly' }, oneTimePest: {} },
      });
      const srvPest = findLine(serverRes, 'pest_control');
      const srvOt = findLine(serverRes, 'one_time_pest');

      const clientRes = calculateEstimate({
        homeSqFt: sqft,
        lotSqFt: 9000,
        stories: 1,
        propertyType: 'Single Family',
        urgency: 'NONE',
        isAfterHours: false,
        isRecurringCustomer: member,
        svcPest: true,
        svcOnetimePest: true,
        pestLargeHomeBrackets: large,
        oneTimePestMemberPerkUnclamped: member ? true : false,
      });
      const cliOt = clientRes.oneTime.items.find((i) => i.service === 'one_time_pest');
      expect(clientRes.results.pest.pa).toBe(srvPest.basePrice);
      expect(cliOt.price).toBe(srvOt.price);
    }
  });

  test('staff revisions preserve unchanged pest gate rules while CLIENT_FALLBACK refuses unverified raised-bracket/perk saves and forged stamps', async () => {
    const { resolveServerAuthoritativePricing } = require('../services/admin-estimate-persistence');

    // 1. Saved 4,000 sq ft quarterly pest quote priced BEFORE gates turned ON ($122)
    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];
    const initialInput = baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true });
    const initialEngine = generateEstimate(initialInput);
    const storedEstimateData = {
      engineInputs: initialInput,
      engineResult: initialEngine,
      result: mapV1ToLegacyShape(initialEngine),
    };
    const storedEstimateRow = { status: 'sent', sent_at: '2026-12-01T12:00:00Z', pricing_authority: 'SERVER' };

    // Flip both gates ON; staff revises to add an unrelated service (shrubs) without touching pest/oneTimePest/size
    process.env[PERK_GATE] = 'true';
    process.env[LARGE_GATE] = 'true';
    const revisedInput = baseInput(4000, {
      pest: { frequency: 'quarterly' },
      oneTimePest: {},
      termiteMonitoring: {},
    }, {
      recurringCustomer: true,
      pestLargeHomeBracketsReplay: true, // client-spoofed claim must be stripped and replaced by stored false
      oneTimePestMemberPerkUnclampedReplay: true,
    });
    const revisedData = {
      engineInputs: revisedInput,
      result: {},
    };
    const revOut = await resolveServerAuthoritativePricing({
      estimateData: revisedData,
      clientPreview: { annualTotal: 488, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData,
      storedEstimateRow,
    });
    expect(revOut.audit.pricing_authority).toBe('SERVER');
    expect(findLine(revisedData.engineResult, 'pest_control').basePrice).toBe(122);
    expect(findLine(revisedData.engineResult, 'one_time_pest').price).toBe(222);

    // Editing building size to 5,500 sq ft reprices on the live raised brackets ($144)
    const resizedData = {
      engineInputs: baseInput(5500, { pest: { frequency: 'quarterly' } }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: resizedData,
      clientPreview: { annualTotal: 576, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData,
      storedEstimateRow,
    });
    expect(findLine(resizedData.engineResult, 'pest_control').basePrice).toBe(144);

    // Website-generated quote persisted with singular `engineInput` (using footprintSqFt alias) and compact line (no footprintUsed)
    // keeps its $122 legacy bracket on staff revision adding an unrelated service after gate flips ON.
    const storedWebsiteQuote = {
      engineInput: { property: { footprintSqFt: 4000, lotSqFt: 10000 }, services: { pest: { frequency: 'quarterly' } } },
      engineResult: {
        lineItems: [{ service: 'pest_control', annual: 488, pestLargeHomeBrackets: false }],
      },
    };
    const revisedWebsiteData = {
      engineInputs: baseInput(4000, { pest: { frequency: 'quarterly' }, termiteMonitoring: {} }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: revisedWebsiteData,
      clientPreview: { annualTotal: 758, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData: storedWebsiteQuote,
      storedEstimateRow,
    });
    expect(findLine(revisedWebsiteData.engineResult, 'pest_control').basePrice).toBe(122);

    // Admin V2 quote stores cadence in engineRequest.options.pestTier and mapped results.pest.apps/label (no .frequency):
    // changing quarterly -> monthly after gate flips ON MUST reprice on live raised brackets ($102.96, not $95.16).
    const storedV2Quote = {
      inputs: { homeSqFt: 4000, stories: 1, lotSqFt: 10000 },
      engineRequest: { options: { pestTier: 'quarterly' } },
      result: { results: { pest: { pa: 122, apps: 4, label: 'Quarterly', pestLargeHomeBrackets: false } } },
    };
    const v2FreqChanged = {
      engineInputs: baseInput(4000, { pest: { frequency: 'monthly' } }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: v2FreqChanged,
      clientPreview: { annualTotal: 1235.52, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData: storedV2Quote,
      storedEstimateRow,
    });
    expect(findLine(v2FreqChanged.engineResult, 'pest_control').perApp).toBe(102.96);

    // Mixed quote (recurring + one-time pest): changing recurring quarterly -> monthly while keeping one-time unchanged
    // reprices recurring on live raised brackets ($102.96) while preserving unchanged one-time pest ($222).
    const mixedFreqChanged = {
      engineInputs: baseInput(4000, { pest: { frequency: 'monthly' }, oneTimePest: {} }, { recurringCustomer: true }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: mixedFreqChanged,
      clientPreview: { annualTotal: 1235.52, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData,
      storedEstimateRow,
    });
    expect(findLine(mixedFreqChanged.engineResult, 'pest_control').perApp).toBe(102.96);
    expect(findLine(mixedFreqChanged.engineResult, 'one_time_pest').price).toBe(222);

    // Replaying that mixed-stamp saved result (plan=true, one-time=false) MUST preserve BOTH stamps
    // independently — monthly stays $102.96 and one-time stays $222 (never bumped to $232).
    const mixedReplaySignals = savedFloorReplaySignals(mixedFreqChanged);
    expect(mixedReplaySignals.pestPlanLargeHomeBracketsReplay).toBe(true);
    expect(mixedReplaySignals.oneTimePestLargeHomeBracketsReplay).toBe(false);
    const mixedReplayed = generateEstimate({
      ...baseInput(4000, { pest: { frequency: 'monthly' }, oneTimePest: {} }, { recurringCustomer: true }),
      ...mixedReplaySignals,
    });
    expect(findLine(mixedReplayed, 'pest_control').perApp).toBe(102.96);
    expect(findLine(mixedReplayed, 'one_time_pest').price).toBe(222);

    // And a subsequent unchanged staff revision on that mixed saved quote also keeps $102.96 + $222
    const mixedSubsequentRev = {
      engineInputs: baseInput(4000, { pest: { frequency: 'monthly' }, oneTimePest: {} }, { recurringCustomer: true }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: mixedSubsequentRev,
      clientPreview: { annualTotal: 1235.52, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData: mixedFreqChanged,
      storedEstimateRow,
    });
    expect(findLine(mixedSubsequentRev.engineResult, 'pest_control').perApp).toBe(102.96);
    expect(findLine(mixedSubsequentRev.engineResult, 'one_time_pest').price).toBe(222);

    // Freezing snapshot stamps on a mixed-stamp quote preserves per-service stamps even after dropping pricingBundle
    const mixedSnap = {
      sendSnapshot: { pricingBundle: mixedFreqChanged.result },
    };
    freezeSnapshotRuleStamps(mixedSnap);
    delete mixedSnap.sendSnapshot.pricingBundle;
    const mixedSnapSignals = savedFloorReplaySignals(mixedSnap);
    expect(mixedSnapSignals.pestPlanLargeHomeBracketsReplay).toBe(true);
    expect(mixedSnapSignals.oneTimePestLargeHomeBracketsReplay).toBe(false);

    // Admin V2 quote storing OT_PEST in engineRequest + result.oneTime.items (no raw lineItems) preserves
    // its sold one-time bracket & perk stamps on an unrelated revision, while changing afterHours reprices on live rules.
    const storedV2OneTime = {
      inputs: { homeSqFt: 4000, stories: 1, lotSqFt: 10000 },
      engineRequest: { selectedServices: ['OT_PEST'] },
      result: { oneTime: { items: [{ service: 'one_time_pest', price: 222, legacyOneTimePestBuffer: false, pestLargeHomeBrackets: false, oneTimePestMemberPerkUnclamped: false }] } },
    };
    const v2OneTimeUnchanged = {
      engineInputs: baseInput(4000, { oneTimePest: {}, termiteMonitoring: {} }, { recurringCustomer: true }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: v2OneTimeUnchanged,
      clientPreview: { annualTotal: 270, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData: storedV2OneTime,
      storedEstimateRow,
    });
    expect(findLine(v2OneTimeUnchanged.engineResult, 'one_time_pest').price).toBe(222);

    const v2OneTimeAfterHours = {
      engineInputs: baseInput(4000, { oneTimePest: { afterHours: true } }, { recurringCustomer: true }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: v2OneTimeAfterHours,
      clientPreview: { annualTotal: 0, oneTimeTotal: 300 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData: storedV2OneTime,
      storedEstimateRow,
    });
    expect(findLine(v2OneTimeAfterHours.engineResult, 'one_time_pest').pestLargeHomeBrackets).toBe(true);

    // Admin V2 quote with urgency/afterHours in engineRequest.options preserves its sold price ($310) on an unrelated revision
    // after both gates flip ON (does not reprice to $324).
    const storedV2Urgent = {
      inputs: { homeSqFt: 4000, stories: 1, lotSqFt: 10000 },
      engineRequest: { selectedServices: ['OT_PEST'], options: { urgency: 'SOON', afterHours: true, roachType: 'REGULAR' } },
      result: { oneTime: { items: [{ service: 'one_time_pest', price: 310, pestLargeHomeBrackets: false, oneTimePestMemberPerkUnclamped: false }] } },
    };
    const v2UrgentRev = {
      engineInputs: baseInput(4000, { oneTimePest: { urgency: 'SOON', afterHours: true }, termiteMonitoring: {} }, { recurringCustomer: true }),
      result: {},
    };
    await resolveServerAuthoritativePricing({
      estimateData: v2UrgentRev,
      clientPreview: { annualTotal: 270, oneTimeTotal: 310 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recurringCustomer: true,
      storedEstimateData: storedV2Urgent,
      storedEstimateRow,
    });
    expect(findLine(v2UrgentRev.engineResult, 'one_time_pest').pestLargeHomeBrackets).toBe(false);
    expect(findLine(v2UrgentRev.engineResult, 'one_time_pest').oneTimePestMemberPerkUnclamped).toBe(false);

    // Adding a new recurring pest plan to a saved pre-gate one-time-only quote prices the NEW plan under live brackets ($132)
    // while keeping the existing one-time pest line on its saved legacy bracket ($222).
    const addPlanResult = generateEstimate({
      ...baseInput(4000, { pest: { frequency: 'quarterly' }, oneTimePest: {} }, { recurringCustomer: true }),
      ...savedFloorReplaySignals(storedV2OneTime),
      addedServiceKeys: ['pest_control'],
    });
    expect(findLine(addPlanResult, 'pest_control').basePrice).toBe(132);
    expect(findLine(addPlanResult, 'pest_control').pestLargeHomeBrackets).toBe(true);
    expect(findLine(addPlanResult, 'one_time_pest').price).toBe(222);
    expect(findLine(addPlanResult, 'one_time_pest').pestLargeHomeBrackets).toBe(false);

    // 2. CLIENT_FALLBACK refuses unverified browser-priced pest rows while gates are ON (stale $122 / 4,000 sf)
    const noInputsFallback = async () => ({ recomputed: false, reason: 'NO_INPUTS' });
    const staleBrowserPayload = {
      result: {
        recurring: { pestProgramFloorApplied: false },
        results: { pest: { service: 'pest_control', pa: 122, footprintUsed: 4000, pestLargeHomeBrackets: false } },
      },
      engineResult: {
        lineItems: [{ service: 'pest_control', basePrice: 122, footprintUsed: 4000, pestLargeHomeBrackets: false }],
      },
    };
    await expect(resolveServerAuthoritativePricing({
      estimateData: JSON.parse(JSON.stringify(staleBrowserPayload)),
      clientPreview: { annualTotal: 488, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recompute: noInputsFallback,
    })).rejects.toMatchObject({ statusCode: 409 });

    // Non-pest CLIENT_FALLBACK save on a 4,000 sq ft home is NOT blocked while raised pest brackets are active
    await expect(resolveServerAuthoritativePricing({
      estimateData: {
        inputs: { homeSqFt: 4000, services: { palm: { palmCount: 3 } } },
        result: { results: { palm: { service: 'palm_care', pa: 90 } } },
      },
      clientPreview: { annualTotal: 270, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recompute: noInputsFallback,
    })).resolves.toMatchObject({ audit: { pricing_authority: 'CLIENT_FALLBACK' } });

    delete process.env[LARGE_GATE];
    process.env[PERK_GATE] = 'true';
    await expect(resolveServerAuthoritativePricing({
      estimateData: {
        result: {
          oneTime: { items: [{ service: 'one_time_pest', price: 222, oneTimePestMemberPerkUnclamped: false }] },
        },
      },
      clientPreview: { annualTotal: 0, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recompute: noInputsFallback,
    })).rejects.toMatchObject({ statusCode: 409 });

    // With gates OFF, forged true stamps on fresh CLIENT_FALLBACK save are stripped to false
    delete process.env[PERK_GATE];
    delete process.env[LARGE_GATE];
    const forgedFallback = {
      sendSnapshot: { pestLargeHomeBrackets: true, oneTimePestMemberPerkUnclamped: true },
      result: {
        results: { pest: { service: 'pest_control', pa: 122, pestLargeHomeBrackets: true } },
        oneTime: { items: [{ service: 'one_time_pest', price: 222, pestLargeHomeBrackets: true, oneTimePestMemberPerkUnclamped: true }] },
      },
    };
    await resolveServerAuthoritativePricing({
      estimateData: forgedFallback,
      clientPreview: { annualTotal: 488, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      recompute: noInputsFallback,
    });
    expect(forgedFallback.sendSnapshot.pestLargeHomeBrackets).toBeUndefined();
    expect(forgedFallback.result.results.pest.pestLargeHomeBrackets).toBe(false);
    expect(forgedFallback.result.oneTime.items[0].oneTimePestMemberPerkUnclamped).toBe(false);

    // Tampering only engineResult.lineItems on a CLIENT_FALLBACK revision while gate is ON is refused (409)
    process.env[LARGE_GATE] = 'true';
    const storedDualCarrier = {
      result: { results: { pest: { service: 'pest_control', pa: 122, footprintUsed: 4000, pestLargeHomeBrackets: false } } },
      engineResult: { lineItems: [{ service: 'pest_control', basePrice: 122, footprintUsed: 4000, pestLargeHomeBrackets: false }] },
    };
    const tamperedDualCarrier = JSON.parse(JSON.stringify(storedDualCarrier));
    tamperedDualCarrier.engineResult.lineItems[0].basePrice = 99;
    await expect(resolveServerAuthoritativePricing({
      estimateData: tamperedDualCarrier,
      clientPreview: { annualTotal: 396, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData: storedDualCarrier,
      recompute: noInputsFallback,
    })).rejects.toMatchObject({ statusCode: 409 });

    // Changing footprint input while keeping stale pest rows on CLIENT_FALLBACK revision is refused (409)
    const resizedFallback = JSON.parse(JSON.stringify(storedDualCarrier));
    resizedFallback.inputs = { homeSqFt: 5500 };
    await expect(resolveServerAuthoritativePricing({
      estimateData: resizedFallback,
      clientPreview: { annualTotal: 488, oneTimeTotal: 0 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData: storedDualCarrier,
      recompute: noInputsFallback,
    })).rejects.toMatchObject({ statusCode: 409 });

    // Unchanged snapshot-only CLIENT_FALLBACK revision restores trusted stored snapshot stamps
    const storedSnapshotOnly = {
      sendSnapshot: { pestLargeHomeBrackets: false, oneTimePestMemberPerkUnclamped: false },
    };
    const revisedSnapshotOnly = {
      sendSnapshot: { pestLargeHomeBrackets: true, oneTimePestMemberPerkUnclamped: true },
    };
    await resolveServerAuthoritativePricing({
      estimateData: revisedSnapshotOnly,
      clientPreview: { annualTotal: 488, oneTimeTotal: 222 },
      quoteRequired: false,
      now: () => new Date('2026-12-02T22:00:00Z'),
      storedEstimateData: storedSnapshotOnly,
      recompute: noInputsFallback,
    });
    expect(revisedSnapshotOnly.sendSnapshot.pestLargeHomeBrackets).toBe(false);
    expect(revisedSnapshotOnly.sendSnapshot.oneTimePestMemberPerkUnclamped).toBe(false);
    delete process.env[LARGE_GATE];
  });
});
