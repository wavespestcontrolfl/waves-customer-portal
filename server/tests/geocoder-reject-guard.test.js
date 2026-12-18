// GOOGLE key must exist before geocoder.js is required — it captures the env at module load.
process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || 'test-key';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const { rejectGeocodeResult, geocodeAddressWithStatus } = require('../services/geocoder');
const { isInServiceAreaBox, isInServiceAreaCoarseBox, SERVICE_AREA_BOUNDS } = require('../services/service-area');

const rooftop = (lat, lng, extra = {}) => ({
  types: ['street_address'],
  geometry: { location: { lat, lng }, location_type: 'ROOFTOP' },
  ...extra,
});

describe('isInServiceAreaBox', () => {
  test('inside the DeSoto rectangle the county name wins; ZIP is the fallback; no evidence fails closed', () => {
    const arcadia = [27.2159, -81.8584];
    expect(isInServiceAreaBox(...arcadia, { county: 'DeSoto County' })).toBe(false);
    expect(isInServiceAreaBox(...arcadia, { county: 'Sarasota County' })).toBe(true);
    expect(isInServiceAreaBox(...arcadia, { county: 'Manatee' })).toBe(true);
    expect(isInServiceAreaBox(...arcadia, { county: 'Charlotte' })).toBe(true);
    // A known county beats a served-looking ZIP too.
    expect(isInServiceAreaBox(...arcadia, { county: 'DeSoto', zip: '34240' })).toBe(false);
    expect(isInServiceAreaBox(...arcadia, { zip: '34240' })).toBe(true); // served ZIP, no county
    expect(isInServiceAreaBox(...arcadia, { zip: '34266' })).toBe(false); // DeSoto ZIP is not mapped
    expect(isInServiceAreaBox(...arcadia, {})).toBe(false);
    // Outside the rectangle the evidence is ignored.
    expect(isInServiceAreaBox(27.4989, -82.5748, { county: 'DeSoto' })).toBe(true);
    expect(isInServiceAreaCoarseBox(...arcadia)).toBe(true);
  });

  test('rejectGeocodeResult: a Sarasota-county result in the rectangle passes; a DeSoto one is rejected', () => {
    const inRect = (county, zip) => rooftop(27.2159, -81.8584, {
      address_components: [
        { long_name: county, types: ['administrative_area_level_2'] },
        { long_name: zip, types: ['postal_code'] },
      ],
    });
    expect(rejectGeocodeResult(inRect('Sarasota County', '34240'))).toBeNull();
    expect(rejectGeocodeResult(inRect('DeSoto County', '34266'))).toBe('outside_service_area');
    expect(rejectGeocodeResult(rooftop(27.2159, -81.8584))).toBe('outside_service_area');
  });

  test('DeSoto County (Arcadia) is excluded; neighbouring served towns stay in', () => {
    expect(isInServiceAreaBox(27.2159, -81.8584)).toBe(false); // Arcadia
    expect(isInServiceAreaBox('27.2159', '-81.8584')).toBe(false);
    expect(isInServiceAreaBox(27.35, -82.15)).toBe(true); // Myakka City
    expect(isInServiceAreaBox(27.04, -82.2)).toBe(true); // North Port
    expect(isInServiceAreaBox(26.93, -82.05)).toBe(true); // Punta Gorda
    expect(isInServiceAreaBox(27.57, -82.43)).toBe(true); // Parrish
  });

  test('Bradenton is in, Fort Worth / Ontario / a half-set pair are out', () => {
    expect(isInServiceAreaBox(27.4989, -82.5748)).toBe(true);
    expect(isInServiceAreaBox('27.4989', '-82.5748')).toBe(true);
    // Manatee northern edge stays inside the box; South Hillsborough sits north
    // of latMax 27.66 (owner ruling 2026-12-17: furthest north is Palmetto/Parrish/Duette).
    expect(isInServiceAreaBox(27.639, -82.469)).toBe(true); // Northernmost Palmetto
    expect(isInServiceAreaBox(27.589, -82.129)).toBe(true); // Duette
    expect(isInServiceAreaBox(27.886, -82.326)).toBe(false); // Riverview
    expect(isInServiceAreaBox(27.853, -82.383)).toBe(false); // Gibsonton
    expect(isInServiceAreaBox(27.771, -82.407)).toBe(false); // Apollo Beach
    expect(isInServiceAreaBox(32.7555, -97.3308)).toBe(false);
    expect(isInServiceAreaBox(43.65, -79.38)).toBe(false);
    expect(isInServiceAreaBox(27.4989, null)).toBe(false);
    expect(isInServiceAreaBox(undefined, undefined)).toBe(false);
    expect(isInServiceAreaBox(NaN, -82.5)).toBe(false);
  });

  test('edges are inclusive', () => {
    expect(isInServiceAreaBox(SERVICE_AREA_BOUNDS.latMin, SERVICE_AREA_BOUNDS.lngMax)).toBe(true);
    expect(isInServiceAreaBox(SERVICE_AREA_BOUNDS.latMax, SERVICE_AREA_BOUNDS.lngMin)).toBe(true);
  });
});

