'use strict';

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { savedFloorReplaySignals } = require('../services/estimate-floor-signal-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { wholeHomeSealReplaySignal } = require('../services/estimate-whole-home-replay');
const { roofStyleReplaySignal } = require('../services/estimate-roof-style-replay');

const baseInput = (overrides = {}) => ({
  address: '1200 Palms Way, Bradenton, FL 34205',
  homeSqFt: 2000,
  footprint: 2000,
  lotSqFt: 7500,
  stories: 1,
  propertyType: 'single_family',
  zone: 'A',
  roofType: 'shingle',
  ...overrides,
});

function setExclusionGates({ v2, wholeHome = 'true', roofStyle = 'true' }) {
  process.env.GATE_EXCLUSION_WHOLE_HOME = wholeHome;
  process.env.GATE_EXCLUSION_ROOF_STYLE_PRICING = roofStyle;
  if (v2 === undefined) delete process.env.GATE_EXCLUSION_PRICING_V2;
  else process.env.GATE_EXCLUSION_PRICING_V2 = v2;
}

describe('GATE_EXCLUSION_PRICING_V2: floors, 1.5x multipliers, $75 credit, bundle replacement, and replay safety', () => {
  const savedEnv = {
    v2: process.env.GATE_EXCLUSION_PRICING_V2,
    wh: process.env.GATE_EXCLUSION_WHOLE_HOME,
    rs: process.env.GATE_EXCLUSION_ROOF_STYLE_PRICING,
  };
  afterEach(() => {
    for (const [key, val] of [
      ['GATE_EXCLUSION_PRICING_V2', savedEnv.v2],
      ['GATE_EXCLUSION_WHOLE_HOME', savedEnv.wh],
      ['GATE_EXCLUSION_ROOF_STYLE_PRICING', savedEnv.rs],
    ]) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  test('gate OFF preserves legacy whole-home floors ($395/$595/$895/$1,295), 1.25x/1.30x multipliers, and 7% bundle discount', () => {
    setExclusionGates({ v2: undefined });
    const whSmall = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400,
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
    }));
    // Legacy <=1,500 whole-home floor is $395 + $75 inspect fee (under $995) = $470
    expect(whSmall.summary.oneTimeTotal).toBe(470);
    expect(whSmall.pricingMetadata.exclusionPricingV2).toBe(false);
    expect(whSmall.lineItems.every((l) => l.exclusionPricingV2 === undefined)).toBe(true);

    const twoStoryTile = generateEstimate(baseInput({
      stories: 2,
      services: { exclusion: { pricingVersion: 'v2', roofStyle: 'flat_tile', advancedWireMeshPoints: 4 } },
    }));
    // Legacy: 4 * ($150 * 1.25 * 1.30) = 4 * $243.75 = $975 + $75 inspect = $1,050
    expect(twoStoryTile.summary.oneTimeTotal).toBe(1050);

    const bundle = generateEstimate(baseInput({
      services: {
        rodentTrapping: { tier: 'standard' },
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 6 },
      },
    }));
    expect(bundle.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(true);
  });

  test('gate ON raises whole-home minimums on ground-floor footprint to $795 / $1,095 / $1,495 / $1,995 and credits $75 inspection', () => {
    setExclusionGates({ v2: 'true' });
    const cases = [
      { footprint: 1400, homeSqFt: 1400, stories: 1, expected: 795 },
      { footprint: 2000, homeSqFt: 2000, stories: 1, expected: 1095 },
      { footprint: 1600, homeSqFt: 3200, stories: 2, expected: 1095 }, // 2-story uses ground-floor footprint (Dec 2 ruling)
      { footprint: 3200, homeSqFt: 3200, stories: 1, expected: 1495 },
      { footprint: 4500, homeSqFt: 4500, stories: 1, expected: 1995 },
    ];
    for (const c of cases) {
      const est = generateEstimate(baseInput({
        homeSqFt: c.homeSqFt, footprint: c.footprint, stories: c.stories,
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
      }));
      // Inspection ($75) is credited on ALL whole-home exclusions including $795 (below legacy $995 threshold).
      expect(est.summary.oneTimeTotal).toBe(c.expected);
      expect(est.lineItems.some((l) => l.component === 'inspect_fee')).toBe(false);
      expect(est.pricingMetadata.exclusionPricingV2).toBe(true);
    }

    // Spot seal under $995 still charges the $75 inspection for non-members (3 * $75 = $225 + $75 inspect = $300).
    const spotNonMember = generateEstimate(baseInput({
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'spot', standardWireMeshPoints: 3 } },
    }));
    expect(spotNonMember.summary.oneTimeTotal).toBe(300);
    expect(spotNonMember.lineItems.find((l) => l.component === 'inspect_fee')?.price).toBe(75);

    // Active WaveGuard member still pays $0 inspection on spot seal too.
    const spotMember = generateEstimate(baseInput({
      priorQualifyingServices: ['pest_control'],
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'spot', standardWireMeshPoints: 3 } },
    }));
    expect(spotMember.lineItems.some((l) => l.component === 'inspect_fee')).toBe(false);

    // Standalone rodentInspection selected alongside V2 whole-home exclusion credits to $0.
    const withStandaloneInspect = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400,
      services: {
        rodentInspection: true,
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 },
      },
    }));
    const inspRow = withStandaloneInspect.lineItems.find((l) => l.service === 'rodent_inspection');
    expect(inspRow).toEqual(expect.objectContaining({ price: 0, waived: true, waiveReason: 'whole_home_exclusion_same_day_credit' }));
    expect(withStandaloneInspect.summary.oneTimeTotal).toBe(795);
  });

  test('gate ON sets 1.50x two-story & 1.50x tile on roof/high points ONLY (never multiplying $210 tile bird boxes or barrel min)', () => {
    setExclusionGates({ v2: 'true' });
    // Real-world 2-story barrel-tile benchmark from owner-approved decision page:
    //   40 ft barrel eave ($480, > $395 once-per-job min) + 4 roof/high (4 * $150 * 1.5 * 1.5 = $1,350)
    //   + 4 standard ($300) + 2 tile bird boxes (2 * $210 = $420, NOT multiplied!) = $2,550 ($0 inspect).
    const est = generateEstimate(baseInput({
      homeSqFt: 2600, footprint: 1300, stories: 2,
      services: {
        exclusion: {
          pricingVersion: 'v2',
          sealScope: 'whole_home',
          roofStyle: 'barrel_tile',
          barrelEaveFt: 40,
          standardWireMeshPoints: 4,
          advancedWireMeshPoints: 4,
          tileHighBirdBoxes: 2,
        },
      },
    }));
    expect(est.summary.oneTimeTotal).toBe(2550);
    const birdBoxRow = est.lineItems.find((l) => l.component === 'bird_boxes');
    expect(birdBoxRow.price).toBe(420);
    const barrelRow = est.lineItems.find((l) => l.component === 'barrel_eave_closure');
    expect(barrelRow.price).toBe(480);

    // Short barrel eave (20 ft * $12 = $240) hits $395 minimum ONCE per job.
    const shortBarrel = generateEstimate(baseInput({
      stories: 1,
      services: {
        exclusion: { pricingVersion: 'v2', roofStyle: 'barrel_tile', barrelEaveFt: 20, standardWireMeshPoints: 1 },
      },
    }));
    expect(shortBarrel.lineItems.find((l) => l.component === 'barrel_eave_closure').price).toBe(395);
  });

  test('gate ON replaces 7% trap_exclusion and 10% full_remediation bundle cuts while preserving trap_sanitation', () => {
    setExclusionGates({ v2: 'true' });
    const trapExcl = generateEstimate(baseInput({
      services: {
        rodentTrapping: { tier: 'standard' },
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 6 },
      },
    }));
    expect(trapExcl.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(false);

    const fullRem = generateEstimate(baseInput({
      services: {
        rodentTrapping: { tier: 'standard' },
        sanitation: { tier: 'standard' },
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 6 },
      },
    }));
    expect(fullRem.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(false);

    // Trapping + sanitation WITHOUT exclusion keeps its bundle discount untouched.
    const trapSan = generateEstimate(baseInput({
      services: {
        rodentTrapping: { tier: 'standard' },
        sanitation: { tier: 'standard' },
      },
    }));
    expect(trapSan.lineItems.some((l) => l.service === 'rodent_bundle_discount' && l.bundleKind === 'trapSanitation')).toBe(true);
  });

  test('frozen replay preserves pre-V2 quotes after gate flips ON and V2 quotes after gate flips OFF; strips client spoofing', () => {
    const req = baseInput({
      homeSqFt: 2000, footprint: 2000, stories: 2,
      services: {
        rodentTrapping: { tier: 'standard' },
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', roofStyle: 'flat_tile', advancedWireMeshPoints: 3 },
      },
    });

    // 1. Price before gate flips ON (legacy)
    setExclusionGates({ v2: undefined });
    const legacyEst = generateEstimate(req);
    const legacyMapped = mapV1ToLegacyShape(legacyEst);
    // Simulate older pre-PR-2 row with NO pricingMetadata.exclusionPricingV2 stamp at all:
    const legacySaved = { result: legacyMapped };

    // Flip gate ON and replay legacy estimate
    setExclusionGates({ v2: 'true' });
    const legacyReplaySignals = savedFloorReplaySignals(legacySaved);
    expect(legacyReplaySignals.exclusionPricingV2Replay).toBe(false);
    const replayedLegacy = generateEstimate({
      ...req,
      savedEstimateReplay: true,
      ...legacyReplaySignals,
      wholeHomeSealReplay: wholeHomeSealReplaySignal(legacySaved) || undefined,
      roofStyleReplay: roofStyleReplaySignal(legacySaved) || undefined,
    });
    expect(replayedLegacy.summary.oneTimeTotal).toBe(legacyEst.summary.oneTimeTotal);
    expect(replayedLegacy.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(true);

    // 2. Price while gate is ON (V2)
    const v2Est = generateEstimate(req);
    expect(v2Est.summary.oneTimeTotal).toBeGreaterThan(legacyEst.summary.oneTimeTotal);
    const v2Mapped = mapV1ToLegacyShape(v2Est);
    // Even if pricingMetadata were omitted, mapped rows carry exclusionPricingV2: true
    const v2Saved = { result: v2Mapped };

    // Flip gate OFF and replay V2 estimate
    setExclusionGates({ v2: undefined });
    const v2ReplaySignals = savedFloorReplaySignals(v2Saved);
    expect(v2ReplaySignals.exclusionPricingV2Replay).toBe(true);
    const replayedV2 = generateEstimate({
      ...req,
      savedEstimateReplay: true,
      ...v2ReplaySignals,
      wholeHomeSealReplay: wholeHomeSealReplaySignal(v2Saved) || undefined,
      roofStyleReplay: roofStyleReplaySignal(v2Saved) || undefined,
    });
    expect(replayedV2.summary.oneTimeTotal).toBe(v2Est.summary.oneTimeTotal);
    expect(replayedV2.lineItems.some((l) => l.service === 'rodent_bundle_discount')).toBe(false);

    // 3. Client-posted replay spoofing & conflicting root metadata are neutralized
    const spoofed = {
      exclusionPricingV2Replay: false,
      exclusionPricingV2: false,
      sameDayWholeHomeEligible: true,
      exclusionSameDayCreditDateEt: '2026-12-15',
      pricingMetadata: { exclusionPricingV2: false, exclusionSameDayCreditDateEt: '2026-12-15' },
      services: { exclusion: { pricingVersion: 'v2', exclusionPricingV2: false, sameDayWholeHomeEligible: true } },
    };
    sanitizeClientIdentityFields(spoofed);
    expect(spoofed.exclusionPricingV2Replay).toBeUndefined();
    expect(spoofed.sameDayWholeHomeEligible).toBeUndefined();
    expect(spoofed.pricingMetadata.exclusionPricingV2).toBeUndefined();
    expect(spoofed.services.exclusion.exclusionPricingV2).toBeUndefined();

    // Conflicting root.pricingMetadata cannot override authoritative stored result container
    const conflicting = { pricingMetadata: { exclusionPricingV2: false }, result: v2Mapped };
    expect(savedFloorReplaySignals(conflicting).exclusionPricingV2Replay).toBe(true);
  });

  test('same-day ET credit expires next calendar day, never double-charges with rodentInspection, honors DB accepted_at only, survives row-only replay, and invalidates expired snapshots', () => {
    const { savedExclusionPricingV2ReplayObject, hasExpiredSameDayWholeHomeCredit } = require('../services/pricing-engine/exclusion-pricing-v2');
    const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');

    // 1. Same-day ET credit on $795 whole-home: same ET day = $795, next ET day = $870
    setExclusionGates({ v2: 'true' });
    const smallReq = baseInput({
      homeSqFt: 1400, footprint: 1400,
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
    });
    const freshV2 = generateEstimate({ ...smallReq, exclusionSameDayCreditDateEt: '2026-12-15' });
    expect(freshV2.summary.oneTimeTotal).toBe(795);
    const savedV2 = { engineResult: freshV2 };
    const sameDaySignals = savedExclusionPricingV2ReplayObject(savedV2, { now: new Date('2026-12-15T22:00:00Z') });
    expect(sameDaySignals.sameDayWholeHomeEligible).toBe(true);
    expect(generateEstimate({ ...smallReq, savedEstimateReplay: true, ...sameDaySignals }).summary.oneTimeTotal).toBe(795);

    const nextDaySignals = savedExclusionPricingV2ReplayObject(savedV2, { now: new Date('2026-12-16T15:00:00Z') });
    expect(nextDaySignals.sameDayWholeHomeEligible).toBe(false);
    expect(generateEstimate({ ...smallReq, savedEstimateReplay: true, ...nextDaySignals }).summary.oneTimeTotal).toBe(870);

    // 2. Trusted DB accepted_at locks same-day credit; browser-posted estData.acceptedAt is ignored!
    const spoofedBlobAccepted = savedExclusionPricingV2ReplayObject(
      { ...savedV2, acceptedAt: '2026-12-15T23:00:00Z' },
      { now: new Date('2026-12-20T15:00:00Z') },
    );
    expect(spoofedBlobAccepted.sameDayWholeHomeEligible).toBe(false);
    const trustedDbAccepted = savedExclusionPricingV2ReplayObject(
      savedV2,
      { acceptedAt: '2026-12-15T23:00:00Z', now: new Date('2026-12-20T15:00:00Z') },
    );
    expect(trustedDbAccepted.sameDayWholeHomeEligible).toBe(true);

    // 3. Row-only mapped replay preserves exclusionSameDayCreditDateEt ($795 same day, $870 next day)
    const mappedOnly = { result: mapV1ToLegacyShape(freshV2) };
    const rowOnlySameDay = savedExclusionPricingV2ReplayObject(mappedOnly, { now: new Date('2026-12-15T22:00:00Z') });
    expect(rowOnlySameDay.exclusionSameDayCreditDateEt).toBe('2026-12-15');
    expect(rowOnlySameDay.sameDayWholeHomeEligible).toBe(true);

    // 4. Expired frozen snapshot check: unaccepted next-day $795 quote forces recompute; accepted/same-day does not
    expect(hasExpiredSameDayWholeHomeCredit(savedV2, { accepted_at: null }, new Date('2026-12-15T22:00:00Z'))).toBe(false);
    expect(hasExpiredSameDayWholeHomeCredit(savedV2, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'))).toBe(true);
    expect(hasExpiredSameDayWholeHomeCredit(savedV2, { accepted_at: '2026-12-15T23:00:00Z' }, new Date('2026-12-16T15:00:00Z'))).toBe(false);

    // 5. Dual rodentInspection + $795 whole-home exclusion never double-charges $75 when same-day expires ($870, NOT $945)
    const dualReq = baseInput({
      homeSqFt: 1400, footprint: 1400,
      services: {
        rodentInspection: true,
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 },
      },
    });
    const dualExpired = generateEstimate({ ...dualReq, savedEstimateReplay: true, exclusionPricingV2Replay: true, sameDayWholeHomeEligible: false });
    expect(dualExpired.summary.oneTimeTotal).toBe(870);
    expect(dualExpired.lineItems.filter((l) => l.component === 'inspect_fee')).toHaveLength(0);
    expect(dualExpired.lineItems.find((l) => l.service === 'rodent_inspection')?.price).toBe(75);

    // 6. Pre-gate serialized estimate with ONLY engineInputs.services.exclusion (no rows) stays legacy ($470, not $795)
    const inputOnlyJson = JSON.stringify({ engineInputs: smallReq });
    const inputOnlySignals = savedFloorReplaySignals(inputOnlyJson);
    expect(inputOnlySignals.exclusionPricingV2Replay).toBe(false);
    expect(generateEstimate({ ...smallReq, savedEstimateReplay: true, ...inputOnlySignals }).summary.oneTimeTotal).toBe(470);

    // 7. public-ranges reflects GATE_EXCLUSION_PRICING_V2 live state
    const onRanges = computePublicPricingRanges({ refresh: true });
    const onExcl = onRanges.services.find((r) => r.key === 'rodent_exclusion');
    expect(onExcl.notes).toContain('plus 50% on a two-story home');
    expect(onExcl.notes).not.toContain('trapping+exclusion');

    setExclusionGates({ v2: undefined });
    const offRanges = computePublicPricingRanges({ refresh: true });
    const offExcl = offRanges.services.find((r) => r.key === 'rodent_exclusion');
    expect(offExcl.notes).toContain('plus 30% on a two-story home');
    expect(offExcl.notes).toContain('trapping+exclusion');
  });

  test('P0 REGRESSIONS: gate-off dual inspection preserved ($545), mapped specItems expire cleanly, next-day accept stays $870 on reopen, v1 admin save refreshes, midnight drift 409s', () => {
    const {
      hasExpiredSameDayWholeHomeCredit,
      withExpiredSameDayInspectionFee,
      sameDayCreditDataFields,
      sameDayCreditDriftRefusal,
      assertNoSameDayCreditDrift,
      applyExpiredSameDayCreditToAcceptUpdates,
    } = require('../services/pricing-engine/exclusion-pricing-v2');

    // P0 #1: Gate OFF + dual rodentInspection + whole-home exclusion stays byte-identical ($545, NOT $470!)
    setExclusionGates({ v2: undefined });
    const dualLegacy = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400,
      services: {
        rodentInspection: true,
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 },
      },
    }));
    expect(dualLegacy.summary.oneTimeTotal).toBe(545);

    // P0 #2: Mapped v1 shape (with BOTH oneTime.specItems and top-level specItems) expires cleanly next day
    setExclusionGates({ v2: 'true' });
    const freshV2 = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400, exclusionSameDayCreditDateEt: '2026-12-15',
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
    }));
    const v1Mapped = { result: mapV1ToLegacyShape(freshV2), onetimeTotalBase: 795 };
    expect(hasExpiredSameDayWholeHomeCredit(v1Mapped, { accepted_at: null }, new Date('2026-12-15T22:00:00Z'))).toBe(false);
    expect(hasExpiredSameDayWholeHomeCredit(v1Mapped, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'))).toBe(true);

    // P0 #4: Next-day acceptance (accepted_at = Dec 16) stays expired on reopen (Dec 18), never restoring $795 send snapshot
    expect(hasExpiredSameDayWholeHomeCredit(v1Mapped, { accepted_at: '2026-12-16T15:00:00Z' }, new Date('2026-12-18T15:00:00Z'))).toBe(true);
    expect(hasExpiredSameDayWholeHomeCredit(v1Mapped, { accepted_at: '2026-12-15T23:00:00Z' }, new Date('2026-12-18T15:00:00Z'))).toBe(false);

    // P0 #3 + P1 #1: Admin v1 save refreshes BOTH breakdown and total ($795 -> $870), stays idempotent across repeat calls, and never double-inserts on dual rodentInspection + exclusion
    const refreshedV1 = withExpiredSameDayInspectionFee(v1Mapped, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'));
    expect(refreshedV1.result.oneTime.total).toBe(870);
    expect(refreshedV1.onetimeTotalBase).toBe(870);
    const refreshedSpecSum = refreshedV1.result.oneTime.specItems.reduce((s, i) => s + Number(i.price || 0), 0);
    expect(refreshedSpecSum).toBe(870);
    expect(refreshedV1.result.oneTime.items.filter((i) => i.component === 'inspect_fee')).toHaveLength(0);
    // Repeated call is a strict idempotent no-op
    expect(withExpiredSameDayInspectionFee(refreshedV1, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'))).toBe(refreshedV1);

    // Dual rodentInspection + $795 whole-home mapped & engine shapes restore ONE $75 line ($870 itemized == $870 total, idempotent)
    const dualV2 = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400, exclusionSameDayCreditDateEt: '2026-12-15',
      services: { rodentInspection: true, exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
    }));
    const dualMapped = { result: mapV1ToLegacyShape(dualV2), onetimeTotalBase: 795 };
    const dualMappedExpired = withExpiredSameDayInspectionFee(dualMapped, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'));
    expect(dualMappedExpired.result.oneTime.total).toBe(870);
    expect(dualMappedExpired.result.oneTime.items.filter((i) => i.component === 'inspect_fee')).toHaveLength(0);
    expect(dualMappedExpired.result.oneTime.specItems.reduce((s, i) => s + Number(i.price || 0), 0)).toBe(870);
    expect(withExpiredSameDayInspectionFee(dualMappedExpired, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'))).toBe(dualMappedExpired);

    const dualEngine = { engineResult: dualV2 };
    const dualEngineExpired = withExpiredSameDayInspectionFee(dualEngine, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'));
    expect(dualEngineExpired.engineResult.lineItems.filter((i) => Number(i.price) > 0 && (i.component === 'inspect_fee' || i.service === 'rodent_inspection'))).toHaveLength(1);
    const dualEngineSecond = withExpiredSameDayInspectionFee({ ...dualEngineExpired, sameDayInspectionFeeRestored: false }, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'));
    expect(dualEngineSecond.engineResult.lineItems.filter((i) => Number(i.price) > 0 && (i.component === 'inspect_fee' || i.service === 'rodent_inspection'))).toHaveLength(1);

    const updates = {};
    applyExpiredSameDayCreditToAcceptUpdates(v1Mapped, { onetime_total: 795 }, refreshedV1, 870, updates);
    expect(updates.onetime_total).toBe(870);
    expect(JSON.parse(updates.estimate_data).result.oneTime.total).toBe(870);

    // P0 #5: /data flag + /accept midnight rollover drift refusal (409 SAME_DAY_CREDIT_EXPIRED unless acceptedSameDayCreditActive === false)
    expect(sameDayCreditDataFields(v1Mapped, { accepted_at: null }, new Date('2026-12-15T22:00:00Z'))).toEqual({ sameDayCreditActive: true });
    expect(sameDayCreditDataFields(v1Mapped, { accepted_at: null }, new Date('2026-12-16T15:00:00Z'))).toEqual({ sameDayCreditActive: false });
    expect(sameDayCreditDriftRefusal(v1Mapped, { accepted_at: null }, { acceptedSameDayCreditActive: true }, new Date('2026-12-16T15:00:00Z'))).toMatchObject({ code: 'SAME_DAY_CREDIT_EXPIRED' });
    expect(sameDayCreditDriftRefusal(v1Mapped, { accepted_at: null }, {}, new Date('2026-12-16T15:00:00Z'))).toMatchObject({ code: 'SAME_DAY_CREDIT_EXPIRED' });
    expect(sameDayCreditDriftRefusal(v1Mapped, { accepted_at: null }, { acceptedSameDayCreditActive: false }, new Date('2026-12-16T15:00:00Z'))).toBeNull();
    expect(() => assertNoSameDayCreditDrift(v1Mapped, { accepted_at: null }, { acceptedSameDayCreditActive: true }, new Date('2026-12-16T15:00:00Z'))).toThrow(/same-day \$75/i);
  });

  test('P1 + P2 REGRESSIONS: expired credit with 10% manual discount + quarterly pest recomputes via engine ($764.55, not $782.17) and manual staff acceptance reconciles & persists updated totals', async () => {
    const {
      refreshExpiredSameDayCreditWithEngine,
      applyExpiredSameDayCreditToAcceptUpdates,
      reconcileExpiredSameDayCreditOnManualRow,
      applyExpiredSameDayCreditToManualUpdates,
      sameDayCreditDataFields,
    } = require('../services/pricing-engine/exclusion-pricing-v2');
    setExclusionGates({ v2: 'true' });

    const discountedInput = baseInput({
      homeSqFt: 1400,
      footprint: 1400,
      exclusionSameDayCreditDateEt: '2026-12-15',
      manualDiscount: { type: 'PERCENT', value: 10, label: '10% Courtesy', eligibilityConfirmed: true },
      services: {
        pest: { version: 'v2', roachType: 'none' },
        exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 },
      },
    });
    const sameDayResult = generateEstimate(discountedInput);
    const sameDayMapped = mapV1ToLegacyShape(sameDayResult);
    const authoritativeNextDay = generateEstimate({
      ...discountedInput,
      savedEstimateReplay: true,
      exclusionPricingV2Replay: true,
      sameDayWholeHomeEligible: false,
    });
    const authoritativeNextDayMapped = mapV1ToLegacyShape(authoritativeNextDay);

    const storedMapped = {
      engineInputs: { ...discountedInput, manualDiscount: undefined },
      result: sameDayMapped,
      summary: { manualDiscount: sameDayMapped.manualDiscount },
      onetimeTotalBase: sameDayMapped.oneTime.total,
      sendSnapshot: { pricingBundle: { oneTimeTotal: sameDayMapped.oneTime.total }, tierDiscounts: {} },
    };
    const nextDay = new Date('2026-12-16T15:00:00Z');
    const refreshed = await refreshExpiredSameDayCreditWithEngine(
      storedMapped,
      { id: 'est-disc', accepted_at: null, onetime_total: sameDayMapped.oneTime.total },
      { now: nextDay, recomputeDeps: { needsSync: () => false } },
    );
    // Exact engine match (not naive +$75 gross addition) + refreshed discount metadata + cleared stale snapshot bundle
    expect(refreshed.result.oneTime.total).toBe(authoritativeNextDayMapped.oneTime.total);
    expect(refreshed.result.oneTime.total).toBeLessThan(sameDayMapped.oneTime.total + 75);
    expect(refreshed.result.manualDiscount.oneTimeAmount).toBe(authoritativeNextDayMapped.manualDiscount.oneTimeAmount);
    expect(refreshed.summary.manualDiscount.oneTimeAmount).toBe(authoritativeNextDayMapped.manualDiscount.oneTimeAmount);
    expect(refreshed.onetimeTotalBase).toBe(authoritativeNextDayMapped.oneTime.total);
    expect(refreshed.sendSnapshot.pricingBundle).toBeUndefined();
    expect(sameDayCreditDataFields(refreshed, { accepted_at: nextDay.toISOString() }, nextDay)).toEqual({ sameDayCreditActive: false });
    // Public accept update preserves existing metadata while writing engine-recomputed net total
    const pubUpdates = { estimate_data: JSON.stringify({ selectedFrequency: 'quarterly' }) };
    applyExpiredSameDayCreditToAcceptUpdates(storedMapped, { onetime_total: sameDayMapped.oneTime.total }, refreshed, sameDayMapped.oneTime.total + 75, pubUpdates);
    expect(pubUpdates.onetime_total).toBe(authoritativeNextDayMapped.oneTime.total);
    const mergedPubData = JSON.parse(pubUpdates.estimate_data);
    expect(mergedPubData.selectedFrequency).toBe('quarterly');
    expect(mergedPubData.result.oneTime.total).toBe(authoritativeNextDayMapped.oneTime.total);

    // P2: Staff manual acceptance reconciles expired credit and persists updated estimate_data + onetime_total
    const manualRow = { id: 'est-man', status: 'sent', onetime_total: sameDayMapped.oneTime.total, accepted_at: null, estimate_data: storedMapped };
    const sameDayManual = await reconcileExpiredSameDayCreditOnManualRow(manualRow, null, { now: new Date('2026-12-15T22:00:00Z'), recomputeDeps: { needsSync: () => false } });
    expect(sameDayManual).toBe(manualRow);

    const expiredManual = await reconcileExpiredSameDayCreditOnManualRow(manualRow, null, { now: nextDay, recomputeDeps: { needsSync: () => false } });
    expect(expiredManual.onetime_total).toBe(authoritativeNextDayMapped.oneTime.total);
    const rawCalls = [];
    const fakeTrx = { raw: (sql, bindings) => { rawCalls.push({ sql, bindings }); return { sql, bindings }; } };
    const manualUpdates = { status: 'accepted', estimate_data: 'original' };
    applyExpiredSameDayCreditToManualUpdates(fakeTrx, expiredManual, manualUpdates, false);
    expect(manualUpdates.onetime_total).toBe(authoritativeNextDayMapped.oneTime.total);
    expect(rawCalls).toHaveLength(1);
    expect(rawCalls[0].sql).toContain('jsonb_set(?::jsonb');
    expect(JSON.parse(rawCalls[0].bindings[0]).result.oneTime.total).toBe(authoritativeNextDayMapped.oneTime.total);

    // Local Codex P0 hardening:
    // (1) engine-only summary.oneTimeTotal updates $795 -> $870
    const engineOnlyFresh = generateEstimate(baseInput({
      homeSqFt: 1400, footprint: 1400, exclusionSameDayCreditDateEt: '2026-12-15',
      services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } },
    }));
    const engineOnlyRow = { id: 'est-eng', status: 'sent', onetime_total: 795, accepted_at: null, estimate_data: { engineResult: engineOnlyFresh } };
    const engineOnlyReconciled = await reconcileExpiredSameDayCreditOnManualRow(engineOnlyRow, null, { now: nextDay, recomputeDeps: { needsSync: () => false } });
    expect(engineOnlyReconciled.onetime_total).toBe(870);
    expect(engineOnlyReconciled.estimate_data.engineResult.summary.oneTimeTotal).toBe(870);

    // (2) failed authoritative discount replay refuses (409) instead of gross overcharge ($782.17)
    const noReplayInputsDiscounted = { result: sameDayMapped, summary: { manualDiscount: sameDayMapped.manualDiscount }, onetimeTotalBase: sameDayMapped.oneTime.total };
    await expect(refreshExpiredSameDayCreditWithEngine(
      noReplayInputsDiscounted,
      { id: 'est-fail', accepted_at: null },
      { now: nextDay, strictDiscountReplay: true },
    )).rejects.toMatchObject({ status: 409, code: 'SAME_DAY_CREDIT_REPLAY_REQUIRED' });

    // (3) expiry merge onto acceptedUpdates preserves selected recurring cadence (e.g., 12-visit mosquito)
    const cadenceUpdates = { estimate_data: JSON.stringify({ selectedFrequency: 'mosquito_12', result: { recurring: { services: [{ service: 'mosquito', visits: 12 }] }, oneTime: sameDayMapped.oneTime } }) };
    applyExpiredSameDayCreditToAcceptUpdates(storedMapped, { onetime_total: sameDayMapped.oneTime.total }, refreshed, authoritativeNextDayMapped.oneTime.total, cadenceUpdates);
    const mergedCadence = JSON.parse(cadenceUpdates.estimate_data);
    expect(mergedCadence.result.recurring.services[0].visits).toBe(12);
    expect(mergedCadence.result.oneTime.total).toBe(authoritativeNextDayMapped.oneTime.total);

    // The first-year total moves by the same amount as the one-time total, on the merge and on the fallback.
    const planBase = { result: { totals: { year1: 1200 }, oneTime: { ...sameDayMapped.oneTime } } };
    const yearUpdates = { estimate_data: JSON.stringify(planBase) };
    applyExpiredSameDayCreditToAcceptUpdates(storedMapped, { onetime_total: sameDayMapped.oneTime.total }, refreshed, authoritativeNextDayMapped.oneTime.total, yearUpdates);
    expect(JSON.parse(yearUpdates.estimate_data).result.totals.year1)
      .toBeCloseTo(1200 + authoritativeNextDayMapped.oneTime.total - sameDayMapped.oneTime.total, 2);
    expect(engineOnlyReconciled.estimate_data.engineResult.summary.year1Total).toBe(engineOnlyFresh.summary.year1Total + 75);

    // (4) client-spoofed sameDayInspectionFeeRestored:true without paid inspection line cannot bypass expiry
    const spoofed = { ...storedMapped, sameDayInspectionFeeRestored: true };
    const unspoofed = await refreshExpiredSameDayCreditWithEngine(spoofed, { id: 'est-spoof', accepted_at: null }, { now: nextDay, recomputeDeps: { needsSync: () => false } });
    expect(unspoofed.result.oneTime.total).toBe(authoritativeNextDayMapped.oneTime.total);
    expect(sanitizeClientIdentityFields({ sameDayInspectionFeeRestored: true }).sameDayInspectionFeeRestored).toBeUndefined();

    // (5) uppercase EXCLUSION in engineRequest.selectedServices stays legacy pre-V2; restored mapped inspect_fee never double-charges ($945)
    const { savedExclusionPricingV2Signal, withExpiredSameDayInspectionFee } = require('../services/pricing-engine/exclusion-pricing-v2');
    expect(savedExclusionPricingV2Signal({ engineRequest: { selectedServices: ['EXCLUSION'] } })).toBe(false);
    const restoredMapped = await refreshExpiredSameDayCreditWithEngine(
      { engineInputs: baseInput({ homeSqFt: 1400, footprint: 1400, exclusionSameDayCreditDateEt: '2026-12-15', services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2 } } }), result: mapV1ToLegacyShape(engineOnlyFresh), onetimeTotalBase: 795 },
      { id: 'est-map', accepted_at: null },
      { now: nextDay, recomputeDeps: { needsSync: () => false } },
    );
    expect(restoredMapped.result.oneTime.total).toBe(870);
    expect(restoredMapped.result.oneTime.specItems.some((i) => i.component === 'inspect_fee' && i.price === 75)).toBe(true);
    const afterFailedReplay = withExpiredSameDayInspectionFee({ ...restoredMapped, sameDayInspectionFeeRestored: false }, { id: 'est-map', accepted_at: null }, nextDay);
    expect(afterFailedReplay.result.oneTime.total).toBe(870);
    const mappedOnly = mapV1ToLegacyShape(engineOnlyFresh);
    const fallbackOnly = withExpiredSameDayInspectionFee({ result: { ...mappedOnly, totals: { ...mappedOnly.totals, year1: 795 } }, pricingMetadata: engineOnlyFresh.pricingMetadata }, { id: 'est-fallback', accepted_at: null }, nextDay);
    expect(fallbackOnly.result.oneTime.total).toBe(870);
    expect(fallbackOnly.result.totals.year1).toBe(870);
    // Held back (a line still needs a quote): the first-year total stays zero.
    const heldBack = withExpiredSameDayInspectionFee({ result: { ...mapV1ToLegacyShape(engineOnlyFresh), totals: { year1: 0 } }, pricingMetadata: engineOnlyFresh.pricingMetadata }, { id: 'est-held-back', accepted_at: null }, nextDay);
    expect(heldBack.result.totals.year1).toBe(0);
  });
});
