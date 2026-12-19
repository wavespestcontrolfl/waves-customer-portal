let mockDbHandler = () => { throw new Error('db handler not configured'); };

jest.mock('../models/db', () => {
  const mock = jest.fn((...args) => mockDbHandler(...args));
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql) => ({ __raw: sql }));
  return mock;
});
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  addressKey,
  applyVerifiedOverrides,
  attachFloodZoneToCachedLookup,
  attachWaterGisToCachedLookup,
  attachPixelTurfToCachedLookup,
  attachPixelTurfDiagToCachedLookup,
  getCachedLookup,
  getStoredPropertyDimensions,
  getVerifiedOverrides,
  markLookupAttempt,
  saveLookup,
  saveVerifiedOverride,
} = require('../services/property-lookup/lookup-cache');

// Chainable stand-in for the knex table builder, recording writes.
function fakeTable({ row = null, writes = [] } = {}) {
  const builder = {
    where() { return builder; },
    first: async () => row,
    update: async (payload) => { writes.push(['update', payload]); },
    insert(payload) {
      const done = Promise.resolve();
      return {
        onConflict: () => ({
          merge: async (mergePayload) => { writes.push(['upsert', payload, mergePayload]); },
        }),
        then: (...args) => { writes.push(['insert', payload]); return done.then(...args); },
        catch: (...args) => done.catch(...args),
      };
    },
  };
  return builder;
}

afterEach(() => {
  delete process.env.PROPERTY_LOOKUP_CACHE_DISABLED;
  delete process.env.PROPERTY_LOOKUP_CACHE_TTL_DAYS;
  mockDbHandler = () => { throw new Error('db handler not configured'); };
});

