/**
 * Rodent Full-Suite Audit Cleanup (owner 2026-12-02)
 * Guards:
 *  1) Two-story whole-home exclusion sizes on ground-floor footprint while annual guarantee stays on total living area.
 *  2) Standalone exclusion work >= $995 auto-waives the $75 inspection fee (V1 + V2).
 *  3) Active WaveGuard members receive $0 standalone rodent assessment and $0 exclusion inspection fee.
 *  4) Commercial rodent_bait_setup carries FL commercial sales taxability (markCommercialOneTimeLine).
 *  5) Saved pre-Dec-2 estimates keep legacy pricing via legacyRodentAudit1202 replay parity.
 */

const fs = require('fs');
const path = require('path');

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { normalizeOneTimeBreakdown, isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
const { priceRodentExclusionV2, priceExclusion, priceRodentInspection } = require('../services/pricing-engine/service-pricing');
const replay = require('../services/estimate-floor-signal-replay');
const { CLIENT_IDENTITY_FIELDS, sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');

function withGate(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

const baseHome = (overrides = {}) => ({
  homeSqFt: 2000,
  lotSqFt: 7500,
  footprint: 1800,
  stories: 1,
  propertyType: 'single_family',
  services: {},
  ...overrides,
});

describe('Rodent full-suite audit cleanup (Dec 2 2026)', () => {
  test('two-story whole-home exclusion sizes on ground-floor footprint while renewal keeps total living area', () => {
    withGate('GATE_EXCLUSION_WHOLE_HOME', 'true', () => {
      // Explicit living area 4500 / 2 stories -> footprint 2250 ($595 minimum bracket), renewal stays at 4500 ($299).
      const fromLiving = generateEstimate(baseHome({
        homeSqFt: 4500,
        footprint: 2250,
        stories: 2,
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2, waiveInspection: true } },
      }));
      const rows = fromLiving.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(rows.reduce((s, li) => s + li.price, 0)).toBe(595);
      expect(rows.some((li) => li.component === 'whole_home_minimum')).toBe(true);
      expect(rows.every((li) => li.guaranteeRenewalPrice === 299)).toBe(true);

      // Footprint-only 2-story home (footprint 2200, stories 2): minimum uses 2200 ($595), renewal scales 2200*2=4400 ($299).
      const fromFootprintOnly = generateEstimate(baseHome({
        homeSqFt: 0,
        footprint: 2200,
        stories: 2,
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2, waiveInspection: true } },
      }));
      const fpRows = fromFootprintOnly.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(fpRows.reduce((s, li) => s + li.price, 0)).toBe(595);
      expect(fpRows.every((li) => li.guaranteeRenewalPrice === 299)).toBe(true);

      // Partial second story: admin estimator copies living area (4200) into exclusion.homeSqFt,
      // while measured property.footprint is 2800. Must use measured footprint (2800 -> $895),
      // NOT livingArea / 2 (2100 -> $595), while guarantee stays on 4200 living area ($299).
      const partialSecondStory = generateEstimate(baseHome({
        homeSqFt: 4200,
        footprint: 2800,
        stories: 2,
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', homeSqFt: 4200, standardWireMeshPoints: 2, waiveInspection: true } },
      }));
      const partialRows = partialSecondStory.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(partialRows.reduce((s, li) => s + li.price, 0)).toBe(895);
      expect(partialRows.every((li) => li.guaranteeRenewalPrice === 299)).toBe(true);

      // Unmeasured footprint (input.footprint omitted) with 4500 living sq ft and stories=2 specified only on
      // exclusion (top-level property.stories defaults to 1): must derive 4500/2=2250 ($595), not 4500 ($1,295).
      const staffCorrectedStories = generateEstimate({
        homeSqFt: 4500,
        lotSqFt: 7500,
        propertyType: 'single_family',
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', stories: 2, standardWireMeshPoints: 2, waiveInspection: true } },
      });
      const staffRows = staffCorrectedStories.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(staffRows.reduce((s, li) => s + li.price, 0)).toBe(595);
      expect(staffRows.every((li) => li.guaranteeRenewalPrice === 299)).toBe(true);

      // Service-level exclusion.footprint (2200) on a 2-story home with no property area:
      // minimum uses 2200 ($595), and renewal scales 2200*2=4400 ($299).
      const serviceFootprintOnly = generateEstimate({
        homeSqFt: 0,
        footprint: 0,
        lotSqFt: 7500,
        stories: 2,
        propertyType: 'single_family',
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', footprint: 2200, stories: 2, standardWireMeshPoints: 2, waiveInspection: true } },
      });
      const svcFpRows = serviceFootprintOnly.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(svcFpRows.reduce((s, li) => s + li.price, 0)).toBe(595);
      expect(svcFpRows.every((li) => li.guaranteeRenewalPrice === 299)).toBe(true);

      // Legacy replay preserves old total-living-area minimum ($1,295 for 4500 sq ft).
      const legacy = generateEstimate(baseHome({
        homeSqFt: 4500,
        footprint: 2250,
        stories: 2,
        legacyRodentAudit1202: true,
        services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', standardWireMeshPoints: 2, waiveInspection: true } },
      }));
      expect(legacy.lineItems.filter((li) => li.service === 'rodent_exclusion').reduce((s, li) => s + li.price, 0)).toBe(1295);
    });
  });

  test('standalone exclusion work >= $995 auto-waives the $75 inspection fee (V2 and V1)', () => {
    // V2 spot seal >= $995: 16 standard points = $1,040 default install -> no inspect_fee line
    const bigV2 = priceRodentExclusionV2({ standardWireMeshPoints: 16 });
    expect(bigV2.installPrice).toBeGreaterThanOrEqual(995);
    expect(bigV2.lineItems.some((li) => li.component === 'inspect_fee')).toBe(false);
    expect(bigV2.inspectionFee).toBe(0);
    expect(bigV2.price).toBe(bigV2.installPrice);

    // V2 spot seal < $995: 4 standard points -> $340 + $75 inspect fee
    const smallV2 = priceRodentExclusionV2({ standardWireMeshPoints: 4 });
    expect(smallV2.inspectionFee).toBe(75);
    expect(smallV2.lineItems.some((li) => li.component === 'inspect_fee' && li.price === 75)).toBe(true);

    // V1 standalone: >= $995 auto-waives $75, < $995 keeps $75, legacy replay retains $75
    const bigV1 = priceExclusion({ homeSqFt: 4500, stories: 1 });
    expect(bigV1.inspectionFee).toBe(0);
    expect(bigV1.price).toBe(1295);

    const smallV1 = priceExclusion({ homeSqFt: 1400, stories: 1 });
    expect(smallV1.inspectionFee).toBe(75);

    const legacyV1 = priceExclusion({ homeSqFt: 4500, stories: 1, legacyRodentAudit1202: true });
    expect(legacyV1.inspectionFee).toBe(75);
    expect(legacyV1.price).toBe(1370);
  });

  test('active WaveGuard members get $0 rodent assessment and $0 standalone exclusion inspect fee', () => {
    // Prior WaveGuard pest member requesting standalone rodent_inspection
    const memberEst = generateEstimate(baseHome({
      priorQualifyingServices: ['pest_control'],
      services: { rodentInspection: true },
    }));
    const memberInsp = memberEst.lineItems.find((li) => li.service === 'rodent_inspection');
    expect(memberInsp).toMatchObject({
      service: 'rodent_inspection',
      name: 'Rodent Inspection',
      price: 0,
      waived: true,
      waiveReason: 'waveguard_member_free_assessment',
      discountable: false,
      priceBeforeDiscount: 0,
      priceAfterDiscount: 0,
      legacyRodentAudit1202: false,
    });
    const mapped = mapV1ToLegacyShape(memberEst);
    expect(mapped.oneTime.specItems.find((i) => i.service === 'rodent_inspection')).toMatchObject({ price: 0, waived: true });
    expect(mapped.oneTime.total).toBe(0);

    // Public estimate normalization must retain the waived $0 member assessment so customers see it and its scope
    const publicFromMapped = normalizeOneTimeBreakdown({ result: mapped });
    expect(publicFromMapped.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        service: 'rodent_inspection',
        amount: 0,
        kind: 'included',
        waived: true,
        detail: expect.stringContaining('FREE Rodent Assessment'),
      }),
    ]));
    const publicFromEngine = normalizeOneTimeBreakdown({ engineResult: memberEst });
    expect(publicFromEngine.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        service: 'rodent_inspection',
        label: 'Rodent Inspection',
        amount: 0,
        kind: 'included',
        waived: true,
      }),
    ]));
    // Standalone free member assessment classifies as structural one-time-only so defaultServiceMode='one_time'
    // and accept accepts serviceMode='one_time' instead of rejecting as recurring-only.
    expect(isStructuralOneTimeOnlyEstimate({ result: mapped }, { monthly_total: 0, onetime_total: 0 })).toBe(true);
    expect(isStructuralOneTimeOnlyEstimate({ engineResult: memberEst }, { monthly_total: 0, onetime_total: 0 })).toBe(true);

    // Bundled WaveGuard Pest + standalone small Exclusion (<$995) waives $75 inspect fee
    const bundledMemberExcl = generateEstimate(baseHome({
      priorQualifyingServices: ['pest_control'],
      services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 3 } },
    }));
    expect(bundledMemberExcl.lineItems.some((li) => li.component === 'inspect_fee')).toBe(false);

    // Non-member quoting recurring pest on the SAME estimate does NOT get the active-member waiver
    const sameQuoteNonMember = generateEstimate(baseHome({
      services: {
        pest: { frequency: 'quarterly' },
        rodentInspection: true,
        exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 3 },
      },
    }));
    const sameQuoteInsp = sameQuoteNonMember.lineItems.find((li) => li.service === 'rodent_inspection');
    expect(sameQuoteInsp.price).toBe(75);
    expect(sameQuoteInsp.waived).toBeUndefined();
    expect(sameQuoteNonMember.lineItems.some((li) => li.component === 'inspect_fee' && li.price === 75)).toBe(true);

    // Unenrolled account carrying only setupWaiverPriorQualifyingServices does NOT get the $75 inspection waiver
    const setupWaiverOnlyEst = generateEstimate(baseHome({
      setupWaiverPriorQualifyingServices: ['pest_control'],
      services: {
        rodentInspection: true,
        exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 3 },
      },
    }));
    expect(setupWaiverOnlyEst.lineItems.find((li) => li.service === 'rodent_inspection').price).toBe(75);
    expect(setupWaiverOnlyEst.lineItems.some((li) => li.component === 'inspect_fee' && li.price === 75)).toBe(true);

    // Non-member pays $75
    const nonMemberEst = generateEstimate(baseHome({
      services: { rodentInspection: true },
    }));
    const nonMemberInsp = nonMemberEst.lineItems.find((li) => li.service === 'rodent_inspection');
    expect(nonMemberInsp.price).toBe(75);
    expect(nonMemberInsp.waived).toBeUndefined();

    // Rodent-bait-only customer is NOT a Pest/Lawn WaveGuard member -> pays $75 inspection
    const baitOnlyEst = generateEstimate(baseHome({
      priorQualifyingServices: ['rodent_bait'],
      services: { rodentInspection: true },
    }));
    expect(baitOnlyEst.lineItems.find((li) => li.service === 'rodent_inspection').price).toBe(75);

    // Direct pricer sanity
    expect(priceRodentInspection({ waveGuardMember: true })).toMatchObject({ price: 0, waived: true });
    expect(priceRodentInspection()).toMatchObject({ price: 75 });

    // Legacy replay for pre-Dec-2 quote with member recurring discount retains old $63.75 price
    const legacyMemberEst = generateEstimate(baseHome({
      priorQualifyingServices: ['pest_control'],
      legacyRodentAudit1202: true,
      services: { rodentInspection: true },
    }));
    const legacyInsp = legacyMemberEst.lineItems.find((li) => li.service === 'rodent_inspection');
    expect(legacyInsp.price).toBe(75);
    expect(legacyInsp.priceAfterDiscount).toBe(63.75);
  });

  test('commercial rodent_bait_setup is marked FL commercial taxable when commercial scoped pricing is enabled', () => {
    withGate('GATE_COMMERCIAL_ONETIME_SCOPED', 'true', () => {
      const est = generateEstimate({
        homeSqFt: 2500,
        lotSqFt: 10000,
        footprint: 2500,
        propertyType: 'commercial',
        commercialSubtype: 'office',
        services: { rodentBait: { tier: 'standard', frequency: 'quarterly' } },
      });
      const setup = est.lineItems.find((li) => li.service === 'rodent_bait_setup');
      expect(setup).toBeDefined();
      expect(setup).toMatchObject({
        price: 99,
        propertyType: 'commercial',
        isCommercial: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
        discountable: false,
      });

      // Replaying an existing pre-Dec-2 commercial bait quote preserves its sold untaxed setup line
      const unstampedCommercial = {
        inputs: { propertyType: 'commercial', services: { rodentBait: { tier: 'standard', frequency: 'quarterly' } } },
        result: { pricingMetadata: {}, lineItems: [{ service: 'rodent_bait_setup', price: 99 }] },
      };
      const commercialReplaySignals = replay.savedFloorReplaySignals(unstampedCommercial);
      expect(commercialReplaySignals.legacyRodentAudit1202).toBe(true);
      const legacyCommercialEst = generateEstimate({
        homeSqFt: 2500,
        lotSqFt: 10000,
        footprint: 2500,
        propertyType: 'commercial',
        commercialSubtype: 'office',
        services: { rodentBait: { tier: 'standard', frequency: 'quarterly' } },
        ...commercialReplaySignals,
      });
      const legacySetup = legacyCommercialEst.lineItems.find((li) => li.service === 'rodent_bait_setup');
      expect(legacySetup).toBeDefined();
      expect(legacySetup.price).toBe(99);
      expect(legacySetup.taxable).toBeUndefined();
    });
  });

  test('commercial property never receives WaveGuard free member assessment', () => {
    withGate('GATE_COMMERCIAL_ONETIME_SCOPED', 'true', () => {
      const est = generateEstimate({
        homeSqFt: 2500,
        lotSqFt: 10000,
        footprint: 2500,
        propertyType: 'commercial',
        priorQualifyingServices: ['pest_control'],
        services: { rodentInspection: true },
      });
      const insp = est.lineItems.find((li) => li.service === 'rodent_inspection');
      expect(insp.price).toBe(75);
      expect(insp.waived).toBeUndefined();
    });
  });

  test('legacyRodentAudit1202 replay parity across identity sanitizer, floor replay, and add-service revision', () => {
    expect(CLIENT_IDENTITY_FIELDS).toContain('legacyRodentAudit1202');
    expect(CLIENT_IDENTITY_FIELDS).toContain('rodentAudit1202CurrentServices');
    expect(sanitizeClientIdentityFields({ legacyRodentAudit1202: false, rodentAudit1202CurrentServices: ['rodent_inspection'] })).toEqual({});

    // Unstamped saved estimate requesting rodent_inspection reads legacyRodentAudit1202=true
    const unstamped = {
      inputs: { services: { rodentInspection: true } },
      result: { pricingMetadata: {}, lineItems: [{ service: 'rodent_inspection', price: 75 }] },
    };
    expect(replay.savedLegacyRodentAudit1202Signal(unstamped)).toEqual({ legacyRodentAudit1202: true });
    expect(replay.savedFloorReplaySignals(unstamped)).toMatchObject({ legacyRodentAudit1202: true });

    // Adding rodent_inspection as a revision onto a legacy quote runs the new rule for the added service
    const revisionEst = generateEstimate(baseHome({
      legacyRodentAudit1202: true,
      addedServiceKeys: ['rodent_inspection'],
      priorQualifyingServices: ['pest_control'],
      services: { rodentInspection: true },
    }));
    const revInsp = revisionEst.lineItems.find((li) => li.service === 'rodent_inspection');
    expect(revInsp.price).toBe(0);
    expect(revInsp.legacyRodentAudit1202).toBe(false);
    expect(revisionEst.pricingMetadata.rodentAudit1202CurrentServices).toContain('rodent_inspection');

    // Mapped legacy revision drops row-level rule stamps but keeps pricingMetadata.rodentAudit1202CurrentServices;
    // replaying through savedFloorReplaySignals must keep the newly added member inspection at $0 (not $63.75).
    const mappedRevision = mapV1ToLegacyShape(revisionEst);
    const savedRevision = {
      inputs: baseHome({ priorQualifyingServices: ['pest_control'], services: { rodentInspection: true } }),
      result: mappedRevision,
    };
    const replayedSignals = replay.savedFloorReplaySignals(savedRevision);
    expect(replayedSignals.legacyRodentAudit1202).toBe(true);
    expect(replayedSignals.rodentAudit1202CurrentServices).toContain('rodent_inspection');
    const replayedRevision = generateEstimate(baseHome({
      priorQualifyingServices: ['pest_control'],
      services: { rodentInspection: true },
      ...replayedSignals,
    }));
    expect(replayedRevision.lineItems.find((li) => li.service === 'rodent_inspection')).toMatchObject({
      price: 0,
      waived: true,
      priceAfterDiscount: 0,
    });

    // Mixed-rule rows with NO pricingMetadata: BOTH row orders keep legacyRodentAudit1202=true
    // and preserve only the current exclusion service in rodentAudit1202CurrentServices.
    const currentExclRow = { service: 'rodent_exclusion', price: 595, legacyRodentAudit1202: false };
    const legacyInspRow = { service: 'rodent_inspection', price: 75, legacyRodentAudit1202: true };
    for (const orderedRows of [[currentExclRow, legacyInspRow], [legacyInspRow, currentExclRow]]) {
      const mixedSaved = { result: { lineItems: orderedRows } };
      const signals = replay.savedFloorReplaySignals(mixedSaved);
      expect(signals.legacyRodentAudit1202).toBe(true);
      expect(signals.rodentAudit1202CurrentServices).toEqual(['rodent_exclusion']);
      const replayed = generateEstimate(baseHome({
        priorQualifyingServices: ['pest_control'],
        services: { rodentInspection: true },
        ...signals,
      }));
      expect(replayed.lineItems.find((li) => li.service === 'rodent_inspection').priceAfterDiscount).toBe(63.75);
    }

    // Public-quote & rate-review & admin-estimates wiring assertions
    const publicQuote = fs.readFileSync(path.join(__dirname, '..', 'routes', 'public-quote.js'), 'utf8');
    const rateReview = fs.readFileSync(path.join(__dirname, '..', 'services', 'rate-review.js'), 'utf8');
    const addReq = fs.readFileSync(path.join(__dirname, '..', 'services', 'estimate-add-service-request.js'), 'utf8');
    expect(publicQuote).toContain('legacyRodentAudit1202');
    expect(rateReview).toContain("'legacyRodentAudit1202'");
    expect(addReq).toContain("'legacyRodentAudit1202'");
  });
});
