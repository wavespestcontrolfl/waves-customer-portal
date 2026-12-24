/**
 * Whole-structure unit waiver (owner ruling 2026-09-30, call-booker gates
 * review item 7): a WDO inspection or termite pre-treat booked on a call is not
 * held because the address has no unit number. Never for interior condo /
 * apartment work, never when another address problem exists, never commercial.
 * Synthetic data only.
 */
const {
  applyWholeStructureUnitWaiver,
  reconstructWaivedAddressValidation,
  serviceMayForceAssessment,
  isWholeStructureService,
  WHOLE_STRUCTURE_SERVICE_KEYS,
  canAutoRoute,
  computeDeterministicTriageFlags,
  suppressAddressFlagsForAV,
  waiverCarriesToCandidate,
} = require('../services/call-triage-flags');
const { V2_DECISION_VERSION, V2_DECISION_VERSIONS, buildRouteDecision } = require('../services/call-routing-gates');
const { wholeStructureUnitWaiverForCall } = require('../services/call-recording-processor')._test;

// Google's verdict for a duplex given without a unit: the building resolved,
// only the subpremise is missing, so deriveStatus returned `ambiguous`.
const AV_UNIT_MISSING = {
  status: 'ambiguous',
  granularity: 'PREMISE',
  inServiceArea: true,
  county: 'Manatee County',
  hasInferred: true,
  hasReplaced: false,
  hasUnconfirmed: false,
  normalized: { street_line_1: '100 Example Loop', city: 'Parrish', state: 'FL', postal_code: '34219' },
  missingComponents: ['subpremise'],
};

const CATALOG = [
  { service_key: 'wdo_inspection', name: 'WDO Inspection (Termite Letter)', short_name: 'WDO Inspect', category: 'inspection' },
  { service_key: 'termite_slab_pretreat', name: 'Slab Pre-Treat Termite Service', short_name: 'Slab Pre-Treat', category: 'termite' },
  { service_key: 'termite_pretreatment', name: 'Termite Pretreatment Service', short_name: 'Pre-Treat', category: 'termite' },
  { service_key: 'termite_spot_treatment', name: 'Termite Foam Drill Service', short_name: 'Foam Drill', category: 'termite' },
  { service_key: 'bed_bug_treatment', name: 'Bed Bug Treatment', short_name: 'Bed Bugs', category: 'pest' },
  { service_key: 'pest_control_one_time', name: 'General Pest Control', short_name: 'Pest One-Time', category: 'pest' },
];

function call(extracted, extra = {}) {
  return wholeStructureUnitWaiverForCall({
    addressValidation: AV_UNIT_MISSING,
    extracted,
    transcription: extra.transcription || '',
    services: CATALOG,
    property: { property_type: 'multi_family', ...(extra.property || {}) },
  });
}

describe('applyWholeStructureUnitWaiver (pure)', () => {
  const ok = { serviceKey: 'wdo_inspection', propertyType: 'multi_family', text: 'duplex WDO' };

  test('a call with no qualifying service returns the very same verdict object', () => {
    expect(applyWholeStructureUnitWaiver(AV_UNIT_MISSING, {})).toBe(AV_UNIT_MISSING);
  });

  test('allowlisted service + only the unit missing -> accepted verdict, evidence kept', () => {
    const out = applyWholeStructureUnitWaiver(AV_UNIT_MISSING, ok);
    expect(out).not.toBe(AV_UNIT_MISSING);
    expect(out.status).toBe('validated_accept');
    expect(out.missingComponents).toEqual([]);
    expect(out.wholeStructureUnitWaived).toEqual({ missingComponents: ['subpremise'], originalStatus: 'ambiguous' });
    // The input is never mutated (the persisted shadow row keeps the original).
    expect(AV_UNIT_MISSING.status).toBe('ambiguous');
    expect(AV_UNIT_MISSING.missingComponents).toEqual(['subpremise']);
  });

  test('the allowlist is small and explicit', () => {
    expect([...WHOLE_STRUCTURE_SERVICE_KEYS].sort()).toEqual([
      'termite_liquid', 'termite_pretreatment', 'termite_slab_pretreat', 'termite_trenching', 'wdo_inspection',
    ]);
    for (const key of ['termite_spot_treatment', 'termite_bait', 'termite_monitoring', 'bed_bug_treatment', 'pest_control_one_time', 'termite_bond_5yr']) {
      expect(isWholeStructureService({ serviceKey: key })).toBe(false);
    }
    // A coarse label with no catalog row never qualifies (codex #5378 r1 P1).
    expect(isWholeStructureService({ serviceKey: 'bed_bug_treatment', coarseLabel: 'WDO Inspection' })).toBe(false);
    expect(isWholeStructureService({ coarseLabel: 'WDO Inspection' })).toBe(false);
    expect(isWholeStructureService({})).toBe(false);
  });

  test.each([
    ['another missing component', { ...AV_UNIT_MISSING, missingComponents: ['subpremise', 'street_number'] }],
    ['below PREMISE granularity', { ...AV_UNIT_MISSING, granularity: 'ROUTE' }],
    ['out of service area', { ...AV_UNIT_MISSING, inServiceArea: false }],
    ['unknown county', { ...AV_UNIT_MISSING, inServiceArea: null }],
    ['unconfirmed components', { ...AV_UNIT_MISSING, hasUnconfirmed: true }],
    ['replaced components', { ...AV_UNIT_MISSING, hasReplaced: true }],
    ['a different status shape', { ...AV_UNIT_MISSING, missingComponents: [] }],
  ])('another address problem (%s) keeps the hold', (_label, av) => {
    expect(applyWholeStructureUnitWaiver(av, ok)).toBe(av);
  });

  test.each([
    ['condo type', { propertyType: 'condo' }],
    ['unknown type', { propertyType: 'unknown' }],
    ['no type', { propertyType: undefined }],
    ['commercial', { propertyType: 'commercial', commercial: true }],
    ['commercial flag on a house', { commercial: true }],
    ['condo wording', { text: 'inspection for the condo on the second floor' }],
    ['apartment wording', { text: 'it is an apartment building' }],
  ])('property shape (%s) keeps the hold', (_label, patch) => {
    expect(applyWholeStructureUnitWaiver(AV_UNIT_MISSING, { ...ok, ...patch })).toBe(AV_UNIT_MISSING);
  });
});