describe('addressKey', () => {
  it('hashes case/format variants of the same address identically', () => {
    const a = addressKey('4720 60th St W, Bradenton, FL 34210');
    const b = addressKey('4720 60TH ST W, bradenton, fl 34210');
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('distinguishes different addresses', () => {
    const a = addressKey('100 Main St, Venice, FL 34285');
    const b = addressKey('102 Main St, Venice, FL 34285');
    expect(a.hash).not.toBe(b.hash);
  });
});

describe('applyVerifiedOverrides', () => {
  function record() {
    return {
      squareFootage: 1348,
      lotSize: 10043,
      stories: 1,
      _fieldEvidence: {
        lotSize: {
          value: 10043,
          sourceType: 'county',
          fieldVerify: true,
          evidence: [{ field: 'lotSize', value: 10043, sourceType: 'county', sourceQuality: 100 }],
        },
      },
    };
  }

  it('verified value beats county and clears the fieldVerify nudge', () => {
    const rec = applyVerifiedOverrides(record(), {
      lotSize: { value: 12000, verifiedBy: 'Adam', verifiedAt: '2026-06-11T00:00:00Z' },
    });
    expect(rec.lotSize).toBe(12000);
    const evidence = rec._fieldEvidence.lotSize;
    expect(evidence.sourceType).toBe('verified');
    expect(evidence.sourceLabel).toBe('tech verified');
    expect(evidence.score).toBe(110);
    expect(evidence.fieldVerify).toBe(false);
    // Verifier identity stays in the DB row only — record-facing evidence
    // carries a generic 'tech' provider, because enriched.fieldEvidence flows
    // verbatim through the unauthenticated public estimator response.
    expect(evidence.winningProvider).toBe('tech');
    expect(JSON.stringify(rec._fieldEvidence)).not.toContain('Adam');
    // Prior county evidence preserved beneath the verified entry.
    expect(evidence.evidence[0].sourceType).toBe('verified');
    expect(evidence.evidence[1].sourceType).toBe('county');
    expect(rec._verifiedFields).toEqual(['lotSize']);
  });

  it('recomputes _dataQuality so the weak-data banner clears after verification', () => {
    const rec = record();
    rec._dataQuality = { level: 'low', fieldVerifyCount: 1 };
    applyVerifiedOverrides(rec, { lotSize: { value: 12000 } });
    expect(rec._dataQuality.fieldVerifyCount).toBe(0);
    expect(rec._dataQuality.verifyCriticalFields).toEqual([]);
  });

  it('ignores non-whitelisted fields and missing values', () => {
    const rec = applyVerifiedOverrides(record(), {
      ownerNames: { value: ['x'] },
      lotSize: { value: undefined },
    });
    expect(rec.lotSize).toBe(10043);
    expect(rec._verifiedFields).toBeUndefined();
  });

  it('passes through null record/overrides', () => {
    expect(applyVerifiedOverrides(null, { lotSize: { value: 1 } })).toBeNull();
    const rec = record();
    expect(applyVerifiedOverrides(rec, null)).toBe(rec);
  });
});

describe('unitCount joins the verified-override flow (codex P1 r4)', () => {
  const { sanitizeVerifiedValue } = require('../services/property-lookup/lookup-cache');

  it('sanitizes as a STRICT integer in the parser bound', () => {
    expect(sanitizeVerifiedValue('unitCount', 48)).toBe(48);
    expect(sanitizeVerifiedValue('unitCount', '48')).toBe(48);
    expect(sanitizeVerifiedValue('unitCount', '4-8')).toBeUndefined();
    expect(sanitizeVerifiedValue('unitCount', 4.5)).toBeUndefined();
    expect(sanitizeVerifiedValue('unitCount', 0)).toBeUndefined();
    expect(sanitizeVerifiedValue('unitCount', 2001)).toBeUndefined();
  });

  it('applyVerifiedOverrides folds a corrected count with tech-verified provenance', () => {
    const rec = applyVerifiedOverrides({
      unitCount: 48,
      _fieldEvidence: {
        unitCount: { value: 48, sourceType: 'web_listing', fieldVerify: true, evidence: [] },
      },
    }, { unitCount: { value: 1, verifiedAt: '2026-08-31T00:00:00Z' } });
    // A false multi-unit web count is now correctable: the verified 1
    // replaces the cached 48 and carries parcel-scoped provenance, so the
    // unit-address site-quote guard stops firing on the corrected address.
    expect(rec.unitCount).toBe(1);
    expect(rec._fieldEvidence.unitCount).toMatchObject({
      value: 1, sourceType: 'verified', fieldVerify: false,
    });
  });
});

describe('getCachedLookup', () => {
  const freshRow = {
    // _source 'county': records WITHOUT county evidence age out on the
    // short roll-miss TTL (tested below) — the base-TTL fixtures model the
    // common county-backed case.
    property_record: { squareFootage: 1348, lotSize: 10043, propertyType: 'Single Family', _source: 'county' },
    lat: '26.9897000',
    lng: '-82.1390000',
    data_saved_at: new Date(Date.now() - 3600000).toISOString(),
    expires_at: new Date(Date.now() + 86400000).toISOString(),
  };

  it('returns a fresh row', async () => {
    mockDbHandler = () => fakeTable({ row: freshRow });
    expect(await getCachedLookup('100 Main St, Venice, FL 34285')).toBe(freshRow);
  });

  it('returns null on expired rows, override-only stubs, and missing rows', async () => {
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, expires_at: new Date(Date.now() - 1000).toISOString() },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    mockDbHandler = () => fakeTable({ row: { property_record: null, expires_at: freshRow.expires_at } });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    mockDbHandler = () => fakeTable({ row: null });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    // No stored coordinates = no satellite regeneration = miss.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, lat: null, lng: null } });
    expect(await getCachedLookup('100 Main St')).toBeNull();
  });

  it('a verified override newer than the cached data invalidates the hit', async () => {
    const dataSavedAt = '2026-06-11T10:00:00Z';
    const olderVerify = { lotSize: { value: 12000, verifiedAt: '2026-06-11T09:00:00Z' } };
    const newerVerify = { lotSize: { value: 12000, verifiedAt: '2026-06-11T11:00:00Z' } };

    mockDbHandler = () => fakeTable({
      row: { ...freshRow, data_saved_at: dataSavedAt, verified_overrides: olderVerify },
    });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();

    mockDbHandler = () => fakeTable({
      row: { ...freshRow, data_saved_at: dataSavedAt, verified_overrides: newerVerify },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    // Rows that cannot prove data freshness fail toward the live lookup.
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, data_saved_at: null, verified_overrides: newerVerify },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();
  });

  it('invalidates pre-marker park rows outright (cached before the park guards)', async () => {
    // Cached while the GIS lane still retained park parcels: park-wide
    // dimensions under a hybrid source, park identity in _parcel, no
    // multiSitusParcel marker. hasCountyEvidence counts this as county
    // evidence, so only the outright invalidation catches it.
    const preMarkerPark = {
      squareFootage: 2800,
      lotSize: 200000,
      _source: 'hybrid',
      _parcel: { parcelId: '900000100', dorUseCode: '28', landUseDescription: 'Mobile Home Parks (1555)', residentialUnits: 226 },
    };
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: preMarkerPark } });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    // The same identity WITH the marker is a post-guard record — still a hit.
    const marked = { ...preMarkerPark, _raw: { multiSitusParcel: { situsCount: 226, parkConfirmed: true } } };
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: marked } });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();
  });

  it('roll-miss rows from an older county matcher (or before the marker) are a miss at once; county-backed rows are untouched', async () => {
    const { ROLL_MATCHER_VERSION } = require('../services/property-lookup/ai-property-lookup');
    const fresh = new Date(Date.now() - 3600000).toISOString();
    // No marker (cached before PR 3): miss, however fresh.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: { squareFootage: 1200, _source: 'ai' }, data_saved_at: fresh } });
    expect(await getCachedLookup('100 Main St')).toBeNull();
    // An older matcher: miss.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: { squareFootage: 1200, _source: 'ai', _rollMatcherVersion: '2026-09-01' }, data_saved_at: fresh } });
    expect(await getCachedLookup('100 Main St')).toBeNull();
    // A NEWER matcher (an overlapping deploy wrote it): accepted, never ping-ponged.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: { squareFootage: 1200, _source: 'ai', _rollMatcherVersion: '2099-01-01' }, data_saved_at: fresh } });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();
    // The current matcher: a hit inside the roll-miss TTL.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, property_record: { squareFootage: 1200, _source: 'ai', _rollMatcherVersion: ROLL_MATCHER_VERSION }, data_saved_at: fresh } });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();
    // A county-backed row carries no marker and is served as before.
    mockDbHandler = () => fakeTable({ row: { ...freshRow, data_saved_at: fresh } });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();
  });

  it('roll-miss rows (no county evidence) age out on the short TTL', async () => {
    const { ROLL_MATCHER_VERSION } = require('../services/property-lookup/ai-property-lookup');
    const aiOnly = { squareFootage: 1200, _source: 'ai', _rollMatcherVersion: ROLL_MATCHER_VERSION };
    const days = (n) => new Date(Date.now() - n * 86400000).toISOString();

    // Inside the short window → still a hit.
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, property_record: aiOnly, data_saved_at: days(5) },
    });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();

    // Past the short window — stored expires_at (180d) still says fresh,
    // but a re-run can now resolve the roll (multi-situs split), so miss.
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, property_record: aiOnly, data_saved_at: days(30) },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();

    // County-backed rows keep the base TTL at the same age.
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, data_saved_at: days(30) },
    });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();

    // No data timestamp = can't prove freshness — fail toward live lookup.
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, property_record: aiOnly, data_saved_at: null },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();
  });

  it('refreshes older incomplete county records, including records with a known build year', async () => {
    for (const missing of ['squareFootage', 'lotSize']) {
      const partial = { ...freshRow.property_record, yearBuilt: 2020, [missing]: null };
      mockDbHandler = () => fakeTable({ row: {
        ...freshRow, property_record: partial,
        data_saved_at: new Date(Date.now() - 30 * 86400000).toISOString(),
      } });
      expect(await getCachedLookup('100 Main St')).toBeNull();
    }
    // A condo's absent private lot is intentional and does not shorten TTL.
    mockDbHandler = () => fakeTable({ row: {
      ...freshRow, property_record: { ...freshRow.property_record, propertyType: 'Condo', lotSize: null },
      data_saved_at: new Date(Date.now() - 30 * 86400000).toISOString(),
    } });
    expect(await getCachedLookup('100 Main St')).toBeTruthy();
  });

  it('rejects old AI claims labeled as county evidence even inside the cache TTL', async () => {
    mockDbHandler = () => fakeTable({ row: {
      ...freshRow, property_record: { ...freshRow.property_record,
        _fieldEvidence: { squareFootage: { evidence: [{ provider: 'openai', sourceType: 'county' }] } },
      },
    } });
    expect(await getCachedLookup('100 Main St')).toBeNull();
  });

  it('kill switch disables reads but not override reads', async () => {
    process.env.PROPERTY_LOOKUP_CACHE_DISABLED = '1';
    mockDbHandler = () => fakeTable({
      row: { ...freshRow, verified_overrides: { lotSize: { value: 9 } } },
    });
    expect(await getCachedLookup('100 Main St')).toBeNull();
    expect(await getVerifiedOverrides('100 Main St')).toEqual({ lotSize: { value: 9 } });
  });

  it('fails open on db errors', async () => {
    mockDbHandler = () => { throw new Error('db down'); };
    expect(await getCachedLookup('100 Main St')).toBeNull();
    expect(await getVerifiedOverrides('100 Main St')).toBeNull();
  });

  // strict: for a caller that prices with nobody watching (the plan start
  // offer). To it, a failed read must not look like "no row" or "no
  // corrections": a cached home served without its corrections prices on
  // sizes staff already fixed.
  it('strict reads throw on a db error, with a code and no row text', async () => {
    // A PG error can quote the failing row, and a cache row holds a street address.
    mockDbHandler = () => { throw Object.assign(new Error('could not read row "100 Main St, Venice"'), { code: '57P01' }); };
    for (const read of [getCachedLookup, getVerifiedOverrides]) {
      const error = await read('100 Main St', { strict: true }).catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe('LOOKUP_CACHE_READ_FAILED');
      expect(error.causeCode).toBe('57P01');
      expect(error.message).not.toMatch(/Main St|Venice/);
    }
  });

  it('strict reads answer as the default reads do when the db answers', async () => {
    const overrides = { lotSize: { value: 9 } };
    mockDbHandler = () => fakeTable({ row: { ...freshRow, verified_overrides: overrides } });
    expect(await getCachedLookup('100 Main St', { strict: true })).toBeTruthy();
    expect(await getVerifiedOverrides('100 Main St', { strict: true })).toEqual(overrides);
    // No row and no corrections are answers, not failures.
    mockDbHandler = () => fakeTable({ row: null });
    expect(await getCachedLookup('100 Main St', { strict: true })).toBeNull();
    expect(await getVerifiedOverrides('100 Main St', { strict: true })).toBeNull();
  });

  it('stale-imagery-conflict rows age out on the SHORT TTL despite a long stored expiry', async () => {
    // The 33 prod rows poisoned before the guard shipped carry the 180-day
    // expires_at — the read-side short TTL is what actually refreshes them.
    const conflictRow = {
      ...freshRow,
      property_record: {
        squareFootage: 2362,
        propertyType: 'Single Family',
        stories: 2,
        lotSize: 6985,
        yearBuilt: new Date().getFullYear() - 1,
        // County-backed record: keeps main's roll-miss short TTL out of this
        // test's way so it isolates the stale-imagery TTL behavior.
        _source: 'county',
        _fieldEvidence: { squareFootage: { sourceType: 'county' }, yearBuilt: { sourceType: 'county' } },
      },
      ai_analysis: { estimatedTurfSf: 0, imperviousSurfacePercent: 0, estimatedBedAreaSf: 0 },
      expires_at: new Date(Date.now() + 180 * 86400000).toISOString(),
    };

    // Past the 21-day short TTL → miss, even though expires_at is months out.
    mockDbHandler = () => fakeTable({
      row: { ...conflictRow, data_saved_at: new Date(Date.now() - 30 * 86400000).toISOString() },
    });
    expect(await getCachedLookup('100 Sample Build Ct')).toBeNull();

    // Inside the short TTL → still a hit.
    mockDbHandler = () => fakeTable({
      row: { ...conflictRow, data_saved_at: new Date(Date.now() - 86400000).toISOString() },
    });
    expect(await getCachedLookup('100 Sample Build Ct')).toBeTruthy();

    // A normal completed-property row (impervious measured > 0) at the same
    // age keeps the standard TTL — no false eviction.
    mockDbHandler = () => fakeTable({
      row: {
        ...conflictRow,
        ai_analysis: { estimatedTurfSf: 0, imperviousSurfacePercent: 85 },
        data_saved_at: new Date(Date.now() - 30 * 86400000).toISOString(),
      },
    });
    expect(await getCachedLookup('100 Paved Ct')).toBeTruthy();
  });
});

