/**
 * Commercial-classification evidence guard.
 *
 * detectCategory used to regex-match rc.propertyType with no provenance
 * check, so an AI-web-search-only record whose type the merge itself flagged
 * for manual verification could flip a profile to commercial pricing on its
 * own. Real miss (2026-07-03): "6314 Gateway Ave, Sarasota" is not on the
 * county roll, the grounded web search landed on a LoopNet listing for a
 * different Gateway Ave parcel, and its "Multifamily" string
 * commercial-classified a residential lead at 0/100 data quality.
 *
 * The guard: record-derived commercial signals (propertyType / zoning /
 * land-use strings, unitCount) only vote when the record is county-backed,
 * carries no evidence metadata (verified overrides, legacy cache rows), or
 * the merged propertyType evidence passed field verification. Structured
 * satellite AI signals are unaffected — vision looked at THIS parcel.
 */

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const { _private: routePrivate, buildEnrichedProfile } = require('../routes/property-lookup-v2');

const {
  recordCommercialSignalTrusted,
  detectCategory,
  resolveCommercialSubtype,
  resolveCommercialDetectionSource,
  isCommercialProfile,
} = routePrivate;

// A hybrid (county + AI) merge whose WINNING propertyType came from the county
// roll — authoritative even though disagreement raised the field-verify flag.
function hybridCountyWonRecord(overrides = {}) {
  return {
    formattedAddress: '77 County Line Rd, Parrish, FL 34219',
    propertyType: 'Commercial',
    unitCount: 1,
    _source: 'hybrid',
    _fieldEvidence: {
      propertyType: {
        value: 'Commercial', confidence: 'high', sourceType: 'county', fieldVerify: true, score: 100,
      },
    },
    ...overrides,
  };
}

beforeEach(() => jest.clearAllMocks());

// The Gateway Ave shape: AI-trio-only merge, propertyType from an unknown
// web source (LoopNet), merge flagged the field for manual verification.
function untrustedAiRecord(overrides = {}) {
  return {
    formattedAddress: '6314 Gateway Ave, Sarasota, FL 34231',
    propertyType: 'Multifamily',
    squareFootage: 8640,
    lotSize: 25265,
    stories: 2,
    yearBuilt: 1964,
    unitCount: 1,
    _source: 'ai',
    _aiProviders: ['gemini'],
    _fieldEvidence: {
      propertyType: {
        value: 'Multifamily',
        confidence: 'low',
        sourceType: 'unknown',
        sourceLabel: 'unknown source',
        winningSource: 'https://www.loopnet.com/Listing/Gateway-Ave-Sarasota-FL/28250396/',
        fieldVerify: true,
        score: 30,
      },
    },
    ...overrides,
  };
}

function countyCommercialRecord(overrides = {}) {
  return {
    formattedAddress: '123 Main St, Bradenton, FL 34205',
    propertyType: 'Commercial',
    unitCount: 1,
    _source: 'county',
    _fieldEvidence: {
      propertyType: {
        value: 'Commercial',
        confidence: 'high',
        sourceType: 'county',
        fieldVerify: false,
        score: 100,
      },
    },
    ...overrides,
  };
}

describe('recordCommercialSignalTrusted', () => {
  test('distrusts an AI-only record whose propertyType is flagged for verification', () => {
    expect(recordCommercialSignalTrusted(untrustedAiRecord())).toBe(false);
  });

  test('trusts pure county / cadastral merges even when the field is flagged', () => {
    for (const source of ['county', 'cadastral']) {
      expect(recordCommercialSignalTrusted(untrustedAiRecord({ _source: source }))).toBe(true);
    }
  });

  test('distrusts a hybrid merge whose propertyType was won by an unverified web source (codex P1)', () => {
    // Sparse county fact merged with an AI "Multifamily" listing: _source is
    // hybrid but the WINNING propertyType is still the unverified web hit.
    expect(recordCommercialSignalTrusted(untrustedAiRecord({ _source: 'hybrid' }))).toBe(false);
  });

  test('trusts a hybrid merge when the county won the propertyType field', () => {
    // Authoritative county-won type on a hybrid record, flagged only because an
    // AI source disagreed — must still classify commercial (no regression).
    expect(recordCommercialSignalTrusted(hybridCountyWonRecord())).toBe(true);
  });

  test('trusts an AI record whose propertyType passed field verification', () => {
    const rc = untrustedAiRecord({
      _fieldEvidence: {
        propertyType: {
          value: 'Commercial', confidence: 'high', sourceType: 'listing', fieldVerify: false, score: 100,
        },
      },
    });
    expect(recordCommercialSignalTrusted(rc)).toBe(true);
  });

  test('trusts records with no evidence metadata (legacy cache rows, verified overrides)', () => {
    expect(recordCommercialSignalTrusted({ propertyType: 'Commercial' })).toBe(true);
    expect(recordCommercialSignalTrusted(null)).toBe(true);
  });
});

describe('detectCategory with the evidence guard', () => {
  test('Gateway Ave regression: unverified LoopNet "Multifamily" no longer flips COMMERCIAL', () => {
    expect(detectCategory(untrustedAiRecord(), {})).toBe('RESIDENTIAL');
  });

  test('county-sourced commercial still classifies COMMERCIAL', () => {
    expect(detectCategory(countyCommercialRecord(), {})).toBe('COMMERCIAL');
  });

  test('verified AI listing-source commercial still classifies COMMERCIAL', () => {
    const rc = untrustedAiRecord({
      propertyType: 'Commercial',
      _fieldEvidence: {
        propertyType: {
          value: 'Commercial', confidence: 'high', sourceType: 'listing', fieldVerify: false, score: 100,
        },
      },
    });
    expect(detectCategory(rc, {})).toBe('COMMERCIAL');
  });

  test('hybrid merge with an AI-won unverified Multifamily classifies RESIDENTIAL (codex P1)', () => {
    expect(detectCategory(untrustedAiRecord({ _source: 'hybrid' }), {})).toBe('RESIDENTIAL');
  });

  test('hybrid merge with a county-won commercial type still classifies COMMERCIAL', () => {
    expect(detectCategory(hybridCountyWonRecord(), {})).toBe('COMMERCIAL');
  });

  test('unitCount from an untrusted record cannot vote COMMERCIAL', () => {
    expect(detectCategory(untrustedAiRecord({ unitCount: 12 }), {})).toBe('RESIDENTIAL');
  });

  test('unitCount on a trusted record still votes COMMERCIAL', () => {
    expect(detectCategory(countyCommercialRecord({ propertyType: 'Single Family', unitCount: 12 }), {})).toBe('COMMERCIAL');
  });

  test('structured satellite AI signal still classifies COMMERCIAL on an untrusted record', () => {
    expect(detectCategory(untrustedAiRecord(), { propertyUse: 'COMMERCIAL' })).toBe('COMMERCIAL');
  });

  test('legacy record without evidence metadata keeps the old behavior', () => {
    expect(detectCategory({ propertyType: 'Commercial' }, {})).toBe('COMMERCIAL');
  });
});

