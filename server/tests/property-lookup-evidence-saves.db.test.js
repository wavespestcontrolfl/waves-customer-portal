/**
 * Each fact found when a saved property lookup is opened again is saved on
 * that row, against a real database: a mocked query builder accepted SQL that
 * Postgres refused (42601), so four of these saves failed unseen.
 * Synthetic row, removed afterwards; self-skips without DATABASE_URL.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const crypto = require('crypto');
const logger = require('../services/logger');
const cache = require('../services/property-lookup/lookup-cache');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('facts saved on a stored lookup', () => {
  const address = `${crypto.randomInt(10000, 99999)} Fixture ${crypto.randomUUID().slice(0, 8)} Loop, Testville, FL 00000`;
  const { hash, normalizedAddress } = cache.addressKey(address);
  const savedAt = new Date('2026-01-02T03:04:05Z');
  const day = 24 * 60 * 60 * 1000;
  let db;
  const row = () => db('property_lookups').where({ address_hash: hash }).first();
  const remove = () => db('property_lookups').where({ address_hash: hash }).del();

  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.clearAllMocks();
    await remove();
    await db('property_lookups').insert({
      address_hash: hash, normalized_address: normalizedAddress, property_record: JSON.stringify({ lotSize: 9000 }),
      data_saved_at: savedAt, expires_at: new Date(Date.now() + day),
    });
  });
  afterAll(async () => { await remove(); await db.destroy(); });

  it.each([
    ['_floodZone', cache.attachFloodZoneToCachedLookup],
    ['_waterGis', cache.attachWaterGisToCachedLookup],
    ['_poolPermits', cache.attachPoolPermitsToCachedLookup],
    ['_addressAudit', cache.attachAddressAuditToCachedLookup],
  ])('%s is saved once and never replaced', async (key, attach) => {
    await attach(address, { read: 'first' });
    await attach(address, { read: 'second' });
    const saved = await row();
    expect(saved.property_record).toEqual({ lotSize: 9000, [key]: { read: 'first' } });
    expect(new Date(saved.data_saved_at)).toEqual(savedAt);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a lawn size is stored on the lookup it was measured for, and found again by its lot', async () => {
    const parcel = { parcelId: `T${crypto.randomUUID().slice(0, 12)}`, county: 'Sarasota', polygon: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
    const reading = { status: 'ok', version: 'test-1', totalSf: 5400, yearBuilt: 2005, lookupLotSqFt: 9000 };
    process.env.GATE_LAWN_HEIGHT_RECORD = 'true';
    await cache.saveLookup(address, {
      propertyRecord: { _parcel: parcel, county: 'Sarasota', _lawnHeight: reading }, aiAnalysis: {}, satellite: { lat: 1, lng: 1 },
      enriched: { propertyType: 'Single Family', yearBuilt: 2005, estimatedTurfSf: 7000, turfSource: 'vision' }, meta: { timestamp: savedAt.toISOString() },
    }, crypto.randomUUID());
    delete process.env.GATE_LAWN_HEIGHT_RECORD;
    const stored = { ...reading, todaySf: 7000, todaySource: 'vision' };
    // The size is put on the saved lookup in the background.
    for (let i = 0; i < 400 && !(await row()).property_record._lawnHeight?.todaySource; i += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
    expect((await row()).property_record._lawnHeight).toEqual(stored);
    expect(await cache.getStoredLawnHeight(parcel, 'test-1')).toEqual(stored);
    expect(await cache.getStoredLawnHeight(parcel, 'test-2')).toBeUndefined();
    expect(await cache.getStoredLawnHeight({ ...parcel, county: 'Manatee' }, 'test-1')).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['_commercialSuiteSize', cache.attachCommercialSuiteSizeToCachedLookup, { value: 1200 }],
    ['_permitBuildingFacts', cache.attachPermitBuildingFactsToCachedLookup, { conditionedSqft: 2314 }],
    ['_permitLiveStatus', cache.attachPermitLiveStatusToCachedLookup, { outcome: 'found' }],
  ])('%s is saved', async (key, attach, value) => {
    await attach(address, value);
    expect((await row()).property_record[key]).toEqual(value);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('the saves tied to one lookup attempt are accepted too', async () => {
    const attemptId = crypto.randomUUID();
    await db('property_lookups').where({ address_hash: hash }).update({ payload_attempt_id: attemptId });
    await cache.attachPixelTurfShadowToCachedLookup(address, { status: 'ok' }, attemptId);
    await cache.attachPixelTurfDiagToCachedLookup(address, { status: 'ok' }, attemptId);
    expect(await cache.attachPixelTurfToCachedLookup(address, { version: '1' }, { attemptId })).toBe(true);
    expect((await row()).property_record).toMatchObject({ _pixelTurfShadow: { status: 'ok' }, _pixelTurfDiag: { status: 'ok' }, _pixelTurf: { version: '1' } });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