describe('saveLookup', () => {
  const result = {
    propertyRecord: {
      county: 'Charlotte',
      squareFootage: 1348, lotSize: 10043, propertyType: 'Single Family',
      _parcel: { parcelId: '402217351013', county: 'Charlotte' },
      _aiProviders: ['charlotte_pao'],
    },
    aiAnalysis: { estimatedTurfSf: 6000 },
    enriched: { lotSqFt: 10043 },
    satellite: { lat: 26.9897, lng: -82.139 },
    meta: { lookupMs: 1234 },
  };

  it('upserts the full payload without touching verified_overrides', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('2965 Rock Creek Dr, Port Charlotte, FL 33948', result);
    expect(writes.length).toBe(1);
    const [kind, payload] = writes[0];
    expect(kind).toBe('upsert');
    expect(payload.parcel_id).toBe('402217351013');
    expect(payload.county).toBe('Charlotte');
    expect(payload.lat).toBe(26.9897);
    expect(payload.lookup_ms).toBe(1234);
    expect(payload.expires_at).toBeInstanceOf(Date);
    expect(payload.data_saved_at).toBeInstanceOf(Date);
    expect(payload).not.toHaveProperty('verified_overrides');
    expect(JSON.parse(payload.property_record).county).toBe('Charlotte');
  });

  it('stores the attempt id as payload_attempt_id; a save without one clears it', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', result, 'attempt-a');
    await saveLookup('100 Main St', result);
    expect(writes[0][1].payload_attempt_id).toBe('attempt-a');
    expect(writes[0][1].last_attempt_id).toBeUndefined();
    // The payload is replaced with unknown provenance: the old id must not vouch for it.
    expect(writes[1][1]).toHaveProperty('payload_attempt_id', null);
  });

  it('anchors data_saved_at to the lookup start, not the save time', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    const lookupStart = '2026-06-11T15:00:00.000Z';
    await saveLookup('100 Main St', {
      ...result,
      meta: { ...result.meta, timestamp: lookupStart },
    });
    // An override verified mid-lookup (after lookupStart) must compare as
    // NEWER than this so the next cache hit invalidates.
    expect(writes[0][1].data_saved_at.toISOString()).toBe(lookupStart);
  });

  it('writes the short roll-miss TTL for records without county evidence, and stamps the matcher version on them only', async () => {
    const { ROLL_MATCHER_VERSION } = require('../services/property-lookup/ai-property-lookup');
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', {
      ...result,
      propertyRecord: { county: '', _source: 'ai', _aiProviders: ['gemini'] },
    });
    const expiresMs = writes[0][1].expires_at.getTime() - Date.now();
    expect(expiresMs).toBeLessThanOrEqual(21 * 86400000);
    expect(expiresMs).toBeGreaterThan(20 * 86400000);
    expect(JSON.parse(writes[0][1].property_record)._rollMatcherVersion).toBe(ROLL_MATCHER_VERSION);
    // The caller's record object is not mutated, and a county-backed save carries no marker.
    const county = { squareFootage: 1348, _source: 'county', _parcel: { parcelId: '1' } };
    await saveLookup('100 Main St', { ...result, propertyRecord: county });
    expect(JSON.parse(writes[1][1].property_record)._rollMatcherVersion).toBeUndefined();
    expect(county._rollMatcherVersion).toBeUndefined();
  });

  it('never caches a failed lookup and respects the kill switch', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', { propertyRecord: null });
    expect(writes.length).toBe(0);

    process.env.PROPERTY_LOOKUP_CACHE_DISABLED = '1';
    await saveLookup('100 Main St', result);
    expect(writes.length).toBe(0);
  });

  it('never caches a partial lookup without geocoded coordinates', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', { ...result, satellite: null });
    await saveLookup('100 Main St', { ...result, satellite: { lat: null, lng: null } });
    expect(writes.length).toBe(0);
  });

  it('never caches a lookup whose vision pass failed (no aiAnalysis)', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', { ...result, aiAnalysis: null });
    expect(writes.length).toBe(0);
  });

  it('fails open on db errors', async () => {
    mockDbHandler = () => { throw new Error('db down'); };
    await expect(saveLookup('100 Main St', result)).resolves.toBeUndefined();
  });

  it('stores incomplete county measurements on the short TTL', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await saveLookup('100 Main St', {
      ...result, propertyRecord: { ...result.propertyRecord, squareFootage: null, yearBuilt: 2020 },
    });
    const ttl = writes[0][1].expires_at.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(20 * 86400000);
    expect(ttl).toBeLessThanOrEqual(21 * 86400000);
  });

  it('a stale-imagery-conflict save gets the short TTL, a normal save keeps the base TTL', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    const conflictResult = {
      ...result,
      propertyRecord: {
        ...result.propertyRecord,
        squareFootage: 2362,
        propertyType: 'Single Family',
        stories: 2,
        lotSize: 6985,
        yearBuilt: new Date().getFullYear() - 1,
        _fieldEvidence: { squareFootage: { sourceType: 'county' }, yearBuilt: { sourceType: 'county' } },
      },
      aiAnalysis: { estimatedTurfSf: 0, imperviousSurfacePercent: 0, estimatedBedAreaSf: 0 },
    };
    await saveLookup('100 Sample Build Ct, Parrish, FL 34219', conflictResult);
    await saveLookup('2965 Rock Creek Dr, Port Charlotte, FL 33948', result);

    const conflictExpiry = writes[0][1].expires_at.getTime() - Date.now();
    const normalExpiry = writes[1][1].expires_at.getTime() - Date.now();
    // Short (vacant-parcel) TTL = 21 days; base TTL = 180 days.
    expect(conflictExpiry).toBeLessThanOrEqual(21 * 86400000);
    expect(conflictExpiry).toBeGreaterThan(20 * 86400000);
    expect(normalExpiry).toBeGreaterThan(179 * 86400000);
  });
});