describe('county-attested small parcels stay residential (≥5-unit ruling, 2026-08-11)', () => {
  // Florida PAOs file duplex/guest-house parcels under DOR 08xx and the
  // parcel parsers map every 08xx to the string "Multifamily" — the owner's
  // ruling is that fewer than five units is residential, so the bare
  // multifamily text vote defers to a county-attested count ≤4. The
  // reclassification only runs with the unit-scope guardrails gate ON —
  // estimator drafts depend on that machinery to catch unit-suffixed
  // requests against whole-building measurements.
  beforeEach(() => { process.env.GATE_UNIT_SCOPE_GUARDRAILS = 'true'; });
  afterEach(() => { delete process.env.GATE_UNIT_SCOPE_GUARDRAILS; });
  function countyDuplexParcel(overrides = {}) {
    return {
      formattedAddress: '48 Osprey Bend, Osprey, FL 34229',
      propertyType: 'Multifamily',
      _source: 'county',
      _parcel: {
        county: 'Sarasota',
        dorUseCode: '0810',
        residentialUnits: 2,
      },
      _raw: { landUse: 'Multi-family, fewer than 10 units' },
      ...overrides,
    };
  }

  test('DOR 0810 two-unit county parcel classifies RESIDENTIAL despite the Multifamily string', () => {
    expect(detectCategory(countyDuplexParcel(), {})).toBe('RESIDENTIAL');
  });

  test('the boundary is four: 4 units residential, 5 units commercial', () => {
    expect(detectCategory(countyDuplexParcel({ _parcel: { county: 'Sarasota', dorUseCode: '0830', residentialUnits: 4 } }), {})).toBe('RESIDENTIAL');
    expect(detectCategory(countyDuplexParcel({ _parcel: { county: 'Sarasota', dorUseCode: '0830', residentialUnits: 5 } }), {})).toBe('COMMERCIAL');
  });

  test('the association aggregate shape (unitCount 1 beside parcel units 36) stays COMMERCIAL — the larger count wins', () => {
    expect(detectCategory(countyDuplexParcel({
      unitCount: 1,
      _parcel: { county: 'Manatee', residentialUnits: 36 },
    }), {})).toBe('COMMERCIAL');
  });

  test('a builder/permit-sourced small count cannot suppress the verdict on a hybrid merge (codex P1, unitCount plumbing)', () => {
    // The AI prompt allows unitCount 1 for ONE apartment unit's own record.
    // A builder or permit page is authoritative for TYPE but not
    // parcel-scoped for COUNT — merged with whole-building county
    // dimensions it must not read as a county-attested small parcel.
    for (const sourceType of ['builder', 'permit']) {
      expect(detectCategory(countyDuplexParcel({
        _source: 'hybrid',
        unitCount: 1,
        _parcel: undefined,
        _fieldEvidence: {
          propertyType: { value: 'Multifamily', sourceType: 'county' },
          unitCount: { value: 1, sourceType },
        },
      }), {})).toBe('COMMERCIAL');
    }
  });

  test('a parcel-scoped small count (county / cadastral / verified evidence) still suppresses the verdict', () => {
    for (const sourceType of ['county', 'cadastral', 'verified']) {
      expect(detectCategory(countyDuplexParcel({
        _source: 'hybrid',
        unitCount: 2,
        _parcel: undefined,
        _fieldEvidence: {
          propertyType: { value: 'Multifamily', sourceType: 'county' },
          unitCount: { value: 2, sourceType },
        },
      }), {})).toBe('RESIDENTIAL');
    }
  });

  test('a verify-flagged web count on a TRUSTED-type record cannot reclassify it COMMERCIAL (codex P1 r4)', () => {
    // Type trust is not count trust: an authoritative county 'Single
    // Family' returns the whole record from commercialSignalRecord, but a
    // verify-first web count of 6 must not flip the >4-unit vote.
    const rc = {
      formattedAddress: '9 Example Ln, Testville, FL 00000',
      propertyType: 'Single Family',
      unitCount: 6,
      _source: 'hybrid',
      _fieldEvidence: {
        propertyType: { value: 'Single Family', sourceType: 'county' },
        unitCount: { value: 6, sourceType: 'unknown', fieldVerify: true },
      },
    };
    expect(detectCategory(rc, {})).toBe('RESIDENTIAL');
    // An UNFLAGGED listing count keeps its vote — suppressing those would
    // reopen the Gateway Ave hole in the other direction.
    rc._fieldEvidence.unitCount = { value: 6, sourceType: 'web_listing', fieldVerify: false };
    expect(detectCategory(rc, {})).toBe('COMMERCIAL');
  });

  test('a tech-verified count outranks the stale parcel aggregate in BOTH directions (codex P1 r5)', () => {
    // 48→1 correction: the county aggregate must not keep the property
    // multi-unit/commercial after a person fixed it on site.
    expect(detectCategory(countyDuplexParcel({
      unitCount: 1,
      _parcel: { county: 'Manatee', residentialUnits: 48 },
      _fieldEvidence: { unitCount: { value: 1, sourceType: 'verified', fieldVerify: false } },
    }), {})).toBe('RESIDENTIAL');
    // And symmetrically: a verified 48 is not suppressed by a stale "2".
    expect(detectCategory(countyDuplexParcel({
      unitCount: 48,
      _parcel: { county: 'Manatee', residentialUnits: 2 },
      _fieldEvidence: { unitCount: { value: 48, sourceType: 'verified', fieldVerify: false } },
    }), {})).toBe('COMMERCIAL');
  });

  test('a verified 1 does NOT reclassify an AGGREGATED association parcel (codex P1 r6)', () => {
    // The stacked-association shape is whole-association by construction —
    // its dimensions are the aggregate living area/lot, so a unit-scoped
    // verified "1" must not price one resident against association sqft.
    expect(detectCategory(countyDuplexParcel({
      unitCount: 1,
      _parcel: { county: 'Manatee', residentialUnits: 36, aggregated: true },
      _fieldEvidence: { unitCount: { value: 1, sourceType: 'verified', fieldVerify: false } },
    }), {})).toBe('COMMERCIAL');
  });

  test('a county Multifamily with NO unit data keeps the conservative COMMERCIAL vote', () => {
    expect(detectCategory(countyDuplexParcel({ _parcel: undefined }), {})).toBe('COMMERCIAL');
  });

  test('the shaped unitCount: 1 seed on a county record is NOT attested — GIS omitted unit data (codex P1)', () => {
    // shapeAsPropertyRecord seeds unitCount: 1 on every record, so a county
    // multifamily parcel whose GIS response carried no residentialUnits
    // arrives with a synthetic 1 — _source alone must not turn it into a
    // county-attested small parcel.
    expect(detectCategory(countyDuplexParcel({
      unitCount: 1,
      _parcel: { county: 'Sarasota', dorUseCode: '0810' },
    }), {})).toBe('COMMERCIAL');
  });

  test('authoritative unitCount field evidence on a hybrid also suppresses the vote', () => {
    expect(detectCategory(hybridCountyWonRecord({
      propertyType: 'Multifamily',
      unitCount: 3,
      _fieldEvidence: {
        propertyType: {
          value: 'Multifamily', confidence: 'high', sourceType: 'county', fieldVerify: false, score: 100,
        },
        unitCount: {
          value: 3, confidence: 'high', sourceType: 'county', fieldVerify: false, score: 100,
        },
      },
    }), {})).toBe('RESIDENTIAL');
  });

  test('a web-sourced small unitCount cannot suppress the vote (no county attestation)', () => {
    expect(detectCategory(hybridCountyWonRecord({
      propertyType: 'Multifamily',
      unitCount: 2,
      _fieldEvidence: {
        propertyType: {
          value: 'Multifamily', confidence: 'high', sourceType: 'county', fieldVerify: false, score: 100,
        },
        unitCount: {
          value: 2, confidence: 'low', sourceType: 'web', fieldVerify: false, score: 30,
        },
      },
    }), {})).toBe('COMMERCIAL');
  });

  test('HOA common-area strings stay COMMERCIAL regardless of a small unit count', () => {
    expect(detectCategory(countyDuplexParcel({
      _raw: { landUse: 'HOA common area' },
      propertyType: '',
    }), {})).toBe('COMMERCIAL');
  });

  test('hasCommercialSignalText synthetic defaults keep the multifamily text vote (no provenance)', () => {
    expect(detectCategory({ propertyType: 'Multifamily', unitCount: 1 }, {})).toBe('COMMERCIAL');
  });

  test('gate OFF: even an attested duplex keeps the conservative COMMERCIAL verdict (codex P1)', () => {
    // With GATE_UNIT_SCOPE_GUARDRAILS off, estimator drafts have no
    // unit-scope protection — the reclassification must not outrun it.
    delete process.env.GATE_UNIT_SCOPE_GUARDRAILS;
    expect(detectCategory(countyDuplexParcel(), {})).toBe('COMMERCIAL');
  });
});

describe('hybrid county land-use survives an untrusted type (codex rd2 P1)', () => {
  // A hybrid whose propertyType was won by an unverified web hit, but whose
  // county GIS donated authoritative land-use strings in _raw —
  // buildCadastralRecord deliberately carries these even when they can't be
  // normalized into a propertyType.
  function hybridMunicipalRecord(overrides = {}) {
    return untrustedAiRecord({
      _source: 'hybrid',
      _raw: { landUse: 'MUNICIPAL GOVERNMENT', zoning: '' },
      ...overrides,
    });
  }

  test('county municipal land-use still classifies COMMERCIAL despite the untrusted type', () => {
    expect(detectCategory(hybridMunicipalRecord(), {})).toBe('COMMERCIAL');
  });

  test('county common-area land-use still classifies COMMERCIAL', () => {
    expect(detectCategory(untrustedAiRecord({
      _source: 'hybrid',
      _raw: { landUse: 'HOA COMMON AREA' },
    }), {})).toBe('COMMERCIAL');
  });

  test('the untrusted type string itself is still suppressed on the hybrid', () => {
    // Same record, but land-use carries no commercial signal — the LoopNet
    // "Multifamily" alone must not flip it.
    expect(detectCategory(untrustedAiRecord({
      _source: 'hybrid',
      _raw: { landUse: 'VACANT RESIDENTIAL' },
    }), {})).toBe('RESIDENTIAL');
  });

  test('AI-only merges keep nothing — raw web strings stay suppressed', () => {
    expect(detectCategory(untrustedAiRecord({
      _raw: { landUse: 'MULTIFAMILY 10+ UNITS' },
    }), {})).toBe('RESIDENTIAL');
  });

  test('subtype resolves from the preserved county land-use', () => {
    expect(resolveCommercialSubtype(hybridMunicipalRecord(), {})).toBe('government_municipal');
  });

  test('web-sourced unverified unitCount on a hybrid cannot vote COMMERCIAL', () => {
    expect(detectCategory(untrustedAiRecord({
      _source: 'hybrid',
      unitCount: 12,
      _fieldEvidence: {
        ...untrustedAiRecord()._fieldEvidence,
        unitCount: { value: 12, sourceType: 'unknown', fieldVerify: true, score: 30 },
      },
    }), {})).toBe('RESIDENTIAL');
  });

  test('county-sourced unitCount on a hybrid still votes COMMERCIAL', () => {
    expect(detectCategory(untrustedAiRecord({
      _source: 'hybrid',
      unitCount: 12,
      _fieldEvidence: {
        ...untrustedAiRecord()._fieldEvidence,
        unitCount: { value: 12, sourceType: 'county', fieldVerify: false, score: 100 },
      },
    }), {})).toBe('COMMERCIAL');
  });
});

