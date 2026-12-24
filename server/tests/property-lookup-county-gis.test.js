/**
 * County parcel GIS lookup (Manatee / Sarasota / Charlotte).
 *
 * Each county's own continuously-maintained parcel polygon layer carries new
 * plats sooner than the annual FDOR statewide roll and exposes the land-use
 * DESCRIPTION ("Half Duplex/Paired Villa", "Condominia") that the numeric
 * DOR-code map can't split from a detached home. Resolved by geocoded point
 * (point-in-polygon), which sidesteps the address-string PAO miss.
 */

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const countyGis = require('../services/property-lookup/county-parcel-gis');
const { _private: aiPrivate } = require('../services/property-lookup/ai-property-lookup');
const { buildEnrichedProfile } = require('../routes/property-lookup-v2');

const {
  lookupCountyParcelByPoint,
  lookupCountyParcelsByAddress,
  countyUseDescToPropertyType,
  dorMajorCategory,
  normalizeCountyName,
  _private: { paoParcelIdFrom },
} = countyGis;

const {
  buildCadastralRecord, applyCountyGisTypeOverride, mergePropertyRecords, preserveCountyGisLandUse,
} = aiPrivate;

// A square ring (WGS84 lng/lat) around the test point, so pickParcelFeature's
// point-in-polygon test matches and polygonAreaSqft is > 0.
const PT = { lat: 27.4, lng: -82.4 };
const RING = [[
  [-82.401, 27.399], [-82.399, 27.399], [-82.399, 27.401], [-82.401, 27.401], [-82.401, 27.399],
]];

function mockArcgis(attributes) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ features: [{ attributes, geometry: { rings: RING } }] }),
  });
}

const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; jest.clearAllMocks(); delete process.env.COUNTY_PARCEL_GIS_DISABLED; });

describe('countyUseDescToPropertyType', () => {
  test('maps SWFL county land-use descriptions (Manatee never says "townhouse")', () => {
    expect(countyUseDescToPropertyType('Half Duplex/Paired Villa (1554)')).toBe('Townhome');
    expect(countyUseDescToPropertyType('Condominia Improved (1554)')).toBe('Condo');
    expect(countyUseDescToPropertyType('Single Family Residential (1554)')).toBe('Single Family');
    expect(countyUseDescToPropertyType('TOWNHOUSE')).toBe('Townhome');
    expect(countyUseDescToPropertyType('Interior Townhome')).toBe('Interior Townhome');
    expect(countyUseDescToPropertyType('Duplex')).toBe('Duplex');
    expect(countyUseDescToPropertyType('Apartment 10+ units')).toBe('Multifamily');
  });

  test('returns null for non-residential / vacant / numeric-only / empty', () => {
    expect(countyUseDescToPropertyType('Municipal (1555)')).toBeNull();
    expect(countyUseDescToPropertyType('Vacant Residential Platted (1554)')).toBeNull();
    expect(countyUseDescToPropertyType('Improved Residential Common Area')).toBeNull();
    expect(countyUseDescToPropertyType('0100')).toBeNull();
    expect(countyUseDescToPropertyType('')).toBeNull();
    expect(countyUseDescToPropertyType(null)).toBeNull();
  });
});

describe('dorMajorCategory (codex P2 — 4-digit county DOR codes)', () => {
  test('collapses ONLY 4-digit county codes to their 2-digit category', () => {
    expect(dorMajorCategory('0100')).toBe('01'); // Sarasota SFR
    expect(dorMajorCategory('0405')).toBe('04'); // Sarasota condo (sub-class 05)
    expect(dorMajorCategory('0800')).toBe('08'); // multifamily
    expect(dorMajorCategory('6307')).toBe('63'); // ag/other
  });

  test('passes shorter codes through unchanged (FDOR 3-digit / Manatee 2-digit)', () => {
    expect(dorMajorCategory('001')).toBe('001'); // FDOR
    expect(dorMajorCategory('011')).toBe('011'); // FDOR — must stay null downstream
    expect(dorMajorCategory('01')).toBe('01'); // Manatee
    expect(dorMajorCategory('89')).toBe('89');
    expect(dorMajorCategory('')).toBe('');
    expect(dorMajorCategory(null)).toBe('');
  });
});

describe('normalizeCountyName / paoParcelIdFrom', () => {
  test('normalizes geocoder county strings', () => {
    expect(normalizeCountyName('Manatee County')).toBe('Manatee');
    expect(normalizeCountyName('sarasota')).toBe('Sarasota');
    expect(normalizeCountyName('Charlotte County')).toBe('Charlotte');
    // Hillsborough joined for street-situs audits (PR #3220); no
    // COUNTY_LAYERS entry, so point-in-polygon still degrades to FDOR.
    expect(normalizeCountyName('Hillsborough County')).toBe('Hillsborough');
    expect(normalizeCountyName('Lee County')).toBeNull();
  });

  test('PAO parcel id must be digit-only (else fail closed to address search)', () => {
    expect(paoParcelIdFrom('3331410104')).toBe('3331410104');
    expect(paoParcelIdFrom('0123-45-678X')).toBeNull();
    expect(paoParcelIdFrom('')).toBeNull();
  });
});