describe('saveVerifiedOverride', () => {
  it('upserts atomically via JSONB merge and returns the stored map', async () => {
    const writes = [];
    const storedRow = {
      verified_overrides: {
        stories: { value: 2 },
        lotSize: { value: 12000, verifiedBy: 'Adam' },
      },
    };
    mockDbHandler = () => fakeTable({ row: storedRow, writes });

    const merged = await saveVerifiedOverride('100 Main St', {
      lotSize: 12000,
      bogusField: 1,
      stories: '',
    }, 'Adam');

    // One atomic upsert — no read-modify-write that could drop a concurrent
    // request's fields.
    expect(writes.length).toBe(1);
    const [kind, insertPayload, mergePayload] = writes[0];
    expect(kind).toBe('upsert');
    expect(insertPayload.expires_at).toBeNull();
    expect(JSON.parse(insertPayload.verified_overrides).lotSize.value).toBe(12000);
    // The merge folds via Postgres JSONB || (existing || excluded).
    expect(mergePayload.verified_overrides.__raw).toContain('||');
    // Returned map comes from the post-upsert re-read (the true DB state).
    expect(merged).toBe(storedRow.verified_overrides);
  });

  it('sanity-bounds values before persisting (overrides never expire)', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ row: null, writes });

    const merged = await saveVerifiedOverride('100 Main St', {
      squareFootage: -5,
      // Above even the typo-guard ceiling (10M sqft ≈ 230 acres) — a
      // verified 40-acre ranch lot is a FACT and persists; this is not.
      lotSize: 99999999,
      // 90 is out of range even for a high-rise; single-digit story counts
      // are now VALID (mid-rise associations — codex P2 #2721).
      stories: 90,
      yearBuilt: 'next year',
      hasPool: 'yes',
      propertyType: 'Single Family',
    }, 'Adam');

    const stored = JSON.parse(writes[0][1].verified_overrides);
    expect(Object.keys(stored).sort()).toEqual(['hasPool', 'propertyType']);
    expect(stored.hasPool.value).toBe(true);
    expect(stored.propertyType.value).toBe('Single Family');
    expect(merged.hasPool.value).toBe(true);
  });

  it('normalizes enum fields to the canonical pricing values', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ row: null, writes });

    await saveVerifiedOverride('100 Main St', {
      constructionMaterial: 'wood frame',
      roofType: 'tile',
      foundationType: 'raised on pilings',
    }, 'Adam');

    const stored = JSON.parse(writes[0][1].verified_overrides);
    expect(stored.constructionMaterial.value).toBe('WOOD_FRAME');
    expect(stored.roofType.value).toBe('TILE');
    expect(stored.foundationType.value).toBe('RAISED');

    // Unrecognized enum values are dropped, never stored as junk.
    expect(await saveVerifiedOverride('100 Main St', { roofType: 'thatched bamboo' }, 'Adam')).toBeNull();
  });

  it('returns null when nothing verifiable (or nothing valid) was sent', async () => {
    mockDbHandler = () => fakeTable({});
    expect(await saveVerifiedOverride('100 Main St', { junk: 1 }, 'Adam')).toBeNull();
    expect(await saveVerifiedOverride('100 Main St', { stories: 0 }, 'Adam')).toBeNull();
  });
});