describe('parcel turf cap ignores untrusted types (codex rd2 P1)', () => {
  const { applyParcelTurfBound } = routePrivate;

  function oversizedTurfAnalysis() {
    return { estimatedTurfSf: 20000, propertyUse: 'RESIDENTIAL', commercialUseType: 'NONE' };
  }

  test('untrusted web-search Multifamily no longer skips the parcel cap', () => {
    const ai = oversizedTurfAnalysis();
    const rc = untrustedAiRecord({ _parcel: { polygonAreaSqft: 8000 } });
    applyParcelTurfBound(ai, rc);
    expect(ai.turfCappedToParcel).toBe(true);
    expect(ai.estimatedTurfSf).toBe(8000);
    expect(ai._turfPreCapSf).toBe(20000);
  });

  test('trusted county Multifamily still skips the cap (shared turf is legitimate)', () => {
    const ai = oversizedTurfAnalysis();
    const rc = countyCommercialRecord({
      propertyType: 'Multifamily',
      _parcel: { polygonAreaSqft: 8000 },
      _fieldEvidence: {
        propertyType: { value: 'Multifamily', sourceType: 'county', fieldVerify: false, score: 100 },
      },
    });
    applyParcelTurfBound(ai, rc);
    expect(ai.turfCappedToParcel).toBeUndefined();
    expect(ai.estimatedTurfSf).toBe(20000);
  });

  test('satellite-applied townhome still skips the cap (vision reclassifies before the cap by design)', () => {
    const ai = oversizedTurfAnalysis();
    const rc = untrustedAiRecord({
      propertyType: 'Interior Townhome',
      _parcel: { polygonAreaSqft: 8000 },
      _fieldEvidence: {
        propertyType: {
          value: 'Interior Townhome', sourceType: 'satellite', sourceLabel: 'satellite imagery', fieldVerify: true, score: 50,
        },
      },
    });
    applyParcelTurfBound(ai, rc);
    expect(ai.turfCappedToParcel).toBeUndefined();
    expect(ai.estimatedTurfSf).toBe(20000);
  });

  test('untrusted single-family shape still gets the ordinary cap (no regression)', () => {
    const ai = oversizedTurfAnalysis();
    const rc = untrustedAiRecord({ propertyType: 'Single Family', _parcel: { polygonAreaSqft: 8000 } });
    applyParcelTurfBound(ai, rc);
    expect(ai.turfCappedToParcel).toBe(true);
    expect(ai.estimatedTurfSf).toBe(8000);
  });
});

describe('subtype / detection-source respect the guard', () => {
  test('untrusted record text cannot pick the commercial subtype', () => {
    // Satellite says commercial; the LoopNet "Multifamily" string must not
    // steer the subtype to multifamily_common_area_residential. The result
    // matches what a record-less satellite signal alone produces.
    const withUntrustedRecord = resolveCommercialSubtype(untrustedAiRecord(), { propertyUse: 'COMMERCIAL' });
    expect(withUntrustedRecord).not.toBe('multifamily_common_area_residential');
    expect(withUntrustedRecord).toBe(resolveCommercialSubtype(null, { propertyUse: 'COMMERCIAL' }));
  });

  test('detection source reports satellite, not the untrusted property record', () => {
    expect(resolveCommercialDetectionSource(untrustedAiRecord(), { propertyUse: 'COMMERCIAL' }))
      .toBe('satellite_ai_property_use');
  });

  test('detection source still credits a trusted property record', () => {
    expect(resolveCommercialDetectionSource(countyCommercialRecord(), {}))
      .toBe('property_record_property_type');
  });
});

describe('buildEnrichedProfile end-to-end', () => {
  test('Gateway Ave profile comes back residential and cannot re-commercialize at pricing (codex P1)', () => {
    const profile = buildEnrichedProfile(untrustedAiRecord(), {}, 27.26, -82.51);
    expect(profile.category).toBe('RESIDENTIAL');
    expect(profile.isCommercial).toBe(false);
    expect(profile.commercialSubtype).toBeNull();
    expect(profile.commercialDetectionSource).toBeNull();
    // The untrusted commercial alias is suppressed from the PRICED field so it
    // can't flip the profile back to commercial via
    // isCommercialProfile → normalizePricingPropertyType. Direct proof:
    expect(profile.propertyType).toBe('Single Family');
    expect(isCommercialProfile(profile)).toBe(false);
    // …but the raw unverified value stays visible for the field-verify UI.
    expect(profile.fieldEvidence.propertyType.value).toBe('Multifamily');
  });

  test('a verified count corrects the parcel signal the public-quote guard reads (codex P1 r7)', () => {
    const base = {
      formattedAddress: '30 Example Duplex Ct, Testville, FL 00000',
      propertyType: 'Single Family',
      squareFootage: 2200,
      lotSize: 9000,
      _source: 'county',
      _parcel: { county: 'Sarasota', parcelId: 'X1', residentialUnits: 48 },
    };
    // Stale county 48, tech verified 1: the emitted parcel signal follows
    // the correction, so a unit-suffixed quote is no longer forced into
    // the site-confirmed path.
    const corrected = buildEnrichedProfile({
      ...base,
      unitCount: 1,
      _fieldEvidence: { unitCount: { value: 1, sourceType: 'verified', fieldVerify: false } },
    }, {}, 27.26, -82.51);
    expect(corrected.parcel.residentialUnits).toBe(1);
    // unitOnMultiUnitParcelForcesSiteQuote (routes/public-quote.js, covered
    // by its own suite) takes max(unitCount, parcel.residentialUnits) —
    // assert the corrected signal keeps that max at 1 so the guard cannot
    // fire, and the stale signal keeps 48 so it still does.
    expect(Math.max(Number(corrected.unitCount) || 0, Number(corrected.parcel.residentialUnits) || 0)).toBe(1);
    const stale = buildEnrichedProfile({ ...base, unitCount: 1 }, {}, 27.26, -82.51);
    expect(stale.parcel.residentialUnits).toBe(48);
  });

  test('county-backed commercial profile is unchanged', () => {
    const profile = buildEnrichedProfile(countyCommercialRecord(), {}, 27.26, -82.51);
    expect(profile.category).toBe('COMMERCIAL');
    expect(profile.isCommercial).toBe(true);
  });
});

