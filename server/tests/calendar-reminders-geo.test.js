'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  cleanReminderAddressForGeocode,
  resolveReminderPin,
  geocodeAndStoreReminderPin,
  scheduleReminderGeocode,
} = require('../services/calendar-reminders-geo');

const TAX_COLLECTOR = { lat: 27.4702174, lng: -82.5694379 };

describe('calendar-reminders-geo ($0 free pin resolution + CAS guard)', () => {
  test('prefers Manatee/Sarasota County GIS when available and makes zero HTTP calls', async () => {
    const fetchImpl = jest.fn();
    const countyLotPinForAddress = jest.fn(async () => ({ lat: 27.3912, lng: -82.4511 }));
    const out = await resolveReminderPin('8009 Bounty Lane, Bradenton, FL 34202', {
      countyLotPinForAddress,
      fetchImpl,
    });
    expect(out).toEqual({
      pin: { lat: 27.3912, lng: -82.4511, source: 'county' },
      definitive: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('strips parenthetical instructions and resolves via US Census without touching Google', async () => {
    const cleaned = cleanReminderAddressForGeocode(
      '904 301 Blvd W, Bradenton, FL 34205 (DL Branch; East Manatee 10705 Technology Ter does not handle DL/FR holds)',
    );
    expect(cleaned).toEqual({
      full: '904 301 Blvd W, Bradenton, FL 34205',
      line1: '904 301 Blvd W',
      zip: '34205',
    });

    const fetchedUrls = [];
    const fetchImpl = jest.fn(async (url) => {
      fetchedUrls.push(url);
      return {
        ok: true,
        json: async () => ({
          result: {
            addressMatches: [{
              matchedAddress: '904 301 BLVD W, BRADENTON, FL, 34205',
              coordinates: { y: TAX_COLLECTOR.lat, x: TAX_COLLECTOR.lng },
              addressComponents: { zip: '34205' },
            }],
          },
        }),
      };
    });

    const out = await resolveReminderPin(
      '904 301 Blvd W, Bradenton, FL 34205 (DL Branch; extra note)',
      { countyLotPinForAddress: jest.fn(async () => null), fetchImpl },
    );
    expect(out).toEqual({
      pin: { lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng, source: 'census' },
      definitive: true,
    });
    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain('geocoding.geo.census.gov');
    expect(fetchedUrls[0]).not.toContain('googleapis.com');
    expect(fetchedUrls[0]).not.toContain('DL%20Branch');
  });

  test('rejects coordinates outside the Waves service-area bounding box', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        result: {
          addressMatches: [{
            coordinates: { y: 40.7128, x: -74.006 },
            addressComponents: { zip: '10001' },
          }],
        },
      }),
    }));
    const out = await resolveReminderPin('123 Fake St, New York, NY 10001', {
      countyLotPinForAddress: jest.fn(async () => null),
      fetchImpl,
    });
    expect(out).toEqual({ pin: null, definitive: true });
  });

  test('transient Census failure leaves geocode_attempted_at unset (not definitive)', async () => {
    const updateCalls = [];
    const fakeConn = () => ({
      where() { return this; },
      update(patch) { updateCalls.push(patch); return Promise.resolve(1); },
    });
    const out = await geocodeAndStoreReminderPin({
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
      conn: fakeConn,
      resolver: async () => ({ pin: null, definitive: false }),
    });
    expect(out).toBeNull();
    expect(updateCalls).toHaveLength(0);
  });

  test('CAS guard prevents stale geocode from overwriting a concurrently edited address', async () => {
    const whereCalls = [];
    const fakeConn = () => ({
      where(cond) {
        whereCalls.push(cond);
        return this;
      },
      update: async () => 0,
    });
    const res = await geocodeAndStoreReminderPin({
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
      conn: fakeConn,
      resolver: async () => ({ pin: { lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng, source: 'census' }, definitive: true }),
    });
    expect(res).toBeNull();
    expect(whereCalls).toEqual([{
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
    }]);
  });

  test('ignores leading 5-digit house numbers when extracting ZIP code', () => {
    const cleaned = cleanReminderAddressForGeocode('12345 Main St, Bradenton, FL 34202');
    expect(cleaned).toEqual({
      full: '12345 Main St, Bradenton, FL 34202',
      line1: '12345 Main St',
      zip: '34202',
    });
  });

  test('rejects ambiguous multiple Census matches and contradicting ZIPs', async () => {
    const ambiguous = await resolveReminderPin('100 Oak St, Bradenton, FL 34205', {
      countyLotPinForAddress: jest.fn(async () => null),
      fetchImpl: jest.fn(async () => ({
        ok: true,
        json: async () => ({
          result: {
            addressMatches: [
              { coordinates: { y: 27.47, x: -82.56 }, addressComponents: { zip: '34205' } },
              { coordinates: { y: 27.48, x: -82.57 }, addressComponents: { zip: '34205' } },
            ],
          },
        }),
      })),
    });
    expect(ambiguous).toEqual({ pin: null, definitive: true });

    const wrongZip = await resolveReminderPin('100 Oak St, Bradenton, FL 34205', {
      countyLotPinForAddress: jest.fn(async () => null),
      fetchImpl: jest.fn(async () => ({
        ok: true,
        json: async () => ({
          result: {
            addressMatches: [
              { coordinates: { y: 27.38, x: -82.45 }, addressComponents: { zip: '34202' } },
            ],
          },
        }),
      })),
    });
    expect(wrongZip).toEqual({ pin: null, definitive: true });
  });

  test('preserves transient Census HTTP 503 after a county miss (never marks definitive)', async () => {
    const res = await resolveReminderPin('904 301 Blvd W, Bradenton, FL 34205', {
      countyLotPinForAddress: jest.fn(async () => null),
      fetchImpl: jest.fn(async () => ({ ok: false, status: 503 })),
    });
    expect(res).toEqual({ pin: null, definitive: false });
  });

  test('strips gate codes, reverse-order combos, and lock box instructions before calling external Census geocoder', async () => {
    const fetchedUrls = [];
    const mockFetch = jest.fn(async (url) => {
      fetchedUrls.push(url);
      return { ok: true, json: async () => ({ result: { addressMatches: [] } }) };
    });
    await resolveReminderPin('904 301 Blvd W, Bradenton, FL 34205 gate code #4821 call Adam', {
      countyLotPinForAddress: jest.fn(async () => null),
      fetchImpl: mockFetch,
    });
    expect(fetchedUrls).toHaveLength(1);
    const sentAddress = new URL(fetchedUrls[0]).searchParams.get('address');
    expect(sentAddress).toBe('904 301 Blvd W, Bradenton, FL 34205');
    expect(sentAddress).not.toMatch(/4821|gate|code|adam/i);

    // Un-ZIPped strings with garage combos, reverse-order 5-digit codes, or lock box instructions MUST NOT hit Census at all
    for (const unsafe of [
      '123 Example St, garage combo 4821',
      '123 Example St, 4821 garage combo',
      '123 Example St, 48219 gate code',
      '123 Example St, lock box 9912',
      '123 Example St, side gate pin 7744',
      'Gate #4821 behind oak tree',
    ]) {
      expect(cleanReminderAddressForGeocode(unsafe)).toBeNull();
      const res = await resolveReminderPin(unsafe, {
        countyLotPinForAddress: jest.fn(async () => null),
        fetchImpl: mockFetch,
      });
      expect(res).toEqual({ pin: null, definitive: true });
    }
    expect(fetchedUrls).toHaveLength(1);

    // Comma-free addresses must not duplicate city/state/ZIP
    const commaFree = cleanReminderAddressForGeocode('12345 Main St Bradenton FL 34202');
    expect(commaFree).toEqual({
      full: '12345 Main St, Bradenton, FL 34202',
      line1: '12345 Main St',
      zip: '34202',
    });

    // Street names containing words like "Gate" (e.g. Golden Gate Point, Sarasota) must be preserved
    const goldenGate = cleanReminderAddressForGeocode('123 Golden Gate Point, Sarasota, FL 34236');
    expect(goldenGate).toEqual({
      full: '123 Golden Gate Pt, Sarasota, FL 34236',
      line1: '123 Golden Gate Pt',
      zip: '34236',
    });
  });

  test('scheduleReminderGeocode retries transient failures with address-equality CAS guard', async () => {
    let attempts = 0;
    const updates = [];
    const fakeConn = () => ({
      where(cond) { this._cond = cond; return this; },
      whereNull() { return this; },
      update(patch) { updates.push({ cond: this._cond, patch }); return Promise.resolve(1); },
    });
    const resolver = jest.fn(async () => {
      attempts += 1;
      if (attempts === 1) return { pin: null, definitive: false };
      return { pin: { lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng, source: 'census' }, definitive: true };
    });
    scheduleReminderGeocode({
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
      conn: fakeConn,
      resolver,
      retryDelaysMs: [10],
    });
    for (let i = 0; i < 400 && !(updates.length); i += 1) await new Promise((r) => { setTimeout(r, 25); });
    expect(attempts).toBe(2);
    expect(updates).toHaveLength(1);
    expect(updates[0].cond).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
    });
    expect(updates[0].patch).toMatchObject({ lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng });
  });

  test('county GIS outage followed by empty Census stays non-definitive for retry', async () => {
    const res = await resolveReminderPin('904 301 Blvd W, Bradenton, FL 34205', {
      countyLotPinForAddress: jest.fn(async () => { throw new Error('ETIMEDOUT'); }),
      fetchImpl: jest.fn(async () => ({ ok: true, json: async () => ({ result: { addressMatches: [] } }) })),
    });
    expect(res).toEqual({ pin: null, definitive: false });
  });

  test('no-match write guards whereNull(lat, lng) so an overlapping miss never erases a resolved pin', async () => {
    const whereNullCols = [];
    const fakeConn = () => ({
      where() { return this; },
      whereNull(col) { whereNullCols.push(col); return this; },
      update: async () => 0,
    });
    const out = await geocodeAndStoreReminderPin({
      id: '11111111-1111-4111-8111-111111111111',
      address: '904 301 Blvd W, Bradenton, FL 34205',
      conn: fakeConn,
      resolver: async () => ({ pin: null, definitive: true }),
    });
    expect(out).toBeNull();
    expect(whereNullCols).toEqual(['lat', 'lng']);
  });
});