describe('lookupCountyParcelByPoint', () => {
  test('Manatee: normalizes the rich roll record (type from description, stories, pool)', async () => {
    mockArcgis({
      PARID: '3331410104',
      SITUS_ADDRESS: '17742 LUCAYA DR',
      SITUS_POSTAL_CITY: 'BRADENTON',
      SITUS_POSTAL_ZIP: '34202',
      LAND_SQFT_CAMA: 7200,
      BLDGS_SQFT_LIVING: 2450,
      BLDG_R1_STORIES: 2,
      BLDG_R1_YRBUILT: 2020,
      BLDGS_LIVINGUNITS: 1,
      CUR_DOR_LUC_CODE: '01',
      CUR_MAN_LUC_DESC: 'Half Duplex/Paired Villa (1554)',
      PAR_SUBDIV_NAME: 'ISLES AT LAKEWOOD RANCH PHASE I-A',
      PAR_SWIMPOOL_FLAG: 'N',
      CUR_ROLL_YEAR: 2026,
      FEATS_SQFT_IMPERV: 1394,
    });

    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Manatee County' });
    expect(global.fetch).toHaveBeenCalledTimes(1); // hinted: only Manatee queried
    expect(global.fetch.mock.calls[0][0]).toContain('gis.manateepao.gov');
    expect(parcel).toMatchObject({
      county: 'Manatee',
      parcelId: '3331410104',
      paoParcelId: '3331410104',
      situsAddress: '17742 LUCAYA DR',
      situsCity: 'BRADENTON',
      situsZip: '34202',
      lotSqft: 7200,
      livingAreaSqft: 2450,
      stories: 2,
      yearBuilt: 2020,
      dorUseCode: '01',
      landUseDescription: 'Half Duplex/Paired Villa (1554)',
      subdivision: 'ISLES AT LAKEWOOD RANCH PHASE I-A',
      poolFlag: false,
      imperviousAreaSf: 1394,
      gisProvider: 'manatee_gis',
    });
    expect(parcel.polygonAreaSqft).toBeGreaterThan(0);
  });

  test.each([
    ['an open pool permit', { PERMIT1_TYPE_DESC: 'SWIMMING POOL', PERMIT1_PAOSTATUS: 'O' }, true],
    ['an open screen permit in the third slot', { PERMIT1_TYPE_DESC: 'DOCK', PERMIT1_PAOSTATUS: 'O', PERMIT3_TYPE_DESC: 'ALUMINUM SCREEN ROOM', PERMIT3_PAOSTATUS: 'O' }, true],
    ['a pool permit the appraiser closed', { PERMIT1_TYPE_DESC: 'SWIMMING POOL', PERMIT1_PAOSTATUS: 'C' }, false],
    ['an open permit for a new roof beside a closed pool one', { PERMIT1_TYPE_DESC: 'REROOF/ROOFING MEMBRANE', PERMIT1_PAOSTATUS: 'O', PERMIT2_TYPE_DESC: 'ALUMINUM POOL CAGE', PERMIT2_PAOSTATUS: 'C' }, false],
    ['no permit', {}, false],
  ])('Manatee: %s, on the parcel and on the saved record', async (_name, permits, open) => {
    mockArcgis({ PARID: '3331410104', SITUS_ADDRESS: '1 TEST ST', SITUS_POSTAL_ZIP: '34202', ...permits });
    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Manatee' });
    expect(decodeURIComponent(global.fetch.mock.calls[0][0])).toContain('PERMIT1_TYPE_DESC,PERMIT1_PAOSTATUS,PERMIT2_TYPE_DESC');
    const { attachParcelMeta } = require('../services/property-lookup/ai-property-lookup')._private;
    expect(attachParcelMeta({}, parcel)._parcel.openPoolPermit).toBe(open);
  });

  test('Manatee: an unassessed impervious figure (0 on a new build) reads as null, not 0', async () => {
    mockArcgis({
      PARID: '497325009',
      SITUS_ADDRESS: '14388 SKIPPING STONE LOOP',
      SITUS_POSTAL_CITY: 'PARRISH',
      SITUS_POSTAL_ZIP: '34219',
      LAND_SQFT_CAMA: 10338,
      BLDGS_SQFT_LIVING: 3477,
      FEATS_SQFT_IMPERV: 0, // live probe: just-sold 2024 build carries 0 = not yet assessed
    });
    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Manatee' });
    expect(parcel.imperviousAreaSf).toBeNull();
  });

  test('Charlotte: no land figure → lot size derived from the polygon geometry', async () => {
    mockArcgis({
      ACCOUNT: '402217351013',
      FullPropertyAddress: '123 MAIN ST',
      city: 'PUNTA GORDA',
      zipcode: '33950',
      usecode: '0100',
      description: 'SINGLE FAMILY',
      subneighborhood: 'BURNT STORE',
    });
    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Charlotte' });
    expect(global.fetch.mock.calls[0][0]).toContain('agis.charlottecountyfl.gov/arcgis/rest/services/Essentials/CCGIS_Web_Layers2022/MapServer/17');
    expect(parcel.county).toBe('Charlotte');
    expect(parcel.lotSqft).toBeGreaterThan(0); // from polygon, not a roll field
    expect(parcel.lotSqft).toBe(parcel.polygonAreaSqft);
    expect(parcel.landUseDescription).toBe('SINGLE FAMILY');
  });

  test('parses regardless of ArcGIS attribute key case (codex P2 hardening)', async () => {
    // Same Sarasota fields but UPPERCASE keys — the case-insensitive getter must
    // still resolve them so a server casing quirk never silently disables a county.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ features: [{
        attributes: { ID: '0009112081', ACCOUNT: '0000008112', FULLADDRESS: '1 BAY ST', LOCCITY: 'VENICE', LSQFT: 6000, STCD: '0100', YRBL: 2018 },
        geometry: { rings: RING },
      }] }),
    });
    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Sarasota' });
    expect(parcel).toMatchObject({
      county: 'Sarasota', parcelId: '0009112081', paoParcelId: '0009112081',
      situsAddress: '1 BAY ST', situsCity: 'VENICE', lotSqft: 6000, yearBuilt: 2018, dorUseCode: '0100',
    });
  });

  test('no features at the point → null', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ features: [] }) });
    expect(await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Manatee' })).toBeNull();
  });

  test('kill switch returns null without any network call', async () => {
    process.env.COUNTY_PARCEL_GIS_DISABLED = '1';
    global.fetch = jest.fn();
    expect(await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Manatee' })).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('fails open to null on a network error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('boom'));
    expect(await lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Sarasota' })).toBeNull();
  });

  test('treats ArcGIS Web Adaptor HTTP-200 status=error JSON as an error', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'error', messages: ['Could not access any server machines.'] }),
    });
    const diag = {};
    await expect(lookupCountyParcelByPoint(PT.lat, PT.lng, { county: 'Charlotte', diag })).resolves.toBeNull();
    expect(diag.errors).toEqual([{ county: 'Charlotte', error: 'Charlotte parcel GIS error: Could not access any server machines.', aborted: false }]);

    await expect(lookupCountyParcelsByAddress('Charlotte', { houseNumber: '100', streetWord: 'EXAMPLE' }))
      .rejects.toThrow('Charlotte address GIS error: Could not access any server machines.');
  });

  test('shared deadline: a budget too small to query returns null without a fetch (codex P1)', async () => {
    global.fetch = jest.fn();
    // No hint → would fan out to 3 counties; a sub-threshold budget must not
    // start any query (preserve the FDOR/PAO fallback budget).
    expect(await lookupCountyParcelByPoint(PT.lat, PT.lng, { timeoutMs: 100 })).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('without a county hint, tries the serviced counties until one matches', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ features: [] }) }) // Manatee miss
      .mockResolvedValueOnce({ ok: true, json: async () => ({ features: [{ attributes: { account: '999', id: '888', lsqft: 5000, stcd: '01' }, geometry: { rings: RING } }] }) }); // Sarasota hit
    const parcel = await lookupCountyParcelByPoint(PT.lat, PT.lng);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(parcel.county).toBe('Sarasota');
    expect(parcel.paoParcelId).toBe('888'); // digit id, not account
  });
});