// Unit-type property carrying the association's parcel-scale lotSize —
// lot-priced services (mosquito treatable area, rodent scoping) would quote
// the whole development for one door (estimator-engine audit 2026-08-30 #3).
describe('unit-type parcel-scale lot verify flag', () => {
  const { buildFieldVerifyFlags } = routePrivate;

  test('condo record WITH a lotSize → HIGH lotSize verify flag', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '1 Example Condo Way Unit 4, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      _source: 'county',
    }, null, null);
    const flag = flags.find((f) => f.field === 'lotSize');
    expect(flag).toBeDefined();
    expect(flag.priority).toBe('HIGH');
    expect(flag.reason).toMatch(/parcel/i);
    expect(flag.reason).toMatch(/mosquito/i);
  });

  test('untrusted AI web-search "Multifamily" cannot fire the unit-lot flag', () => {
    const flags = buildFieldVerifyFlags(untrustedAiRecord(), null, null);
    const flag = flags.find((f) => f.field === 'lotSize' && /parcel, not one unit/i.test(f.reason || ''));
    expect(flag).toBeUndefined();
  });

  test('technician-verified lot on a condo is the unit’s own area — no flag', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '6 Example Condo Way Unit 2, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 900,
      _source: 'county',
      _fieldEvidence: { lotSize: { value: 900, sourceType: 'verified' } },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('county-attested ≤4-unit condo parcel (duplex ruling) keeps its lot un-flagged', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '7 Example Duplex Ln, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 2400,
      lotSize: 9000,
      unitCount: 2,
      _source: 'county',
      _parcel: { residentialUnits: 2 },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('a condo unit folio attesting residentialUnits 1 STILL flags — that IS the target shape (codex P1 r3)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '10 Example Condo Way Unit 3, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      unitCount: 1,
      _source: 'county',
      _parcel: { residentialUnits: 1 },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
  });

  test('an "Office Condominium" land use behind a normalized Commercial type still flags (codex P1 r4)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '11 Example Office Park Unit B, Testville, FL 00000',
      propertyType: 'Commercial',
      squareFootage: 1800,
      lotSize: 120000,
      _source: 'county',
      _parcel: { landUseDescription: 'Office Condominium' },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
  });

  test('a "Condominium Common Elements" land use is association property — no flag (codex P1 r6)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '13 Example Commons, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 0,
      lotSize: 120000,
      _source: 'county',
      _parcel: { landUseDescription: 'Condominium Common Elements' },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('a "Condominium Common Area" land use behind a normalized type is an association parcel — no flag (codex P1 r5)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '12 Example Commons, Testville, FL 00000',
      propertyType: 'Commercial',
      squareFootage: 0,
      lotSize: 120000,
      _source: 'county',
      _parcel: { landUseDescription: 'Condominium Common Area' },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('an UNFLAGGED web-sourced unit count cannot exempt the flag either (unitCount plumbing follow-up)', () => {
    // trustedUnitCount passes an unflagged non-authoritative count through,
    // so the exemption additionally requires authoritative provenance — a
    // scraped "48 units" on a condo folio must not suppress the wrong-scope
    // flag now that the AI path reports counts.
    const flags = buildFieldVerifyFlags({
      formattedAddress: '16 Example Condo Way Unit 7, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      unitCount: 48,
      _source: 'hybrid',
      _fieldEvidence: {
        propertyType: { value: 'Condominium', sourceType: 'county' },
        unitCount: { value: 48, sourceType: 'web_listing' },
      },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
  });

  test('a builder/permit-sourced development count cannot exempt the flag either (pre-push codex P1 r3)', () => {
    // Builder and permit pages count the development, not this folio —
    // only parcel-scoped provenance (county / cadastral / verified) may
    // suppress the wrong-scope flag.
    const base = {
      formattedAddress: '18 Example Condo Way Unit 2, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      unitCount: 48,
      _source: 'hybrid',
    };
    for (const sourceType of ['builder', 'permit']) {
      const flags = buildFieldVerifyFlags({
        ...base,
        _fieldEvidence: {
          propertyType: { value: 'Condominium', sourceType: 'county' },
          unitCount: { value: 48, sourceType },
        },
      }, null, null);
      expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
    }
    for (const sourceType of ['county', 'cadastral', 'verified']) {
      const flags = buildFieldVerifyFlags({
        ...base,
        _fieldEvidence: {
          propertyType: { value: 'Condominium', sourceType: 'county' },
          unitCount: { value: 48, sourceType },
        },
      }, null, null);
      expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
    }
  });

  test('a verified 1 with a STALE parcel aggregate 48 keeps the wrong-scope warning (pre-push codex P0 r5)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '20 Example Condo Way Unit 3, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      unitCount: 1,
      _source: 'hybrid',
      _parcel: { residentialUnits: 48 },
      _fieldEvidence: {
        propertyType: { value: 'Condominium', sourceType: 'county' },
        unitCount: { value: 1, sourceType: 'verified', fieldVerify: false },
      },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
  });

  test('a web-sourced unit count on an authoritative-type hybrid cannot exempt the flag (codex P1 r8)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '15 Example Condo Way Unit 5, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      unitCount: 48,
      _source: 'hybrid',
      _fieldEvidence: {
        propertyType: { value: 'Condominium', sourceType: 'county' },
        unitCount: { value: 48, sourceType: 'web_listing', fieldVerify: true },
      },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeDefined();
  });

  test('a "Multifamily Condominium" master parcel attesting 8 units is whole-property — no flag (codex P1 r7)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '14 Example Complex Dr, Testville, FL 00000',
      propertyType: 'Multifamily Condominium',
      squareFootage: 63096,
      lotSize: 93940,
      unitCount: 8,
      _source: 'county',
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('apartment/multifamily whole-building records never fire the condo unit-lot flag', () => {
    for (const propertyType of ['Multifamily', 'Apartment Building', 'Condo Association']) {
      const flags = buildFieldVerifyFlags({
        formattedAddress: '9 Example Complex Dr, Testville, FL 00000',
        propertyType,
        squareFootage: 63096,
        lotSize: 93940,
        unitCount: 8,
        _source: 'county',
      }, null, null);
      expect({ propertyType, flagged: !!flags.find((f) => f.field === 'lotSize') })
        .toEqual({ propertyType, flagged: false });
    }
  });

  test('a lot the merge already field-flagged gets ONE flag — the SCOPED condo flag wins (codex P0 r9)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '8 Example Condo Way, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: 93940,
      _source: 'county',
      _fieldEvidence: { lotSize: { value: 93940, sourceType: 'county', fieldVerify: true } },
    }, null, null);
    const lotFlags = flags.filter((f) => f.field === 'lotSize');
    expect(lotFlags).toHaveLength(1);
    // The wrong-scope verdict must survive conflicting lot evidence — a
    // generic flag reads as number-only downstream and keeps forwarding
    // the shared-development turf.
    expect(lotFlags[0].scope).toBe('unit_parcel');
  });

  test('aggregated multifamily association record → no unit-lot flag (whole-property workflow)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '5 Example Complex Dr, Testville, FL 00000',
      propertyType: 'Multifamily',
      squareFootage: 63096,
      lotSize: 93940,
      unitCount: 8,
      _source: 'county',
      _parcel: { aggregated: true },
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('single-family with a lotSize → no lotSize flag', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '2 Example St, Testville, FL 00000',
      propertyType: 'Single Family',
      squareFootage: 1800,
      lotSize: 9000,
      _source: 'county',
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('HOA common-area parcel with a lot keeps its parcel-scale basis (association is the customer)', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '4 Example Commons, Testville, FL 00000',
      propertyType: 'HOA Common Area',
      squareFootage: 0,
      lotSize: 93940,
      _source: 'county',
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });

  test('condo WITHOUT a lotSize keeps the quiet missing-lot behavior', () => {
    const flags = buildFieldVerifyFlags({
      formattedAddress: '3 Example Condo Way, Testville, FL 00000',
      propertyType: 'Condominium',
      squareFootage: 1200,
      lotSize: null,
      _source: 'county',
    }, null, null);
    expect(flags.find((f) => f.field === 'lotSize')).toBeUndefined();
  });
});