describe('call-level waiver (service resolved the way the booking resolves it)', () => {
  test('WDO inspection at a duplex with no unit is waived when the catalog row resolves', () => {
    const picked = call({ specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection for a duplex sale' });
    expect(picked.status).toBe('validated_accept');
    expect(picked.wholeStructureUnitWaived.service).toBe('wdo_inspection');
  });

  test('a coarse label with no catalog row stays held (catalog outage, inactive or non-bookable row)', () => {
    const extracted = { matched_service: 'WDO Inspection', requested_service: 'WDO inspection for a duplex sale' };
    // "WDO Inspection" alone names no catalog row in this catalog.
    expect(call(extracted)).toBe(AV_UNIT_MISSING);
    // The services query failed: no rows at all.
    expect(wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING, extracted, services: [], property: { property_type: 'multi_family' },
    })).toBe(AV_UNIT_MISSING);
    // The matching row exists but is not in the bookable list.
    expect(wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING,
      extracted: { specific_service_name: 'WDO Inspection (Termite Letter)' },
      services: CATALOG.filter((r) => r.service_key !== 'wdo_inspection'),
      property: { property_type: 'multi_family' },
    })).toBe(AV_UNIT_MISSING);
    // Transcript-only WDO, no catalog pick: still no row.
    expect(call({ requested_service: 'wood destroying organism inspection' }, {
      transcription: 'Agent: Are you buying it? Caller: yes, the duplex, I need the WDO letter.',
    })).toBe(AV_UNIT_MISSING);
  });

  test('termite pre-treat and slab pre-treat are waived', () => {
    const pre = call({ specific_service_name: 'Termite Pretreatment Service', matched_service: 'Termite Pretreatment Service' });
    expect(pre.status).toBe('validated_accept');
    expect(pre.wholeStructureUnitWaived.service).toBe('termite_pretreatment');
    const slab = call({ specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' });
    expect(slab.status).toBe('validated_accept');
    expect(slab.wholeStructureUnitWaived.service).toBe('termite_slab_pretreat');
  });

  test('interior pest treatment in a condo with no unit stays held', () => {
    const extracted = { matched_service: 'General Pest Control', requested_service: 'roaches inside my condo' };
    expect(call(extracted, { property: { property_type: 'condo' }, transcription: 'roaches in my condo kitchen' })).toBe(AV_UNIT_MISSING);
    // Even typed as multi-family, an interior pest service is not on the list.
    expect(call(extracted)).toBe(AV_UNIT_MISSING);
  });

  test('bed bugs stay held', () => {
    expect(call({ matched_service: 'Bed Bug Treatment', requested_service: 'bed bugs' })).toBe(AV_UNIT_MISSING);
  });

  test('a unit-level WDO in a condo stays held', () => {
    const extracted = { specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    expect(call(extracted, { property: { property_type: 'condo' } })).toBe(AV_UNIT_MISSING);
    expect(call(extracted, { transcription: 'Caller: it is a condominium unit we are buying' })).toBe(AV_UNIT_MISSING);
  });

  test('spot/foam termite work is not whole-structure and stays held', () => {
    expect(call({ specific_service_name: 'Termite Foam Drill Service' })).toBe(AV_UNIT_MISSING);
  });

  test('commercial stays held', () => {
    const extracted = { specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    expect(call(extracted, { property: { property_type: 'commercial' } })).toBe(AV_UNIT_MISSING);
    expect(call(extracted).status).toBe('validated_accept');
    expect(call(extracted, { property: { hoa_common_area_service: true } })).toBe(AV_UNIT_MISSING);
  });

  test('a V1 allowlisted pick that the V2-approved booking replaces stays held (V1/V2 service disagreement)', () => {
    const v1Wdo = { specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    const v2 = (svc) => ({
      meta: { schema_version: '1.20.0' },
      property: { property_type: 'multi_family' },
      service_request: svc,
    });
    const run = (extracted, v2Extraction, preAdoptionExtracted = null) => wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING, extracted, preAdoptionExtracted, services: CATALOG, v2Extraction,
    });
    expect(run(v1Wdo, v2({ primary_service_category: 'bed_bug', specific_service_name: null }))).toBe(AV_UNIT_MISSING);
    expect(run(v1Wdo, v2({ primary_service_category: 'pest_general', specific_service_name: 'Bed Bug Treatment' }))).toBe(AV_UNIT_MISSING);
    expect(run(v1Wdo, v2({ primary_service_category: 'termite', specific_service_name: 'Termite Foam Drill Service' }))).toBe(AV_UNIT_MISSING);
    // Both views on the list: waived.
    expect(run(v1Wdo, v2({ primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)' })).status)
      .toBe('validated_accept');
  });

  test('V1 interior pest that V2-primary adoption already turned into WDO stays held (codex #5378 r1 P1)', () => {
    // `extracted` at the gate is POST-adoption: it already carries V2's WDO pick.
    const adopted = { specific_service_name: 'WDO Inspection (Termite Letter)', matched_service: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    const preAdoption = { matched_service: 'General Pest Control', requested_service: 'pest control' };
    const v2Extraction = {
      meta: { schema_version: '1.20.0' },
      property: { property_type: 'multi_family' },
      service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)' },
    };
    const args = { addressValidation: AV_UNIT_MISSING, extracted: adopted, services: CATALOG, v2Extraction };
    expect(wholeStructureUnitWaiverForCall({ ...args, preAdoptionExtracted: preAdoption })).toBe(AV_UNIT_MISSING);
    // Same call where V1 agreed: waived.
    expect(wholeStructureUnitWaiverForCall({ ...args, preAdoptionExtracted: { ...adopted } }).status).toBe('validated_accept');
    // The processor snapshots the V1 fields before adoption.
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(src.indexOf('const preAdoptionExtracted = { ...extracted };')).toBeGreaterThan(0);
    expect(src.indexOf('const preAdoptionExtracted = { ...extracted };')).toBeLessThan(src.indexOf('const adoption = adoptV2PrimaryFields('));
    expect(src).toContain('preAdoptionExtracted,\n            transcription,');
  });

  test('a call the Assessment gate may force to Waves Assessment is not waived (pre-push P1)', () => {
    const v2 = (patch) => ({
      meta: { schema_version: '1.20.0' },
      property: { property_type: 'multi_family' },
      service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)' },
      triage_flags: [],
      confidence: { overall: 0.9, service_address: 0.9 },
      ...patch,
    });
    const extracted = { specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    const run = (v2Extraction, unclear) => wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING, extracted, services: CATALOG, v2Extraction, unclearServiceAssessment: unclear,
    });
    const ambiguous = v2({ triage_flags: ['ambiguous_pest_or_service'] });
    const lowAddrOnly = v2({ confidence: { overall: 0.4, service_address: 0.3, urgency: 0.9 } });
    expect(serviceMayForceAssessment(ambiguous)).toBe(true);
    // The sub-score half was dropped from the Assessment gate on main (#5371
    // final): only the model's ambiguous_pest_or_service flag demotes.
    expect(serviceMayForceAssessment(lowAddrOnly)).toBe(false);
    expect(serviceMayForceAssessment(v2({}))).toBe(false);
    // Assessment gate on + service unclear: the hold stands.
    expect(run(ambiguous, true)).toBe(AV_UNIT_MISSING);
    expect(run(lowAddrOnly, true).status).toBe('validated_accept');
    // Assessment gate off: unchanged (waived). Clear service, gate on: waived.
    expect(run(ambiguous, false).status).toBe('validated_accept');
    expect(run(v2({}), true).status).toBe('validated_accept');
  });

  test('an allowlisted service with another address problem stays held', () => {
    const extracted = { specific_service_name: 'WDO Inspection (Termite Letter)', requested_service: 'WDO inspection' };
    const out = wholeStructureUnitWaiverForCall({
      addressValidation: { ...AV_UNIT_MISSING, hasUnconfirmed: true },
      extracted, services: CATALOG, property: { property_type: 'multi_family' },
    });
    expect(out.status).toBe('ambiguous');
  });
});

describe('routing effect', () => {
  function extraction() {
    return {
      meta: { is_voicemail: false, is_spam: false, call_summary: 'Duplex WDO inspection.' },
      caller: {
        first_name: 'Test', last_name: 'Caller', phone_e164: '+19415550100', phone_source: 'spoken',
        relationship_to_property: 'owner', on_site_authorization: true,
      },
      consent: { sms_consent_given: true, do_not_contact_request: false },
      property: {
        service_address: { street_line_1: '100 Example Loop', city: 'Parrish', state: 'FL', postal_code: '34219', county: 'Manatee' },
        property_type: 'multi_family', hoa_community_flag: false, hoa_common_area_service: false,
      },
      service_request: { primary_service_category: 'wdo_inspection' },
      customer_history: { status: 'new_customer', prior_complaint_mentioned: false },
      scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-05T10:00:00-04:00' },
      sentiment_and_lead: { sentiment: 'neutral', lead_quality: 'hot' },
      confidence: { service_address: 0.95, overall: 0.92 },
      triage_flags: [],
    };
  }
  const opts = (av) => ({ contactPhone: '+19415550100', addressValidation: av });
  const waived = applyWholeStructureUnitWaiver(AV_UNIT_MISSING, {
    serviceKey: 'wdo_inspection', propertyType: 'multi_family', text: '',
  });

  test('without the waiver the unit-less duplex is held on the address (today)', () => {
    const flags = computeDeterministicTriageFlags(extraction(), opts(AV_UNIT_MISSING));
    expect(flags).toEqual(expect.arrayContaining(['address_unverified', 'missing_unit_number']));
    const route = canAutoRoute(extraction(), opts(AV_UNIT_MISSING));
    expect(route.allowed).toBe(false);
  });

  test('with the waiver: no address flag, no unit ask, and the booking auto-routes', () => {
    const flags = computeDeterministicTriageFlags(extraction(), opts(waived));
    expect(flags).not.toContain('address_unverified');
    expect(flags).not.toContain('missing_unit_number');
    expect(suppressAddressFlagsForAV(['missing_unit_number', 'address_unverified'], waived)).not.toContain('address_unverified');
    expect(canAutoRoute(extraction(), opts(waived)).allowed).toBe(true);
  });

  test('a waived commercial call still holds on the commercial rule', () => {
    const e = extraction();
    e.property.property_type = 'commercial';
    const route = canAutoRoute(e, opts(waived));
    expect(route.allowed).toBe(false);
    expect(computeDeterministicTriageFlags(e, opts(waived))).toContain('commercial_requires_quote');
  });

  test('every other address check still applies to a waived verdict', () => {
    const e = extraction();
    e.property.service_address.county = 'Lee';
    // The waiver does not touch a county-level model signal.
    expect(computeDeterministicTriageFlags(e, opts(waived))).not.toContain('address_unverified');
    const outOfArea = { ...waived, inServiceArea: false };
    expect(canAutoRoute(extraction(), opts(outOfArea)).allowed).toBe(false);
  });
});

describe('waiver wiring', () => {
  test('the processor hands the waiver only the pure helper and persists the shadow row first', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(src).toContain('if (v2AddressValidation && isMissingUnitNumber(v2AddressValidation)) {');
    expect(src).toContain('let wsAv = wholeStructureUnitWaiverForCall({');
    // The persisted shadow row is written BEFORE the waiver rewrites the verdict.
    expect(src.indexOf('ai_address_validation: v2AddressValidation')).toBeLessThan(src.lastIndexOf('wholeStructureUnitWaiverForCall({'));
  });

  test('no gate-specific decision version: the base version stays, the write chokepoint refreshes (main #5371)', () => {
    expect(V2_DECISION_VERSION).toBe('v2-1.55.0');
    const args = { callLogId: 'c1', extraction: {}, finalTriageFlags: [], routingResult: { allowed: true }, action: 'x' };
    expect(buildRouteDecision(args).decision_version).toBe('v2-1.55.0');
    expect(V2_DECISION_VERSIONS[V2_DECISION_VERSIONS.length - 1]).toBe(V2_DECISION_VERSION);
    expect(V2_DECISION_VERSIONS.some((v) => v.includes('+'))).toBe(false);
  });
});

describe('persisted marker + stale unit ask', () => {
  test('a waived verdict is persisted as a marker on the ORIGINAL and the audits rebuild it', () => {
    const waived = applyWholeStructureUnitWaiver(AV_UNIT_MISSING, {
      serviceKey: 'wdo_inspection', propertyType: 'multi_family', text: '',
    });
    const persisted = JSON.parse(JSON.stringify({ ...AV_UNIT_MISSING, wholeStructureUnitWaived: waived.wholeStructureUnitWaived }));
    expect(persisted.status).toBe('ambiguous');
    const rebuilt = reconstructWaivedAddressValidation(persisted);
    expect(rebuilt.status).toBe('validated_accept');
    expect(rebuilt.missingComponents).toEqual([]);
    expect(rebuilt.inServiceArea).toBe(true);
    // The rebuilt verdict routes like the in-memory one; an unmarked row is untouched.
    expect(reconstructWaivedAddressValidation(AV_UNIT_MISSING)).toBe(AV_UNIT_MISSING);
    expect(reconstructWaivedAddressValidation(null)).toBe(null);
    expect(reconstructWaivedAddressValidation(waived)).toBe(waived);
    for (const f of ['v2-promotion-readiness', 'verify-v2-shadow-path', 'replay-call-extraction-variance']) {
      const src = require('fs').readFileSync(require.resolve(`../scripts/${f}`), 'utf8');
      expect(src).toContain('reconstructWaivedAddressValidation');
    }
    // The replay routes a FRESH extraction on the unwaived verdict unless it names the same service + property type.
    const replaySrc = require('fs').readFileSync(require.resolve('../scripts/replay-call-extraction-variance'), 'utf8');
    expect(replaySrc).toContain('waiverInputs(priorV2) !== waiverInputs(currentExtraction)');
    const verifySrc = require('fs').readFileSync(require.resolve('../scripts/verify-v2-shadow-path'), 'utf8');
    expect(verifySrc).toContain('waiverInputs(priorEnriched) !== waiverInputs(e)');
    const proc = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(proc).toContain('ai_address_validation: JSON.stringify({ ...v2AddressValidation, wholeStructureUnitWaived: wsAv.wholeStructureUnitWaived })');
  });

  test('an open missing_unit_number card from an earlier pass keeps the hold', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const at = src.indexOf("reason_code: 'missing_unit_number' })\n          .whereIn('status', ['open', 'in_progress'])\n          .first('id');");
    expect(at).toBeGreaterThan(0);
    // The card check runs BEFORE the waiver is computed, and a lookup failure fails closed (hold stands).
    expect(at).toBeLessThan(src.lastIndexOf('wholeStructureUnitWaiverForCall({'));
    expect(src).toContain('whole-structure unit waiver failed open (hold stands)');
  });
});