describe('attachFloodZoneToCachedLookup (#1698 backfill)', () => {
  test('atomic jsonb merge guarded on key absence — no read-modify-write', async () => {
    const calls = { wheres: [], whereRaws: [], updates: [] };
    mockDbHandler = () => ({
      where(criteria) { calls.wheres.push(criteria); return this; },
      whereNotNull(col) { calls.wheres.push({ notNull: col }); return this; },
      whereRaw(sql) { calls.whereRaws.push(sql); return this; },
      update: async (payload) => { calls.updates.push(payload); return 1; },
    });

    await attachFloodZoneToCachedLookup('123 Test St, Bradenton, FL', {
      floodZone: 'AE', floodZoneSubtype: null, sfha: true,
    });

    // Guard: only rows that do NOT already carry the key are touched.
    expect(calls.whereRaws.some((sql) => sql.includes("_floodZone"))).toBe(true);
    // Payload: a raw `||` merge (recorded by the db.raw mock), never a full
    // record rewrite — and the freshness anchors are deliberately untouched.
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0].property_record.__raw).toContain('||');
    expect(calls.updates[0].data_saved_at).toBeUndefined();
    expect(calls.updates[0].expires_at).toBeUndefined();
  });

  test('no-ops without a flood zone and never throws on db failure', async () => {
    mockDbHandler = () => { throw new Error('db down'); };
    await expect(attachFloodZoneToCachedLookup('x', null)).resolves.toBeUndefined();
    await expect(
      attachFloodZoneToCachedLookup('x', { floodZone: 'X', sfha: false }),
    ).resolves.toBeUndefined();
  });
});