// Condo/townhome resident misclassification: county rolls file these
// communities as building-level "Multifamily" master parcels, so a unit-less
// address resolves to the association's whole building and a resident's
// lookup prices commercial. The guidance flag names the fix without touching
// the classification itself. Fixture address is synthetic.
describe('multifamily master-parcel guidance flag', () => {
  const { buildFieldVerifyFlags } = routePrivate;

  function countyMultifamilyBuilding(overrides = {}) {
    return {
      formattedAddress: '1 Example Building Way, Testville, FL 00000',
      propertyType: 'Multifamily',
      unitCount: 8,
      squareFootage: 63096,
      lotSize: 93940,
      stories: 2,
      _source: 'county',
      ...overrides,
    };
  }

  test('county Multifamily building parcel → HIGH guidance naming the unit count and the resident path', () => {
    const flags = buildFieldVerifyFlags(countyMultifamilyBuilding(), null, null);
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.priority).toBe('HIGH');
    expect(flag.reason).toMatch(/8-unit/);
    expect(flag.reason).toMatch(/master parcel/i);
    expect(flag.reason).toMatch(/unit number/i);
    expect(flag.reason).toMatch(/association, complex owner, or property manager/i);
  });

  test('HOA common-area parcel subtype gets the same guidance (no unit-count prefix at 1)', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'HOA Common Area', unitCount: 1 }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).not.toMatch(/\d-unit/);
  });

  test('true commercial (office) → no master-parcel guidance even with unitCount > 4', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'Office Building' }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('residential single-family → no guidance', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'Single Family', unitCount: 1, squareFootage: 1200 }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('untrusted AI-only Multifamily (Gateway Ave shape) classifies residential → no guidance either', () => {
    const flags = buildFieldVerifyFlags(untrustedAiRecord(), null, null);
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('legacy AI record without field evidence classifies commercial but gets no county-master copy (codex P1)', () => {
    // No _fieldEvidence → recordCommercialSignalTrusted trusts it for
    // CLASSIFICATION (legacy-cache compatibility), but the guidance asserts
    // county-roll provenance the record does not have.
    const legacy = { formattedAddress: '2 Example Building Way, Testville, FL 00000', propertyType: 'Multifamily', unitCount: 8, _source: 'ai' };
    expect(detectCategory(legacy, {})).toBe('COMMERCIAL');
    const flags = buildFieldVerifyFlags(legacy, null, null);
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('hybrid whose Multifamily type came from an unverified web hit → no county-master copy (codex P1)', () => {
    // County evidence exists on OTHER fields, but the type field itself is
    // web-sourced (and not fieldVerify-flagged, so classification trusts it).
    const hybrid = countyMultifamilyBuilding({
      _source: 'hybrid',
      _parcel: undefined,
      _fieldEvidence: {
        propertyType: { value: 'Multifamily', sourceType: 'listing', fieldVerify: false, score: 40 },
        lotSize: { value: 93940, sourceType: 'county', fieldVerify: false, score: 100 },
      },
    });
    expect(detectCategory(hybrid, {})).toBe('COMMERCIAL');
    const flags = buildFieldVerifyFlags(hybrid, null, null);
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('verified/permit/builder type sources do not pass the county-roll gate (codex P1)', () => {
    // Authoritative for classification, but not the county roll — the copy
    // claims county provenance, so only county/cadastral evidence earns it.
    for (const sourceType of ['verified', 'permit', 'builder']) {
      const flags = buildFieldVerifyFlags(countyMultifamilyBuilding({
        _source: 'hybrid',
        _fieldEvidence: { propertyType: { value: 'Multifamily', sourceType, fieldVerify: false, score: 90 } },
      }), null, null);
      expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
    }
  });

  test('per-field dimension provenance: verified sqft is excluded from the building-wide claim (codex P1)', () => {
    const flag = buildFieldVerifyFlags(countyMultifamilyBuilding({
      _fieldEvidence: {
        squareFootage: { value: 1200, sourceType: 'verified', fieldVerify: false, score: 100 },
      },
    }), null, null).find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/lot, stories are the WHOLE BUILDING'S/);
    expect(flag.reason).not.toMatch(/sq ft, lot, stories/);
  });

  test('all dimensions tech-verified → no building-wide dimension claim, exit steps remain', () => {
    const verified = (value) => ({ value, sourceType: 'verified', fieldVerify: false, score: 100 });
    const flag = buildFieldVerifyFlags(countyMultifamilyBuilding({
      _fieldEvidence: {
        squareFootage: verified(1200), lotSize: verified(500), stories: verified(2),
      },
    }), null, null).find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).not.toMatch(/WHOLE BUILDING/);
    expect(flag.reason).toMatch(/set Commercial to No/i);
  });

  test('hybrid whose type evidence IS county-sourced → guidance fires', () => {
    const hybrid = countyMultifamilyBuilding({
      _source: 'hybrid',
      _fieldEvidence: {
        propertyType: { value: 'Multifamily', sourceType: 'county', fieldVerify: false, score: 100 },
      },
    });
    expect(buildFieldVerifyFlags(hybrid, null, null).find((f) => f.field === 'commercialSubtype')).toBeDefined();
  });

  test('untrusted web-sourced unit count neither proves a master parcel nor gets echoed (trustedUnitCount)', () => {
    const withUntrustedCount = (overrides = {}) => countyMultifamilyBuilding({
      _source: 'hybrid',
      _fieldEvidence: {
        propertyType: { value: 'Multifamily', sourceType: 'county', fieldVerify: false, score: 100 },
        unitCount: { value: 8, sourceType: 'listing', fieldVerify: true, score: 30 },
      },
      ...overrides,
    });
    // Without other master-parcel evidence the untrusted count proves nothing.
    expect(buildFieldVerifyFlags(withUntrustedCount(), null, null)
      .find((f) => f.field === 'commercialSubtype')).toBeUndefined();
    // With aggregation evidence the flag fires but never echoes the web count.
    const flag = buildFieldVerifyFlags(withUntrustedCount({ _parcel: { aggregated: true } }), null, null)
      .find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).not.toMatch(/8-unit/);
  });

  test('satellite-AI multifamily signal on a county single-family record → no master-parcel guidance (codex P1)', () => {
    // The AI signal may legitimately flip the CATEGORY, but the guidance copy
    // asserts county master-parcel provenance — it must only fire when the
    // trusted RECORD itself carries the multifamily/HOA evidence.
    const ai = { propertyUse: 'COMMERCIAL', commercialUseType: 'MULTIFAMILY_COMMON_AREA' };
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'Single Family', unitCount: 1, squareFootage: 1400 }), ai, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('guidance instructs the full commercial exit, not just a type override (codex P1)', () => {
    const flag = buildFieldVerifyFlags(countyMultifamilyBuilding(), null, null)
      .find((f) => f.field === 'commercialSubtype');
    expect(flag.reason).toMatch(/set Property Type to the actual unit type/i);
    expect(flag.reason).toMatch(/set Commercial to No/i);
    expect(flag.reason).toMatch(/clear the Commercial Subtype/i);
    // The prefilled dimensions are the building's — the copy must demand
    // unit-specific dimensions before the resident path is priced (codex P0).
    expect(flag.reason).toMatch(/WHOLE BUILDING/);
    expect(flag.reason).toMatch(/sq ft and stories from the customer|replace home\/lot/i);
    // The flag renders directly above the "Save … as field-verified" button
    // (EstimateToolViewV2) — the copy must defuse that footgun explicitly
    // (codex P1): saving would pin the building's dimensions to the address.
    expect(flag.reason).toMatch(/Do NOT save these as field-verified/);
  });

  test('generic Multifamily and apartment records → customer-supplied unit dimensions, no re-lookup recommendation (codex P1)', () => {
    // Generic "Multifamily" covers rental buildings whose units have no
    // separate parcels — only positive condo/townhome or aggregation
    // evidence earns the re-lookup recommendation.
    for (const propertyType of ['Multifamily', 'Apartments']) {
      const flags = buildFieldVerifyFlags(
        countyMultifamilyBuilding({ propertyType, unitCount: 24 }), null, null
      );
      const flag = flags.find((f) => f.field === 'commercialSubtype');
      expect(flag).toBeDefined();
      expect(flag.reason).toMatch(/from the customer/i);
      expect(flag.reason).not.toMatch(/re-run the lookup/i);
    }
  });

  test('condo/townhome record text → re-lookup path (unit parcels exist)', () => {
    for (const propertyType of ['Multifamily Condominium', 'Multifamily Townhouse']) {
      const flag = buildFieldVerifyFlags(
        countyMultifamilyBuilding({ propertyType }), null, null
      ).find((f) => f.field === 'commercialSubtype');
      expect(flag).toBeDefined();
      expect(flag.reason).toMatch(/re-run the lookup/i);
    }
  });

  test('county match for ONE condo unit (own parcel, unitCount 1) → no master-parcel copy (codex P1)', () => {
    // A unit-specific lookup that matched the unit's own parcel has CORRECT
    // dimensions — it must not be told they belong to the whole building.
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'Multifamily Condominium', unitCount: 1, squareFootage: 1200 }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('real aggregate shape (unitCount 1, _parcel.residentialUnits 48) → flag fires with the aggregate count', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ unitCount: 1, _parcel: { aggregated: true, residentialUnits: 48 } }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/48-unit/);
  });

  test('a MISSING dimension is not claimed as prefilled — Sarasota null stories (codex P2)', () => {
    // county-parcel-gis's Sarasota parser always sets stories null, so every
    // Sarasota master parcel warned about a story count that was never there.
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ stories: null }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    // Scoped to the DIMENSION-WARNING clause — "stories" still belongs in
    // the exit step ("get the unit's own sq ft and stories from the
    // customer"), which is about what to collect, not what was prefilled.
    expect(flag.reason).toMatch(/the prefilled sq ft, lot are the WHOLE BUILDING'S/);
    expect(flag.reason).not.toMatch(/prefilled[^.]*stories/);
  });

  test('a ZERO dimension counts as absent too', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ lotSize: 0, stories: 0 }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/the prefilled sq ft is the WHOLE BUILDING'S/);
    expect(flag.reason).not.toMatch(/\blot\b/);
  });

  test('no county dimensions present at all → no building-wide claim, exit steps remain', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ squareFootage: 0, lotSize: 0, stories: null }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).not.toMatch(/WHOLE BUILDING/);
    expect(flag.reason).toMatch(/association, complex owner, or property manager/);
  });

  test('NON-STACKED county master polygon (unitCount 1, _parcel.residentialUnits 48, no aggregated) → flag fires (codex P1)', () => {
    // The commonest master shape: county GIS returns ONE multifamily master
    // parcel rather than stacked unit parcels, so attachParcelMeta records the
    // assessed unit total but leaves `aggregated` unset and unitCount at 1.
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ unitCount: 1, _parcel: { residentialUnits: 48 } }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/48-unit/);
  });

  test('a single condo unit parcel (residentialUnits 1) still gets no master-parcel copy', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({
        propertyType: 'Multifamily Condominium', unitCount: 1, squareFootage: 1200,
        _parcel: { residentialUnits: 1 },
      }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('a runaway parcel unit count is bounded, not echoed verbatim', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ unitCount: 1, _parcel: { residentialUnits: 999999 } }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/2000-unit/);
    expect(flag.reason).not.toMatch(/999999/);
  });

  test('a TECH-VERIFIED propertyType override on a county record gets no county-roll copy (codex P2)', () => {
    // applyVerifiedOverrides rewrites the field evidence to 'verified' but
    // leaves _source at 'county' — the copy must not credit the roll.
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({
        _fieldEvidence: { propertyType: { sourceType: 'verified', value: 'Multifamily' } },
      }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('a verified override cannot ride the AGGREGATED arm into county-roll copy either (codex P2)', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({
        propertyType: 'HOA Common Area',
        _parcel: { aggregated: true, residentialUnits: 30 },
        _fieldEvidence: { propertyType: { sourceType: 'verified', value: 'HOA Common Area' } },
      }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();
  });

  test('county field evidence on a NON-county _source record still passes the gate', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({
        _source: 'hybrid',
        _fieldEvidence: { propertyType: { sourceType: 'county', value: 'Multifamily' } },
      }), null, null
    );
    expect(flags.find((f) => f.field === 'commercialSubtype')).toBeDefined();
  });

  test('aggregated parcel labeled Apartment still gets the re-lookup path (aggregation is built from unit parcels)', () => {
    const flags = buildFieldVerifyFlags(
      countyMultifamilyBuilding({ propertyType: 'Apartment', _parcel: { aggregated: true } }), null, null
    );
    const flag = flags.find((f) => f.field === 'commercialSubtype');
    expect(flag).toBeDefined();
    expect(flag.reason).toMatch(/re-run the lookup/i);
  });

  test('the instructed exit actually leaves commercial pricing per the real classifier (codex P1)', () => {
    // Property Type left at Commercial defeats the Commercial=No override —
    // exactly the trap the copy warns about.
    expect(isCommercialProfile({ propertyType: 'Commercial', isCommercial: 'no', commercialSubtype: null })).toBe(true);
    // The instructed exit: concrete residential unit type + Commercial=No.
    // Even a stale category/subtype no longer holds it commercial.
    expect(isCommercialProfile({
      propertyType: 'condo_upper', isCommercial: 'no', commercialSubtype: null, category: 'COMMERCIAL',
    })).toBe(false);
  });

  test('guidance rides the enriched profile without changing the commercial verdict', () => {
    const profile = buildEnrichedProfile(countyMultifamilyBuilding(), {}, 27.5, -82.45);
    expect(profile.category).toBe('COMMERCIAL');
    expect(profile.isCommercial).toBe(true);
    expect(profile.commercialSubtype).toBe('multifamily_common_area_residential');
    expect(profile.fieldVerifyFlags.find((f) => f.field === 'commercialSubtype')).toBeDefined();
  });
});