describe('rejectGeocodeResult', () => {
  test('accepts a rooftop, range-interpolated, premise or subpremise hit inside the box', () => {
    expect(rejectGeocodeResult(rooftop(27.34, -82.53))).toBeNull();
    expect(rejectGeocodeResult({
      types: ['route'],
      geometry: { location: { lat: 27.34, lng: -82.53 }, location_type: 'RANGE_INTERPOLATED' },
    })).toBeNull();
    expect(rejectGeocodeResult({
      types: ['premise'],
      geometry: { location: { lat: 27.34, lng: -82.53 }, location_type: 'GEOMETRIC_CENTER' },
    })).toBeNull();
    expect(rejectGeocodeResult({
      types: ['subpremise'],
      geometry: { location: { lat: 27.34, lng: -82.53 }, location_type: 'GEOMETRIC_CENTER' },
    })).toBeNull();
  });

  test('rejects the shapes that put false coordinates on customer rows', () => {
    // "4696" → a New Zealand postal code
    expect(rejectGeocodeResult({
      types: ['postal_code'],
      geometry: { location: { lat: -39.43, lng: 175.28 }, location_type: 'APPROXIMATE' },
    })).toBe('coarse_result:postal_code');
    // ZIP centroid returned as a partial match
    expect(rejectGeocodeResult(rooftop(27.34, -82.53, { partial_match: true }))).toBe('partial_match');
    // "Venice" with no state → Venice, Ontario (locality)
    expect(rejectGeocodeResult({
      types: ['locality', 'political'],
      geometry: { location: { lat: 43.65, lng: -79.38 }, location_type: 'APPROXIMATE' },
    })).toBe('coarse_result:locality|political');
    // snowbird mailing address → a real rooftop in Fort Worth
    expect(rejectGeocodeResult(rooftop(32.7555, -97.3308))).toBe('outside_service_area');
    expect(rejectGeocodeResult({ types: [] , geometry: { location: { lat: 27.3, lng: -82.5 } } })).toBe('coarse_result:unknown');
    expect(rejectGeocodeResult(null)).toBe('no_location');
    expect(rejectGeocodeResult({ types: ['street_address'], geometry: {} })).toBe('no_location');
  });
});

describe('geocodeAddressWithStatus with a rejected result', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  test('a rejected geocode is a permanent null, memoized, and never returned as a coordinate', async () => {
    const payload = { status: 'OK', results: [rooftop(32.7555, -97.3308)] };
    global.fetch = jest.fn(async () => ({ json: async () => payload }));

    const first = await geocodeAddressWithStatus('100 Main St, Fort Worth, TX 76102');
    expect(first).toEqual({ location: null, permanent: true, reason: 'outside_service_area' });

    const second = await geocodeAddressWithStatus('100 Main St, Fort Worth, TX 76102');
    expect(second).toEqual({ location: null, permanent: true, reason: 'outside_service_area' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a venue caller opts out of the guard and shares the memo with the guarded path', async () => {
    // A Tampa point of interest: outside the customer box and not street-level.
    const venue = {
      types: ['establishment', 'point_of_interest'],
      geometry: { location: { lat: 27.9506, lng: -82.4572 }, location_type: 'GEOMETRIC_CENTER' },
    };
    global.fetch = jest.fn(async () => ({ json: async () => ({ status: 'OK', results: [venue] }) }));

    const asVenue = await geocodeAddressWithStatus('Curtis Hixon Park, Tampa, FL', { serviceAddress: false });
    expect(asVenue).toEqual({ location: { lat: 27.9506, lng: -82.4572 }, permanent: false });

    const asCustomer = await geocodeAddressWithStatus('Curtis Hixon Park, Tampa, FL');
    expect(asCustomer).toEqual({ location: null, permanent: true, reason: 'coarse_result:establishment|point_of_interest' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a good rooftop inside the box still resolves', async () => {
    const payload = { status: 'OK', results: [rooftop(27.4989, -82.5748)] };
    global.fetch = jest.fn(async () => ({ json: async () => payload }));
    const out = await geocodeAddressWithStatus('1 Old Main St, Bradenton, FL 34205');
    expect(out).toEqual({ location: { lat: 27.4989, lng: -82.5748 }, permanent: false });
  });

  test('cache-only reads never start provider calls and retain the service-address guard', async () => {
    const address = '100 Fixture Cache Street, Bradenton, FL 34205';
    global.fetch = jest.fn(async () => ({ json: async () => ({
      status: 'OK', results: [rooftop(27.4989, -82.5748)],
    }) }));
    expect(await geocodeAddressWithStatus(address, { cacheOnly: true }))
      .toEqual({ location: null, permanent: false, reason: 'provider_unavailable' });
    expect(global.fetch).not.toHaveBeenCalled();
    await geocodeAddressWithStatus(address);
    expect(await geocodeAddressWithStatus(address, { cacheOnly: true }))
      .toEqual({ location: { lat: 27.4989, lng: -82.5748 }, permanent: false });
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const rejected = '200 Fixture Cache Street, Bradenton, FL 34205';
    global.fetch.mockResolvedValue({ json: async () => ({
      status: 'OK', results: [rooftop(27.4989, -82.5748, { partial_match: true })],
    }) });
    await geocodeAddressWithStatus(rejected, { serviceAddress: false });
    expect(await geocodeAddressWithStatus(rejected, { cacheOnly: true }))
      .toEqual({ location: null, permanent: true, reason: 'partial_match' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