describe('attachWaterGisToCachedLookup (SWFWMD 2023 backfill)', () => {
  test('atomic jsonb merge guarded on _waterGis absence without resetting freshness anchors', async () => {
    const calls = { whereRaws: [], updates: [] };
    mockDbHandler = () => ({
      where() { return this; },
      whereNotNull() { return this; },
      whereRaw(sql) { calls.whereRaws.push(sql); return this; },
      update: async (payload) => { calls.updates.push(payload); return 1; },
    });

    await attachWaterGisToCachedLookup('123 Test St, Bradenton, FL', {
      checked: true, nearWater: false, waterProximity: 'NONE', waterDistance: 'NONE', source: 'swfwmd_lulc_2023',
    });

    expect(calls.whereRaws.some((sql) => sql.includes('_waterGis'))).toBe(true);
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0].property_record.__raw).toContain('||');
    expect(calls.updates[0].data_saved_at).toBeUndefined();
    expect(calls.updates[0].expires_at).toBeUndefined();
  });
});

describe('markLookupAttempt attempt id', () => {
  it.each(['pending', 'cache_hit', 'no_parcel', 'error'])('stamps last_attempt_id on %s without touching the payload id', async (status) => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await markLookupAttempt('100 Main St', status, null, 'attempt-a');
    const [kind, insert, merge] = writes[0];
    expect(kind).toBe('upsert');
    expect(insert.last_attempt_id).toBe('attempt-a');
    expect(merge.last_attempt_id).toBe('attempt-a');
    expect(insert).not.toHaveProperty('payload_attempt_id');
    expect(merge).not.toHaveProperty('payload_attempt_id');
  });

  it('an unnamed attempt writes NULL rather than leaving the previous id behind', async () => {
    const writes = [];
    mockDbHandler = () => fakeTable({ writes });
    await markLookupAttempt('100 Main St', 'no_parcel');
    expect(writes[0][2]).toHaveProperty('last_attempt_id', null);
  });
});