describe('unit-address lookup on an apartment building (GATE_UNIT_SCOPE_GUARDRAILS)', () => {
  // 2026-09-02: a tenant's roach-treatment lead at a 358-unit rental
  // complex. The AI web search resolved the bare street address to the
  // complex's listing (Multifamily, 358 units) and the estimate tool typed
  // the lead Commercial — manual quote required. A unit designator on the
  // lookup address is the operator saying "one unit": residential.
  beforeEach(() => { process.env.GATE_UNIT_SCOPE_GUARDRAILS = 'true'; });
  afterEach(() => { delete process.env.GATE_UNIT_SCOPE_GUARDRAILS; });

  function rentalComplexRecord(overrides = {}) {
    return {
      formattedAddress: '1048 Example Lakes Cir, Sarasota, FL 34232',
      propertyType: 'Multifamily',
      unitCount: 358,
      squareFootage: 0,
      lotSize: 0,
      stories: 3,
      yearBuilt: 1996,
      _source: 'ai_trio',
      ...overrides,
    };
  }
  const building = '1048 Example Lakes Cir, Sarasota, FL 34232';
  const unit = '1048 Example Lakes Cir Apt 204, Sarasota, FL 34232';

  test('bare building address: whole-property COMMERCIAL verdict stands', () => {
    const profile = buildEnrichedProfile(rentalComplexRecord(), null, null, null, null, null, building);
    expect(profile.isCommercial).toBe(true);
    expect(profile.commercialSubtype).toBe('multifamily_common_area_residential');
    expect(profile.residentialUnitLookup).toBeNull();
  });

  test('unit address: one residential unit, condo pricing, building count kept as context', () => {
    const profile = buildEnrichedProfile(rentalComplexRecord(), null, null, null, null, null, unit);
    expect(profile.category).toBe('RESIDENTIAL');
    expect(profile.isCommercial).toBe(false);
    expect(profile.commercialSubtype).toBeNull();
    expect(profile.commercialDetectionSource).toBeNull();
    expect(profile.propertyType).toBe('Condo');
    expect(profile.unitCount).toBe(358);
    expect(profile.residentialUnitLookup).toEqual({
      wholePropertyCategory: 'COMMERCIAL',
      wholePropertySubtype: 'multifamily_common_area_residential',
    });
    const flag = profile.fieldVerifyFlags.find((f) => f.field === 'propertyType');
    expect(flag).toBeDefined();
    expect(flag.priority).toBe('HIGH');
    expect(flag.reason).toMatch(/358-unit/);
    expect(flag.reason).toMatch(/ONE residential unit/);
    // The pricing-time guard must not re-commercialize the profile.
    expect(isCommercialProfile(profile, {})).toBe(false);
  });

  test('unit address: the building\'s dimensions are not carried into the unit quote; a field-verified save is surfaced, never auto-applied', () => {
    const whole = buildEnrichedProfile(
      rentalComplexRecord({ squareFootage: 63096, lotSize: 93940, stories: 3, hasPool: true, poolCageSqft: 900, _source: 'county' }),
      null, null, null, null, null, unit,
    );
    expect(whole.isCommercial).toBe(false);
    expect(whole.homeSqFt).toBe(0);
    expect(whole.lotSqFt).toBe(0);
    // The building's floor count would derive a fractional footprint from
    // the unit's sqft; the complex pool is not the tenant's.
    expect(whole.stories).toBe(1);
    // …and that 1 is a DEFAULT nobody observed — the client's verified save
    // must skip it.
    expect(whole.storiesSource).toBe('default');
    expect(whole.pool).not.toBe('YES');
    expect(whole.poolCage).not.toBe('YES');
    // The county master-parcel guidance (which asks to collect the unit
    // number) stays quiet — the unit's own flag carries the instruction.
    expect(whole.fieldVerifyFlags.find((f) => f.field === 'commercialSubtype')).toBeUndefined();

    const verified = buildEnrichedProfile(
      rentalComplexRecord({
        squareFootage: 1100, lotSize: 93940, stories: 2, _source: 'county', _storiesSource: 'verified',
        _fieldEvidence: {
          squareFootage: { value: 1100, sourceType: 'verified', fieldVerify: false },
          // A lot verified on this address before the reclassification
          // existed can only be the parcel's — a unit has no lot.
          lotSize: { value: 93940, sourceType: 'verified', fieldVerify: false },
        },
      }),
      null, null, null, null, null, unit,
    );
    // The estimate tool's save persisted whatever the lookup pre-filled, so
    // a "verified" figure under the unit address may be the building's
    // (codex r4 P1): surfaced on the flag, not applied.
    expect(verified.homeSqFt).toBe(0);
    expect(verified.lotSqFt).toBe(0);
    expect(verified.stories).toBe(1);
    expect(verified.storiesSource).toBe('default');
    expect(verified.fieldVerifyFlags.find((f) => f.field === 'propertyType').reason)
      .toMatch(/field-verified 1,100 sq ft and 2 stories is saved on this unit address but was NOT applied/);
  });

  test('unit address on a stacked-association aggregate: one structure for the perimeter estimate', () => {
    const profile = buildEnrichedProfile(
      rentalComplexRecord({
        squareFootage: 1200, _source: 'county',
        _fieldEvidence: { squareFootage: { value: 1200, sourceType: 'verified', fieldVerify: false } },
        _parcel: { aggregated: true, residentialUnits: 48, buildingCount: 6, livingAreaSqft: 57600, lotSqft: 300000 },
      }),
      null, null, null, null, null, unit,
    );
    expect(profile.isCommercial).toBe(false);
    expect(profile.buildingCount).toBe(1);
    // Dims blank (the verified 1,200 is surfaced, not applied), so no
    // perimeter is derived from the aggregate at all.
    expect(profile.homeSqFt).toBe(0);
    expect(profile.estimatedPerimeterLF).toBeNull();
  });

  test('unit address: parcel-scale satellite areas are discarded with the building dims', () => {
    const ai = {
      estimatedTurfSf: 180000, estimatedBedAreaSf: 22000, imperviousSurfacePercent: 55,
      shrubDensity: 'MODERATE', hasPool: 'YES',
    };
    const profile = buildEnrichedProfile(
      rentalComplexRecord({ lotSize: 900000, _source: 'county' }), ai, null, null, null, null, unit,
    );
    expect(profile.isCommercial).toBe(false);
    expect(profile.estimatedTurfSf).toBe(0);
    expect(Number(profile.estimatedBedAreaSf) || 0).toBe(0);
    expect(profile.imperviousSurfacePercent == null || profile.imperviousSurfacePercent === 0).toBe(true);
    // Density / pool reads describe the parcel too (codex r1 P1): the
    // profile falls back to its synthesized defaults, marked unobserved.
    expect(profile.pool).not.toBe('YES');
    expect(profile._observed.shrubDensity).toBe(false);
    expect(profile._observed.pool).toBeFalsy();
    // The bare building keeps the parcel-scale read.
    const whole = buildEnrichedProfile(
      rentalComplexRecord({ lotSize: 900000, _source: 'county' }), ai, null, null, null, null, building,
    );
    expect(whole.estimatedTurfSf).toBe(180000);
  });

  test('unit address on a positive commercial-use record stays commercial ("Suite 200")', () => {
    const profile = buildEnrichedProfile(
      rentalComplexRecord({ propertyType: 'Office Building', unitCount: 1 }),
      null, null, null, null, null, '500 Example Pkwy Suite 200, Sarasota, FL 34232',
    );
    expect(profile.isCommercial).toBe(true);
    expect(profile.commercialSubtype).toBe('office_retail');
    expect(profile.residentialUnitLookup).toBeNull();
  });

  test('unit address on a mixed-use record (multifamily type + a specific commercial use) stays commercial', () => {
    for (const landUse of ['Retail Store', 'Business Park', 'Office Condominium']) {
      const profile = buildEnrichedProfile(
        rentalComplexRecord({ _raw: { landUse }, _source: 'county' }),
        null, null, null, null, null, unit,
      );
      expect({ landUse, isCommercial: profile.isCommercial, audit: profile.residentialUnitLookup })
        .toEqual({ landUse, isCommercial: true, audit: null });
    }
  });

  test('unit address on a record labeled "Commercial Apartments" is still one residential unit (generic token is not a use)', () => {
    const profile = buildEnrichedProfile(
      rentalComplexRecord({ propertyType: 'Commercial Apartments', _raw: { zoning: 'C-2 Commercial' }, _source: 'county' }),
      null, null, null, null, null, unit,
    );
    expect(profile.isCommercial).toBe(false);
    expect(profile.propertyType).toBe('Condo');
  });

  test('unit address with a structured satellite COMMERCIAL read stays commercial', () => {
    const profile = buildEnrichedProfile(
      rentalComplexRecord(), { propertyUse: 'COMMERCIAL' }, null, null, null, null, unit,
    );
    expect(profile.isCommercial).toBe(true);
    const office = buildEnrichedProfile(
      rentalComplexRecord(), { propertyUse: 'COMMERCIAL', commercialUseType: 'OFFICE_RETAIL' }, null, null, null, null, unit,
    );
    expect(office.isCommercial).toBe(true);
  });

  test('vision\'s own MULTIFAMILY_COMMON_AREA read is the same whole-property verdict — the unit override still applies; MIXED use does not', () => {
    const apartments = buildEnrichedProfile(
      rentalComplexRecord(), { propertyUse: 'COMMERCIAL', commercialUseType: 'MULTIFAMILY_COMMON_AREA' },
      null, null, null, null, unit,
    );
    expect(apartments.isCommercial).toBe(false);
    expect(apartments.propertyType).toBe('Condo');
    // A record with NO commercial text of its own, typed by vision alone
    // (detection source satellite_ai_property_use) — still one unit.
    const visionOnly = buildEnrichedProfile(
      rentalComplexRecord({ propertyType: 'Residential', unitCount: 1 }),
      { propertyUse: 'COMMERCIAL', commercialUseType: 'MULTIFAMILY_COMMON_AREA' },
      null, null, null, null, unit,
    );
    expect(visionOnly.isCommercial).toBe(false);
    // No record at all — vision's read is the only source; its parcel-wide
    // areas still go.
    const recordless = buildEnrichedProfile(
      null, { propertyUse: 'COMMERCIAL', commercialUseType: 'MULTIFAMILY_COMMON_AREA', estimatedTurfSf: 180000, hasPool: 'YES' },
      null, null, null, null, unit,
    );
    expect(recordless.isCommercial).toBe(false);
    expect(recordless.estimatedTurfSf).toBe(0);
    expect(recordless.pool).not.toBe('YES');
    const mixed = buildEnrichedProfile(
      rentalComplexRecord(), { propertyUse: 'MIXED', commercialUseType: 'MULTIFAMILY_COMMON_AREA' },
      null, null, null, null, unit,
    );
    expect(mixed.isCommercial).toBe(true);
  });

  test('vision\'s HOA_COMMON_AREA beside propertyUse COMMERCIAL resolves as residential HOA (no cross-field "commercial hoa" fusion) and honors the unit override', () => {
    expect(resolveCommercialSubtype(
      { propertyType: 'Single Family', unitCount: 1, _source: 'county' },
      { propertyUse: 'COMMERCIAL', commercialUseType: 'HOA_COMMON_AREA' },
    )).toBe('hoa_common_area_residential');
    expect(resolveCommercialSubtype(
      { propertyType: 'Commercial HOA', unitCount: 1, _source: 'county' }, {},
    )).toBe('hoa_common_area_commercial');
    expect(resolveCommercialSubtype(
      { _raw: { landUse: 'Business Park' }, unitCount: 1, _source: 'county' }, {},
    )).toBe('hoa_common_area_commercial');

    const unitHoa = buildEnrichedProfile(
      rentalComplexRecord({ propertyType: 'Residential', unitCount: 1 }),
      { propertyUse: 'COMMERCIAL', commercialUseType: 'HOA_COMMON_AREA' },
      null, null, null, null, unit,
    );
    expect(unitHoa.isCommercial).toBe(false);
    expect(unitHoa.propertyType).toBe('Condo');

    const mixedHoa = buildEnrichedProfile(
      rentalComplexRecord({ propertyType: 'Residential', unitCount: 1 }),
      { propertyUse: 'MIXED', commercialUseType: 'HOA_COMMON_AREA' },
      null, null, null, null, unit,
    );
    expect(mixedHoa.isCommercial).toBe(true);
  });

  test('gate OFF: unit address changes nothing', () => {
    delete process.env.GATE_UNIT_SCOPE_GUARDRAILS;
    const profile = buildEnrichedProfile(rentalComplexRecord(), null, null, null, null, null, unit);
    expect(profile.isCommercial).toBe(true);
    expect(profile.residentialUnitLookup).toBeNull();
  });
});

