jest.mock('../services/pest-band-sprayer', () => ({ pestBandForVisit: async () => ({ status: 'target' }) }));
const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');

function fakeDb(tables) {
  return function db(table) {
    let rows = [...(tables[table] || [])];
    const apply = (cond) => {
      if (typeof cond === 'function') return builder;
      rows = rows.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v));
      return builder;
    };
    const builder = {
      where(cond) { return apply(cond); },
      whereNull(col) { rows = rows.filter((r) => r[col] == null); return builder; },
      whereIn(col, vals) { rows = rows.filter((r) => vals.includes(r[col])); return builder; },
      orderBy() { return builder; },
      limit(n) { rows = rows.slice(0, n); return builder; },
      select(...cols) {
        return Promise.resolve(rows.map((r) => (cols.length ? Object.fromEntries(cols.map((c) => [c, r[c]])) : { ...r })));
      },
      first(...cols) {
        const r = rows[0];
        if (!r) return Promise.resolve(undefined);
        return Promise.resolve(cols.length ? Object.fromEntries(cols.map((c) => [c, r[c]])) : { ...r });
      },
    };
    return builder;
  };
}

describe('loadCloseoutDosageHints', () => {
  const prevGate = process.env.GATE_PROPERTY_SERVICE_AREAS;
  beforeEach(() => { process.env.GATE_PROPERTY_SERVICE_AREAS = 'true'; });
  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_PROPERTY_SERVICE_AREAS;
    else process.env.GATE_PROPERTY_SERVICE_AREAS = prevGate;
  });

  const CATALOG = [
    { id: 'trelona-cart', name: 'Trelona Compressed Termite Bait Cartridges' },
    { id: 'tomcat', name: 'Tomcat Bait Chunx with Bromethalin' },
    { id: 'contrac', name: 'Contrac Blox' },
  ];

  test('returns homeSqft, reviewed mosquito area (estimated=false), lawnSqft, and residential Tomcat stationBait', async () => {
    const db = fakeDb({
      customers: [{ id: 'c1', address_line1: '100 Oak St', city: 'Sarasota', zip: '34231', property_type: 'single_family', property_sqft: 5500 }],
      customer_properties: [{
        id: 'p1', customer_id: 'c1', active: true, is_primary: true,
        address_line1: '100 Oak St', city: 'Sarasota', zip: '34231',
        property_type: 'single_family', property_sqft: 6200,
        service_area_measurements: {
          addressKey: '100oakstreet34231',
          areas: {
            mosquito: { sqft: 7400, source: 'field', reviewedAt: '2026-11-01T12:00:00Z', reviewedBy: 'tech-1' },
            lawn: { sqft: 6200, source: 'field', reviewedAt: '2026-11-01T12:00:00Z', reviewedBy: 'tech-1' },
          },
        },
      }],
      estimates: [{
        id: 'est-1', customer_id: 'c1', status: 'accepted', address: '100 Oak St, Sarasota, FL 34231',
        estimate_data: { engineInputs: { homeSqFt: 3800, mosquitoTreatableSqFt: 9000 } },
      }],
      customer_turf_profiles: [],
    });
    const out = await loadCloseoutDosageHints(
      db,
      { id: 's1', customer_id: 'c1', property_id: 'p1' },
      { profile: { findingsType: 'rodent_bait_station' }, catalog: CATALOG, deps: { getCachedLookup: async () => null } },
    );
    expect(out).toEqual({
      homeSqft: 3800,
      pestBand: { status: 'target' },
      homeSqftSource: 'estimate',
      firstFloorSqft: null,
      firstFloorSource: null,
      mosquitoAreaSqft: 7400,
      mosquitoAreaEstimated: false,
      lawnSqft: 6200,
      lawnSqftEstimated: false,
      propertyType: 'residential',
      stationBait: { productId: 'tomcat', name: 'Tomcat Bait Chunx with Bromethalin', perStation: null, unit: 'each', label: 'Residential bromethalin blocks' },
    });
  });

  test('with no reviewed mosquito area, sizes the spray at 20% of the lot (estimated=true), never the whole yard, and ignores archived estimates', async () => {
    const db = fakeDb({
      customers: [{ id: 'c1', address_line1: '100 Oak St', city: 'Sarasota', zip: '34231', property_type: 'single_family' }],
      customer_properties: [{ id: 'p1', customer_id: 'c1', active: true, address_line1: '100 Oak St', city: 'Sarasota', zip: '34231' }],
      estimates: [
        { id: 'est-arch', customer_id: 'c1', status: 'accepted', archived_at: '2026-11-01', address: '100 Oak St, Sarasota, FL 34231', estimate_data: { engineInputs: { homeSqFt: 9999, mosquitoTreatableSqFt: 19999 } } },
        { id: 'est-live', customer_id: 'c1', status: 'sent', address: '100 Oak St, Sarasota, FL 34231', estimate_data: { engineInputs: { lotSqFt: 10000, footprintSqFt: 2400, buildingSizeMeasured: true, hardscapeSqFt: 600 } } },
      ],
      customer_turf_profiles: [],
    });
    const out = await loadCloseoutDosageHints(
      db,
      { id: 's1', customer_id: 'c1', property_id: 'p1' },
      { catalog: CATALOG, deps: { getCachedLookup: async () => ({ enriched_snapshot: { homeSqFt: 2400, propertyType: 'commercial' } }) } },
    );
    expect(out.mosquitoAreaSqft).toBe(2000);
    expect(out.mosquitoAreaEstimated).toBe(true);
    expect(out.homeSqft).toBe(2400);
    expect(out.homeSqftSource).toBe('lookup');
    // Unverified lookup propertyType never overrides customer propertyType for Contrac/Tomcat safety.
    expect(out.propertyType).toBe('residential');
  });

  test('commercial property resolves Contrac Blox and unknown propertyType withholds rodent stationBait while keeping Trelona on ambiguous termite stop', async () => {
    const commDb = fakeDb({
      customers: [{ id: 'c1', address_line1: '500 Main St', city: 'Sarasota', zip: '34236', property_type: 'commercial' }],
      customer_properties: [{ id: 'p1', customer_id: 'c1', active: true, address_line1: '500 Main St', city: 'Sarasota', zip: '34236', property_type: 'commercial' }],
      estimates: [],
      customer_turf_profiles: [],
    });
    const comm = await loadCloseoutDosageHints(commDb, { id: 's1', customer_id: 'c1', property_id: 'p1' }, { profile: { findingsType: 'rodent_bait_station' }, catalog: CATALOG, deps: { getCachedLookup: async () => null } });
    expect(comm.propertyType).toBe('commercial');
    expect(comm.stationBait?.productId).toBe('contrac');

    const multiDb = fakeDb({
      customers: [{ id: 'c2', address_line1: '100 A St', city: 'Sarasota', zip: '34231', property_type: 'commercial' }],
      customer_properties: [
        { id: 'pa', customer_id: 'c2', active: true, address_line1: '100 A St', city: 'Sarasota', zip: '34231' },
        { id: 'pb', customer_id: 'c2', active: true, address_line1: '200 B St', city: 'Sarasota', zip: '34231' },
      ],
      estimates: [],
    });
    const ambRodent = await loadCloseoutDosageHints(multiDb, { id: 's2', customer_id: 'c2' }, { profile: { findingsType: 'rodent_bait_station' }, catalog: CATALOG });
    expect(ambRodent.propertyType).toBe('unknown');
    expect(ambRodent.stationBait).toBeNull();

    const ambTermite = await loadCloseoutDosageHints(multiDb, { id: 's3', customer_id: 'c2' }, { profile: { findingsType: 'termite_bait_station' }, catalog: CATALOG });
    expect(ambTermite.stationBait).toMatchObject({ productId: 'trelona-cart', perStation: 2, unit: 'each' });
  });

  test('preserves unknown propertyType instead of treating it as residential and does not shadow commercial customer', async () => {
    const unknownDb = fakeDb({
      customers: [{ id: 'c3', address_line1: '300 Elm St', city: 'Sarasota', zip: '34231', property_type: 'UNKNOWN' }],
      customer_properties: [{ id: 'p3', customer_id: 'c3', is_primary: true, active: true, address_line1: '300 Elm St', city: 'Sarasota', zip: '34231', property_type: null }],
      estimates: [{
        id: 'e3', customer_id: 'c3', status: 'accepted', archived_at: null,
        address: '300 Elm St, Sarasota, FL 34231',
        estimate_data: { engineInputs: { propertyType: 'unknown' } },
      }],
      customer_turf_profiles: [],
    });
    const unk = await loadCloseoutDosageHints(unknownDb, { id: 's4', customer_id: 'c3', property_id: 'p3' }, { profile: { findingsType: 'rodent_bait_station' }, catalog: CATALOG, deps: { getCachedLookup: async () => null } });
    expect(unk.propertyType).toBe('unknown');
    expect(unk.stationBait).toBeNull();

    const commDb = fakeDb({
      customers: [{ id: 'c4', address_line1: '400 Bay Rd', city: 'Sarasota', zip: '34231', property_type: 'commercial' }],
      customer_properties: [{ id: 'p4', customer_id: 'c4', is_primary: true, active: true, address_line1: '400 Bay Rd', city: 'Sarasota', zip: '34231', property_type: null }],
      estimates: [{
        id: 'e4', customer_id: 'c4', status: 'accepted', archived_at: null,
        address: '400 Bay Rd, Sarasota, FL 34231',
        estimate_data: { engineInputs: { propertyType: 'unknown' } },
      }],
      customer_turf_profiles: [],
    });
    const comm = await loadCloseoutDosageHints(commDb, { id: 's5', customer_id: 'c4', property_id: 'p4' }, { profile: { findingsType: 'rodent_bait_station' }, catalog: CATALOG, deps: { getCachedLookup: async () => null } });
    expect(comm.propertyType).toBe('commercial');
    expect(comm.stationBait).toMatchObject({ name: 'Contrac Blox' });
  });

  test('falls back to free stored county dimensions ONLY when GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL is ON, blocks multi-unit HOA aggregates, and honors verified overrides', async () => {
    const prevAutofill = process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
    try {
      const db = fakeDb({
        customers: [{ id: 'c5', address_line1: '600 Pine Ave', city: 'Sarasota', zip: '34231', property_type: 'single_family' }],
        customer_properties: [{ id: 'p5', customer_id: 'c5', active: true, address_line1: '600 Pine Ave', city: 'Sarasota', zip: '34231' }],
        estimates: [],
        customer_turf_profiles: [],
      });

      // Gate OFF: expired lookup stays null (byte-identical to main).
      delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
      const storedOff = await loadCloseoutDosageHints(
        db,
        { id: 's6-off', customer_id: 'c5', property_id: 'p5' },
        {
          catalog: CATALOG,
          deps: {
            getCachedLookup: async () => null,
            getStoredPropertyDimensions: async () => ({ homeSqFt: 3150, lotSqFt: 11200, footprintSqFt: 2200 }),
          },
        },
      );
      expect(storedOff.homeSqft).toBeNull();

      // Gate ON: expired cache miss falls back cleanly to stored county dimensions ($0, no live lookup).
      process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = 'true';
      const storedOut = await loadCloseoutDosageHints(
        db,
        { id: 's6', customer_id: 'c5', property_id: 'p5' },
        {
          catalog: CATALOG,
          deps: {
            getCachedLookup: async () => null,
            getStoredPropertyDimensions: async () => ({ homeSqFt: 3150, lotSqFt: 11200, footprintSqFt: 2200 }),
          },
        },
      );
      expect(storedOut.homeSqft).toBe(3150);
      expect(storedOut.firstFloorSqft).toBe(2200); // the building's outline, not both floors

      // No outline on file: the living area over the home's floors.
      const floors = async (snap) => (await loadCloseoutDosageHints(db, { id: 's7b', customer_id: 'c5', property_id: 'p5' }, {
        catalog: CATALOG,
        deps: { getCachedLookup: async () => ({ enriched_snapshot: snap }), getStoredPropertyDimensions: async () => null },
      })).firstFloorSqft;
      expect(await floors({ homeSqFt: 3000, stories: 2 })).toBe(1500);
      expect(await floors({ homeSqFt: 3000 })).toBeNull();
      expect(await floors({ homeSqFt: 3000, stories: 6, unitCount: 12 })).toBeNull();
      expect(storedOut.homeSqftSource).toBe('lookup');
      expect(storedOut.mosquitoAreaSqft).toBe(2240);

      // Multi-unit / HOA aggregate cached lookup MUST NOT return aggregate building sq ft unless tech-verified.
      const multiUnitOut = await loadCloseoutDosageHints(
        db,
        { id: 's7', customer_id: 'c5', property_id: 'p5' },
        {
          catalog: CATALOG,
          deps: {
            getCachedLookup: async () => ({
              enriched_snapshot: { homeSqFt: 18500, unitCount: 12, propertyType: 'condo_assoc' },
              property_record: { unitCount: 12 },
            }),
            getStoredPropertyDimensions: async () => null,
          },
        },
      );
      expect(multiUnitOut.homeSqft).toBeNull();

      // Tech-verified squareFootage override wins even on a multi-unit parcel.
      const verifiedOut = await loadCloseoutDosageHints(
        db,
        { id: 's8', customer_id: 'c5', property_id: 'p5' },
        {
          catalog: CATALOG,
          deps: {
            getCachedLookup: async () => ({
              enriched_snapshot: { homeSqFt: 18500, unitCount: 12, propertyType: 'condo_assoc' },
              verified_overrides: { squareFootage: { value: 1450 } },
            }),
            getStoredPropertyDimensions: async () => null,
          },
        },
      );
      expect(verifiedOut.homeSqft).toBe(1450);
    } finally {
      if (prevAutofill === undefined) delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
      else process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = prevAutofill;
    }
  });

  test('resolves linearFtPerimeter from customer_properties first, then $0 county/FEMA building footprint, and skips footprint on commercial or multi-unit parcels', async () => {
    const dbStored = fakeDb({
      customers: [{ id: 'c10', address_line1: '100 Palm Ct', city: 'Bradenton', zip: '34201', property_type: 'single_family', linear_ft_perimeter: 195 }],
      customer_properties: [{ id: 'p10', customer_id: 'c10', active: true, address_line1: '100 Palm Ct', city: 'Bradenton', zip: '34201', property_type: 'single_family', linear_ft_perimeter: 235, latitude: 27.4989, longitude: -82.5748 }],
      estimates: [],
      customer_turf_profiles: [],
    });
    const fetchFootprint = jest.fn(async () => ({ perimeterFt: 222, areaSqFt: 2450, source: 'fema_usa_structures' }));
    const storedRes = await loadCloseoutDosageHints(
      dbStored,
      { id: 's10', customer_id: 'c10', property_id: 'p10' },
      { catalog: CATALOG, deps: { getCachedLookup: async () => ({ enriched_snapshot: { homeSqFt: 2400 } }), fetchStarterFootprint: fetchFootprint } },
    );
    expect(storedRes.linearFtPerimeter).toBe(235);
    expect(storedRes.linearFtSource).toBe('property');
    expect(fetchFootprint).not.toHaveBeenCalled();

    // Missing stored linear_ft_perimeter + missing PAO homeSqFt -> falls back to $0 Sarasota/FEMA building footprint
    const dbFootprint = fakeDb({
      customers: [{ id: 'c11', address_line1: '200 Siesta Dr', city: 'Sarasota', zip: '34231', property_type: 'single_family' }],
      customer_properties: [{ id: 'p11', customer_id: 'c11', active: true, address_line1: '200 Siesta Dr', city: 'Sarasota', zip: '34231', property_type: 'single_family', latitude: 27.27, longitude: -82.55 }],
      estimates: [],
      customer_turf_profiles: [],
    });
    const fpRes = await loadCloseoutDosageHints(
      dbFootprint,
      { id: 's11', customer_id: 'c11', property_id: 'p11' },
      { catalog: CATALOG, deps: { getCachedLookup: async () => null, getStoredPropertyDimensions: async () => null, fetchStarterFootprint: fetchFootprint } },
    );
    expect(fetchFootprint).toHaveBeenCalledTimes(1);
    expect(fetchFootprint.mock.calls[0][2]).toBe('sarasota');
    expect(fpRes.linearFtPerimeter).toBe(214); // the roof's 222 ft less its overhang
    expect(fpRes.linearFtSource).toBe('footprint');
    expect(fpRes.homeSqft).toBe(2450);
    expect(fpRes.homeSqftSource).toBe('footprint');

    // Multi-unit / commercial properties never pull an aggregate building footprint
    const fetchBlocked = jest.fn(async () => ({ perimeterFt: 650, areaSqFt: 18000, source: 'fema_usa_structures' }));
    const dbCondo = fakeDb({
      customers: [{ id: 'c12', address_line1: '300 Condo Way', city: 'Sarasota', zip: '34236', property_type: 'condo_upper' }],
      customer_properties: [{ id: 'p12', customer_id: 'c12', active: true, address_line1: '300 Condo Way', city: 'Sarasota', zip: '34236', property_type: 'condo_upper', latitude: 27.33, longitude: -82.53 }],
      estimates: [],
      customer_turf_profiles: [],
    });
    const condoRes = await loadCloseoutDosageHints(
      dbCondo,
      { id: 's12', customer_id: 'c12', property_id: 'p12' },
      { catalog: CATALOG, deps: { getCachedLookup: async () => null, getStoredPropertyDimensions: async () => null, fetchStarterFootprint: fetchBlocked } },
    );
    expect(fetchBlocked).not.toHaveBeenCalled();
    expect(condoRes.linearFtPerimeter).toBeUndefined();
    expect(condoRes.homeSqft).toBeNull();

    // Attached residential types (townhome/duplex) also skip aggregate building footprint polygons
    for (const attachedType of ['townhome_end', 'townhome_interior', 'duplex']) {
      const dbAttached = fakeDb({
        customers: [{ id: 'c13', address_line1: '400 Row Ln', city: 'Sarasota', zip: '34236', property_type: attachedType }],
        customer_properties: [{ id: 'p13', customer_id: 'c13', active: true, address_line1: '400 Row Ln', city: 'Sarasota', zip: '34236', property_type: attachedType, latitude: 27.33, longitude: -82.53 }],
        estimates: [],
        customer_turf_profiles: [],
      });
      const attachedRes = await loadCloseoutDosageHints(
        dbAttached,
        { id: 's13', customer_id: 'c13', property_id: 'p13' },
        { catalog: CATALOG, deps: { getCachedLookup: async () => null, getStoredPropertyDimensions: async () => null, fetchStarterFootprint: fetchBlocked } },
      );
      expect(attachedRes.linearFtPerimeter).toBeUndefined();
    }
    expect(fetchBlocked).not.toHaveBeenCalled();
  });

  describe('the feet around the home (owner 2026-12-24)', () => {
    const feetFor = async ({ property = {}, outline = null, lookup = null, estimate = null, serviceType }) => loadCloseoutDosageHints(
      fakeDb({
        customers: [{ id: 'c1', address_line1: '100 Oak St', city: 'Sarasota', zip: '34231', property_type: 'single_family' }],
        customer_properties: [{ id: 'p1', customer_id: 'c1', active: true, is_primary: true, address_line1: '100 Oak St', city: 'Sarasota', zip: '34231', property_type: 'single_family', latitude: 27.3, longitude: -82.5, ...property }],
        estimates: estimate ? [{ id: 'e1', customer_id: 'c1', status: 'accepted', address: '100 Oak St, Sarasota, FL 34231', estimate_data: { engineInputs: estimate } }] : [],
        customer_turf_profiles: [],
      }),
      { id: 's1', customer_id: 'c1', property_id: 'p1', service_type: serviceType },
      { profile: null, catalog: [], deps: { getCachedLookup: async () => lookup && { enriched_snapshot: JSON.stringify(lookup), ...lookup }, fetchStarterFootprint: async () => outline } },
    );
    const twoThousand = { homeSqFt: 2000, stories: 1 }; // 5.5 x sqrt(2,000) = 246 ft

    test('a roof outline counts less its overhang; one far from the living area is thrown out, its area too', async () => {
      expect(await feetFor({ outline: { perimeterFt: 248, areaSqFt: 2900 }, lookup: twoThousand })).toMatchObject({ linearFtPerimeter: 240, linearFtSource: 'footprint', firstFloorSqft: 2900, firstFloorSource: 'outline' });
      for (const perimeterFt of [695, 150]) {
        const out = await feetFor({ outline: { perimeterFt, areaSqFt: 9000 }, lookup: twoThousand });
        expect(out.linearFtPerimeter).toBeUndefined();
        expect(out).toMatchObject({ firstFloorSqft: 2000, firstFloorSource: 'living' });
      }
      // Nothing to check it against: it still counts.
      expect(await feetFor({ outline: { perimeterFt: 248, areaSqFt: 2900 } })).toMatchObject({ linearFtPerimeter: 240 });
    });

    test('a size saved on the property comes first and is never cut down', async () => {
      expect(await feetFor({ property: { linear_ft_perimeter: 200 }, outline: { perimeterFt: 248, areaSqFt: 2900 }, lookup: twoThousand })).toMatchObject({ linearFtPerimeter: 200, linearFtSource: 'property' });
    });

    test.each(['condo', 'townhome', 'duplex'])('a %s has no feet until a technician saves them', async (type) => {
      const out = await feetFor({ property: { property_type: type }, outline: { perimeterFt: 248, areaSqFt: 2900 }, lookup: twoThousand, estimate: { homeSqFt: 1500, linearFtPerimeter: 160 } });
      expect(out.feetUnknown).toBe(true);
      expect(out.linearFtPerimeter).toBeUndefined();
      const saved = await feetFor({ property: { property_type: type, linear_ft_perimeter: 90 } });
      expect(saved).toMatchObject({ linearFtPerimeter: 90, linearFtSource: 'property' });
      expect(saved.feetUnknown).toBeUndefined();
    });

    describe('the county drawing of the walls', () => {
      // A made-up Manatee home whose drawing is already kept on its lookup row.
      const drawn = (walls = {}) => ({
        ...twoThousand, lat: 27.3, lng: -82.5, ai_analysis: {}, enriched_snapshot: { ...twoThousand, propertyType: 'Single Family', aiConfidence: 90 },
        property_record: {
          propertyType: 'Single Family',
          _parcel: { county: 'Manatee', paoParcelId: 'P9', livingAreaSqft: 2000, residentialUnits: 1, situsAddress: '100 OAK ST', situsZip: '34231' },
          _countyWalls: { parcelId: 'P9', ok: true, wallsFt: 262, aroundCageFt: 318, photoFt: null, ...walls },
        },
      });
      const savedGate = process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
      beforeEach(() => { process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = 'true'; });
      afterEach(() => {
        if (savedGate === undefined) delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
        else process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = savedGate;
      });
      const PEST = 'Quarterly Pest Control';
      const outline = { perimeterFt: 248, areaSqFt: 2900 };

      test('a pest visit uses it ahead of the roof outline, with the way around the pool cage beside it', async () => {
        const out = await feetFor({ serviceType: PEST, outline, lookup: drawn() });
        expect(out).toMatchObject({ linearFtPerimeter: 262, linearFtSource: 'county_walls', linearFtWithCage: 318, firstFloorSqft: 2000 });
        for (const aroundCageFt of [null, 250]) {
          expect((await feetFor({ serviceType: PEST, outline, lookup: drawn({ aroundCageFt }) })).linearFtWithCage).toBeUndefined();
        }
      });

      test('a size on the property or the estimate still comes first', async () => {
        expect(await feetFor({ serviceType: PEST, property: { linear_ft_perimeter: 200 }, lookup: drawn() })).toMatchObject({ linearFtPerimeter: 200, linearFtSource: 'property' });
        expect(await feetFor({ serviceType: PEST, estimate: { linearFtPerimeter: 210 }, lookup: drawn() })).toMatchObject({ linearFtPerimeter: 210, linearFtSource: 'estimate' });
      });

      test.each(['Termite Trenching', 'Rodent Bait Stations', 'Mosquito Control'])('%s keeps the roof outline', async (serviceType) => {
        expect(await feetFor({ serviceType, outline, lookup: drawn() })).toMatchObject({ linearFtPerimeter: 240, linearFtSource: 'footprint' });
      });

      test('a drawing that does not check out leaves the roof outline', async () => {
        expect(await feetFor({ serviceType: PEST, outline, lookup: drawn({ ok: false }) })).toMatchObject({ linearFtPerimeter: 240, linearFtSource: 'footprint' });
      });
    });
  });
});