// Card-only companion (owner 2026-10-07): the advisory "which unit?" card is
// skipped for a whole-building service, commercial jobs included; the address
// hold itself is the waiver's business above and is unchanged.
describe('callIsPreConstructionPretreat (unit card skip)', () => {
  const { callIsPreConstructionPretreat } = require('../services/call-recording-processor')._test;
  const { dropUnneededCallCards } = require('../services/call-triage-flags');
  const run = (extracted, v2Extraction = null, transcription = '') => callIsPreConstructionPretreat({ extracted, v2Extraction, transcription, services: CATALOG });

  test('a commercial slab pre-treat counts as whole-structure', () => {
    const extracted = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    expect(run(extracted, { property: { property_type: 'commercial' } })).toBe(true);
  });

  test('interior pest work, a condo, or condo/apartment wording does not', () => {
    expect(run({ matched_service: 'General Pest Control', requested_service: 'roaches inside' })).toBe(false);
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service' };
    expect(run(slab, { property: { property_type: 'condo' } })).toBe(false);
    expect(run(slab, { property: { property_type: 'commercial' } }, 'the slab for the new apartment building')).toBe(false);
  });

  test('fails closed: unknown property type, partial occupancy, or a unit-level second service', () => {
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service' };
    expect(run(slab, { property: { property_type: 'unknown' } })).toBe(false);
    expect(run(slab, null)).toBe(false);
    expect(run(slab, { property: { property_type: 'commercial', whole_building_occupancy: false } })).toBe(false);
    expect(run(slab, { property: { property_type: 'commercial', whole_building_occupancy: true, whole_building_occupancy_final: false } })).toBe(false);
    expect(run(slab, { property: { property_type: 'commercial' }, service_request: { secondary_categories: ['pest_general'] } })).toBe(false);
    expect(run(slab, { property: { property_type: 'vacant_lot' }, service_request: { secondary_categories: ['termite'] } })).toBe(false);
    expect(run(slab, { property: { property_type: 'vacant_lot' }, service_request: { secondary_categories: ['inspection_only'] } })).toBe(false);
    expect(run(slab, { property: { property_type: 'vacant_lot' }, service_request: { secondary_categories: [] } })).toBe(true);
  });

  test('any mention of a suite or unit keeps the card: either speaker, denials included', () => {
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service' };
    const commercial = { property: { property_type: 'commercial' } };
    expect(run(slab, commercial, 'Agent: Do you have a suite or unit number?\nCaller: No, it is the whole new building.')).toBe(false);
    expect(run(slab, commercial, 'Caller: we do not have a unit number')).toBe(false);
    expect(run(slab, commercial, 'Suite 4\nCaller: it is a new lot')).toBe(false);
    expect(run(slab, commercial, 'Caller: new construction lot, slab pours Monday')).toBe(true);
  });

  test('only pre-construction pre-treats skip the card; WDO, other families and localized termite work keep it', () => {
    const commercial = { property: { property_type: 'commercial' } };
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    expect(run(slab, commercial)).toBe(true);
    expect(run({ specific_service_name: 'Termite Pretreatment Service' }, commercial)).toBe(true);
    expect(run({ specific_service_name: 'WDO Inspection (Termite Letter)' }, commercial)).toBe(false);
    // Another family heard only by V1, or anywhere in the summary.
    const v1Mixed = { ...slab, requested_service: 'slab pre-treat and interior roach treatment' };
    expect(callIsPreConstructionPretreat({ extracted: slab, preAdoptionExtracted: v1Mixed, v2Extraction: commercial, services: CATALOG })).toBe(false);
    expect(run({ ...slab, call_summary: 'Wants the slab pre-treat and also has ants in the model home' }, commercial)).toBe(false);
    // Other work recorded only in pain_points.
    expect(run({ ...slab, pain_points: 'Needs the slab pre-treat; also roaches inside the sales office' }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: 'Needs a termite pre-treat for the slab pour' }, commercial)).toBe(true);
    // Localized termite work may target one unit.
    expect(run({ ...slab, requested_service: 'slab pre-treat plus a termite foam spot treatment next door' }, commercial)).toBe(false);
  });

  test('an exact slab pre-treat pick mixed with existing-structure termite work keeps the unit card', () => {
    const commercial = { property: { property_type: 'commercial' } };
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    expect(run(slab, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Wants the slab pre-treat and trenching around the old building' }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: ['Slab pre-treat', 'rodding along the existing wall'] }, commercial)).toBe(false);
    expect(run({ ...slab, requested_service: 'slab pre-treat plus a liquid perimeter treatment' }, commercial)).toBe(false);
    expect(run({ ...slab, call_summary: 'Slab pre-treat and a termite inspection of the office' }, commercial)).toBe(false);
    // Structured-field treatments the word list never named (r11): positive
    // proof over canonicalized fragments keeps the card.
    expect(run({ ...slab, pain_points: ['Slab pre-treat', 'Bora-Care on the existing framing'] }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: 'Slab pre-treat plus Bora-Care on the existing framing' }, commercial)).toBe(false);
    expect(run({ ...slab, call_summary: 'Wants the slab pre-treat. Also asked about a termite bond renewal' }, commercial)).toBe(false);
    expect(run({ ...slab, call_summary: 'Slab pre-treat and termite monitoring afterward' }, commercial)).toBe(false);
    expect(run({ ...slab, specific_service_name: 'Termite Wood Treatment' }, commercial)).toBe(false);
    expect(run({ ...slab, matched_service: 'Wood Treatment' }, commercial)).toBe(false);
    // Two services in one fragment (r12): the split must not matter.
    expect(run({ ...slab, call_summary: 'Slab pre-treat with Bora-Care on the existing framing' }, commercial)).toBe(false);
    expect(run({ ...slab, requested_service: 'slab pretreat & wood treatment' }, commercial)).toBe(false);
    expect(run({ ...slab, requested_service: 'pre-treat / WDO' }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: ['slab pre-treat + trenching'] }, commercial)).toBe(false);
    expect(run({ ...slab, call_summary: 'Slab pre-treat and annual termite protection plan' }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: ['slab pre-treat', 'termite warranty renewal'] }, commercial)).toBe(false);
    // Existing-structure context is a cue whatever the treatment word is (r14).
    expect(run({ ...slab, call_summary: 'Slab pre-treat plus soil treatment around the existing home' }, commercial)).toBe(false);
    expect(run({ ...slab, call_summary: 'Slab pre-treat plus a termite barrier around the existing structure' }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: ['slab pre-treat', 'barrier treatment of the building'] }, commercial)).toBe(false);
    // Plain pre-treat wording still drops the card.
    expect(run({ ...slab, call_summary: 'Termite protection before the slab pour' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'New-construction termite protection' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Slab pre-treat with a warranty' }, commercial)).toBe(true);
    expect(run({ specific_service_name: 'Termite Pretreatment Service' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Termidor pre-slab treatment' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Apply liquid termiticide before the slab pour' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Existing customer needs a slab pre-treat' }, commercial)).toBe(true);
  });

  test('every structured service fragment must be the pre-slab service; unclassified ones fail closed (r15)', () => {
    const commercial = { property: { property_type: 'commercial' } };
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    expect(run({ ...slab, pain_points: ['Slab pre-treat', 'termiticide injection treatment in the storefront'] }, commercial)).toBe(false);
    // Fails closed: a pain point nothing classifies keeps the card.
    expect(run({ ...slab, pain_points: ['Slab pre-treat', 'price question'] }, commercial)).toBe(false);
    expect(run({ ...slab, pain_points: ['Slab pre-treat'] }, commercial)).toBe(true);
    expect(run({ specific_service_name: 'Slab Pre-Treat Termite Service' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Caller asked when the crew can come out' }, commercial)).toBe(true);
    expect(run({ ...slab, call_summary: 'Caller asked when the crew can come out. Needs the slab pre-treat' }, commercial)).toBe(true);
  });

  describe('schema-valid V2 slab extraction through the processor path (r16)', () => {
    const { validatePersisted, SCHEMA_VERSION } = require('../schemas/validate-extraction');
    const { adoptV2PrimaryFields } = require('../utils/extraction-compat');
    const slabV2 = (overrides = {}) => ({
      meta: {
        is_voicemail: false, is_spam: false, transcript_word_count: 210, transcript_duration_seconds: 120,
        call_summary: 'Builder needs the slab pre-treat before the pour next week.',
        call_id: '550e8400-e29b-41d4-a716-446655440000', schema_version: SCHEMA_VERSION,
        extracted_at: '2026-10-09T02:30:00Z', extraction_model: 'test-model', extraction_prompt_version: 'v1-test',
      },
      caller: {
        name_full: 'Pat Example', first_name: 'Pat', last_name: 'Example', organization_name: null, name_confidence: 0.9,
        phone_e164: '+19415550100', phone_raw_spoken: 'nine four one five five five zero one zero zero', phone_source: 'spoken',
        email: null, relationship_to_property: 'owner', on_site_authorization: true, decision_maker_present: true,
        preferred_contact_method: 'phone',
      },
      consent: {
        sms_consent_given: true, sms_consent_quote: 'Yes, text me.', call_recording_disclosed: true,
        do_not_contact_request: false, sms_declined: false,
      },
      property: {
        service_address: {
          raw_text: '100 Example Rd, Parrish', street_line_1: '100 Example Rd', street_line_2: null, city: 'Parrish',
          state: 'FL', postal_code: '34219', county: 'Manatee', subdivision_or_community: null, normalization_status: 'not_attempted',
        },
        property_type: 'single_family', hoa_community_flag: false, hoa_common_area_service: false, commercial_subtype: null,
        approximate_lot_size_acres: null, approximate_living_sqft: null,
        pets_on_property: { present: false, species_notes: null }, access_notes: null,
      },
      service_request: {
        primary_service_category: 'termite', secondary_categories: [], pests_observed_status: 'not_observed_preventative', pests_observed: [],
        service_intent: 'preventative_one_time', urgency: 'within_one_week', waveguard_tier_mentioned: null,
        specific_service_name: 'Slab Pre-Treat Termite Service',
      },
      customer_history: { status: 'new_customer', competitor_name: null, referral_source: null, prior_complaint_mentioned: false },
      scheduling: {
        status: 'none', confirmed_start_at: null, requested_date_range_start: null, requested_date_range_end: null,
        preferred_time_of_day: null, callback_window_start: null, callback_window_end: null, blackout_dates: [], scheduling_notes_raw: null,
      },
      sentiment_and_lead: { sentiment: 'neutral', lead_quality: 'hot', objections_raised: [], buying_signals: [] },
      evidence: [{ field_path: '/property/service_address', quote: 'It is 100 Example Rd in Parrish', speaker: 'caller', transcript_offset_ms: 12000 }],
      confidence: {
        caller_identity: 0.9, service_address: 0.95, property_type: 0.8, primary_service_category: 0.95,
        urgency: 0.85, scheduling_window: 0.9, consent_capture: 0.92, overall: 0.9,
      },
      triage_flags: [],
      ...overrides,
    });
    // The processor adopts V2 fields into the extracted record, then judges the
    // card on the merged record plus the V2-overridden view.
    const runV2 = (v2) => {
      const { merged } = adoptV2PrimaryFields({}, v2);
      return callIsPreConstructionPretreat({ extracted: merged, v2Extraction: v2, services: CATALOG });
    };

    test('the fixture is schema-valid and a pure slab pre-treat drops the card', () => {
      const v2 = slabV2();
      const { valid, errors } = validatePersisted(v2);
      expect(errors || []).toEqual([]);
      expect(valid).toBe(true);
      expect(runV2(v2)).toBe(true);
    });

    test('extra work in the V2 pain points keeps the card', () => {
      const v2 = slabV2();
      v2.sentiment_and_lead.objections_raised = ['termiticide injection treatment in the storefront'];
      expect(validatePersisted(v2).valid).toBe(true);
      expect(runV2(v2)).toBe(false);
    });

    // Follow-up to #6105 (Codex r17 P2): flatView maps objections_raised into
    // legacy pain_points; sentiment is not a service fragment.
    test('an ordinary sales objection is not a service: the card still drops (r17 P2)', () => {
      for (const objections of [['price'], ['too expensive', 'needs to think about it'], ['price', 'wants a second quote']]) {
        const v2 = slabV2();
        v2.sentiment_and_lead.objections_raised = objections;
        expect(validatePersisted(v2).valid).toBe(true);
        expect(runV2(v2)).toBe(true);
      }
    });

    test('an objection that names the pre-treat itself still drops the card; one naming another service keeps it', () => {
      const v2 = slabV2();
      v2.sentiment_and_lead.objections_raised = ['too expensive for the slab pre-treat'];
      expect(runV2(v2)).toBe(true);
      v2.sentiment_and_lead.objections_raised = ['price', 'also worried about ants in the kitchen'];
      expect(runV2(v2)).toBe(false);
    });

    test('an objection about the current termite service is not a second ask; another ask is (codex r2)', () => {
      const v2 = slabV2();
      for (const objection of ['termite treatment is too expensive', 'termite service costs too much']) {
        v2.sentiment_and_lead.objections_raised = [objection];
        expect(runV2(v2)).toBe(true);
      }
      for (const objection of ['worried about ants', 'termite bait stations are too expensive', 'termiticide injection is too expensive']) {
        v2.sentiment_and_lead.objections_raised = [objection];
        expect(runV2(v2)).toBe(false);
      }
    });

    test('an objection naming non-pre-treat termite work is a second ask whatever the family label says (codex r3)', () => {
      const v2 = slabV2();
      for (const objection of ['drywood termite treatment is too expensive', 'tenting is too expensive', 'subterranean termite treatment costs too much', 'the no-tent option is too pricey', 'Termidor around the house is too expensive']) {
        v2.sentiment_and_lead.objections_raised = [objection];
        expect(runV2(v2)).toBe(false);
      }
      v2.sentiment_and_lead.objections_raised = ['termite treatment is too expensive'];
      expect(runV2(v2)).toBe(true);
    });

    test('a Bora-Care sentence borrows the service name context only for the same job (codex r3)', () => {
      const withSummary = (summary) => {
        const v2 = slabV2();
        v2.meta.call_summary = summary;
        return runV2(v2);
      };
      expect(withSummary('Builder wants the slab pre-treat. They also want Bora-Care on another building.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. They also want Bora-Care at the sales office.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care in the garage too.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat and Bora-Care on building B.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat and Bora-Care on building beta.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care on building annex.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat and Bora-Care on building 12.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care on the building before the pour.')).toBe(true);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care on the framing before the pour.')).toBe(true);
      expect(withSummary('Builder wants the slab pre-treat. They also want Bora-Care on the new framing.')).toBe(true);
      expect(withSummary('Builder wants the slab pre-treat and Bora-Care.')).toBe(true);
    });

    test('framing needs a new-construction cue; attic and crawlspace framing is existing work (codex r5)', () => {
      const withSummary = (summary) => {
        const v2 = slabV2();
        v2.meta.call_summary = summary;
        return runV2(v2);
      };
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care in the attic framing.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care in the crawlspace.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care on the new framing.')).toBe(true);
      expect(withSummary('Builder wants the slab pre-treat. Bora-Care on the framing before the pour.')).toBe(true);
    });

    test('explicit slab wording beats the liquid / injection veto; existing-structure wording does not (codex r5)', () => {
      const withSummary = (summary) => {
        const v2 = slabV2();
        v2.meta.call_summary = summary;
        return runV2(v2);
      };
      expect(withSummary('Subterranean termite treatment before the slab pour.')).toBe(true);
      expect(withSummary('Inject Termidor before the slab.')).toBe(true);
      expect(withSummary('Liquid pre-treat before the slab.')).toBe(true);
      expect(withSummary('Builder wants the slab pre-treat. Subterranean termite treatment around the house.')).toBe(false);
      expect(withSummary('Builder wants the slab pre-treat. Injection on the existing home before the pour.')).toBe(false);
      const v2 = slabV2();
      for (const objection of ['Termite Liquid Treatment is too expensive', 'liquid termite treatment costs too much']) {
        v2.sentiment_and_lead.objections_raised = [objection];
        expect(runV2(v2)).toBe(false);
      }
      v2.sentiment_and_lead.objections_raised = ['liquid pre-treat before the slab is too expensive'];
      expect(runV2(v2)).toBe(true);
    });

    test('a real second service in the V2 service fields keeps the card', () => {
      const withName = slabV2();
      withName.service_request.specific_service_name = 'Slab Pre-Treat Termite Service plus general pest control';
      expect(validatePersisted(withName).valid).toBe(true);
      expect(runV2(withName)).toBe(false);
      const withPests = slabV2();
      withPests.service_request.pests_observed_status = 'observed';
      withPests.service_request.pests_observed = [{
        pest_type: 'ants_general', location_on_property: null, severity_signal: 'sighting_single', first_observed: null, prior_treatment_attempts: null,
      }];
      expect(validatePersisted(withPests).errors || []).toEqual([]);
      expect(runV2(withPests)).toBe(false);
    });

    test('an invalid V2 payload keeps the legacy proof (V1 pain points still count as fragments)', () => {
      const v2 = slabV2();
      const { merged } = adoptV2PrimaryFields({}, v2);
      const extracted = { ...merged, pain_points: ['price'] };
      expect(callIsPreConstructionPretreat({ extracted, v2Extraction: v2, services: CATALOG })).toBe(true);
      expect(callIsPreConstructionPretreat({ extracted, v2Extraction: v2, services: CATALOG, v2Valid: false })).toBe(false);
    });

    test('Bora-Care on new framing is pre-treat wording; on an existing home or beside a second service it is not', () => {
      const newFraming = slabV2();
      newFraming.meta.call_summary = 'Builder wants the slab pre-treat and Bora-Care on the new framing.';
      expect(runV2(newFraming)).toBe(true);
      const nameOnly = slabV2();
      nameOnly.meta.call_summary = 'Caller also asked about Bora-Care before the pour.';
      expect(runV2(nameOnly)).toBe(true);
      // Bora-Care in the SERVICE NAME itself: the catalog row no longer resolves to
      // the pre-construction pre-treat, so the card stays (the row check decides).
      const inName = slabV2();
      inName.service_request.specific_service_name = 'Slab Pre-Treat Termite Service with Bora-Care on the framing';
      expect(runV2(inName)).toBe(false);
      const existingFraming = slabV2();
      existingFraming.service_request.specific_service_name = 'Slab Pre-Treat Termite Service with Bora-Care on the existing framing';
      expect(runV2(existingFraming)).toBe(false);
      const oldFraming = slabV2();
      oldFraming.meta.call_summary = 'Caller wants Bora-Care on the old framing.';
      expect(runV2(oldFraming)).toBe(false);
      const existing = slabV2();
      existing.meta.call_summary = 'Caller wants Bora-Care on the existing home.';
      expect(runV2(existing)).toBe(false);
      const existingWithPretreat = slabV2();
      existingWithPretreat.meta.call_summary = 'Slab pre-treat for the addition and Bora-Care wood treatment on the existing house.';
      expect(runV2(existingWithPretreat)).toBe(false);
      const second = slabV2();
      second.meta.call_summary = 'Builder wants Bora-Care on the new framing and a general pest treatment.';
      second.service_request.specific_service_name = 'Bora-Care on new framing plus general pest control';
      expect(runV2(second)).toBe(false);
    });

    test('a follow-up intent keeps the card', () => {
      const v2 = slabV2();
      v2.service_request.service_intent = 'follow_up_existing_service';
      expect(validatePersisted(v2).valid).toBe(true);
      expect(runV2(v2)).toBe(false);
    });
  });

  test('every structured field is split on conjunctions; bare soil treatment is pre-treat wording (r16)', () => {
    const commercial = { property: { property_type: 'commercial' } };
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    expect(run({ ...slab, requested_service: 'slab pre-treat plus termiticide injection treatment' }, commercial)).toBe(false);
    expect(run({ ...slab, matched_service: 'slab pre-treat plus termiticide injection treatment' }, commercial)).toBe(false);
    expect(run({ ...slab, requested_service: 'soil treatment' }, commercial)).toBe(true);
    expect(run({ ...slab, requested_service: 'soil treatment around the existing home' }, commercial)).toBe(false);
  });

  test('only a new-service intent can drop the card (r14)', () => {
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service', requested_service: 'pre-slab termite treatment for new construction' };
    const withIntent = (service_intent) => ({ property: { property_type: 'commercial' }, service_request: { service_intent } });
    const callback = { ...slab, call_summary: 'Existing customer needs a pre-treatment callback' };
    expect(run(callback, withIntent('follow_up_existing_service'))).toBe(false);
    expect(run(callback, withIntent('complaint_or_callback'))).toBe(false);
    expect(run(slab, withIntent('cancellation_request'))).toBe(false);
    expect(run(slab, withIntent('preventative_one_time'))).toBe(true);
    expect(run({ ...slab, call_summary: 'Existing customer needs a slab pre-treat' }, withIntent('preventative_one_time'))).toBe(true);
  });

  test('a commercial suite, unit, bay or plaza keeps the unit card', () => {
    const pre = { specific_service_name: 'Slab Pre-Treat Termite Service' };
    const commercial = { property: { property_type: 'commercial' } };
    expect(run(pre, commercial, 'we need the pre-treat for our suite')).toBe(false);
    expect(run({ ...pre, address_line2: 'Suite 4' }, commercial)).toBe(false);
    expect(run(pre, commercial, 'it is bay 3 in the plaza')).toBe(false);
    expect(run({ ...pre, address_line1: '100 Example Rd #12' }, commercial)).toBe(false);
    expect(run({ specific_service_name: 'Slab Pre-Treat Termite Service' }, commercial, 'new construction lot, slab pours Monday')).toBe(true);
  });

  test('the V1 service heard before V2 adoption must agree, and an unclear-service call never counts', () => {
    const slab = { specific_service_name: 'Slab Pre-Treat Termite Service' };
    const interior = { matched_service: 'General Pest Control', requested_service: 'roaches inside' };
    expect(callIsPreConstructionPretreat({ extracted: slab, preAdoptionExtracted: interior, services: CATALOG })).toBe(false);
    expect(callIsPreConstructionPretreat({ extracted: slab, preAdoptionExtracted: { ...slab }, v2Extraction: { property: { property_type: 'commercial' } }, services: CATALOG })).toBe(true);
    const unclear = { triage_flags: ['ambiguous_pest_or_service'], property: { property_type: 'commercial' } };
    expect(callIsPreConstructionPretreat({ extracted: slab, v2Extraction: unclear, services: CATALOG, unclearServiceAssessment: true })).toBe(false);
  });

  test('the shadow bridge applies the same rule before filing its reasons', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../services/call-recording-processor.js'), 'utf8');
    const bridge = src.indexOf('= deriveCallReviewBridge({');
    const rule = src.indexOf("needsConfirmation.splice(needsConfirmation.indexOf('missing_unit_number'), 1);", bridge);
    const filing = src.indexOf('bridgeNeedsConfirmation.push(...needsConfirmation);', bridge);
    expect(rule).toBeGreaterThan(bridge);
    expect(filing).toBeGreaterThan(rule);
  });

  test('the card filter drops only missing_unit_number when told the service is whole-structure', () => {
    const ext = { scheduling: { status: 'requested' }, caller: {}, service_request: { service_intent: 'preventative_one_time' } };
    expect(dropUnneededCallCards(['missing_unit_number', 'commercial_requires_quote'], ext, { preConstructionPretreat: true }).flags)
      .toEqual(['commercial_requires_quote']);
    expect(dropUnneededCallCards(['missing_unit_number'], ext).flags).toEqual(['missing_unit_number']);
  });

  // 2026-11-09 audit: the record already has a last name, so missing_last_name files no CARD.
  test('the card filter drops only missing_last_name when told the customer already has a last name on file', () => {
    const ext = { scheduling: { status: 'requested' }, caller: {}, service_request: { service_intent: 'preventative_one_time' } };
    const flags = ['missing_last_name', 'commercial_requires_quote', 'missing_unit_number'];
    const r = dropUnneededCallCards(flags, ext, { lastNameOnFile: true });
    expect(r.flags).toEqual(['commercial_requires_quote', 'missing_unit_number']);
    expect(r.dropped).toEqual(['missing_last_name']);
    for (const options of [{ lastNameOnFile: false }, {}, undefined, { lastNameOnFile: 'yes' }]) {
      expect(dropUnneededCallCards(flags, ext, options).flags).toEqual(flags);
    }
    expect(dropUnneededCallCards(['commercial_requires_quote'], ext, { lastNameOnFile: true }).flags).toEqual(['commercial_requires_quote']);
  });

  describe('lastNameOnFileBeforeCall (the processor decides the option)', () => {
    const { lastNameOnFileBeforeCall } = require('../services/call-recording-processor')._test;
    const before = '2026-11-09T15:00:00Z';
    const known = { id: 'cust-1', createdAt: '2026-01-05T12:00:00Z' };
    const base = { call: { customer_id: null }, knownCaller: known, callMeta: {}, before, lastNameOnFile: true };

    test('a customer older than the call with a real last name qualifies, with or without a pre-link', () => {
      expect(lastNameOnFileBeforeCall(base)).toBe(true);
      expect(lastNameOnFileBeforeCall({ ...base, call: { customer_id: 'cust-1' } })).toBe(true);
    });
    test('keeps the card for a customer this call created, one made after it, or a failed or empty name read', () => {
      expect(lastNameOnFileBeforeCall({ ...base, callMeta: { created_customer_id: 'cust-1' } })).toBe(false);
      expect(lastNameOnFileBeforeCall({ ...base, knownCaller: { id: 'cust-1', createdAt: '2026-11-09T15:30:00Z' } })).toBe(false);
      expect(lastNameOnFileBeforeCall({ ...base, knownCaller: { id: 'cust-1' } })).toBe(false);
      expect(lastNameOnFileBeforeCall({ ...base, lastNameOnFile: false })).toBe(false);
      expect(lastNameOnFileBeforeCall({ ...base, knownCaller: null })).toBe(false);
      expect(lastNameOnFileBeforeCall({})).toBe(false);
    });
    test('a call already linked to a different customer than the one read keeps the card', () => {
      expect(lastNameOnFileBeforeCall({ ...base, call: { customer_id: 'cust-2' } })).toBe(false);
    });
    test('a reprocess answers the same as the first pass', () => {
      const first = lastNameOnFileBeforeCall(base);
      const reprocess = lastNameOnFileBeforeCall({ ...base, call: { customer_id: 'cust-1' }, callMeta: { other: 1 } });
      expect(reprocess).toBe(first);
    });
    test('the card filter passes the option, and only for the card (finalFlags is not filtered)', () => {
      const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
      expect(src).toContain("lastNameOnFile: finalFlags.includes('missing_last_name') && lastNameOnFileBeforeCall({");
      expect(src).not.toMatch(/finalFlags\s*=\s*[^;]*lastNameOnFile/);
    });
  });
});

describe('enforce path wiring (source pin; codex #6289 r1)', () => {
  test('the valid-V2 enforce branch passes the real v2Valid flag to the pre-treat proof, never a hard-coded false', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const gate = src.indexOf("const v2Valid = v2Result?.status === 'valid'");
    expect(gate).toBeGreaterThan(-1);
    const section = src.slice(gate, gate + 12000);
    expect(section).toContain('extracted, preAdoptionExtracted, v2Extraction, transcription, v2Valid,');
    expect(src).not.toContain('v2Valid: false,');
  });
});

describe('V1-retired residential whole-structure waiver (owner ruling 2026-12-14)', () => {
  const baseV2 = (patch = {}) => ({
    meta: { schema_version: '1.30.0', call_summary: 'Duplex WDO inspection for closing.' },
    property: {
      property_type: 'multi_family',
      hoa_common_area_service: false,
      service_address: { raw_text: '100 Example Loop, Parrish FL 34219', street_line_1: '100 Example Loop' },
    },
    service_request: {
      primary_service_category: 'wdo',
      specific_service_name: 'WDO Inspection (Termite Letter)',
    },
    triage_flags: [],
    ...patch,
  });
  const baseExtracted = {
    matched_service: 'WDO Inspection (Termite Letter)',
    specific_service_name: 'WDO Inspection (Termite Letter)',
    requested_service: 'wdo',
    v1_retired: true,
  };

  test('clean single-service V1-retired WDO and slab pre-treat waive missing unit on residential properties', () => {
    const wdo = wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING,
      extracted: baseExtracted,
      preAdoptionExtracted: { ...baseExtracted },
      services: CATALOG,
      v2Extraction: baseV2(),
    });
    expect(wdo.status).toBe('validated_accept');
    expect(wdo.wholeStructureUnitWaived.service).toBe('wdo_inspection');

    const slabExtracted = {
      matched_service: 'Slab Pre-Treat Termite Service',
      specific_service_name: 'Slab Pre-Treat Termite Service',
      requested_service: 'termite',
      v1_retired: true,
    };
    const slab = wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING,
      extracted: slabExtracted,
      preAdoptionExtracted: { ...slabExtracted },
      services: CATALOG,
      transcription: 'Agent: How big is the lot?\nCaller: It is one acre. We are building a new home and need a slab pre-treat; the lot is one acre, actually the lot is a half acre, crawl space a little tight.',
      v2Extraction: baseV2({
        property: { property_type: 'single_family', service_address: { raw_text: '210 Pine Rd' } },
        service_request: { primary_service_category: 'termite', specific_service_name: 'Slab Pre-Treat Termite Service' },
      }),
    });
    expect(slab.status).toBe('validated_accept');
    expect(slab.wholeStructureUnitWaived.service).toBe('termite_slab_pretreat');

    // Residential street names containing "Bay", words beginning with "ste", and ordinary directional/timing phrases MUST still waive cleanly.
    const bayStreet = wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING,
      extracted: baseExtracted,
      preAdoptionExtracted: { ...baseExtracted },
      services: CATALOG,
      transcription: 'Agent: Do you own the whole building?\nCaller: Yes, I own the whole building. I need a WDO for the whole building. I want to schedule it today.\nAgent: Do you have a unit or suite number?\nCaller: No, it is the whole building. What are the next steps for our WDO inspection at 100 Bay Rd in Sterling? The gate code is #1234. The keys are on the second floor. We have two HVAC units; please check both sides. The lockbox is by the AC unit on the left side of the door, takes one half hour.',
      v2Extraction: baseV2({
        property: {
          property_type: 'multi_family',
          service_address: { raw_text: '100 Bay Rd, Parrish FL 34219', street_line_1: '100 Bay Rd' },
        },
      }),
    });
    expect(bayStreet.status).toBe('validated_accept');
  });

  test('V1-retired waiver fails closed on commercial, condo/apartment raw_text, unknown property, assessment, coarse, multi-service, or ambiguous V2', () => {
    const run = (v2Extraction, extra = {}) => wholeStructureUnitWaiverForCall({
      addressValidation: AV_UNIT_MISSING,
      extracted: baseExtracted,
      preAdoptionExtracted: { ...baseExtracted },
      services: CATALOG,
      v2Extraction,
      ...extra,
    });
    expect(run(baseV2({ property: { property_type: 'commercial' } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'multi_family', hoa_common_area_service: true } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'condo' } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'unknown' } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: null } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      property: { property_type: 'multi_family', service_address: { raw_text: '100 Bayview Condo Way' } },
    }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      meta: { schema_version: '1.30.0', call_summary: 'Caller wants WDO for apartment building.' },
    }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ service_request: { primary_service_category: 'wdo', specific_service_name: null } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ service_request: { primary_service_category: 'inspection_only', specific_service_name: 'Waves Assessment' } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)', secondary_categories: ['pest_general'] } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'multi_family', additional_properties: [{ street_line_1: '202 Oak St' }] } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'multi_family', whole_building_occupancy: false } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'multi_family', whole_building_occupancy_final: false } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need WDO for just our unit in the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need WDO for just the left side of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: This is a duplex. Please inspect the left side only.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Please inspect only side B of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need WDO for the left-hand side of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: It is a duplex, the WDO is for the left side.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: It is a duplex. I need a WDO on the left side.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need a WDO for side two of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I am buying the left side of a duplex and need a WDO.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need a WDO for the second floor only.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: WDO for the second floor of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Please inspect just the upstairs.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I only own the left side. I need a WDO for closing.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: This is a duplex. I need the left side inspected for closing.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Only inspect half the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I only own half the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I only own the bottom half.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I need a WDO for the lower half only.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: The unit number is 2B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: The unit is B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: The unit is number 2.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: The unit would be 2B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: WDO at 100 Example Loop, Building A.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need a WDO for unit PH1.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need a WDO for the left unit of the duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I need a WDO for the left unit only.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Only the first unit needs to be inspected.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: WDO for the second unit in a duplex.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Please inspect the unit on the right.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We need a WDO for the unit on the second floor.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Agent: Do you have a unit number?\nCaller: 2B' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Agent: What is the unit number?\nCaller: Yes, it would be 2B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Agent: What is the unit number?\nCaller: Uh, 203' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Agent: What is the unit number?\nCaller: It’s 2B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Agent: Is there a unit or suite number?\nCaller: Yes, B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: Just one of the two units needs the WDO.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We only need the upstairs inspected.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: I need a WDO at 100 Example Loop #B.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: WDO for the B side of the duplex.' })).toBe(AV_UNIT_MISSING);
    const businessAv = { ...AV_UNIT_MISSING, addressUse: { business: true, residential: false } };
    expect(run(baseV2(), { addressValidation: businessAv })).toBe(businessAv);
    expect(run(baseV2(), { transcription: 'Caller: We are in Lot 12 and need a WDO inspection.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ property: { property_type: 'multi_family', service_address_occupancy: 'commercial' } }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      property: { property_type: 'mobile_home', service_address: { raw_text: '100 Example Loop lot 12 Parrish FL 34219', street_line_1: '100 Example Loop' } },
    }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop', street_line_1: '100 Example Loop', street_line_2: 'B' } },
    }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop #B', street_line_1: '100 Example Loop #B' } },
    }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({
      property: { property_type: 'mobile_home', service_address: { raw_text: 'Lot 12, 100 Example Loop', street_line_1: 'Lot 12, 100 Example Loop' } },
    }))).toBe(AV_UNIT_MISSING);
    for (const embeddedLine of [
      '100 Example Loop Apt2B',
      '100 Example Loop Unit: 2B',
      '100 Example Loop Lot: 12',
      '100 Example Loop UnitB',
      '100 Example Loop Ste12',
      '100 Example Loop Lot B Parrish FL 34219',
      '100 Example Loop Lot-12 Parrish FL 34219',
      '100 Example Loop Lot A12 Parrish FL 34219',
      '100 Example Loop, lot twelve',
      '100 Example Loop Lot Number 12 Parrish FL 34219',
      '100 Example Loop Space A Parrish FL 34219',
      '100 Example Loop Space12 Parrish FL 34219',
      '100 Example Loop Space B12 Parrish FL 34219',
      '100 Example Loop Space Number 23 Parrish FL 34219',
      '100 Example Loop Bldg 3 Parrish FL 34219',
      '100 Example Loop Bldg-3 Parrish FL 34219',
      '100 Example Loop Building2 Parrish FL 34219',
      '100 Example Loop Building A Parrish FL 34219',
      '100 Example Loop Building A12 Parrish FL 34219',
    ]) {
      expect(run(baseV2({
        property: { property_type: 'multi_family', service_address: { raw_text: embeddedLine, street_line_1: embeddedLine } },
      }))).toBe(AV_UNIT_MISSING);
    }
    expect(run(baseV2(), { transcription: 'Caller: We are in lot number 12 and need a WDO.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We are at 100 Example Loop, lot twelve, and need a WDO.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2(), { transcription: 'Caller: We are in space number 23 and need a WDO.' })).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ triage_flags: ['ambiguous_pest_or_service'] }))).toBe(AV_UNIT_MISSING);
    expect(run(baseV2({ triage_flags: ['multi_property_call'] }))).toBe(AV_UNIT_MISSING);
    expect(run(null)).toBe(AV_UNIT_MISSING);
  });

  test('waiverCarriesToCandidate re-evaluates residential occupancy, unit, and V1-retired single-service safeguards for offline audits', () => {
    const storedRetiredWaived = {
      ...AV_UNIT_MISSING,
      wholeStructureUnitWaived: { missingComponents: ['subpremise'], originalStatus: 'ambiguous', service: 'wdo_inspection', v1Retired: true },
    };
    const storedLegacyV1Waived = {
      ...AV_UNIT_MISSING,
      wholeStructureUnitWaived: { missingComponents: ['subpremise'], originalStatus: 'ambiguous', service: 'wdo_inspection' },
    };
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2(), { transcript: 'Duplex WDO inspection.', scalarInputsMatch: true })).toBe(true);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', whole_building_occupancy: false } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', service_address_occupancy: 'commercial' } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', service_address: { street_line_1: '100 Example Loop', street_line_2: 'B' } } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop Lot B Parrish FL 34219', street_line_1: '100 Example Loop' } } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop Space A Parrish FL 34219', street_line_1: '100 Example Loop' } } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'multi_family', service_address: { raw_text: '100 Example Loop Bldg 3 Parrish FL 34219', street_line_1: '100 Example Loop' } } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ property: { property_type: 'mobile_home', service_address: { raw_text: '100 Example Loop, lot twelve', street_line_1: '100 Example Loop' } } }), { transcript: 'Caller: WDO at 100 Example Loop, lot twelve.', scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)', secondary_categories: ['pest_general'] } }), { scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ triage_flags: ['multi_property_call'] }), { scalarInputsMatch: true })).toBe(false);
    // Legacy V1-present waivers match live V1 routing (do not apply V1-retired-only secondary_categories rejection).
    expect(waiverCarriesToCandidate(storedLegacyV1Waived, baseV2({ service_request: { primary_service_category: 'wdo', specific_service_name: 'WDO Inspection (Termite Letter)', secondary_categories: ['pest_general'] } }), { scalarInputsMatch: true })).toBe(true);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2(), { transcript: 'Caller: WDO for the B side of the duplex.', scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2(), { transcript: 'Caller: The unit number is 2B.', scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2(), { transcript: 'Caller: Just one of the two units needs the WDO.', scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(null, baseV2(), { scalarInputsMatch: true })).toBe(true);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2(), { transcript: 'Caller: We do not need a WDO report, just a general check.', scalarInputsMatch: true })).toBe(false);
    expect(waiverCarriesToCandidate(storedRetiredWaived, baseV2({ sentiment_and_lead: { objections_raised: ['Caller explicitly declined a WDO report'] } }), { transcript: 'Caller: Just a quick check.', scalarInputsMatch: true })).toBe(false);
  });
});
