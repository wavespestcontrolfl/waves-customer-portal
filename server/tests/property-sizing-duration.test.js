'use strict';

jest.mock('../models/db', () => jest.fn());
// No real weather.gov call: a slow answer would slow the test or time it out.
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn(async () => null), getHourlyRainOutlook: jest.fn(async () => null) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { SERVICE_TIME_STANDARDS, sizedServiceMinutes } = require('../services/scheduling/service-time-standards');
const { plannedWorkMinutes, newVisitMinutes } = require('../services/scheduling/planning-minutes');
const {
  expectedMinutesForServicesSync,
  clearExpectedServiceMinutesCache,
} = require('../services/scheduling/expected-service-minutes');
const {
  extractEstimateSizing,
  sizingFromPropertyRow,
  syncPropertySizingFromEstimate,
  attachPropertySizing,
} = require('../services/property-sizing-sync');
const { addressKey } = require('../services/customer-properties');
const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
const { _internals: reservationInternals } = require('../services/slot-reservation');
const { backfillPropertySizing } = require('../scripts/backfill-property-sizing-from-estimates');

describe('property-sized service times & 15m Pest Re-Service (owner 2026-12-04)', () => {
  const prevCap = process.env.GATE_SCHEDULING_CAPACITY;

  beforeEach(() => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    clearExpectedServiceMinutesCache();
  });

  afterAll(() => {
    if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
  });

  test('extractEstimateSizing reads inputs/property/Admin V2 engineRequest.profile and rejects invalid values', () => {
    expect(extractEstimateSizing({
      inputs: { homeSqFt: 2850, measuredTurfSf: 6400, bedArea: 720, palmCount: 3, treeCount: 2 },
      property: { atticSqFt: 1950, mosquitoTreatableSqFt: 9200 },
    })).toEqual({
      homeSqFt: 2850,
      turfSqFt: 6400,
      bedSqFt: 720,
      atticSqFt: 1950,
      mosquitoSqFt: 9200,
      palmCount: 3,
      treeCount: 2,
    });
    expect(extractEstimateSizing({
      engineRequest: { profile: { measuredTurfSf: 7400, homeSqFt: 2900 } },
    })).toEqual({ homeSqFt: 2900, turfSqFt: 7400 });
    expect(extractEstimateSizing({ inputs: { homeSqFt: 0, measuredTurfSf: -10, palmCount: 9999 } })).toBeNull();
  });

  test('Pest Re-Service is 15m (plan & work) and never scales up by property size', () => {
    expect(SERVICE_TIME_STANDARDS.pestReService).toEqual({ planMinutes: 15, workMinutes: 15 });
    expect(sizedServiceMinutes('pestReService', { homeSqFt: 6000 })).toBe(15);
    expect(plannedWorkMinutes({
      service_type: 'Pest Re-Service',
      is_callback: true,
      estimated_duration_minutes: 60,
      property_sizing: { homeSqFt: 6000 },
    })).toBe(15);
  });

  test('sizedServiceMinutes computes each service formula and clamps to [15, 180]', () => {
    // Recurring pest (owner 2026-12-25): from the feet around the ground floor. A first or one-time visit keeps 25m up to
    // 2,500 sf + 5m/1k sf, and 10m to talk.
    expect(sizedServiceMinutes('quarterlyPest', { homeSqFt: 5000, groundSqFt: 2500 }, { plan: true })).toBe(30);
    expect(sizedServiceMinutes('quarterlyPest', { homeSqFt: 5000, groundSqFt: 2500 }, { plan: false })).toBe(30);
    expect(sizedServiceMinutes('quarterlyPest', { homeSqFt: 5000 }, { plan: true })).toBeNull();
    expect(sizedServiceMinutes('oneTimePest', { homeSqFt: 5000 }, { newVisit: true })).toBe(48);

    // Lawn (owner 2026-12-25): the sprayer visit when the month is not known, +5m newVisit
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 2000 })).toBe(19);
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 4000 })).toBe(25);
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 8000 })).toBe(37);
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 15000 })).toBe(59);
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 24000 })).toBe(85);
    expect(sizedServiceMinutes('recurringLawn', { turfSqFt: 4000 }, { newVisit: true })).toBe(30);

    // Tree & Shrub (owner 2026-12-26): one pass is 20 + beds/500 + 1.5 a tree + access, never under 25; both passes add 2 + beds/500.
    const shrub = (bedSqFt, extra, plan = true) => sizedServiceMinutes('treeShrub', { bedSqFt, treeCount: 2, ...extra }, { plan });
    expect([1500, 5000, 8000].map((beds) => shrub(beds))).toEqual([31, 45, 57]);
    // His one-pass table, by taking the second pass back off: easy, moderate, difficult.
    const onePass = (beds, shrubAccessMinutes) => shrub(beds, { shrubAccessMinutes }) - (2 + beds / 500);
    expect([0, 8, 15].map((access) => [1500, 5000, 8000].map((beds) => onePass(beds, access)))).toEqual([[26, 33, 39], [34, 41, 47], [41, 48, 54]]);
    expect(shrub(1440)).toBe(31); // his typical home
    expect(shrub(1500, { palmCount: 4 })).toBe(37); // a palm counts beside the trees, once
    expect(shrub(600, { treeCount: 0 })).toBe(28); // the 25-minute floor plus the second pass
    expect([1500, 5000].map((beds) => shrub(beds, {}, false))).toEqual([29, 39]); // costed with half the second pass
    expect(sizedServiceMinutes('treeShrub', { treeCount: 2 })).toBe(30); // no bed size on file
    expect(sizedServiceMinutes('treeShrub', { homeSqFt: 2000 })).toBeNull();

    // Palm: 10 + 5*palms (min 15)
    expect(sizedServiceMinutes('palm', { palmCount: 4 })).toBe(30);
    expect(sizedServiceMinutes('palm', { palmCount: 10 })).toBe(60);

    // Mosquito: 15 + 1.5/1k
    expect(sizedServiceMinutes('mosquito', { mosquitoSqFt: 5000 })).toBe(23);
    expect(sizedServiceMinutes('mosquito', { mosquitoSqFt: 15000 })).toBe(38);

    // Attic: Assessment, Rodent, Rodent Trapping (min 30); a WDO has no size (owner 2026-12-26)
    expect(sizedServiceMinutes('assessment', { atticSqFt: 1800 })).toBe(29);
    expect(sizedServiceMinutes('wdoInspection', { homeSqFt: 3200, atticSqFt: 3000 })).toBeNull();
    expect(sizedServiceMinutes('rodentTrapping', { atticSqFt: 1000 })).toBe(30);
    expect(sizedServiceMinutes('rodentTrapping', { atticSqFt: 3000 })).toBe(35);

    // Missing relevant metric returns null so callers fall back cleanly
    expect(sizedServiceMinutes('recurringLawn', { homeSqFt: 3000 })).toBeNull();
  });

  test('newVisitMinutes uses service-specific sized times instead of flat 40m', () => {
    expect(newVisitMinutes('Lawn Care', 60)).toBe(30);
    expect(newVisitMinutes('Lawn Care', 60, { turfSqFt: 4000 })).toBe(30);
    expect(newVisitMinutes('Lawn Care', 60, { turfSqFt: 8000 })).toBe(42);
    expect(newVisitMinutes('Pest Control', 60, { homeSqFt: 2400 })).toBe(35);
    expect(newVisitMinutes('Pest Control', 60, { homeSqFt: 5000 })).toBe(48);
    expect(newVisitMinutes('Mosquito', 60, { mosquitoSqFt: 10000 })).toBe(30);
    expect(newVisitMinutes('Tree & Shrub', 60, { bedSqFt: 2500, treeCount: 4 })).toBe(38);
    expect(newVisitMinutes('Palm Injection', 60, { palmCount: 6 })).toBe(40);
    expect(newVisitMinutes('Waves Assessment', 60, { atticSqFt: 3000 })).toBe(35);
    expect(newVisitMinutes('Pest Re-Service', 60, { homeSqFt: 5000 })).toBe(15);
  });

  test('sizingFromPropertyRow uses reviewedAreas validation and addressKey guard', () => {
    const prop = {
      id: 'prop-1',
      address_line1: '100 Pine Ave',
      city: 'Bradenton',
      zip: '34205',
      property_sqft: 7500,
      bed_sqft: 800,
      palm_count: 5,
      service_area_measurements: {},
    };
    const key = addressKey(prop);
    prop.service_area_measurements = {
      addressKey: key,
      areas: { lawn: { sqft: 7500, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 't1' } },
      estimateSizing: { homeSqFt: 3200, turfSqFt: 5000, bedSqFt: 600, atticSqFt: 2100, palmCount: 2, treeCount: 3 },
    };

    const sizing = sizingFromPropertyRow(prop, 7000);
    expect(sizing).toEqual({
      turfSqFt: 7500, // reviewed areas.lawn (matching property_sqft) > turfProfile(7000) > estimateSizing(5000)
      bedSqFt: 800, // property.bed_sqft > estimateSizing(600)
      homeSqFt: 3200,
      atticSqFt: 2100,
      palmCount: 5, // property.palm_count > estimateSizing(2)
      treeCount: 3,
    });

    // Unreviewed area (missing reviewedBy) is ignored in favor of turfProfile(7000)
    prop.property_sqft = 6200;
    prop.service_area_measurements.areas.lawn = { sqft: 6200, source: 'field' };
    expect(sizingFromPropertyRow(prop, 7000).turfSqFt).toBe(7000);

    // Stale addressKey drops estimateSizing/areas cleanly, keeping column values only
    prop.service_area_measurements.addressKey = 'wrong|key';
    expect(sizingFromPropertyRow(prop, 7000)).toEqual({
      turfSqFt: 7000,
      bedSqFt: 800,
      palmCount: 5,
    });
  });

  test('syncPropertySizingFromEstimate locks row, preserves areas/fertilizerMap, and rejects unit ambiguity', async () => {
    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Pine Ave',
      address_line2: 'Apt A',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      property_sqft: 4500,
      bed_sqft: 700,
      service_area_measurements: null,
    };
    const propUnitB = { ...prop, id: 'prop-2', is_primary: false, address_line2: 'Apt B' };
    const key = addressKey(prop);
    prop.service_area_measurements = {
      addressKey: key,
      areas: { beds: { sqft: 700, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' } },
      fertilizerMap: { cells: '...', landmarks: 'Front gate' },
    };

    const updates = [];
    let locks = 0;
    const mockConn = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => { locks += 1; return chain; },
        first: async () => (table === 'customer_properties' ? prop : null),
        select: async () => (table === 'customer_properties' ? [prop, propUnitB] : []),
        update: async (patch) => {
          updates.push(patch);
          prop.service_area_measurements = JSON.parse(patch.service_area_measurements);
          return 1;
        },
      };
      return chain;
    };
    mockConn.fn = { now: () => 'NOW()' };
    mockConn.transaction = async (fn) => fn(mockConn);

    const estData = {
      inputs: { homeSqFt: 3400, measuredTurfSf: 8200, bedArea: 950, palmCount: 4, treeCount: 3 },
      property: { atticSqFt: 2200, mosquitoTreatableSqFt: 11000 },
    };

    // Address mismatch skips write
    const mismatch = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-1',
      estimateData: estData,
      estimateAddress: '999 Other Rd, Venice, FL 34285',
    });
    expect(mismatch).toEqual({ status: 'skipped', reason: 'address_mismatch' });
    expect(updates).toHaveLength(0);

    // Partial street without unit skips rather than guessing between Apt A & Apt B
    const ambiguous = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-1',
      estimateData: estData,
      estimateAddress: '100 Pine Ave',
    });
    expect(ambiguous).toEqual({ status: 'skipped', reason: 'address_mismatch' });

    // Matching address + unit writes under row lock and preserves areas + fertilizerMap
    const ok = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-1',
      estimateData: estData,
      estimateAddress: '100 Pine Ave, Apt A, Bradenton, FL 34205',
    });
    expect(ok.status).toBe('updated');
    expect(locks).toBe(1);
    expect(updates).toHaveLength(1);
    expect(prop.service_area_measurements.areas).toEqual({
      beds: { sqft: 700, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' },
    });
    expect(prop.service_area_measurements.fertilizerMap).toEqual({ cells: '...', landmarks: 'Front gate' });
    expect(prop.service_area_measurements.estimateSizing).toMatchObject({
      homeSqFt: 3400,
      turfSqFt: 8200,
      bedSqFt: 950,
      atticSqFt: 2200,
      mosquitoSqFt: 11000,
      palmCount: 4,
      treeCount: 3,
      sourceEstimateId: 'est-1',
    });
    expect(prop.property_sqft).toBe(4500);
    expect(prop.bed_sqft).toBe(700);

    // Second run is idempotent
    const second = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-1',
      estimateData: estData,
      estimateAddress: '100 Pine Ave, Apt A, Bradenton, FL 34205',
    });
    expect(second).toEqual({ status: 'skipped', reason: 'already_synced', propertyId: 'prop-1' });

    // A later tree and shrub quote with easy access clears an older quote's extra minutes, on the row and when it is read back.
    for (const [estimateId, access, minutes] of [['est-2', 'difficult', 15], ['est-3', 'easy', 0]]) {
      await syncPropertySizingFromEstimate(mockConn, {
        customerId: 'cust-1', estimateId, estimateAddress: '100 Pine Ave, Apt A, Bradenton, FL 34205',
        estimateData: { ...estData, engineRequest: { options: { treeShrubAccess: access } } },
      });
      expect(prop.service_area_measurements.estimateSizing.shrubAccessMinutes).toBe(minutes);
      expect(sizingFromPropertyRow(prop).shrubAccessMinutes).toBe(minutes);
    }
  });

  test('saveAreaMeasurements preserves existing same-address estimateSizing after a tech area edit', async () => {
    const pricingAi = require('../services/customer-pricing-ai');
    const auditLog = require('../services/audit-log');
    const propLookup = require('../routes/property-lookup-v2');
    const { areaVersion, saveAreaMeasurements } = require('../services/property-service-areas');

    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Pine Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      property_sqft: 4500,
      bed_sqft: 700,
      service_area_measurements: {},
    };
    const key = addressKey(prop);
    prop.service_area_measurements = {
      addressKey: key,
      areas: {},
      estimateSizing: { homeSqFt: 3400, turfSqFt: 8200, atticSqFt: 2200, palmCount: 4 },
    };

    const dbStub = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => chain,
        first: async () => (table === 'customer_properties' ? prop : (table === 'customers' ? { id: 'cust-1', address_line1: '100 Pine Ave', city: 'Bradenton', zip: '34205' } : null)),
        update: async (patch) => {
          Object.assign(prop, patch);
          return 1;
        },
        insert: () => ({ onConflict: () => ({ merge: async () => 1 }) }),
      };
      return chain;
    };
    dbStub.fn = { now: () => 'NOW()' };
    dbStub.transaction = async (fn) => fn(dbStub);

    const fenceSpy = jest.spyOn(pricingAi, 'withTurfProfileFence').mockImplementation((conn, cid, fn) => fn(conn));
    const auditSpy = jest.spyOn(auditLog, 'recordAuditEvent').mockResolvedValue({});
    const lookupSpy = jest.spyOn(propLookup, 'performPropertyLookup').mockResolvedValue({ enriched: {} });
    try {
      const version = areaVersion(prop, null);
      await saveAreaMeasurements(
        { customerId: 'cust-1', propertyId: 'prop-1' },
        { techRole: 'admin', technicianId: 'tech-1' },
        { version, areas: { beds: { sqft: 950, source: 'field' } } },
        { knex: dbStub },
      );
      expect(prop.bed_sqft).toBe(950);
      expect(prop.service_area_measurements.areas.beds.sqft).toBe(950);
      expect(prop.service_area_measurements.estimateSizing).toEqual({
        homeSqFt: 3400, turfSqFt: 8200, atticSqFt: 2200, palmCount: 4,
      });
    } finally {
      fenceSpy.mockRestore();
      auditSpy.mockRestore();
      lookupSpy.mockRestore();
    }
  });

  test('attachPropertySizing fails open inside a failing transaction savepoint', async () => {
    const trx = () => {
      throw new Error('simulated table error');
    };
    trx.isTransaction = true;
    trx.transaction = async (fn) => fn(trx);

    const rows = [{ id: 'svc-1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control Service' }];
    await expect(attachPropertySizing(trx, rows)).resolves.toBe(rows);
    expect(rows[0].property_sizing).toBeUndefined();
  });

  test('offer profile & slot-reservation commit compute identical expectedMinutes for sized estimates', async () => {
    const estimateData = {
      inputs: { measuredTurfSf: 8000 },
      property: { turfSf: 8000 },
      result: {
        recurring: {
          services: [{ service: 'lawn_care', label: 'Lawn Care (Every 6 weeks)', visitsPerYear: 9 }],
        },
      },
    };
    const estimate = {
      id: 'est-lawn-8k',
      service_interest: 'Lawn Care',
      estimate_data: estimateData,
    };

    const profile = resolveEstimateSlotProfile(estimate);
    expect(profile.propertySizing).toEqual({ turfSqFt: 8000 });
    expect(profile.services).toHaveLength(1);

    const fakeDb = (table) => {
      const chain = {
        where: () => chain,
        select: async () => [],
        first: async () => (table === 'estimates' ? { estimate_data: estimateData } : null),
      };
      return chain;
    };

    const offerExpected = expectedMinutesForServicesSync(profile.services, profile.durationMinutes, {
      newVisit: true,
      propertySizing: profile.propertySizing,
    });
    const reserveExpected = await reservationInternals.candidateExpectedMinutesFromProfile(
      fakeDb,
      profile,
      profile.durationMinutes,
    );
    const extendExpected = await reservationInternals.candidateExpectedMinutesFromRow(
      fakeDb,
      { id: 'hold-1', source_estimate_id: 'est-lawn-8k', service_type: 'Every 6 Weeks Lawn Care Service', service_key_snapshot: 'lawn_care_6week' },
      profile.durationMinutes,
    );

    expect(offerExpected).toBe(42); // 37 on 8,000 sq ft + 5 newVisit
    expect(reserveExpected).toBe(offerExpected);
    expect(extendExpected).toBe(offerExpected);
  });

  test('backfillPropertySizing scans latest estimate per property in dry-run and apply modes', async () => {
    const estRows = [
      {
        id: 'est-new',
        customer_id: 'cust-1',
        property_id: 'prop-1',
        address: '100 Pine Ave, Bradenton, FL 34205',
        estimate_data: { inputs: { homeSqFt: 3000, measuredTurfSf: 5000 } },
      },
      {
        id: 'est-old',
        customer_id: 'cust-1',
        property_id: 'prop-1',
        address: '100 Pine Ave, Bradenton, FL 34205',
        estimate_data: { inputs: { homeSqFt: 2200, measuredTurfSf: 3000 } },
      },
    ];
    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Pine Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      service_area_measurements: {},
    };
    let updateCalls = 0;
    const dbMock = (table) => {
      const chain = {
        join: () => chain,
        whereNotNull: () => chain,
        where: () => chain,
        whereNull: () => chain,
        whereIn: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        forUpdate: () => chain,
        first: async () => prop,
        select: () => (table.startsWith('estimates') ? chain : Promise.resolve([prop])),
        update: async (patch) => {
          updateCalls += 1;
          prop.service_area_measurements = JSON.parse(patch.service_area_measurements);
          return 1;
        },
        then: (resolve) => resolve(estRows),
      };
      return chain;
    };
    dbMock.fn = { now: () => 'NOW()' };
    dbMock.transaction = async (fn) => fn(dbMock);

    const dry = await backfillPropertySizing(dbMock, { apply: false });
    expect(dry.wouldUpdate).toBe(1);
    expect(dry.skippedAlreadySynced).toBe(1);
    expect(updateCalls).toBe(0);
    expect(prop.service_area_measurements).toEqual({});

    const applied = await backfillPropertySizing(dbMock, { apply: true });
    expect(applied.updated).toBe(1);
    expect(applied.skippedAlreadySynced).toBe(1);
    expect(updateCalls).toBe(1); // older est-old must NOT overwrite newer est-new
    expect(prop.service_area_measurements.estimateSizing).toMatchObject({
      homeSqFt: 3000,
      turfSqFt: 5000,
      sourceEstimateId: 'est-new',
    });
  });

  test('attachPropertySizing resolves stamped service_address before primary fallback and refuses unmatched fallback', async () => {
    const props = [
      {
        id: 'prop-primary',
        customer_id: 'cust-1',
        is_primary: true,
        address_line1: '100 Main St',
        city: 'Bradenton',
        zip: '34205',
        service_area_measurements: {
          addressKey: addressKey({ address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }),
          estimateSizing: { homeSqFt: 2500 },
        },
      },
      {
        id: 'prop-secondary',
        customer_id: 'cust-1',
        is_primary: false,
        address_line1: '200 Bay Dr',
        city: 'Sarasota',
        zip: '34236',
        service_area_measurements: {
          addressKey: addressKey({ address_line1: '200 Bay Dr', city: 'Sarasota', zip: '34236' }),
          estimateSizing: { homeSqFt: 5500, turfSqFt: 12000 },
        },
      },
    ];
    const mockConn = (table) => {
      const chain = {
        whereIn: () => chain,
        where: () => chain,
        select: async () => {
          if (table === 'customer_properties') return props;
          if (table === 'customer_turf_profiles') return [{ customer_id: 'cust-1', lawn_sqft: 4000 }];
          if (table === 'customers') return [{ id: 'cust-1', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }];
          return [];
        },
      };
      return chain;
    };

    const exactSecondary = {
      customer_id: 'cust-1',
      service_address_line1: '200 Bay Dr',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
    };
    const partialSecondary = {
      customer_id: 'cust-1',
      service_address_line1: '200 Bay Dr',
    };
    const unmatchedStamped = {
      customer_id: 'cust-1',
      service_address_line1: '999 Other Rd',
      service_address_city: 'Venice',
      service_address_zip: '34285',
    };
    const unstamped = { customer_id: 'cust-1' };

    await attachPropertySizing(mockConn, [exactSecondary, partialSecondary, unmatchedStamped, unstamped]);

    expect(exactSecondary.property_sizing).toEqual({ homeSqFt: 5500, turfSqFt: 12000 });
    expect(partialSecondary.property_sizing).toEqual({ homeSqFt: 5500, turfSqFt: 12000 });
    expect(unmatchedStamped.property_sizing).toBeUndefined();
    expect(unstamped.property_sizing).toEqual({ homeSqFt: 2500, turfSqFt: 4000 });
  });

  test('loadArrivalRouteContext attaches property_sizing to target and siblings under unit and alone modes', async () => {
    const arrivalRoute = require('../services/scheduling/arrival-route');
    const makeStop = (id, over = {}) => ({
      id,
      visit_id: 'visit-1',
      technician_id: 'tech-1',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      scheduled_date: '2035-03-08',
      status: 'confirmed',
      window_start: '09:00:00',
      window_end: '09:15:00',
      estimated_duration_minutes: 15,
      route_order: 1,
      created_at: '2035-01-01T00:00:00Z',
      lat: 27.5,
      lng: -82.5,
      ...over,
    });
    const targetRow = makeStop('svc-a', { service_type: 'Pest Control' });
    const siblingRow = makeStop('svc-b', { service_type: 'Lawn Care', is_recurring: true });
    const propRow = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Main St',
      city: 'Bradenton',
      zip: '34205',
      service_area_measurements: {
        addressKey: addressKey({ address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }),
        estimateSizing: { homeSqFt: 4500, turfSqFt: 12000 },
      },
    };

    const buildConn = () => {
      const conn = (table) => {
        const state = { byId: false };
        const chain = {};
        for (const m of ['leftJoin', 'whereNot', 'whereNotIn', 'whereIn', 'whereNull', 'orWhereNull', 'orderBy', 'andWhere']) {
          chain[m] = () => chain;
        }
        chain.where = (arg) => {
          if (arg === 'scheduled_services.id') state.byId = true;
          return chain;
        };
        chain.first = async (...cols) => {
          if (table !== 'scheduled_services') return null;
          if (state.byId) return { ...targetRow };
          return cols[0] === 'id' ? { id: siblingRow.id } : null;
        };
        chain.select = () => chain;
        chain.then = (resolve, reject) => {
          const rows = table === 'scheduled_services'
            ? [{ ...siblingRow }]
            : table === 'customer_properties'
              ? [propRow]
              : [];
          return Promise.resolve(rows).then(resolve, reject);
        };
        return chain;
      };
      conn.isTransaction = false;
      conn.raw = (sql) => sql;
      return conn;
    };

    const unitCtx = await arrivalRoute.loadArrivalRouteContext({
      conn: buildConn(),
      serviceId: 'svc-a',
      date: '2035-03-08',
      unit: true,
    });
    expect(unitCtx.grouped).toBe(false);
    expect(unitCtx.target.property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 12000 });
    expect(unitCtx.target.siblingWorkMinutes).toBe(49); // 12,000 sq ft sized lawn care

    const aloneCtx = await arrivalRoute.loadArrivalRouteContext({
      conn: buildConn(),
      serviceId: 'svc-a',
      date: '2035-03-08',
      alone: true,
    });
    expect(aloneCtx.grouped).toBe(false);
    expect(aloneCtx.target.property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 12000 });
    expect(aloneCtx.rows[0].property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 12000, lawnDate: '2035-03-08' });
  });

  test('engine keys and display labels resolve identical sized minutes across all 8 combined keys', async () => {
    const sizing = {
      homeSqFt: 4500,
      turfSqFt: 8000,
      bedSqFt: 1500,
      atticSqFt: 2500,
      mosquitoSqFt: 10000,
      palmCount: 6,
      treeCount: 4,
    };
    const cases = [
      ['pest_control', 'Pest Control', 45],
      ['lawn_care', 'Lawn Care', 42],
      ['tree_shrub', 'Tree & Shrub', 43], // 1,500 sq ft of beds, 4 trees and 6 palms, both passes
      ['mosquito', 'Mosquito Control', 30],
      ['termite_bait', 'Termite Bait Stations', 30],
      ['rodent_bait', 'Rodent Bait Stations', 30],
      ['palm_injection', 'Palm Injection', 40],
      ['foam_recurring', 'Recurring Termite Foam Service', 45],
    ];

    for (const [key, label, expected] of cases) {
      const byKey = expectedMinutesForServicesSync([{ category: key, durationMinutes: 60 }], 60, { newVisit: true, propertySizing: sizing });
      const byLabel = expectedMinutesForServicesSync([{ label, durationMinutes: 60 }], 60, { newVisit: true, propertySizing: sizing });
      expect(byKey).toBe(expected);
      expect(byLabel).toBe(byKey);
    }

    const comboByKeys = expectedMinutesForServicesSync(
      [{ category: 'pest_control', durationMinutes: 60 }, { category: 'rodent_bait', durationMinutes: 60 }],
      180,
      { newVisit: true, propertySizing: sizing },
    );
    const comboByLabels = expectedMinutesForServicesSync(
      [{ label: 'Pest Control', durationMinutes: 60 }, { label: 'Rodent Bait Stations', durationMinutes: 60 }],
      180,
      { newVisit: true, propertySizing: sizing },
    );
    expect(comboByKeys).toBe(75); // 45m sized pest newVisit + 30m bait install
    expect(comboByLabels).toBe(comboByKeys);

    const fakeDb = (table) => {
      const chain = {
        where: () => chain,
        whereIn: () => chain,
        select: async () => (table === 'customer_properties' ? [{
          id: 'prop-1',
          customer_id: 'cust-1',
          is_primary: true,
          address_line1: '100 Main St',
          city: 'Bradenton',
          zip: '34205',
          service_area_measurements: {
            addressKey: addressKey({ address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }),
            estimateSizing: sizing,
          },
        }] : []),
        first: async () => null,
      };
      return chain;
    };
    const fromHoldMix = await reservationInternals.candidateExpectedMinutesFromRow(
      fakeDb,
      {
        id: 'hold-mix',
        customer_id: 'cust-1',
        property_id: 'prop-1',
        reservation_service_mix: { version: 2, services: ['pest_control', 'rodent_bait'], durations: [60, 60] },
      },
      180,
    );
    expect(fromHoldMix).toBe(comboByKeys);
  });

  test('syncPropertySizingFromEstimate skips addressless estimates on multi-property accounts and post-lock address edits', async () => {
    const estData = { inputs: { homeSqFt: 3600, measuredTurfSf: 7500 } };
    const propA = {
      id: 'prop-a', customer_id: 'cust-1', is_primary: true,
      address_line1: '100 Pine Ave', city: 'Bradenton', state: 'FL', zip: '34205',
      service_area_measurements: {},
    };
    const propB = {
      id: 'prop-b', customer_id: 'cust-1', is_primary: false,
      address_line1: '200 Bay Dr', city: 'Sarasota', state: 'FL', zip: '34236',
      service_area_measurements: {},
    };

    // Multi-property customer + no address -> skip
    let props = [propA, propB];
    let freshProp = propA;
    let lockUpdates = 0;
    const conn = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => {
          // Simulate concurrent address edit after target selection when testing lock check
          return chain;
        },
        first: async () => (table === 'customer_properties' ? freshProp : null),
        select: async () => (table === 'customer_properties' ? props : []),
        update: async () => { lockUpdates += 1; return 1; },
      };
      return chain;
    };
    conn.fn = { now: () => 'NOW()' };
    conn.transaction = async (fn) => fn(conn);

    const multiNoAddr = await syncPropertySizingFromEstimate(conn, {
      customerId: 'cust-1', estimateId: 'est-1', estimateData: estData, estimateAddress: null,
    });
    expect(multiNoAddr).toEqual({ status: 'skipped', reason: 'address_mismatch' });
    expect(lockUpdates).toBe(0);

    // Single-property customer + no address -> allowed
    props = [propA];
    const singleNoAddr = await syncPropertySizingFromEstimate(conn, {
      customerId: 'cust-1', estimateId: 'est-1', estimateData: estData, estimateAddress: null,
    });
    expect(singleNoAddr.status).toBe('updated');
    expect(lockUpdates).toBe(1);

    // Concurrent address edit between target resolution and FOR UPDATE -> skip
    freshProp = { ...propA, address_line1: '999 Edited Rd' };
    const concurrentMove = await syncPropertySizingFromEstimate(conn, {
      customerId: 'cust-1',
      propertyId: 'prop-a',
      estimateId: 'est-2',
      estimateData: estData,
      estimateAddress: '100 Pine Ave, Bradenton, FL 34205',
    });
    expect(concurrentMove).toEqual({ status: 'skipped', reason: 'address_mismatch', propertyId: 'prop-a' });
    expect(lockUpdates).toBe(1);
  });

  test('sizingFromPropertyRow honors reviewed 0 areas and attachPropertySizing verifies account address for turf profiles', async () => {
    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Main St',
      city: 'Bradenton',
      zip: '34205',
      property_sqft: 0,
      bed_sqft: 0,
      service_area_measurements: {},
    };
    prop.service_area_measurements = {
      addressKey: addressKey(prop),
      areas: {
        lawn: { sqft: 0, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' },
        beds: { sqft: 0, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' },
        mosquito: { sqft: 0, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' },
      },
      estimateSizing: { homeSqFt: 3200, turfSqFt: 5000, bedSqFt: 600, mosquitoSqFt: 9000 },
    };
    expect(sizingFromPropertyRow(prop, 7000)).toEqual({ homeSqFt: 3200 });

    // Mismatched customer account address prevents customer_turf_profiles from applying to primary property
    const row = { customer_id: 'cust-1' };
    const propNoReviewedZero = {
      ...prop,
      property_sqft: null,
      bed_sqft: null,
      service_area_measurements: {
        addressKey: addressKey(prop),
        estimateSizing: { homeSqFt: 3200 },
      },
    };
    const mockConn = (table) => {
      const chain = {
        whereIn: () => chain,
        where: () => chain,
        select: async () => {
          if (table === 'customer_properties') return [propNoReviewedZero];
          if (table === 'customer_turf_profiles') return [{ customer_id: 'cust-1', lawn_sqft: 9500 }];
          if (table === 'customers') return [{ id: 'cust-1', address_line1: '555 Mailing Only Ln', city: 'Venice', zip: '34285' }];
          return [];
        },
      };
      return chain;
    };
    await attachPropertySizing(mockConn, [row]);
    expect(row.property_sizing).toEqual({ homeSqFt: 3200 });
  });

  test('auto-dispatch loadGroupContext sizes standalone & sibling stops and preserves property_sizing on serviceToRouteStop', async () => {
    const visitGroups = require('../services/visit-groups');
    const { _internals: { loadGroupContext, serviceToRouteStop } } = require('../services/auto-dispatch/candidate-slots');
    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Main St',
      city: 'Bradenton',
      zip: '34205',
      service_area_measurements: {
        addressKey: addressKey({ address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }),
        estimateSizing: { homeSqFt: 4500, turfSqFt: 10000 },
      },
    };
    const siblingRow = {
      id: 'sib-1',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      scheduled_date: '2035-03-08',
      technician_id: 'tech-1',
      window_start: '09:00:00',
      window_end: '10:00:00',
      estimated_duration_minutes: 60,
      service_type: 'Lawn Care',
      is_recurring: true,
    };
    const openMembersSpy = jest.spyOn(visitGroups, 'openMembers').mockResolvedValue([{ id: 'svc-1' }, { id: 'sib-1' }]);
    const dbMock = (table) => {
      const chain = {
        where: () => chain,
        whereIn: () => chain,
        first: async () => (table === 'service_visits' ? { window_start: '09:00:00' } : null),
        select: async () => {
          if (table === 'scheduled_services') return [{ ...siblingRow }];
          if (table === 'customer_properties') return [prop];
          if (table === 'customers') return [{ id: 'cust-1', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }];
          return [];
        },
      };
      return chain;
    };
    try {
      const soloSvc = { id: 'solo-1', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Pest Control', is_recurring: true };
      await loadGroupContext(dbMock, soloSvc);
      expect(soloSvc.property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 10000 });
      const routeStop = serviceToRouteStop(soloSvc, { lat: 27.5, lng: -82.5 }, 540, []);
      expect(routeStop.property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 10000 });

      const mainSvc = { id: 'svc-1', visit_id: 'visit-1', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Pest Control', is_recurring: true };
      const ctx = await loadGroupContext(dbMock, mainSvc);
      expect(mainSvc.property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 10000 });
      expect(ctx.siblings[0].property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 10000 });
    } finally {
      openMembersSpy.mockRestore();
    }
  });

  test('getAvailableSlots wrapper cache key changes when estimate property sizing changes', async () => {
    const db = require('../models/db');
    const avail = require('../services/estimate-slot-availability');
    let currentEstData = { inputs: { homeSqFt: 2500 }, result: { recurring: { services: [{ service: 'pest_control', label: 'Pest Control' }] } } };
    const prevImpl = db.getMockImplementation();
    const prevRaw = db.raw;
    avail._internals.clearCaches();
    db.raw = (sql) => sql;
    db.mockImplementation((table) => {
      const chain = {
        where: () => chain,
        whereIn: () => chain,
        whereBetween: () => chain,
        whereNot: () => chain,
        whereNotIn: () => chain,
        whereNull: () => chain,
        whereNotNull: () => chain,
        andWhere: () => chain,
        orWhere: () => chain,
        orWhereNull: () => chain,
        leftJoin: () => chain,
        join: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        first: async () => {
          if (table === 'estimates') {
            return {
              id: 'est-cache-1',
              status: 'sent',
              expires_at: null,
              customer_id: 'cust-1',
              address: '123 Test St, Sarasota, FL 34231',
              estimate_data: currentEstData,
              service_interest: 'Pest Control',
            };
          }
          if (table === 'customers') {
            return {
              latitude: 27.3364,
              longitude: -82.5307,
              address_line1: '123 Test St',
              city: 'Sarasota',
              state: 'FL',
              zip: '34231',
            };
          }
          return null;
        },
        select: () => chain,
        then: (resolve) => resolve(table === 'technicians' ? [{ id: 'tech-1', name: 'Adam Benetti' }] : []),
      };
      return chain;
    });
    try {
      const r1 = await avail.getAvailableSlots('est-cache-1', { windowDays: 1 });
      const r2 = await avail.getAvailableSlots('est-cache-1', { windowDays: 1 });
      expect(r1.metadata.cacheHit).toBe(false);
      expect(r2.metadata.cacheHit).toBe(true);

      // Updating homeSqFt on the estimate must miss the 5-minute wrapper cache
      currentEstData = { inputs: { homeSqFt: 5000 }, result: { recurring: { services: [{ service: 'pest_control', label: 'Pest Control' }] } } };
      const r3 = await avail.getAvailableSlots('est-cache-1', { windowDays: 1 });
      expect(r3.metadata.cacheHit).toBe(false);
    } finally {
      avail._internals.clearCaches();
      db.raw = prevRaw;
      db.mockImplementation(prevImpl || (() => undefined));
    }
  });

  test('occupancy.listOccupiedWindows honors noCustomerReads and skips customer/property sizing queries', async () => {
    const { listOccupiedWindows } = require('../services/scheduling/occupancy');
    const queriedTables = [];
    const dbMock = (table) => {
      queriedTables.push(table);
      const chain = {
        whereBetween: () => chain,
        where: () => chain,
        whereIn: () => chain,
        whereNotIn: () => chain,
        whereNotNull: () => chain,
        whereNull: () => chain,
        andWhere: () => chain,
        orWhere: () => chain,
        orWhereNull: () => chain,
        leftJoin: () => chain,
        select: () => chain,
        then: (resolve) => {
          if (table === 'scheduled_services') {
            return resolve([{
              id: 'svc-1',
              customer_id: 'cust-1',
              scheduled_date: '2035-03-08',
              window_start: '09:00:00',
              window_end: '10:00:00',
              status: 'confirmed',
              service_type: 'Pest Control',
              lat: 27.5,
              lng: -82.5,
            }]);
          }
          return resolve([]);
        },
      };
      return chain;
    };
    dbMock.raw = (sql) => sql;

    const windows = await listOccupiedWindows({
      db: dbMock,
      dateFrom: '2035-03-08',
      dateTo: '2035-03-08',
      withCoords: true,
      noCustomerReads: true,
    });

    expect(windows).toHaveLength(1);
    expect(queriedTables).not.toContain('customer_properties');
    expect(queriedTables).not.toContain('customer_turf_profiles');
    expect(queriedTables).not.toContain('customers');
  });

  test('prospectiveServiceFields and heldProspectiveService propagate property_sizing into placedVisitMinutes', () => {
    const { placedVisitMinutes } = require('../services/scheduling/planning-minutes');
    const { _internals: availInternals } = require('../services/estimate-slot-availability');

    const estData = { inputs: { homeSqFt: 5000, measuredTurfSf: 8000 } };
    const fields = availInternals.prospectiveServiceFields({
      services: [{ service: 'pest_control', label: 'Pest Control' }],
      propertySizing: { homeSqFt: 5000, turfSqFt: 8000 },
    });
    expect(fields).toEqual({
      service_type: 'Pest Control',
      property_sizing: { homeSqFt: 5000, turfSqFt: 8000 },
      is_new_visit: true,
    });
    expect(placedVisitMinutes(fields, 60)).toBe(48); // 25 + 2.5*5 + 10 = 48m new visit

    const heldLawn = reservationInternals.heldProspectiveService(
      { service_type: 'Lawn Care', reservation_service_mix: null },
      { estimate_data: estData },
    );
    expect(heldLawn).toEqual({
      service_type: 'Lawn Care',
      property_sizing: { homeSqFt: 5000, turfSqFt: 8000 },
      is_new_visit: true,
    });
    expect(placedVisitMinutes(heldLawn, 60)).toBe(42); // 37 on 8,000 sq ft + 5 = 42m new visit
  });

  test('find-time queryFindTimeServices sizes neighbors under planningTableLive and honors noCustomerReads', async () => {
    const db = require('../models/db');
    const { _internals: findTimeInternals } = require('../services/scheduling/find-time');
    const prevImpl = db.getMockImplementation();
    const prevRaw = db.raw;
    const queriedTables = [];
    const propRow = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Main St',
      city: 'Bradenton',
      zip: '34205',
      service_area_measurements: {
        addressKey: addressKey({ address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }),
        estimateSizing: { homeSqFt: 4500, turfSqFt: 10000 },
      },
    };
    db.raw = (sql) => sql;
    db.mockImplementation((table) => {
      queriedTables.push(table);
      const chain = {
        where: () => chain,
        whereBetween: () => chain,
        whereIn: () => chain,
        whereNotIn: () => chain,
        whereNotNull: () => chain,
        whereNull: () => chain,
        orWhereRaw: () => chain,
        leftJoin: () => chain,
        select: () => chain,
        then: (resolve) => {
          if (table === 'scheduled_services') {
            return resolve([{
              id: 'ft-1',
              customer_id: 'cust-1',
              property_id: 'prop-1',
              window_start: '09:00:00',
              window_end: '10:00:00',
              service_type: 'Pest Control',
            }]);
          }
          if (table === 'customer_properties') return resolve([propRow]);
          if (table === 'customers') return resolve([{ id: 'cust-1', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }]);
          return resolve([]);
        },
      };
      return chain;
    });

    try {
      const publicRows = await findTimeInternals.queryFindTimeServices({
        dateFrom: '2035-03-08',
        dateTo: '2035-03-08',
        noCustomerReads: true,
      });
      expect(publicRows[0].property_sizing).toBeUndefined();
      expect(queriedTables).not.toContain('customer_properties');
      expect(queriedTables).not.toContain('customers');

      queriedTables.length = 0;
      const planRows = await findTimeInternals.queryFindTimeServices({
        dateFrom: '2035-03-08',
        dateTo: '2035-03-08',
        noCustomerReads: false,
      });
      expect(planRows[0].property_sizing).toEqual({ homeSqFt: 4500, turfSqFt: 10000 });
      expect(queriedTables).toContain('customer_properties');
    } finally {
      db.raw = prevRaw;
      db.mockImplementation(prevImpl || (() => undefined));
    }
  });

  test('quoted palm treatment count takes precedence over property palm inventory for injection duration', () => {
    const estData = {
      inputs: { palmCount: 10, services: { palmInjection: { palmCount: 2 } } },
      result: { results: { injection: { palmCount: 2, quoteRequired: false } } },
    };
    const sizing = extractEstimateSizing(estData);
    expect(sizing).toEqual({ palmCount: 10, palmTreatmentCount: 2 });
    expect(sizedServiceMinutes('palm', sizing)).toBe(20); // 10 + 2*5 = 20m, not 10 + 10*5 = 60m
  });

  test('syncPropertySizingFromEstimate and backfill merge missing fields across estimates and filter CUSTOMER_STAGES', async () => {
    const { CUSTOMER_STAGES } = require('../services/customer-stages');
    const prop = {
      id: 'prop-merge',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '100 Pine Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      service_area_measurements: {
        addressKey: addressKey({ address_line1: '100 Pine Ave', city: 'Bradenton', zip: '34205' }),
        estimateSizing: { homeSqFt: 2800, turfSqFt: 9000, atticSqFt: 1800, sourceEstimateId: 'est-old' },
      },
    };
    const conn = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => chain,
        first: async () => (table === 'customer_properties' ? prop : null),
        select: async () => (table === 'customer_properties' ? [prop] : []),
        update: async (patch) => {
          prop.service_area_measurements = JSON.parse(patch.service_area_measurements);
          return 1;
        },
      };
      return chain;
    };
    conn.fn = { now: () => 'NOW()' };
    conn.transaction = async (fn) => fn(conn);

    // Accepting a later pest-only estimate updates homeSqFt while preserving turfSqFt & atticSqFt
    const res = await syncPropertySizingFromEstimate(conn, {
      customerId: 'cust-1',
      propertyId: 'prop-merge',
      estimateId: 'est-pest-newer',
      estimateData: { inputs: { homeSqFt: 3500 } },
    });
    expect(res.status).toBe('updated');
    expect(prop.service_area_measurements.estimateSizing).toMatchObject({
      homeSqFt: 3500,
      turfSqFt: 9000,
      atticSqFt: 1800,
      sourceEstimateId: 'est-pest-newer',
    });

    // Backfill filters by CUSTOMER_STAGES and fills turfSqFt from an older lawn estimate without overwriting homeSqFt
    const freshProp = {
      id: 'prop-bf',
      customer_id: 'cust-2',
      is_primary: true,
      address_line1: '200 Oak St',
      city: 'Venice',
      state: 'FL',
      zip: '34285',
      service_area_measurements: {},
    };
    const estRows = [
      {
        id: 'est-newer-pest',
        customer_id: 'cust-2',
        property_id: 'prop-bf',
        address: '200 Oak St, Venice, FL 34285',
        estimate_data: { inputs: { homeSqFt: 4200 } },
      },
      {
        id: 'est-older-lawn',
        customer_id: 'cust-2',
        property_id: 'prop-bf',
        address: '200 Oak St, Venice, FL 34285',
        estimate_data: { inputs: { homeSqFt: 2400, measuredTurfSf: 11000 } },
      },
    ];
    let stageFilter = null;
    const bfConn = (table) => {
      const chain = {
        join: () => chain,
        whereNotNull: () => chain,
        where: () => chain,
        whereNull: () => chain,
        whereIn: (col, vals) => { if (col === 'c.pipeline_stage') stageFilter = vals; return chain; },
        orderBy: () => chain,
        limit: () => chain,
        forUpdate: () => chain,
        first: async () => freshProp,
        select: () => (table.startsWith('estimates') ? chain : Promise.resolve([freshProp])),
        update: async (patch) => {
          freshProp.service_area_measurements = JSON.parse(patch.service_area_measurements);
          return 1;
        },
        then: (resolve) => resolve(estRows),
      };
      return chain;
    };
    bfConn.fn = { now: () => 'NOW()' };
    bfConn.transaction = async (fn) => fn(bfConn);

    const bfStats = await backfillPropertySizing(bfConn, { apply: true });
    expect(stageFilter).toEqual(CUSTOMER_STAGES);
    expect(bfStats.updated).toBe(2);
    expect(freshProp.service_area_measurements.estimateSizing).toMatchObject({
      homeSqFt: 4200,
      turfSqFt: 11000,
    });
  });

  test('attachPropertySizing rejects cross-customer property_id references', async () => {
    const props = [
      {
        id: 'prop-cust-b',
        customer_id: 'cust-b',
        is_primary: true,
        address_line1: '500 Palm Way',
        city: 'Sarasota',
        zip: '34236',
        service_area_measurements: {
          addressKey: addressKey({ address_line1: '500 Palm Way', city: 'Sarasota', zip: '34236' }),
          estimateSizing: { homeSqFt: 6200, turfSqFt: 15000 },
        },
      },
    ];
    const mockConn = (table) => {
      const chain = {
        whereIn: () => chain,
        where: () => chain,
        select: async () => (table === 'customer_properties' ? props : []),
      };
      return chain;
    };

    const rowCustA = { customer_id: 'cust-a', property_id: 'prop-cust-b' };
    const rowCustB = { customer_id: 'cust-b', property_id: 'prop-cust-b' };
    await attachPropertySizing(mockConn, [rowCustA, rowCustB]);

    expect(rowCustA.property_sizing).toBeUndefined();
    expect(rowCustB.property_sizing).toEqual({ homeSqFt: 6200, turfSqFt: 15000 });
  });

  test('plannedWorkMinutes and evaluateArrivalPlacement preserve the 42m first-visit lawn allowance via is_new_visit', () => {
    const { placedVisitMinutes } = require('../services/scheduling/planning-minutes');
    const { evaluateArrivalPlacement, workDuration } = require('../services/scheduling/arrival-route');

    const prospectiveTarget = {
      id: 'new-lawn',
      technician_id: 'tech-1',
      lat: 27.3364,
      lng: -82.5307,
      window_start: '09:00:00',
      window_end: '10:00:00',
      estimated_duration_minutes: 60,
      service_type: 'Lawn Care',
      is_recurring: true,
      is_new_visit: true,
      property_sizing: { turfSqFt: 8000 },
    };

    expect(placedVisitMinutes(prospectiveTarget, 60)).toBe(42);
    expect(plannedWorkMinutes(prospectiveTarget)).toBe(42); // NOT 37m recurring lawn!
    expect(workDuration(prospectiveTarget)).toBe(42);

    // At 09:00 with a 09:40 boundary, 42m work overruns while 37m would have fit; 09:45 succeeds.
    const tightFit = evaluateArrivalPlacement(
      { target: prospectiveTarget, rows: [], date: '2035-03-08', grouped: false, prospective: true },
      { windowStart: '09:00', windowEnd: '10:00', durationMinutes: 60, bufferMinutes: 0, dayEndMin: 9 * 60 + 40 },
    );
    expect(tightFit.feasible).toBe(false);

    const exactFit = evaluateArrivalPlacement(
      { target: prospectiveTarget, rows: [], date: '2035-03-08', grouped: false, prospective: true },
      { windowStart: '09:00', windowEnd: '10:00', durationMinutes: 60, bufferMinutes: 0, dayEndMin: 9 * 60 + 45 },
    );
    expect(exactFit.feasible).toBe(true);
  });

  test('unsized monthly pest prospective stops still set is_new_visit so make-room and route-check plan 40m (not 25m)', () => {
    const { placedVisitMinutes } = require('../services/scheduling/planning-minutes');
    const { _internals: availInternals } = require('../services/estimate-slot-availability');

    const profileUnsized = {
      services: [{ service: 'pest_control', label: 'Monthly Pest Control Service' }],
      propertySizing: null,
    };
    const offerProspective = availInternals.prospectiveServiceFields(profileUnsized);
    const heldProspective = reservationInternals.heldProspectiveService({ service_type: 'Monthly Pest Control Service' }, null);
    const reserveProspective = reservationInternals.reserveProspectiveService(profileUnsized);

    for (const target of [offerProspective, heldProspective, reserveProspective]) {
      expect(target.is_new_visit).toBe(true);
      expect(target.property_sizing).toBeUndefined();
      expect(placedVisitMinutes(target, 60)).toBe(40);
      expect(plannedWorkMinutes(target)).toBe(40);
    }
  });

  test('estimate acceptance address mismatch rejects stale quote measurements when property address changed', async () => {
    const prop = {
      id: 'prop-1',
      customer_id: 'cust-1',
      is_primary: true,
      address_line1: '999 Renamed Blvd',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
      service_area_measurements: {},
    };
    let updates = 0;
    const conn = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => chain,
        first: async () => (table === 'customer_properties' ? prop : null),
        select: async () => (table === 'customer_properties' ? [prop] : []),
        update: async () => { updates += 1; return 1; },
      };
      return chain;
    };
    conn.fn = { now: () => 'NOW()' };
    conn.transaction = async (fn) => fn(conn);

    const res = await syncPropertySizingFromEstimate(conn, {
      customerId: 'cust-1',
      propertyId: 'prop-1',
      estimateId: 'est-old-addr',
      estimateData: { inputs: { homeSqFt: 4000 } },
      estimateAddress: '100 Old Pine Ave, Bradenton, FL 34205',
    });
    expect(res).toEqual({ status: 'skipped', reason: 'address_mismatch' });
    expect(updates).toBe(0);
  });

  test('attachPropertySizing resolves sizing and is_new_visit for customerless live holds via source_estimate_id', async () => {
    const queriedTables = [];
    const mockConn = (table) => {
      queriedTables.push(table);
      const chain = {
        whereIn: () => chain,
        select: () => chain,
        then: (resolve) => resolve(table === 'estimates'
          ? [{ id: 'est-hold-20k', estimate_data: { inputs: { measuredTurfSf: 20000 } } }]
          : []),
      };
      return chain;
    };

    const holdRow = {
      id: 'hold-20k',
      customer_id: null,
      source_estimate_id: 'est-hold-20k',
      service_type: 'Lawn Care',
      is_recurring: true,
      estimated_duration_minutes: 60,
    };
    await attachPropertySizing(mockConn, [holdRow]);

    expect(queriedTables).toEqual(['estimates', 'scheduled_services']);
    expect(holdRow.is_new_visit).toBe(true);
    expect(holdRow.property_sizing).toEqual({ turfSqFt: 20000 });
    expect(plannedWorkMinutes(holdRow)).toBe(78); // 73 on 20,000 sq ft + 5 newVisit, not the flat 25m!
  });

  test('displayed schedule simulations (stop-drive-legs + planned-blocks) advance next stop arrival by sized minutes', () => {
    const { attachPlannedBlocks } = require('../services/scheduling/planned-blocks');
    const lawnStop = {
      id: 'svc-lawn-20k',
      windowStart: '09:00',
      windowEnd: '10:00',
      status: 'confirmed',
      lat: 27.3364,
      lng: -82.5307,
      estimatedDuration: 60,
      rawEstimateMinutes: null,
      serviceTypeRaw: 'Lawn Care',
      isRecurring: true,
      propertySizing: { turfSqFt: 20000 },
    };
    const nextStop = {
      id: 'svc-next',
      windowStart: '09:00',
      windowEnd: '10:00',
      status: 'confirmed',
      lat: 27.3364,
      lng: -82.5307,
      estimatedDuration: 60,
      rawEstimateMinutes: null,
      serviceTypeRaw: 'Pest Control',
      isRecurring: true,
    };

    attachPlannedBlocks([lawnStop, nextStop], { departureMin: 5 * 60 });
    expect(lawnStop.plannedMinutes).toBe(73); // 20,000 sq ft, not the flat 25m!
    expect(nextStop.plannedArrivalMin).toBe(9 * 60 + 73);
  });

  test('auto-dispatch rowToDayStop preserves property_sizing and is_new_visit on live hold stops', () => {
    const { _internals: { rowToDayStop } } = require('../services/auto-dispatch/candidate-slots');
    const stop = rowToDayStop({
      id: 'hold-20k',
      window_start: '09:00:00',
      window_end: '10:00:00',
      service_type: 'Lawn Care',
      is_recurring: true,
      estimated_duration_minutes: 60,
      property_sizing: { turfSqFt: 20000 },
      is_new_visit: true,
    });
    expect(stop.property_sizing).toEqual({ turfSqFt: 20000 });
    expect(stop.is_new_visit).toBe(true);
    expect(plannedWorkMinutes(stop)).toBe(78);
  });

  test('attachPropertySizing preserves accepted-visit estimate sizing when property linkage is disabled', async () => {
    const estimates = [
      {
        id: 'est-accepted-20k',
        address: '100 Main St, Bradenton, FL 34205',
        estimate_data: { inputs: { measuredTurfSf: 20000 } },
      },
      {
        id: 'est-other-addr',
        address: '999 Far Rd, Venice, FL 34285',
        estimate_data: { inputs: { measuredTurfSf: 20000 } },
      },
    ];
    const mockConn = (table) => {
      const chain = {
        whereIn: () => chain,
        where: () => chain,
        select: () => chain,
        then: (resolve) => {
          if (table === 'customer_properties') return resolve([]);
          if (table === 'customers') return resolve([{ id: 'cust-1', address_line1: '100 Main St', city: 'Bradenton', zip: '34205' }]);
          if (table === 'estimates') return resolve(estimates);
          return resolve([]);
        },
      };
      return chain;
    };

    const matchedAccepted = {
      id: 'svc-acc-1',
      customer_id: 'cust-1',
      source_estimate_id: 'est-accepted-20k',
      service_type: 'Lawn Care',
      is_recurring: true,
    };
    const mismatchedAccepted = {
      id: 'svc-acc-2',
      customer_id: 'cust-1',
      source_estimate_id: 'est-other-addr',
      service_type: 'Lawn Care',
      is_recurring: true,
    };
    await attachPropertySizing(mockConn, [matchedAccepted, mismatchedAccepted]);

    expect(matchedAccepted.property_sizing).toEqual({ turfSqFt: 20000 });
    expect(matchedAccepted.is_new_visit).toBeUndefined();
    expect(plannedWorkMinutes(matchedAccepted)).toBe(73); // NOT 25m!
    expect(mismatchedAccepted.property_sizing).toBeUndefined();
  });

  test('extractEstimateSizing reads wizard engineInput and Admin V2 estimatedBedAreaSf, and syncPropertySizingFromEstimate isolates errors in a nested savepoint', async () => {
    expect(extractEstimateSizing({
      engineInput: { homeSqFt: 3800, measuredTurfSf: 6500 },
      engineRequest: { profile: { estimatedBedAreaSf: 1100 } },
    })).toEqual({
      homeSqFt: 3800,
      turfSqFt: 6500,
      bedSqFt: 1100,
    });

    let savepointCalls = 0;
    const trx = () => {
      throw Object.assign(new Error('relation missing'), { code: '42P01' });
    };
    trx.isTransaction = true;
    trx.transaction = async (fn) => {
      savepointCalls += 1;
      return fn(trx);
    };

    const res = await syncPropertySizingFromEstimate(trx, {
      customerId: 'cust-1',
      estimateData: { engineInput: { homeSqFt: 3800 } },
    });
    expect(savepointCalls).toBe(1);
    expect(res).toEqual({ status: 'error', reason: '42P01' });
  });

  test('attachPropertySizing fills missing fields from address-matched estimates while preserving property values and reviewed zeros', async () => {
    const addr = { address_line1: '100 Main St', city: 'Bradenton', zip: '34205' };
    const key = addressKey(addr);
    const propWithPalm = {
      id: 'prop-palm',
      customer_id: 'cust-1',
      is_primary: true,
      ...addr,
      palm_count: 4,
      service_area_measurements: { addressKey: key },
    };
    const propReviewedZero = {
      id: 'prop-zero',
      customer_id: 'cust-2',
      is_primary: true,
      ...addr,
      property_sqft: 0,
      service_area_measurements: {
        addressKey: key,
        areas: { lawn: { sqft: 0, source: 'field', reviewedAt: '2026-12-01', reviewedBy: 'tech-1' } },
      },
    };
    const mockConn = (table) => {
      const chain = {
        whereIn: () => chain,
        where: () => chain,
        select: () => chain,
        then: (resolve) => {
          if (table === 'customer_properties') return resolve([propWithPalm, propReviewedZero]);
          if (table === 'customers') return resolve([
            { id: 'cust-1', ...addr },
            { id: 'cust-2', ...addr },
          ]);
          if (table === 'estimates') {
            return resolve([{
              id: 'est-full',
              address: '100 Main St, Bradenton, FL 34205',
              estimate_data: { inputs: { homeSqFt: 3500, measuredTurfSf: 20000, palmCount: 2 } },
            }]);
          }
          return resolve([]);
        },
      };
      return chain;
    };

    const lawnWithPalmProp = {
      id: 'svc-1',
      customer_id: 'cust-1',
      property_id: 'prop-palm',
      source_estimate_id: 'est-full',
      service_type: 'Lawn Care',
      is_recurring: true,
    };
    const zeroLawnStop = {
      id: 'svc-2',
      customer_id: 'cust-2',
      property_id: 'prop-zero',
      source_estimate_id: 'est-full',
      service_type: 'Lawn Care',
      is_recurring: true,
    };
    await attachPropertySizing(mockConn, [lawnWithPalmProp, zeroLawnStop]);

    expect(lawnWithPalmProp.property_sizing).toEqual({
      palmCount: 4,
      homeSqFt: 3500,
      turfSqFt: 20000,
    });
    expect(plannedWorkMinutes(lawnWithPalmProp)).toBe(73); // 20,000 sq ft

    expect(zeroLawnStop.property_sizing).toEqual({
      homeSqFt: 3500,
      palmCount: 2,
    });
    expect(zeroLawnStop.property_sizing.turfSqFt).toBeUndefined();
    expect(plannedWorkMinutes(zeroLawnStop)).toBe(25); // reviewed 0 suppresses 20k estimate restore
  });

  test('partialAddressMatches reuses canonical street/unit/ZIP keys while enforcing unit and locality guards', async () => {
    const props = [
      {
        id: 'prop-st',
        customer_id: 'cust-1',
        is_primary: true,
        address_line1: '100 Pine St',
        address_line2: null,
        city: 'Bradenton',
        state: 'FL',
        zip: '34205',
        service_area_measurements: {},
      },
      {
        id: 'prop-ave',
        customer_id: 'cust-2',
        is_primary: true,
        address_line1: '61st Ave E',
        address_line2: 'Apt A',
        city: 'Bradenton',
        state: 'FL',
        zip: '34203',
        service_area_measurements: {},
      },
      {
        id: 'prop-ave-b',
        customer_id: 'cust-2',
        is_primary: false,
        address_line1: '61st Ave E',
        address_line2: 'Apt B',
        city: 'Bradenton',
        state: 'FL',
        zip: '34203',
        service_area_measurements: {},
      },
    ];
    let updatedId = null;
    const mockConn = (table) => {
      const state = { id: null };
      const chain = {
        where: (w) => { if (w?.id) state.id = w.id; return chain; },
        whereIn: () => chain,
        forUpdate: () => chain,
        first: async () => (table === 'customer_properties' ? props.find((p) => p.id === state.id) || null : null),
        select: async () => {
          if (table === 'customer_properties') return state.id ? props.filter((p) => p.id === state.id) : props;
          return [];
        },
        update: async () => { updatedId = state.id; return 1; },
      };
      return chain;
    };
    mockConn.fn = { now: () => 'NOW()' };
    mockConn.transaction = async (fn) => fn(mockConn);

    // Street-only suffix spelling mismatch ("100 Pine Street" vs stored "100 Pine St") now matches
    const streetVariant = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-var-1',
      estimateData: { inputs: { homeSqFt: 3200 } },
      estimateAddress: '100 Pine Street',
    });
    expect(streetVariant).toMatchObject({ status: 'updated', propertyId: 'prop-st' });
    expect(updatedId).toBe('prop-st');

    // Directional + unit equivalence ("61st Avenue East Unit A" vs "61st Ave E" + "Apt A") matches Apt A only
    const unitVariant = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-2',
      estimateId: 'est-var-2',
      estimateData: { inputs: { homeSqFt: 3400 } },
      estimateAddress: '61st Avenue East Unit A',
    });
    expect(unitVariant).toMatchObject({ status: 'updated', propertyId: 'prop-ave' });

    // Locality mismatch ("100 Pine Street, Sarasota, FL 34236") & unit conflict still reject
    const cityConflict = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-1',
      estimateId: 'est-bad-city',
      estimateData: { inputs: { homeSqFt: 3200 } },
      estimateAddress: '100 Pine Street, Sarasota, FL 34236',
    });
    expect(cityConflict).toEqual({ status: 'skipped', reason: 'address_mismatch' });

    const unitless = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-2',
      estimateId: 'est-bad-unit',
      estimateData: { inputs: { homeSqFt: 3400 } },
      estimateAddress: '61st Avenue East',
    });
    expect(unitless).toEqual({ status: 'skipped', reason: 'address_mismatch' });

    // Partial stamped service_address_* in attachPropertySizing also matches suffix variant
    props[0].service_area_measurements = {
      addressKey: addressKey(props[0]),
      estimateSizing: { homeSqFt: 3200 },
    };
    const rowStamped = { customer_id: 'cust-1', service_address_line1: '100 Pine Street' };
    await attachPropertySizing(mockConn, [rowStamped]);
    expect(rowStamped.property_sizing).toEqual({ homeSqFt: 3200 });
  });

  test('preserves first-visit is_new_visit on committed initial stop and prefers appointment palmTreatmentCount over later property quote', async () => {
    const props = [
      {
        id: 'prop-palm',
        customer_id: 'cust-palm',
        is_primary: true,
        address_line1: '10 Palm Ln',
        city: 'Sarasota',
        zip: '34236',
        service_area_measurements: {
          addressKey: addressKey({ address_line1: '10 Palm Ln', city: 'Sarasota', zip: '34236' }),
          estimateSizing: { turfSqFt: 8000, palmTreatmentCount: 2 },
        },
      },
    ];
    const estimates = [
      {
        id: 'est-palm-10',
        address: '10 Palm Ln, Sarasota, FL 34236',
        estimate_data: { inputs: { palmTreatmentCount: 10, measuredTurfSf: 8000 } },
      },
    ];
    const mockConn = (table) => {
      let inIds = null;
      const chain = {
        where: () => chain,
        whereIn: (_col, ids) => { inIds = ids; return chain; },
        select: async () => {
          if (table === 'customer_properties') return props;
          if (table === 'estimates') return estimates.filter((e) => !inIds || inIds.includes(e.id));
          return [];
        },
      };
      return chain;
    };

    const initialVisit = {
      id: 'svc-init',
      customer_id: 'cust-palm',
      property_id: 'prop-palm',
      source_estimate_id: 'est-palm-10',
      recurring_parent_id: null,
      is_recurring: true,
      is_callback: false,
      followup_included: false,
      service_type: 'Every 6 Weeks Lawn Care Service',
    };
    const recurringChild = {
      ...initialVisit,
      id: 'svc-child',
      recurring_parent_id: 'svc-init',
    };
    const callbackStop = {
      ...initialVisit,
      id: 'svc-cb',
      is_callback: true,
    };
    await attachPropertySizing(mockConn, [initialVisit, recurringChild, callbackStop]);

    expect(initialVisit.is_new_visit).toBe(true);
    expect(recurringChild.is_new_visit).toBeUndefined();
    expect(callbackStop.is_new_visit).toBeUndefined();
    expect(initialVisit.property_sizing.palmTreatmentCount).toBe(10);
    expect(initialVisit.property_sizing.turfSqFt).toBe(8000);
    expect(plannedWorkMinutes(initialVisit)).toBe(42);
    expect(plannedWorkMinutes(recurringChild)).toBe(37);
  });

  test('extractEstimateSizing reads automation.draftEstimateAutomation.engineInput and partialAddressMatches requires shared locality', async () => {
    const draftSizing = extractEstimateSizing({
      automation: {
        draftEstimateAutomation: {
          engineInput: { homeSqFt: 3500, measuredTurfSf: 8000, bedArea: 1500, palmTreatmentCount: 6 },
        },
      },
    });
    expect(draftSizing).toEqual({ homeSqFt: 3500, turfSqFt: 8000, bedSqFt: 1500, palmTreatmentCount: 6 });

    const prop = {
      id: 'prop-zip-only',
      customer_id: 'cust-loc',
      is_primary: true,
      address_line1: '123 Oak St',
      city: null,
      state: 'FL',
      zip: '34210',
      service_area_measurements: {},
    };
    const mockConn = (table) => {
      const chain = {
        where: () => chain,
        forUpdate: () => chain,
        first: async () => prop,
        select: async () => (table === 'customer_properties' ? [prop] : []),
        update: async () => 1,
      };
      return chain;
    };
    mockConn.fn = { now: () => 'NOW()' };
    mockConn.transaction = async (fn) => fn(mockConn);

    // City-only estimate against ZIP-only property has no shared locality -> skip
    const disjointLocality = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-loc',
      estimateId: 'est-city-only',
      estimateData: { inputs: { homeSqFt: 3000 } },
      estimateAddress: '123 Oak St, Sarasota, FL',
    });
    expect(disjointLocality).toEqual({ status: 'skipped', reason: 'address_mismatch' });

    // Shared ZIP matches cleanly
    const sharedZip = await syncPropertySizingFromEstimate(mockConn, {
      customerId: 'cust-loc',
      estimateId: 'est-zip-match',
      estimateData: { inputs: { homeSqFt: 3000 } },
      estimateAddress: '123 Oak St, Bradenton, FL 34210',
    });
    expect(sharedZip).toMatchObject({ status: 'updated', propertyId: 'prop-zip-only' });
  });

  test('keeps one flat time for each recurring pest cadence and for lawn while keeping first-visit buffers', () => {
    expect(SERVICE_TIME_STANDARDS.quarterlyPest).toEqual({ planMinutes: 30, workMinutes: 30 });
    expect(SERVICE_TIME_STANDARDS.biMonthlyPest).toEqual({ planMinutes: 27, workMinutes: 27 });
    expect(SERVICE_TIME_STANDARDS.monthlyPest).toEqual({ planMinutes: 25, workMinutes: 25 });
    expect(SERVICE_TIME_STANDARDS.recurringLawn).toEqual({ planMinutes: 25, workMinutes: 25 });
    expect(SERVICE_TIME_STANDARDS.lawnRound).toEqual({ planMinutes: 25, workMinutes: 25 });

    expect(sizedServiceMinutes('biMonthlyPest', { groundSqFt: 2500 }, { plan: true })).toBe(27);
    expect(sizedServiceMinutes('monthlyPest', { groundSqFt: 2500 }, { plan: true })).toBe(25);
    expect(sizedServiceMinutes('monthlyPest', { groundSqFt: 1200 }, { plan: true })).toBe(20);
    expect(newVisitMinutes('Lawn Care', 60)).toBe(30);
    expect(newVisitMinutes('Pest Control', 60, { homeSqFt: 2400 })).toBe(35);
    expect(plannedWorkMinutes({ service_type: 'One-Time Lawn Care Service', is_recurring: false })).toBe(25);
    expect(plannedWorkMinutes({ service_type: 'Bi-Monthly Pest Control Service', is_recurring: true })).toBe(27);
    expect(plannedWorkMinutes({ service_type: 'Monthly Pest Control Service', is_recurring: true })).toBe(25);
  });
});