describe('buildCadastralRecord with a county GIS parcel', () => {
  test('county GIS parcel → propertyType from description, _source county, stories carried', () => {
    const parcel = {
      county: 'Manatee',
      parcelId: '3331410104',
      paoParcelId: '3331410104',
      situsAddress: '17742 LUCAYA DR',
      situsCity: 'BRADENTON',
      situsZip: '34202',
      lotSqft: 7200,
      livingAreaSqft: 2450,
      stories: 2,
      yearBuilt: 2020,
      dorUseCode: '01', // DOR can't tell villa from SFR...
      landUseDescription: 'Half Duplex/Paired Villa (1554)', // ...but the description can
      subdivision: 'ISLES AT LAKEWOOD RANCH PHASE I-A',
      polygonAreaSqft: 7100,
      sourceUrl: 'https://gis.manateepao.gov/arcgis/rest/services/Website/WebLayers/MapServer/0',
      gisProvider: 'manatee_gis',
    };
    const record = buildCadastralRecord(parcel, '17742 Lucaya Dr, Bradenton, FL 34202');
    expect(record.propertyType).toBe('Townhome'); // description beat the ambiguous DOR code
    expect(record.stories).toBe(2);
    expect(record.squareFootage).toBe(2450);
    expect(record.lotSize).toBe(7200);
    expect(record._source).toBe('county');
    // GIS-only records feed the footprint-turf shadow: impervious rides along.
    expect(buildCadastralRecord({ ...parcel, imperviousAreaSf: 1394 }, 'addr').imperviousAreaSf).toBe(1394);
    expect(record.imperviousAreaSf).toBeNull();
    // county GIS host classifies as county (100) for per-field evidence weight
    expect(record._fieldEvidence.propertyType[0].sourceType).toBe('county');
    expect(record._fieldEvidence.propertyType[0].sourceQuality).toBe(100);
    expect(record._aiProviders).toEqual(['manatee_gis']);
  });

  test('the use-description type wins a same-weight PAO merge tie (codex P1)', () => {
    // PAO address search reports generic "Single Family"; county GIS reports a
    // paired villa. Both are county/100, so the merge ties to PAO by order —
    // the override lets the authoritative land-use description win the type.
    const gisParcel = {
      county: 'Manatee', parcelId: '1', situsAddress: '17742 LUCAYA DR', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, livingAreaSqft: 2450, stories: 2, yearBuilt: 2020, dorUseCode: '01',
      landUseDescription: 'Half Duplex/Paired Villa (1554)',
      sourceUrl: 'https://gis.manateepao.gov/arcgis/rest/services/Website/WebLayers/MapServer/0',
      gisProvider: 'manatee_gis',
    };
    const cadastralRecord = buildCadastralRecord(gisParcel, 'addr');
    const fdorParcel = {
      county: 'Manatee', parcelId: '1', situsAddress: '17742 LUCAYA DR', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, livingAreaSqft: 2500, yearBuilt: 2020, dorUseCode: '01',
      sourceUrl: 'https://www.manateepao.gov/x', // classifies as county (PAO)
    };
    // Stand in for the PAO record: a county-weighted record reporting SFR.
    const paoRecord = buildCadastralRecord(fdorParcel, 'addr');
    paoRecord.propertyType = 'Single Family';
    paoRecord._fieldEvidence.propertyType = [{ field: 'propertyType', value: 'Single Family', provider: 'manatee_pao', url: 'https://www.manateepao.gov/x', sourceType: 'county', sourceQuality: 100, providerConfidence: 'high' }];

    const merged = mergePropertyRecords([paoRecord, cadastralRecord], 'addr');
    expect(merged.propertyType).toBe('Single Family'); // tie went to PAO order...
    applyCountyGisTypeOverride(merged, cadastralRecord);
    expect(merged.propertyType).toBe('Townhome'); // ...override lets the description win
    expect(merged._fieldEvidence.propertyType.fieldVerify).toBe(false);
  });

  test('override does NOT overwrite an already-specific conflicting type, but flags it (codex P1)', () => {
    const gisParcel = {
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, dorUseCode: '01', landUseDescription: 'Half Duplex/Paired Villa (1554)',
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    };
    const cadastralRecord = buildCadastralRecord(gisParcel, 'addr'); // -> Townhome, _typeFromUseDesc
    // A specific, conflicting live result (e.g. PAO/AI) already won the merge.
    const merged = {
      propertyType: 'Condo',
      _aiProviders: ['manatee_pao'],
      _fieldEvidence: { propertyType: { value: 'Condo', sourceType: 'county', fieldVerify: false, disagreement: false, evidence: [] } },
    };
    applyCountyGisTypeOverride(merged, cadastralRecord);
    expect(merged.propertyType).toBe('Condo'); // NOT overwritten with Townhome
    expect(merged._fieldEvidence.propertyType.fieldVerify).toBe(true); // conflict surfaced
    expect(merged._fieldEvidence.propertyType.disagreement).toBe(true);
  });

  test('override does not touch a "Commercial" merged type', () => {
    const cadastralRecord = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, dorUseCode: '01', landUseDescription: 'Half Duplex/Paired Villa (1554)',
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');
    const merged = { propertyType: 'Commercial', _aiProviders: [], _fieldEvidence: { propertyType: { value: 'Commercial', sourceType: 'county', fieldVerify: false, evidence: [] } } };
    applyCountyGisTypeOverride(merged, cadastralRecord);
    expect(merged.propertyType).toBe('Commercial');
  });

  test('a generic DOR-derived type (Single Family) does not override a specific merged type', () => {
    const dorSfr = buildCadastralRecord({
      county: 'Sarasota', parcelId: '9', situsAddress: '1 A ST', situsCity: 'VENICE', situsZip: '34285',
      lotSqft: 8000, livingAreaSqft: 1800, yearBuilt: 2001, dorUseCode: '01',
      sourceUrl: 'https://ags3.scgov.net/x', gisProvider: 'sarasota_gis',
    }, 'addr');
    expect(dorSfr.propertyType).toBe('Single Family'); // generic, not promotable
    const merged = { propertyType: 'Condo', _fieldEvidence: { propertyType: { value: 'Condo' } } };
    applyCountyGisTypeOverride(merged, dorSfr);
    expect(merged.propertyType).toBe('Condo'); // untouched
  });

  test('a DOR-derived condo/multifamily promotes over a generic PAO tie (codex P2)', () => {
    // Sarasota has no land-use description, so the type comes from the 4-digit
    // DOR code — it must still win the same-weight PAO tie like a description.
    const sarasotaCondo = buildCadastralRecord({
      county: 'Sarasota', parcelId: '0009112081', situsAddress: '1 BAY ST', situsCity: 'VENICE', situsZip: '34285',
      lotSqft: 0, livingAreaSqft: 1200, yearBuilt: 2019, dorUseCode: '0405', landUseDescription: null,
      sourceUrl: 'https://ags3.scgov.net/x', gisProvider: 'sarasota_gis',
    }, 'addr');
    expect(sarasotaCondo.propertyType).toBe('Condo');
    expect(sarasotaCondo._typeFromUseDesc).toBe(false); // from the DOR code, not a description
    const merged = {
      propertyType: 'Single Family', _aiProviders: ['sarasota_pao'],
      _fieldEvidence: { propertyType: { value: 'Single Family', sourceType: 'county', fieldVerify: false, evidence: [] } },
    };
    applyCountyGisTypeOverride(merged, sarasotaCondo);
    expect(merged.propertyType).toBe('Condo'); // DOR-derived specific type wins the generic tie
    expect(merged._fieldEvidence.propertyType.fieldVerify).toBe(false);
  });

  test('FDOR cadastral (weight 97) never triggers the override — it loses the merge on score', () => {
    const fdorCondo = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34205',
      lotSqft: 8000, livingAreaSqft: 1200, yearBuilt: 2008, dorUseCode: '004', // FDOR 3-digit → Condo
      sourceUrl: 'https://services9.arcgis.com/x/Florida_Statewide_Cadastral/FeatureServer/0',
    }, 'addr');
    expect(fdorCondo.propertyType).toBe('Condo');
    expect(fdorCondo._source).toBe('cadastral');
    const merged = { propertyType: 'Single Family', _fieldEvidence: { propertyType: { value: 'Single Family' } } };
    applyCountyGisTypeOverride(merged, fdorCondo);
    expect(merged.propertyType).toBe('Single Family'); // cadastral excluded from override
  });

  test('commercial/municipal land-use routes to the commercial path, not Single Family (codex P1)', () => {
    const mk = (desc) => buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '500 MAIN ST', situsCity: 'BRADENTON', situsZip: '34205',
      lotSqft: 20000, dorUseCode: '11', landUseDescription: desc,
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');

    for (const desc of ['Commercial Retail (1100)', 'Municipal (1555)', 'Improved Residential Common Area (1554)']) {
      const record = mk(desc);
      expect(record._raw.landUse).toBe(desc); // surfaced where detectCategory reads it
      const profile = buildEnrichedProfile(record, {}, 27.4, -82.4);
      expect(profile.category).toBe('COMMERCIAL');
      expect(profile.isCommercial).toBe(true);
      expect(profile.propertyType).toBe('Commercial');
    }
  });

  test('commercial GIS land-use survives a PAO-wins merge and still routes commercial (codex P1)', () => {
    // GIS says Commercial; PAO has pricing core and wins the merge, so its _raw
    // is the base — preserveCountyGisLandUse must carry the GIS land-use across.
    const gis = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '500 MAIN ST', situsCity: 'BRADENTON', situsZip: '34205',
      lotSqft: 20000, dorUseCode: '11', landUseDescription: 'Commercial Retail (1100)',
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');
    // Stand-in PAO record with pricing core + generic residential _raw.
    const pao = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '500 MAIN ST', situsCity: 'BRADENTON', situsZip: '34205',
      lotSqft: 20000, livingAreaSqft: 3000, yearBuilt: 2010, dorUseCode: '01',
      sourceUrl: 'https://www.manateepao.gov/x',
    }, 'addr');
    pao.propertyType = 'Single Family';

    const merged = mergePropertyRecords([pao, gis], 'addr');
    preserveCountyGisLandUse(merged, gis);
    expect(String(merged._raw.landUse).toLowerCase()).toContain('commercial');
    const profile = buildEnrichedProfile(merged, {}, 27.4, -82.4);
    expect(profile.category).toBe('COMMERCIAL');
  });

  test('GIS impervious figure survives a PAO-wins merge (footprint-turf input)', () => {
    const { preserveCountyGisImpervious } = aiPrivate;
    const gis = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 9750, livingAreaSqft: 2914, yearBuilt: 2023, dorUseCode: '01',
      imperviousAreaSf: 1394,
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');
    const pao = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 9750, livingAreaSqft: 2914, yearBuilt: 2023, dorUseCode: '01',
      sourceUrl: 'https://www.manateepao.gov/x',
    }, 'addr');

    // PAO wins the merge tie by input order; its features scrape didn't run,
    // so without the backfill the GIS impervious figure is dropped.
    const merged = mergePropertyRecords([pao, gis], 'addr');
    expect(merged.imperviousAreaSf ?? null).toBeNull();
    preserveCountyGisImpervious(merged, gis);
    expect(merged.imperviousAreaSf).toBe(1394);

    // Backfill-only: a real PAO features value is never overwritten.
    merged.imperviousAreaSf = 900;
    preserveCountyGisImpervious(merged, gis);
    expect(merged.imperviousAreaSf).toBe(900);
  });

  test('county-assessed pool flag is carried as hasPool (codex P2)', () => {
    const withPool = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, livingAreaSqft: 2000, yearBuilt: 2021, dorUseCode: '01',
      landUseDescription: 'Single Family Residential (1554)', poolFlag: true,
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');
    expect(withPool.hasPool).toBe(true);
    expect(withPool._fieldEvidence.hasPool[0].sourceType).toBe('county');

    const noFlag = buildCadastralRecord({
      county: 'Manatee', parcelId: '2', situsAddress: '2 A ST', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, livingAreaSqft: 2000, yearBuilt: 2021, dorUseCode: '01',
      sourceUrl: 'https://services9.arcgis.com/x/Florida_Statewide_Cadastral/FeatureServer/0',
    }, 'addr');
    expect(noFlag.hasPool).toBeNull(); // FDOR has no pool flag → tri-state null
  });

  test('a residential paired villa is NOT misrouted to commercial', () => {
    const record = buildCadastralRecord({
      county: 'Manatee', parcelId: '1', situsAddress: '17742 LUCAYA DR', situsCity: 'BRADENTON', situsZip: '34202',
      lotSqft: 7200, livingAreaSqft: 2450, stories: 2, yearBuilt: 2020, dorUseCode: '01',
      landUseDescription: 'Half Duplex/Paired Villa (1554)',
      sourceUrl: 'https://gis.manateepao.gov/x', gisProvider: 'manatee_gis',
    }, 'addr');
    const profile = buildEnrichedProfile(record, {}, 27.4, -82.4);
    expect(profile.category).toBe('RESIDENTIAL');
    expect(profile.propertyType).toBe('Townhome');
  });

  test('Sarasota 4-digit DOR code resolves the type with no land-use description (codex P2)', () => {
    const mk = (stcd) => buildCadastralRecord({
      county: 'Sarasota', parcelId: '0009112081', situsAddress: '1 BAY ST', situsCity: 'VENICE', situsZip: '34285',
      lotSqft: 6000, livingAreaSqft: 1500, yearBuilt: 2018, dorUseCode: stcd,
      landUseDescription: null, // Sarasota carries the numeric code only
      sourceUrl: 'https://ags3.scgov.net/x', gisProvider: 'sarasota_gis',
    }, 'addr');

    expect(mk('0100').propertyType).toBe('Single Family');
    expect(mk('0405').propertyType).toBe('Condo'); // would have been null before
    expect(mk('0800').propertyType).toBe('Multifamily');
    // raw code preserved for provenance even though the type used the category
    expect(mk('0405')._raw.dorUseCode).toBe('0405');
  });

  test('FDOR cadastral parcel (no gisProvider) still labels as cadastral', () => {
    const parcel = {
      county: 'Manatee', parcelId: '123', situsAddress: '1 A ST', situsCity: 'BRADENTON', situsZip: '34205',
      lotSqft: 8000, livingAreaSqft: 1800, yearBuilt: 2005, dorUseCode: '01',
      sourceUrl: 'https://services9.arcgis.com/x/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0',
    };
    const record = buildCadastralRecord(parcel, '1 A St');
    expect(record._source).toBe('cadastral');
    expect(record.propertyType).toBe('Single Family'); // DOR 01 → SFR
    expect(record._fieldEvidence.propertyType[0].sourceType).toBe('cadastral');
  });
});