describe('unit-address lookup on a residential condo record (GATE_UNIT_SCOPE_GUARDRAILS)', () => {
  // 2026-09-25: "210 Example Harbor Way, Unit 3C" — the listing typed the
  // record residential Condo, so the commercial unit verdict never ran and
  // the complex's pool, the association's 2,500 sf of turf, and the
  // building's 2 floors all landed in a 725 sf unit's quote.
  beforeEach(() => { process.env.GATE_UNIT_SCOPE_GUARDRAILS = 'true'; });
  afterEach(() => { delete process.env.GATE_UNIT_SCOPE_GUARDRAILS; });

  function condoRecord(overrides = {}) {
    return {
      formattedAddress: '210 Example Harbor Way Apt 3C, Sarasota, FL 34232',
      propertyType: 'Condo',
      unitCount: 1,
      squareFootage: 725,
      lotSize: 8000,
      stories: 2,
      hasPool: true,
      yearBuilt: 1985,
      _source: 'ai_trio',
      ...overrides,
    };
  }
  const parcelWideAi = {
    pool: 'POSSIBLE',
    estimatedTurfSf: 2500,
    shrubDensity: 'HEAVY',
    treeDensity: 'HEAVY',
    waterProximity: 'ADJACENT',
  };
  const unit = '210 Example Harbor Way, Unit 3C, Sarasota, FL 34232';
  const bare = '210 Example Harbor Way, Sarasota, FL 34232';

  test('unit address: parcel-wide reads dropped, the unit\'s own sq ft kept, floor flagged', () => {
    const profile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, unit);
    expect(profile.category).toBe('RESIDENTIAL');
    expect(profile.isCommercial).toBe(false);
    expect(profile.propertyType).toBe('Condo');
    expect(profile.residentialUnitLookup).toEqual({ wholePropertyCategory: 'RESIDENTIAL', wholePropertySubtype: null });
    expect(profile.homeSqFt).toBe(725);
    expect(profile.lotSqFt).toBe(0);
    expect(profile.stories).toBe(1);
    expect(profile.storiesSource).toBe('default');
    expect(profile.pool).not.toBe('YES');
    expect(profile.pool).not.toBe('POSSIBLE');
    expect(profile.estimatedTurfSf || 0).toBe(0);
    expect(profile.shrubDensity).not.toBe('HEAVY');
    const flag = profile.fieldVerifyFlags.find((f) => f.field === 'propertyType');
    expect(flag.priority).toBe('HIGH');
    expect(flag.reason).toMatch(/ONE condo unit/);
    expect(flag.reason).toMatch(/Condo — Upper/);
  });

  test('the kept unit sqft never becomes a slab / attic / perimeter footprint (codex r2 P1)', () => {
    const profile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, unit);
    expect(profile.homeSqFt).toBe(725);
    // Pest still prices the unit's own living area — footprintUnknown
    // would force it to manual review.
    expect(profile.footprint).toBe(725);
    expect(profile.footprintUnknown).toBeUndefined();
    expect(profile.estimatedPerimeterLF).toBeNull();
    expect(profile.estimatedAtticSqFt).toBeNull();
    expect(profile.estimatedSlabSqFt).toBeNull();
  });

  test('termite pricing never derives a slab/perimeter from the unit\'s living area; a typed measurement still prices (codex r3 P1)', () => {
    const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
    const { calculatePropertyProfile } = require('../services/pricing-engine/property-calculator');
    const { priceTermiteBait, priceTrenching } = require('../services/pricing-engine/service-pricing');
    const profile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, unit);
    const v1 = translateV2CallToV1Input(profile, ['TERMITE_BAIT', 'TRENCHING'], {});
    expect(v1.unitScoped).toBe(true);
    const property = calculatePropertyProfile(v1);
    // Recurring pest keeps sizing off the unit's own living area.
    expect(property.footprint).toBe(725);
    expect(property.unitScoped).toBe(true);

    const bait = priceTermiteBait(property, {});
    expect(bait.requiresMeasurement).toBe(true);
    expect(bait.manualReviewReasons).toContain('missing_termite_footprint');
    const measured = priceTermiteBait(property, { measurements: { footprintSqFt: 900 } });
    expect(measured.requiresMeasurement).toBe(false);
    expect(measured.footprintSqFt).toBe(900);
    expect(measured.footprintSource).toBe('manual_override');

    const trench = priceTrenching(property, { allowComputedPerimeterFromFootprint: true });
    expect(trench.requiresMeasurement).toBe(true);
    expect(trench.price).toBeNull();

    // Staff correcting the unit to a whole structure takes it out of unit
    // scope — footprint derivation resumes (codex r5 P2).
    expect(translateV2CallToV1Input({ ...profile, propertyType: 'Townhome' }, ['TERMITE_BAIT'], {}).unitScoped).toBeUndefined();

    // A whole-home lookup keeps deriving both, exactly as before.
    const home = calculatePropertyProfile(translateV2CallToV1Input(
      buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, bare), ['TERMITE_BAIT'], {},
    ));
    expect(home.unitScoped).toBe(false);
    expect(priceTermiteBait(home, {}).requiresMeasurement).toBe(false);
  });

  test('"Apt. 3C" and "#3C" read the same as "Unit 3C"', () => {
    for (const address of [
      '210 Example Harbor Way Apt. 3C, Sarasota, FL 34232',
      '210 Example Harbor Way #3C, Sarasota, FL 34232',
    ]) {
      const profile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, address);
      expect({ address, unit: !!profile.residentialUnitLookup, stories: profile.stories })
        .toEqual({ address, unit: true, stories: 1 });
    }
  });

  test('stacked-association aggregate: its sq ft is the building\'s, so it is dropped too', () => {
    const profile = buildEnrichedProfile(
      condoRecord({ squareFootage: 57600, _parcel: { aggregated: true, residentialUnits: 48, buildingCount: 6 } }),
      parcelWideAi, null, null, null, null, unit,
    );
    expect(profile.homeSqFt).toBe(0);
    expect(profile.fieldVerifyFlags.find((f) => f.field === 'propertyType').reason)
      .toMatch(/get the unit's own sq ft/);
  });

  test('no unit designator, a Suite, or a townhome record: unchanged', () => {
    const bareProfile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, bare);
    expect(bareProfile.residentialUnitLookup).toBeNull();
    expect(bareProfile.stories).toBe(2);

    const suite = buildEnrichedProfile(
      condoRecord(), parcelWideAi, null, null, null, null, '210 Example Harbor Way Suite 3C, Sarasota, FL 34232',
    );
    expect(suite.residentialUnitLookup).toBeNull();

    const townhome = buildEnrichedProfile(
      condoRecord({ propertyType: 'Townhouse' }), parcelWideAi, null, null, null, null, unit,
    );
    expect(townhome.residentialUnitLookup).toBeNull();
    expect(townhome.stories).toBe(2);
  });

  test('a cached weak-typed row whose satellite read is STACKED gets the unit reset too (codex r1 P1)', () => {
    const profile = buildEnrichedProfile(
      condoRecord({ propertyType: null }),
      { ...parcelWideAi, structureAttachment: 'STACKED', _structureAttachmentConfidence: 90 },
      null, null, null, null, unit,
    );
    expect(profile.propertyType).toBe('Condo');
    expect(profile.residentialUnitLookup).not.toBeNull();
    expect(profile.stories).toBe(1);
    expect(profile.pool).not.toBe('POSSIBLE');
    // Satellite proved the building is stacked, not that the record's area
    // is one unit's — the sqft is dropped and asked for (codex r5 P1).
    expect(profile.homeSqFt).toBe(0);
    // The satellite type's "is this really a condo?" ask survives the
    // one-flag dedupe, merged into the unit flag (codex r3 P2).
    const typeFlags = profile.fieldVerifyFlags.filter((f) => f.field === 'propertyType');
    expect(typeFlags).toHaveLength(1);
    expect(typeFlags[0].reason).toMatch(/ONE condo unit/);
    expect(typeFlags[0].reason).toMatch(/Also confirm the type itself:/);
    expect(profile.estimatedTurfSf || 0).toBe(0);
  });

  test('a confident DETACHED or townhome-row read vetoes the reset — a site condo is its own building (codex r4 P1)', () => {
    for (const structureAttachment of ['DETACHED', 'ATTACHED_END', 'ATTACHED_INTERIOR']) {
      const profile = buildEnrichedProfile(
        condoRecord(),
        { ...parcelWideAi, structureAttachment, _structureAttachmentConfidence: 90 },
        null, null, null, null, unit,
      );
      expect({ structureAttachment, unit: profile.residentialUnitLookup, stories: profile.stories, lot: profile.lotSqFt })
        .toEqual({ structureAttachment, unit: null, stories: 2, lot: 8000 });
    }
    // A shaky read is no evidence either way — the stacked reset stands.
    const shaky = buildEnrichedProfile(
      condoRecord(),
      { ...parcelWideAi, structureAttachment: 'DETACHED', _structureAttachmentConfidence: 40 },
      null, null, null, null, unit,
    );
    expect(shaky.residentialUnitLookup).not.toBeNull();
  });

  test('a RECORDLESS lookup whose satellite read is confidently STACKED gets the unit reset (codex r4 P1)', () => {
    const profile = buildEnrichedProfile(
      null,
      { ...parcelWideAi, propertyUse: 'RESIDENTIAL', structureAttachment: 'STACKED', _structureAttachmentConfidence: 90 },
      null, null, null, null, unit,
    );
    expect(profile.propertyType).toBe('Condo');
    expect(profile.residentialUnitLookup).not.toBeNull();
    expect(profile.pool).not.toBe('POSSIBLE');
    expect(profile.estimatedTurfSf || 0).toBe(0);
    expect(profile.shrubDensity).not.toBe('HEAVY');
    // …and the same read on a bare address is untouched.
    const bareProfile = buildEnrichedProfile(
      null,
      { ...parcelWideAi, propertyUse: 'RESIDENTIAL', structureAttachment: 'STACKED', _structureAttachmentConfidence: 90 },
      null, null, null, null, bare,
    );
    expect(bareProfile.residentialUnitLookup).toBeNull();
    expect(bareProfile.propertyType).toBe('Condo');
  });

  test('an untrusted web-listing "Condo" never clears parcel facts (codex r1 P1)', () => {
    const profile = buildEnrichedProfile(
      condoRecord({ _fieldEvidence: { propertyType: { value: 'Condo', sourceType: 'web', fieldVerify: true } } }),
      parcelWideAi, null, null, null, null, unit,
    );
    expect(profile.residentialUnitLookup).toBeNull();
    expect(profile.stories).toBe(2);
    expect(profile.lotSqFt).toBe(8000);
  });

  test('a trusted 2–4-unit condo parcel: its sqft is the small building\'s, so it is dropped (codex r1 P1)', () => {
    for (const overrides of [
      { unitCount: 3, _source: 'county' },
      { unitCount: 1, _parcel: { residentialUnits: 2 } },
    ]) {
      const profile = buildEnrichedProfile(condoRecord(overrides), parcelWideAi, null, null, null, null, unit);
      expect({ overrides, unit: !!profile.residentialUnitLookup, homeSqFt: profile.homeSqFt })
        .toEqual({ overrides, unit: true, homeSqFt: 0 });
    }
  });

  test('exactly one propertyType flag — a source-conflict warning is replaced, not duplicated (codex r1 P2)', () => {
    const profile = buildEnrichedProfile(
      condoRecord({ _source: 'county', _fieldEvidence: { propertyType: { value: 'Condo', sourceType: 'county', fieldVerify: true } } }),
      parcelWideAi, null, null, null, null, unit,
    );
    const typeFlags = profile.fieldVerifyFlags.filter((f) => f.field === 'propertyType');
    expect(typeFlags).toHaveLength(1);
    expect(typeFlags[0].reason).toMatch(/ONE condo unit/);
  });

  test('gate OFF: unit address changes nothing', () => {
    delete process.env.GATE_UNIT_SCOPE_GUARDRAILS;
    const profile = buildEnrichedProfile(condoRecord(), parcelWideAi, null, null, null, null, unit);
    expect(profile.residentialUnitLookup).toBeNull();
    expect(profile.stories).toBe(2);
  });
});