describe('non-attempt writers leave attempt provenance alone', () => {
  it('sweep, evidence backfill and override saves never write either id', async () => {
    const { sweepStalePendingAttempts, attachPoolPermitsToCachedLookup } = require('../services/property-lookup/lookup-cache');
    const writes = [];
    mockDbHandler = () => ({
      where() { return this; },
      whereNotNull() { return this; },
      whereRaw() { return this; },
      first: async () => ({ verified_overrides: {} }),
      update: async (payload) => { writes.push(payload); return 1; },
      insert(payload) {
        return { onConflict: () => ({ merge: async (merge) => { writes.push(payload, merge); } }) };
      },
    });
    await sweepStalePendingAttempts();
    await attachPoolPermitsToCachedLookup('100 Main St', { hasPool: true });
    await saveVerifiedOverride('100 Main St', { stories: 2 }, 'Tech');
    expect(writes).toHaveLength(4);
    for (const w of writes) {
      expect(w).not.toHaveProperty('payload_attempt_id');
      expect(w).not.toHaveProperty('last_attempt_id');
    }
  });
});

describe('sweepStalePendingAttempts', () => {
  const { sweepStalePendingAttempts } = require('../services/property-lookup/lookup-cache');

  test('stamps only stale pending rows as interrupted, preserving last_attempt_at', async () => {
    const calls = { wheres: [], updates: [] };
    mockDbHandler = (table) => {
      expect(table).toBe('property_lookups');
      return {
        where(...args) { calls.wheres.push(args); return this; },
        update: async (payload) => { calls.updates.push(payload); return 2; },
      };
    };

    const stamped = await sweepStalePendingAttempts();

    expect(stamped).toBe(2);
    // Targets exactly: status 'pending' AND older than the in-flight ceiling.
    expect(calls.wheres[0]).toEqual(['last_attempt_status', 'pending']);
    expect(calls.wheres[1][0]).toBe('last_attempt_at');
    expect(calls.wheres[1][1]).toBe('<');
    expect(calls.wheres[1][2].__raw).toContain('interval');
    // Terminal stamp only — last_attempt_at keeps recording when the dead
    // attempt started, and attempt_count is not incremented (no new attempt).
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0].last_attempt_status).toBe('interrupted');
    expect(calls.updates[0].last_attempt_reason).toContain('process exited');
    expect(calls.updates[0].last_attempt_at).toBeUndefined();
    expect(calls.updates[0].attempt_count).toBeUndefined();
  });

  test('propagates db failure to the caller (the cron logs it)', async () => {
    mockDbHandler = () => { throw new Error('db down'); };
    await expect(sweepStalePendingAttempts()).rejects.toThrow('db down');
  });
});

describe('getStoredPropertyDimensions', () => {
  const safeRow = {
    enriched_snapshot: { homeSqFt: 2800, lotSqFt: 9500, footprintSqFt: 1900 },
    property_record: { squareFootage: 2800, lotSize: 9500, propertyType: 'Single Family', _source: 'county' },
    verified_overrides: { squareFootage: { value: 3100 } },
  };

  test('returns verified overrides + county snapshot when cache is enabled', async () => {
    mockDbHandler = () => fakeTable({ row: safeRow });
    await expect(getStoredPropertyDimensions('100 Oak St, Bradenton, FL 34210')).resolves.toEqual({
      homeSqFt: 3100,
      lotSqFt: 9500,
      footprintSqFt: 1900,
    });
  });

  test('honors PROPERTY_LOOKUP_CACHE_DISABLED by ignoring enriched_snapshot while keeping verified_overrides', async () => {
    process.env.PROPERTY_LOOKUP_CACHE_DISABLED = 'true';
    mockDbHandler = () => fakeTable({ row: safeRow });
    await expect(getStoredPropertyDimensions('100 Oak St, Bradenton, FL 34210')).resolves.toEqual({
      homeSqFt: 3100,
      lotSqFt: null,
      footprintSqFt: null,
    });

    mockDbHandler = () => fakeTable({ row: { ...safeRow, verified_overrides: null } });
    await expect(getStoredPropertyDimensions('100 Oak St, Bradenton, FL 34210')).resolves.toBeNull();
  });
});

