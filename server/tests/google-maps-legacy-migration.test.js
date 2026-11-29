jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    req.adminUser = { id: 'admin-1', role: 'admin', email: 'owner@wavespestcontrol.com' };
    next();
  },
  requireAdmin: (req, res, next) => next(),
  requireTechOrAdmin: (req, res, next) => next(),
}));

jest.mock('../config/locations', () => ({
  WAVES_LOCATIONS: [{
    id: 'bradenton',
    name: 'Lakewood Ranch',
    googlePlaceId: 'ChIJTestPlace123',
    googleReviewUrl: 'https://g.page/r/waves-test/review',
  }],
}));

describe('Legacy Google Maps & Places API migrations', () => {
  const originalFetch = global.fetch;
  const savedEnv = {
    GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    GOOGLE_ADDRESS_VALIDATION_API_KEY: process.env.GOOGLE_ADDRESS_VALIDATION_API_KEY,
  };

  beforeEach(() => {
    process.env.GOOGLE_MAPS_API_KEY = 'test-google-key';
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_ADDRESS_VALIDATION_API_KEY;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('bouncie.js — Routes API (computeRoutes, TRAFFIC_UNAWARE)', () => {
    const bouncie = require('../services/bouncie');

    test('calculateETAFromCoords calls computeRoutes with TRAFFIC_UNAWARE and parses duration/distance', async () => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({
          routes: [{ duration: '720s', distanceMeters: 8046.7 }],
        }),
      }));

      const eta = await bouncie.calculateETAFromCoords(27.43, -82.40, 27.50, -82.50);

      expect(eta).toEqual({ etaMinutes: 12, distanceMiles: 5, source: 'google' });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = global.fetch.mock.calls[0];
      expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
      expect(opts.method).toBe('POST');
      expect(opts.headers['X-Goog-Api-Key']).toBe('test-google-key');
      expect(opts.headers['X-Goog-FieldMask']).toBe('routes.duration,routes.distanceMeters');
      expect(JSON.parse(opts.body)).toEqual({
        origin: { location: { latLng: { latitude: 27.43, longitude: -82.4 } } },
        destination: { location: { latLng: { latitude: 27.5, longitude: -82.5 } } },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
      });
    });

    test('calculateETAFromCoords preserves 0s duration and decodes omitted distanceMeters as 0 miles', async () => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({
          routes: [{ duration: '0s' }],
        }),
      }));

      const eta = await bouncie.calculateETAFromCoords(27.43, -82.40, 27.43, -82.40);
      expect(eta).toEqual({ etaMinutes: 0, distanceMiles: 0, source: 'google' });
    });

    test('calculateETAFromCoords falls back to haversine on non-OK Routes API response', async () => {
      global.fetch = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));

      const eta = await bouncie.calculateETAFromCoords(27.43, -82.40, 27.50, -82.50);
      expect(eta.source).toBe('haversine');
      expect(eta.etaMinutes).toBeGreaterThanOrEqual(1);
      expect(eta.distanceMiles).toBeGreaterThan(0);
    });

    test('calculateETA uses computeRoutes and preserves vehicleName in return shape', async () => {
      jest.spyOn(bouncie, 'getLiveLocation').mockResolvedValue({
        vehicleId: 'v1',
        vehicleName: 'Van 1',
        lat: 27.43,
        lng: -82.40,
        isRunning: true,
      });
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({
          routes: [{ duration: '900s', distanceMeters: 16093.4 }],
        }),
      }));

      const eta = await bouncie.calculateETA(27.55, -82.55);
      expect(eta).toEqual({
        etaMinutes: 15,
        distanceMiles: 10,
        source: 'google',
        vehicleName: 'Van 1',
      });
    });
  });

  describe('competitor-tracker.js — Places API (New)', () => {
    const { fetchPlaceDetails } = require('../services/competitor-tracker');

    test('fetchPlaceDetails calls Places API New with strict field mask and maps output', async () => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({
          displayName: { text: 'Competitor Pest Co' },
          rating: 4.7,
          userRatingCount: 142,
        }),
      }));

      const out = await fetchPlaceDetails('ChIJComp123');
      expect(out).toEqual({ name: 'Competitor Pest Co', rating: 4.7, reviewCount: 142 });
      const [url, opts] = global.fetch.mock.calls[0];
      expect(url).toBe('https://places.googleapis.com/v1/places/ChIJComp123');
      expect(opts.headers['X-Goog-Api-Key']).toBe('test-google-key');
      expect(opts.headers['X-Goog-FieldMask']).toBe('displayName,rating,userRatingCount');
    });

    test('fetchPlaceDetails throws on non-OK Places API New response', async () => {
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: { status: 'PERMISSION_DENIED' } }),
      }));

      await expect(fetchPlaceDetails('ChIJComp123')).rejects.toThrow('Places API: PERMISSION_DENIED');
    });
  });

  describe('address-validation/recovery.js — Places Autocomplete (New)', () => {
    const { fetchAutocompletePredictions } = require('../services/address-validation/recovery');

    test('fetchAutocompletePredictions posts to places:autocomplete with field mask and parses suggestions', async () => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({
          suggestions: [
            { placePrediction: { text: { text: '1234 Oakridge Way, Bradenton, FL, USA' } } },
            { placePrediction: { text: { text: '1234 Oakridge Ct, Sarasota, FL, USA' } } },
          ],
        }),
      }));

      const preds = await fetchAutocompletePredictions('1234 Oakridge');
      expect(preds).toEqual([
        '1234 Oakridge Way, Bradenton, FL, USA',
        '1234 Oakridge Ct, Sarasota, FL, USA',
      ]);
      const [url, opts] = global.fetch.mock.calls[0];
      expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
      expect(opts.method).toBe('POST');
      expect(opts.headers['X-Goog-Api-Key']).toBe('test-google-key');
      expect(opts.headers['X-Goog-FieldMask']).toBe('suggestions.placePrediction.text.text');
      expect(JSON.parse(opts.body)).toEqual({
        input: '1234 Oakridge',
        includedPrimaryTypes: ['street_address', 'premise', 'subpremise'],
        includedRegionCodes: ['us'],
      });
    });

    test('fetchAutocompletePredictions returns [] on empty response and null on HTTP failure', async () => {
      global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
      expect(await fetchAutocompletePredictions('9999 Nowhere')).toEqual([]);

      global.fetch = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
      expect(await fetchAutocompletePredictions('9999 Nowhere')).toBeNull();
    });
  });

  describe('admin-reviews.js — GET /gbp-locations via Places API (New)', () => {
    const adminReviewsRouter = require('../routes/admin-reviews');

    test('calls Places API New with strict field mask and returns normalized location + key-free media photo URLs', async () => {
      global.fetch = jest.fn(async (url) => {
        if (String(url).includes('/media?')) {
          return {
            ok: true,
            json: async () => ({
              name: 'places/ChIJTestPlace123/photos/photo-abc/media',
              photoUri: 'https://lh3.googleusercontent.com/places/resolved-photo-abc',
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            displayName: { text: 'Waves Pest Control' },
            formattedAddress: '13649 Luxe Ave, Bradenton, FL 34211',
            nationalPhoneNumber: '(941) 297-3334',
            websiteUri: 'https://wavespestcontrol.com',
            googleMapsUri: 'https://maps.google.com/?cid=123',
            businessStatus: 'OPERATIONAL',
            rating: 5.0,
            userRatingCount: 85,
            types: ['pest_control_service'],
            regularOpeningHours: { weekdayDescriptions: ['Monday: 8:00 AM – 5:00 PM'], openNow: true },
            currentOpeningHours: { openNow: true },
            photos: [{
              name: 'places/ChIJTestPlace123/photos/photo-abc',
              widthPx: 1200,
              heightPx: 800,
              authorAttributions: [{ displayName: 'Waves' }],
            }],
          }),
        };
      });

      const layer = adminReviewsRouter.stack.find((l) => l.route && l.route.path === '/gbp-locations');
      expect(layer).toBeDefined();
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const req = { adminUser: { id: 'admin-1', role: 'admin' } };
      let statusCode = 200;
      let body = null;
      const res = {
        status(code) { statusCode = code; return this; },
        json(payload) { body = payload; return this; },
      };
      const next = jest.fn();
      await handler(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(statusCode).toBe(200);
      expect(JSON.stringify(body)).not.toContain('test-google-key');
      expect(body.locations).toHaveLength(1);
      expect(body.locations[0]).toEqual({
        id: 'bradenton',
        name: 'Waves Pest Control',
        address: '13649 Luxe Ave, Bradenton, FL 34211',
        phone: '(941) 297-3334',
        website: 'https://wavespestcontrol.com',
        mapsUrl: 'https://maps.google.com/?cid=123',
        status: 'OPERATIONAL',
        rating: 5.0,
        totalReviews: 85,
        types: ['pest_control_service'],
        hours: ['Monday: 8:00 AM – 5:00 PM'],
        openNow: true,
        photos: [{
          url: 'https://lh3.googleusercontent.com/places/resolved-photo-abc',
          width: 1200,
          height: 800,
          attributions: [{ displayName: 'Waves' }],
        }],
        reviewUrl: 'https://g.page/r/waves-test/review',
        placeId: 'ChIJTestPlace123',
      });

      const [url, opts] = global.fetch.mock.calls[0];
      expect(url).toBe('https://places.googleapis.com/v1/places/ChIJTestPlace123');
      expect(opts.headers['X-Goog-Api-Key']).toBe('test-google-key');
      expect(opts.headers['X-Goog-FieldMask']).toContain('displayName');
      expect(opts.headers['X-Goog-FieldMask']).toContain('userRatingCount');

      const [mediaUrl, mediaOpts] = global.fetch.mock.calls[1];
      expect(mediaUrl).toBe('https://places.googleapis.com/v1/places/ChIJTestPlace123/photos/photo-abc/media?maxWidthPx=800&skipHttpRedirect=true');
      expect(mediaOpts.headers['X-Goog-Api-Key']).toBe('test-google-key');
    });
  });
});
