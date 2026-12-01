// Protocols Finish Pack + Palm Injection Price Fixes (owner ruling 2026-12-01 "ok go + palm").
// Verifies:
//   1. Dedicated Termite Pre-Slab card (visit 7), WDO FDACS-13645, and Trelona non-repellent rule
//   2. FL s. 482.2265 posting-sign reminders on lawn v13, T&S, and mosquito protocols
//   3. T&S palm chart 22 ft (4.6 lb) & 24 ft (5.4 lb) rows + whole-canopy-circle wording
//   4. Certainty 2 gal/1,000 backpack rate note in lawn v13 (spreader settings untouched)
//   5. Copy-compliance on all "Tell the customer" lines in protocols.json
//   6. North Port (Apr 1-Sep 30) & Charlotte County (Jun 1-Sep 30) blackout jurisdiction logic & migration
//   7. 3 Palm Injection price fixes (combo retired, insecticide 1x/yr, treeAge full visit price)

const protocols = require('../config/protocols.json');
const lawnV13 = require('../config/lawn-protocol-v13.json');
const tsGuide = require('../config/tree-shrub-field-guide.json');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const applicationLimits = require('../services/application-limits');
const blackoutMigration = require('../models/migrations/20261201170000_north_port_charlotte_blackouts');
const { pricePalmInjection } = require('../services/pricing-engine');
const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');

describe('Protocols Finish Pack — cards & compliance text', () => {
  test('termite pre-slab routes to dedicated visit 7 card with FL s. 482.0815 and FDACS list checks', () => {
    const preSlabNames = [
      ['Slab Pre-Treat Termite Service', 'termite_slab_pretreat'],
      ['Termite Pretreatment Service', 'termite_pretreatment'],
      ['Pre-Slab Termite Treatment', null],
      ['New Construction Pre-Construction Termite', null],
    ];
    for (const [name, serviceKey] of preSlabNames) {
      const m = matchServiceProtocol(protocols, name, serviceKey ? { serviceKey } : {});
      expect([m.programKey, m.matchedVisit?.visit, m.reason]).toEqual(['termite', 7, 'slab_pretreatment']);
    }
    // Standard liquid trenching stays on visit 3.
    const liq = matchServiceProtocol(protocols, 'Termite Trenching Service', { serviceKey: 'termite_liquid' });
    expect([liq.programKey, liq.matchedVisit?.visit, liq.reason]).toEqual(['termite', 3, 'liquid_perimeter']);

    const v7 = protocols.termite.visits.find((v) => v.visit === 7);
    expect(v7).toBeDefined();
    expect(v7.visit_type).toMatch(/Pre-Slab/i);
    expect(v7.primary).toMatch(/482\.0815/);
    expect(v7.primary).toMatch(/FDACS approved new-construction/i);
    expect(v7.primary).toMatch(/1\.0 to 1\.5 gal per 10 sq ft/);
    expect(v7.mixRates.map((r) => r.product)).toEqual(['Termidor SC', 'Taurus SC', 'Bora-Care']);
  });

  test('termite V1 names FDACS-13645 and V2 includes Trelona non-repellent rule', () => {
    const v1 = protocols.termite.visits.find((v) => v.visit === 1);
    const v2 = protocols.termite.visits.find((v) => v.visit === 2);
    expect(v1.primary).toMatch(/FDACS-13645/);
    expect(v1.notes).toMatch(/FDACS-13645/);
    expect(v2.secondary).toMatch(/Trelona label bans repellent sprays over stations/i);
  });

  test('Florida s. 482.2265 posting-sign reminder appears on lawn v13, T&S, and mosquito cards', () => {
    for (const track of ['st_augustine', 'bermuda', 'zoysia']) {
      expect(lawnV13[track].safety_rules.join(' ')).toMatch(/482\.2265/);
      expect(lawnV13[track].notes.join(' ')).toMatch(/Certainty backpack label rate is 2 gal spray solution per 1,000 sq ft/i);
    }
    expect(protocols.tree_shrub.safety_rules.join(' ')).toMatch(/482\.2265/);
    expect(protocols.mosquito.safety_rules.join(' ')).toMatch(/482\.2265/);
  });

  test('T&S palm chart extends to 22 ft (4.6 lb) and 24 ft (5.4 lb) with canopy-circle wording', () => {
    expect(tsGuide.palmChart).toEqual(expect.arrayContaining([
      { width: 20, lb: 3.8 },
      { width: 22, lb: 4.6 },
      { width: 24, lb: 5.4 },
    ]));
    expect(protocols.tree_shrub.notes.join(' ')).toMatch(/22 ft = 4\.6 lb, 24 ft = 5\.4 lb/);
    expect(protocols.tree_shrub.notes.join(' ')).toMatch(/whole canopy circle, not a ring/);
  });

  test('every "Tell the customer" line in protocols.json passes brand/EPA copy guardrails', () => {
    const tellLines = [];
    for (const [programKey, program] of Object.entries(protocols)) {
      for (const visit of program?.visits || []) {
        const hay = [visit.primary, visit.secondary, visit.notes].filter(Boolean).join('\n');
        for (const match of hay.matchAll(/Tell the customer[^.\n]*(?:\.[^.\n]*)*/gi)) {
          tellLines.push({ programKey, visit: visit.visit, text: match[0] });
        }
      }
    }
    expect(tellLines.length).toBeGreaterThanOrEqual(15);
    for (const line of tellLines) {
      expect(line.text).not.toMatch(/\b(safe|pet-safe|kid-safe|epa-approved|epa approved)\b/i);
      expect(line.text).not.toMatch(/\b\d+\s*(?:-\s*\d+\s*)?(?:min|mins|minutes?)\b/i);
    }
  });
});