describe('attachPixelTurfToCachedLookup & attachPixelTurfDiagToCachedLookup', () => {
  test('merges _pixelTurf, _pixelTurfDiag, and enriched_snapshot atomically while guarding measuredTurfSf and attemptId', async () => {
    const calls = { wheres: [], whereRaws: [], whereNotNulls: [], updates: [] };
    mockDbHandler = () => ({
      where(...args) { calls.wheres.push(args); return this; },
      whereNotNull(col) { calls.whereNotNulls.push(col); return this; },
      whereRaw(sql, bindings) { calls.whereRaws.push([sql, bindings]); return this; },
      update: async (payload) => { calls.updates.push(payload); return 1; },
    });

    const ok = await attachPixelTurfToCachedLookup(
      '100 Oak St, Bradenton, FL 34210',
      { version: '2025-gbdt-v1', totalSf: 5200, inLotSf: 4800, stripSf: 400 },
      {
        attemptId: 'att-42',
        diag: { status: 'ok', reason: 'deferred_saved' },
        enrichedPatch: { estimatedTurfSf: 5200, turfMethod: 'manatee_aerial_pixel' },
      },
    );

    expect(ok).toBe(true);
    expect(calls.whereNotNulls).toEqual(['property_record']);
    expect(calls.whereRaws).toEqual([[
      "(NOT (property_record \\? '_pixelTurf') OR (COALESCE(property_record->'_pixelTurf'->>'version', '') <> '' AND property_record->'_pixelTurf'->>'version' <> ?))",
      ['2025-gbdt-v1'],
    ]]);
    expect(calls.wheres).toContainEqual([{ payload_attempt_id: 'att-42' }]);
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0].property_record.__raw).toBe('property_record || ?::jsonb');
    expect(calls.updates[0].enriched_snapshot.__raw).toContain("COALESCE(verified_overrides, '{}'::jsonb) \\? 'measuredTurfSf'");
  });

  test('attachPixelTurfDiagToCachedLookup records attempt diagnostics via evidence helper', async () => {
    const calls = { wheres: [], whereNulls: [], whereRaws: [], updates: [] };
    mockDbHandler = () => ({
      where(...args) { calls.wheres.push(args); return this; },
      whereNull(col) { calls.whereNulls.push(col); return this; },
      whereNotNull() { return this; },
      whereRaw(sql) { calls.whereRaws.push(sql); return this; },
      update: async (payload) => { calls.updates.push(payload); return 1; },
    });

    await attachPixelTurfDiagToCachedLookup(
      '100 Oak St, Bradenton, FL 34210',
      { status: 'fallback', reason: 'fetch_failed:HTTP 503' },
      'att-42',
    );
    expect(calls.whereRaws).toEqual(['TRUE']);
    expect(calls.wheres).toContainEqual([{ payload_attempt_id: 'att-42' }]);
    expect(calls.updates).toHaveLength(1);
  });

  test('guards legacy null-attempt rows with payload_attempt_id IS NULL + data_saved_at and refuses unguarded writes', async () => {
    const calls = { wheres: [], whereNulls: [], updates: [] };
    mockDbHandler = () => ({
      where(...args) { calls.wheres.push(args); return this; },
      whereNull(col) { calls.whereNulls.push(col); return this; },
      whereNotNull() { return this; },
      whereRaw() { return this; },
      update: async (payload) => { calls.updates.push(payload); return 1; },
    });

    const unguarded = await attachPixelTurfToCachedLookup(
      '100 Oak St, Bradenton, FL 34210',
      { version: '2025-gbdt-v1', totalSf: 5200 },
      {},
    );
    expect(unguarded).toBe(false);
    await attachPixelTurfDiagToCachedLookup(
      '100 Oak St, Bradenton, FL 34210',
      { status: 'fallback', reason: 'timeout' },
      null,
    );
    expect(calls.updates).toHaveLength(0);

    const legacyOk = await attachPixelTurfToCachedLookup(
      '100 Oak St, Bradenton, FL 34210',
      { version: '2025-gbdt-v1', totalSf: 5200 },
      { attemptId: null, dataSavedAt: '2026-12-01T12:00:00.000Z' },
    );
    expect(legacyOk).toBe(true);
    expect(calls.whereNulls).toContain('payload_attempt_id');
    expect(calls.wheres).toContainEqual([{ data_saved_at: '2026-12-01T12:00:00.000Z' }]);
  });
});