describe('sizes from the free county pass', () => {
  const { addressKey } = require('../services/customer-properties');
  beforeEach(() => { process.env.GATE_COUNTY_HOME_FACTS = 'true'; process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = 'true'; });
  afterEach(() => { delete process.env.GATE_COUNTY_HOME_FACTS; delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL; });
  const ADDRESS = { address_line1: '100 Oak St', city: 'Parrish', zip: '34219' };
  const hints = (property = {}, estimates = []) => {
    const row = { id: 'p1', customer_id: 'c1', active: true, is_primary: true, property_type: 'single_family', latitude: 27.58, longitude: -82.42, ...ADDRESS, ...property };
    row.county_facts = { status: 'matched', addressKey: addressKey(ADDRESS), homeSqft: 2000, lotSqft: 9000, stories: 1, linearFt: 250 };
    return loadCloseoutDosageHints(
      fakeDb({ customers: [{ id: 'c1', ...ADDRESS }], customer_properties: [row], estimates, customer_turf_profiles: [] }),
      { id: 's1', customer_id: 'c1', property_id: 'p1', service_type: 'Quarterly Pest Control Service' },
      { deps: { getCachedLookup: async () => null, getStoredPropertyDimensions: async () => null, fetchStarterFootprint: async () => null } },
    );
  };

  test('a home with nothing else on file gets its size and feet', async () => {
    expect(await hints()).toMatchObject({ homeSqft: 2000, linearFtPerimeter: 250, firstFloorSqft: 2000, mosquitoAreaEstimated: true });
  });

  test('feet a technician saved and a home size on the estimate win', async () => {
    const estimate = { id: 'e1', customer_id: 'c1', status: 'accepted', address: '100 Oak St, Parrish, FL 34219', estimate_data: { engineInputs: { homeSqFt: 2600 } } };
    expect(await hints({ linear_ft_perimeter: 310 }, [estimate])).toMatchObject({ homeSqft: 2600, linearFtPerimeter: 310, linearFtSource: 'property' });
  });

  test('saved feet that no longer fit the home size on file are not used', async () => {
    const estimate = { id: 'e1', customer_id: 'c1', status: 'accepted', address: '100 Oak St, Parrish, FL 34219', estimate_data: { engineInputs: { homeSqFt: 6000 } } };
    const out = await hints({}, [estimate]);
    expect([out.homeSqft, out.linearFtPerimeter]).toEqual([6000, undefined]);
  });

  test('a townhome\'s feet stay unknown', async () => {
    expect((await hints({ property_type: 'townhome' })).feetUnknown).toBe(true);
  });

  test('switched off, the sheet is as before', async () => {
    delete process.env.GATE_COUNTY_HOME_FACTS;
    const out = await hints();
    expect([out.homeSqft, out.linearFtPerimeter]).toEqual([null, undefined]);
  });
});