describe('lookupSubdivisionMedianLivingSqft — plat median with range', () => {
  const { lookupSubdivisionMedianLivingSqft } = countyGis;
  const living = (values) => ({
    ok: true,
    json: async () => ({ features: values.map((v) => ({ attributes: { BLDGS_SQFT_LIVING: v } })) }),
  });

  test('returns median, sample count, and the neighbors\' min/max range', async () => {
    global.fetch = jest.fn().mockResolvedValue(living([3242, 2101, 3100, 2980, 3050, 3180, 2650, 3120, 3071]));
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee County', subdivision: 'EXAMPLE ESPLANADE PH VI SUBPH A & B PB80/131' });
    expect(result).toMatchObject({ medianSqft: 3071, sampleCount: 9, minSqft: 2101, maxSqft: 3242 });
    expect(result.subdivisionQueried).toBe('EXAMPLE ESPLANADE PH VI SUBPH A & B PB80/131');
    const url = String(global.fetch.mock.calls[0][0]);
    expect(url).toContain('gis.manateepao.gov');
    expect(decodeURIComponent(url).replace(/\+/g, ' ')).toContain('BLDGS_SQFT_LIVING > 0');
  });

  // Base-plat rows carry their plat name: the delimiter rule is applied to the names the layer returns.
  const named = (pairs) => ({
    ok: true,
    json: async () => ({ features: pairs.map(([v, name]) => ({ attributes: { BLDGS_SQFT_LIVING: v, PAR_SUBDIV_NAME: name } })) }),
  });
  const BASE_ROWS = [[1558, 'X PH I'], [1678, 'X PH I'], [1920, 'X PH II'], [1920, 'X'], [2277, 'X PH II'], [2421, 'X UNIT 2'], [2421, 'X PH III'], [3070, 'X PH III'], [3101, 'X PH IV']];
  const baseRows = (base, extra = []) => named([...BASE_ROWS.map(([v, n]) => [v, n.replace(/^X/, base)]), ...extra]);
  // The Manatee layer's firewall rejects two UPPER() calls joined by AND or OR (measured 2026-11-22).
  const upperCalls = (url) => (decodeURIComponent(String(url)).match(/UPPER\(/g) || []).length;

  test('widens a thin phase to the base plat name and reports which name answered', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(living([2101, 2200]))
      // A longer plat that only shares the prefix ("ESPLANADES") is not the base plat: its rows are dropped.
      .mockResolvedValueOnce(baseRows('EXAMPLE ESPLANADE', [[9000, 'EXAMPLE ESPLANADES PH I'], [9100, 'EXAMPLE ESPLANADEX']]));
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE ESPLANADE PH VI SUBPH A & B PB80/131' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    // Exact phase first, then the base plat by ONE prefix test; the delimiter rule runs on the returned names.
    expect(decodeURIComponent(String(global.fetch.mock.calls[0][0])).replace(/\+/g, ' ')).toContain("UPPER(PAR_SUBDIV_NAME) = 'EXAMPLE ESPLANADE PH VI SUBPH A & B PB80/131'");
    const base = decodeURIComponent(String(global.fetch.mock.calls[1][0])).replace(/\+/g, ' ');
    expect(base).toContain("UPPER(PAR_SUBDIV_NAME) LIKE 'EXAMPLE ESPLANADE%' AND BLDGS_SQFT_LIVING > 0");
    expect(base).toMatch(/outFields=[^&]*PAR_SUBDIV_NAME/);
    expect(global.fetch.mock.calls.map(([url]) => upperCalls(url))).toEqual([1, 1]);
    expect(result).toMatchObject({ medianSqft: 2277, sampleCount: 9, minSqft: 1558, maxSqft: 3101, subdivisionQueried: 'EXAMPLE ESPLANADE' });
  });

  const rowsWithLots = (pairs) => ({
    ok: true,
    json: async () => ({ features: pairs.map(([living, lot]) => ({ attributes: { BLDGS_SQFT_LIVING: living, LAND_SQFT_CAMA: lot } })) }),
  });

  test('narrows to neighbors on similar-size lots when enough of them exist', async () => {
    // Nine ~9,500 sq ft lots carry the large plans; seven ~6,000 sq ft lots the small ones.
    global.fetch = jest.fn().mockResolvedValue(rowsWithLots([
      [3242, 9600], [3100, 9400], [2980, 9500], [3050, 9700], [3180, 9300], [2650, 9550], [3120, 9450], [3071, 9650], [3000, 9500],
      [1558, 6000], [1678, 6100], [1920, 5900], [1920, 6050], [2101, 6200], [1800, 5950], [1750, 6000],
    ]));
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE PLAT PH I', lotSqft: 9541 });
    expect(result).toMatchObject({ medianSqft: 3071, sampleCount: 9, minSqft: 2650, maxSqft: 3242, lotBanded: true, platSampleCount: 16 });
    // The lot field rides the same query.
    expect(decodeURIComponent(String(global.fetch.mock.calls[0][0]))).toContain('outFields=BLDGS_SQFT_LIVING,LAND_SQFT_CAMA');
  });

  test('falls back to the whole plat when the lot band is too thin, and without a lot size', async () => {
    const pairs = [[3242, 9600], [3100, 9400], [2980, 9500], [1558, 6000], [1678, 6100], [1920, 5900], [1920, 6050], [2101, 6200], [1800, 5950]];
    global.fetch = jest.fn().mockResolvedValue(rowsWithLots(pairs));
    const thin = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE PLAT PH I', lotSqft: 9541 });
    expect(thin).toMatchObject({ sampleCount: 9, lotBanded: false, platSampleCount: 9, medianSqft: 1920 });
    global.fetch = jest.fn().mockResolvedValue(rowsWithLots(pairs));
    const noLot = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE PLAT PH I' });
    expect(noLot).toMatchObject({ sampleCount: 9, lotBanded: false });
  });

  test('follows ArcGIS pages when the first is cut off, then reports the full population', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ exceededTransferLimit: true, features: [3242, 2101, 3100, 2980].map((v) => ({ attributes: { BLDGS_SQFT_LIVING: v } })) }) })
      .mockResolvedValueOnce(living([3050, 3180, 2650, 3120, 3071]));
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE PLAT PH I' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    // Offset = rows actually returned by the cut-off page (4), not the page size.
    expect(decodeURIComponent(String(global.fetch.mock.calls[1][0]))).toContain('resultOffset=4');
    // Both pages ask for the same stable order, so the offsets are disjoint.
    for (const call of global.fetch.mock.calls) expect(decodeURIComponent(String(call[0]))).toContain('orderByFields=BLDGS_SQFT_LIVING');
    expect(result).toMatchObject({ medianSqft: 3071, sampleCount: 9, minSqft: 2101, maxSqft: 3242 });
  });

  test('refuses a population still truncated past the page cap — no median from an unordered sample', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ exceededTransferLimit: true, features: [3242, 2101, 3100, 2980, 3050, 3180, 2650, 3120, 3071].map((v) => ({ attributes: { BLDGS_SQFT_LIVING: v } })) }) });
    const diag = {};
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'HUGE PLAT' }, { diag })).resolves.toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(5);
    // A settled answer from the county, not an outage.
    expect(diag.failed).toBeUndefined();
  });

  test('the widened base-plat query shares ONE deadline and is skipped when the exact phase spent it', async () => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      global.fetch = jest.fn(async () => { now += 3400; return living([2101, 2200]); });
      const diag = {};
      const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE ESPLANADE PH VI SUBPH A & B PB80/131' }, { timeoutMs: 3500, diag });
      expect(result).toBeNull();
      expect(global.fetch).toHaveBeenCalledTimes(1); // no second request with ~100 ms left
      expect(diag.failed).toBeUndefined();
      expect(diag.incomplete).toBe(true); // the base plat was never asked — callers must not stamp a settled null
    } finally {
      Date.now = realNow;
    }
  });

  test('the kill switch reports diag.skipped, never a settled answer', async () => {
    process.env.COUNTY_PARCEL_GIS_DISABLED = '1';
    global.fetch = jest.fn();
    const diag = {};
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'ANY PLAT' }, { diag })).resolves.toBeNull();
    expect(diag).toEqual({ skipped: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('diag.failed marks an outage so callers can tell it from a thin plat', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    const diag = {};
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'ANY PLAT' }, { diag })).resolves.toBeNull();
    expect(diag.failed).toBe(true);
  });

  test('a recorded name with no phase suffix still widens (delimiter-aware) when its exact rows are thin', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(living([2101, 2200]))
      .mockResolvedValueOnce(baseRows('EXAMPLE PLAT', [[9000, 'EXAMPLE PLATINUM ESTATES']]));
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'EXAMPLE PLAT' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(String(global.fetch.mock.calls[0][0])).replace(/\+/g, ' ')).toContain("UPPER(PAR_SUBDIV_NAME) = 'EXAMPLE PLAT'");
    expect(decodeURIComponent(String(global.fetch.mock.calls[1][0])).replace(/\+/g, ' ')).toContain("UPPER(PAR_SUBDIV_NAME) LIKE 'EXAMPLE PLAT%'");
    expect(global.fetch.mock.calls.map(([url]) => upperCalls(url))).toEqual([1, 1]);
    expect(result).toMatchObject({ medianSqft: 2277, sampleCount: 9, subdivisionQueried: 'EXAMPLE PLAT' });
  });

  test('Sarasota keeps the delimiter rule on the server (two UPPER() calls; its layer answers them)', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ features: [{ attributes: { living: 2101 } }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ features: [1558, 1678, 1920, 1920, 2277, 2421, 2421, 3070, 3101].map((v) => ({ attributes: { living: v } })) }) });
    const result = await lookupSubdivisionMedianLivingSqft({ county: 'Sarasota', subdivision: 'EXAMPLE PLAT' });
    const base = decodeURIComponent(String(global.fetch.mock.calls[1][0])).replace(/\+/g, ' ');
    expect(base).toContain("(UPPER(subd) = 'EXAMPLE PLAT' OR UPPER(subd) LIKE 'EXAMPLE PLAT %')");
    expect(result).toMatchObject({ medianSqft: 2277, sampleCount: 9 });
  });

  test('null below the sample floor, on layer failure, and for an unsupported county', async () => {
    global.fetch = jest.fn().mockResolvedValue(living([2101, 2200, 2300]));
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'TINY PLAT' })).resolves.toBeNull();
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Manatee', subdivision: 'ANY PLAT' })).resolves.toBeNull();
    global.fetch = jest.fn();
    await expect(lookupSubdivisionMedianLivingSqft({ county: 'Charlotte', subdivision: 'ANY PLAT' })).resolves.toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