describe('North Port & Charlotte County seasonal blackouts', () => {
  test('isNorthPortCustomer and getJurisdictions resolve North Port by ZIP first, then city', () => {
    expect(applicationLimits.isNorthPortCustomer({ city: 'North Port', zip: '34286' })).toBe(true);
    expect(applicationLimits.isNorthPortCustomer({ city: 'Sarasota', zip: '34288' })).toBe(true);
    expect(applicationLimits.isNorthPortCustomer({ city: 'North Port', zip: '' })).toBe(true);
    expect(applicationLimits.isNorthPortCustomer({ city: 'City of North Port', zip: null })).toBe(true);
    // Known non-North-Port ZIP overrides city name (ZIP wins per application-limits rule).
    expect(applicationLimits.isNorthPortCustomer({ city: 'North Port', zip: '34205' })).toBe(false);
    expect(applicationLimits.isNorthPortCustomer({ city: 'Venice', zip: '34285' })).toBe(false);

    expect(applicationLimits.getJurisdictions({ city: 'North Port', zip: '34286' })).toEqual(['north_port', 'sarasota_county']);
    expect(applicationLimits.getJurisdictions({ city: 'Port Charlotte', zip: '33948' })).toEqual(['charlotte_county']);
  });

  test('isInBlackout honors Apr 1-Sep 30 for North Port and Jun 1-Sep 30 for Charlotte County', () => {
    expect(applicationLimits.isInBlackout(new Date('2026-03-31T16:00:00Z'), 'north_port')).toBe(false);
    expect(applicationLimits.isInBlackout(new Date('2026-04-01T16:00:00Z'), 'north_port')).toBe(true);
    expect(applicationLimits.isInBlackout(new Date('2026-05-15T16:00:00Z'), 'sarasota_county', { city: 'North Port', zip: '34286' })).toBe(true);
    expect(applicationLimits.isInBlackout(new Date('2026-05-15T16:00:00Z'), 'sarasota_county', { city: 'North Port', zip: '34286' }, { serviceType: 'Tree & Shrub Fertilization' })).toBe(false);
    expect(applicationLimits.isInBlackout(new Date('2026-06-15T16:00:00Z'), 'sarasota_county', { city: 'North Port', zip: '34286' }, { serviceType: 'Tree & Shrub Fertilization' })).toBe(true);
    expect(applicationLimits.isInBlackout(new Date('2026-05-15T16:00:00Z'), 'sarasota_county', { city: 'Venice', zip: '34285' })).toBe(false);
    expect(applicationLimits.isInBlackout(new Date('2026-10-01T16:00:00Z'), 'north_port')).toBe(false);

    expect(applicationLimits.isInBlackout(new Date('2026-05-31T16:00:00Z'), 'charlotte_county')).toBe(false);
    expect(applicationLimits.isInBlackout(new Date('2026-06-01T16:00:00Z'), 'charlotte_county')).toBe(true);
    expect(applicationLimits.isInBlackout(new Date('2026-09-30T16:00:00Z'), 'charlotte_county')).toBe(true);
    expect(applicationLimits.isInBlackout(new Date('2026-10-01T16:00:00Z'), 'charlotte_county')).toBe(false);
  });

  test('blackout seed migration uses warn-only rows and audit_log action <= 96 chars', () => {
    expect(blackoutMigration.AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    expect(blackoutMigration.BLACKOUT_ROWS).toHaveLength(2);
    for (const row of blackoutMigration.BLACKOUT_ROWS) {
      expect(row.severity).toBe('warning');
      expect(row.match_type).toBe('nitrogen');
      expect(row.limit_type).toBe('seasonal_blackout');
    }
    const np = blackoutMigration.BLACKOUT_ROWS.find((r) => r.jurisdiction === 'north_port');
    const ch = blackoutMigration.BLACKOUT_ROWS.find((r) => r.jurisdiction === 'charlotte_county');
    expect([np.season_start, np.season_end]).toEqual(['2026-04-01', '2026-09-30']);
    expect([ch.season_start, ch.season_end]).toEqual(['2026-06-01', '2026-09-30']);
  });
});

describe('Palm injection label-conflict price fixes (owner 2026-12-01)', () => {
  test('drops combo, caps insecticide default at 1/yr, shows TREE-age full visit price, keeps public ranges healthy', () => {
    expect(() => pricePalmInjection({}, { treatmentType: 'combo', palmCount: 2, palmSize: 'medium' }))
      .toThrow(/combo is retired/i);

    const ins = pricePalmInjection({}, { treatmentType: 'insecticide', palmCount: 3, palmSize: 'medium' });
    expect(ins.appsPerYear).toBe(1);
    expect(ins.perVisit).toBe(165);
    expect(ins.annual).toBe(165);

    const weevil = pricePalmInjection({}, { treatmentType: 'treeAge', palmCount: 2, dbhInches: 12 });
    expect(weevil.appsPerYear).toBe(1);
    expect(weevil.perVisit).toBe(170);
    expect(weevil.annual).toBe(170);
    expect(weevil.annualized).toBeUndefined();

    const ranges = computePublicPricingRanges({ refresh: true });
    expect(ranges.errors).toEqual([]);
    const palmRow = ranges.services.find((r) => r.key === 'palm_injection');
    expect(palmRow).toBeDefined();
    expect(palmRow.notes).not.toMatch(/\bcombo\b/i);
  });

  test('persisted pre-Dec-1 combo, TREE-age, and insecticide quotes preserve their quoted pricing on replay while new quotes use Dec 1 rules', async () => {
    const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
    const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
    const baseInputs = { homeSqFt: 2000, lotSqFt: 10000, stories: 1 };

    // Client-supplied replay flags are stripped on fresh quotes so combo stays rejected.
    const malicious = sanitizeClientIdentityFields({
      ...baseInputs,
      palmLegacyComboReplay: true,
      palmAppsPerYearReplay: 0.5,
      services: { palm: { treatmentType: 'combo', palmCount: 2, palmSize: 'medium' } },
    });
    expect(malicious.palmLegacyComboReplay).toBeUndefined();
    expect(malicious.palmAppsPerYearReplay).toBeUndefined();
    const freshCombo = await serverRecomputeFromEstimateData({ engineInputs: malicious }, { needsSync: () => false });
    expect(freshCombo.recomputed).toBe(false);

    // Persisted combo estimate replays cleanly at its legacy schedule ($75/medium palm * 2 palms * 2/yr = $300).
    const savedCombo = {
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'combo', palmCount: 2, palmSize: 'medium' } } },
      result: { results: { injection: { palms: 2, ann: 300, perVisit: 150, appsPerYear: 2, treatmentLabel: 'Nutrition + Insecticide Combo', annualRounding: 'cents' } } },
    };
    const replayedCombo = await serverRecomputeFromEstimateData(savedCombo, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedCombo.recomputed).toBe(true);
    expect(replayedCombo.serverTotals.annualTotal).toBe(300);

    // Persisted engineRequest quote that omitted treatmentType (previously defaulted to combo) still replays as combo ($300), not insecticide ($220).
    const savedDefaultedEngineRequest = {
      engineRequest: {
        profile: { homeSqFt: 2000, lotSqFt: 10000, stories: 1 },
        selectedServices: ['PALM_INJECTION'],
        options: { palmTreatmentCount: 2, palmSize: 'medium' },
      },
      result: { results: { injection: { palms: 2, ann: 300, perVisit: 150, pricePerPalm: 75, appsPerYear: 2, palmSize: 'medium', treatmentLabel: 'Nutrition + Insecticide', annualRounding: 'cents' } } },
    };
    const replayedDefaultedReq = await serverRecomputeFromEstimateData(savedDefaultedEngineRequest, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedDefaultedReq.recomputed).toBe(true);
    expect(replayedDefaultedReq.serverTotals.annualTotal).toBe(300);
    expect(replayedDefaultedReq.serverResult.results.injection.treatmentLabel).toBe('Nutrition + Insecticide');

    // Persisted combo estimate with an office-configured custom rate ($90/palm) replays at $360, not the $300 default.
    const savedConfiguredCombo = {
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'combo', palmCount: 2, palmSize: 'medium' } } },
      result: { results: { injection: { palms: 2, ann: 360, perVisit: 180, pricePerPalm: 90, appsPerYear: 2, palmSize: 'medium', treatmentLabel: 'Nutrition + Insecticide', annualRounding: 'cents' } } },
    };
    const replayedConfiguredCombo = await serverRecomputeFromEstimateData(savedConfiguredCombo, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedConfiguredCombo.recomputed).toBe(true);
    expect(replayedConfiguredCombo.serverTotals.annualTotal).toBe(360);
    expect(replayedConfiguredCombo.serverResult.results.injection.pricePerPalm).toBe(90);

    // Fresh engineRequest omitting treatmentType defaults to insecticide ($110/yr for 2 medium palms @ 1/yr).
    const freshDefaultedReq = await serverRecomputeFromEstimateData({
      engineRequest: savedDefaultedEngineRequest.engineRequest,
    }, { needsSync: () => false });
    expect(freshDefaultedReq.recomputed).toBe(true);
    expect(freshDefaultedReq.serverTotals.annualTotal).toBe(110);

    // Persisted pre-Dec-1 TREE-age quote replays at $127.50 (cents) or $128 (whole), not $255.
    const savedTreeAge = {
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'treeAge', palmCount: 3, palmSize: 'medium', dbhInches: 12 } } },
      result: { results: { injection: { ann: 128, perVisit: 255 } } },
    };
    const replayedTreeAge = await serverRecomputeFromEstimateData(savedTreeAge, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedTreeAge.recomputed).toBe(true);
    expect(replayedTreeAge.serverTotals.annualTotal).toBe(128);

    const savedTreeAgeCents = {
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'treeAge', palmCount: 3, palmSize: 'medium', dbhInches: 12 } } },
      result: { results: { injection: { ann: 127.5, perVisit: 255, appsPerYear: 0.5, annualRounding: 'cents' } } },
    };
    const replayedTreeAgeCents = await serverRecomputeFromEstimateData(savedTreeAgeCents, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedTreeAgeCents.recomputed).toBe(true);
    expect(replayedTreeAgeCents.serverTotals.annualTotal).toBe(127.5);

    // Fresh TREE-age quote (no replay) charges full visit ($255).
    const freshTreeAge = await serverRecomputeFromEstimateData({
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'treeAge', palmCount: 3, palmSize: 'medium', dbhInches: 12 } } },
    }, { needsSync: () => false });
    expect(freshTreeAge.recomputed).toBe(true);
    expect(freshTreeAge.serverTotals.annualTotal).toBe(255);

    // Persisted pre-Dec-1 insecticide quote (2 apps/yr) replays at $440; fresh insecticide quote is $220 (1 app/yr).
    const savedInsecticide = {
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'insecticide', palmCount: 4, palmSize: 'medium' } } },
      result: { results: { injection: { ann: 440, perVisit: 220, appsPerYear: 2, annualRounding: 'cents' } } },
    };
    const replayedInsecticide = await serverRecomputeFromEstimateData(savedInsecticide, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(replayedInsecticide.recomputed).toBe(true);
    expect(replayedInsecticide.serverTotals.annualTotal).toBe(440);

    const freshInsecticide = await serverRecomputeFromEstimateData({
      engineInputs: { ...baseInputs, services: { palm: { treatmentType: 'insecticide', palmCount: 4, palmSize: 'medium' } } },
    }, { needsSync: () => false });
    expect(freshInsecticide.recomputed).toBe(true);
    expect(freshInsecticide.serverTotals.annualTotal).toBe(220);
  });
});
