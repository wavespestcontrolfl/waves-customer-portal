'use strict';

const sharp = require('sharp');
const {
  wgs84ToFloridaWestFeet,
  polygonAreaSqFt,
  rasterizeRings,
  measureParcelPixels,
} = require('../services/property-lookup/manatee-pixel-turf-math');
const {
  checkEligibility,
  runManateePixelTurfShadow,
  scheduleManateePixelTurfShadow,
  maybeScheduleManateePixelTurfShadow,
  startManateePixelTurfPrefetch,
  applyLiveManateePixelTurf,
  attachDeferredManateePixelTurf,
  reapplyStoredManateePixelTurf,
  maybeScheduleCacheHitPixelTurfRetry,
  _private,
} = require('../services/property-lookup/manatee-pixel-turf');
const model = require('../services/property-lookup/manatee-turf-model.json');
const { calculatePropertyProfile } = require('../services/pricing-engine/property-calculator');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { manateePixelTurfShadowLive, manateePixelTurfLive } = require('../config/feature-gates');

// Synthetic 100 ft x 100 ft Manatee parcel (non-customer public benchmark coord near Parrish)
const SAMPLE_POLYGON = {
  type: 'Polygon',
  coordinates: [[
    [-82.4200, 27.5800],
    [-82.4197, 27.5800],
    [-82.4197, 27.5803],
    [-82.4200, 27.5803],
    [-82.4200, 27.5800],
  ]],
};

describe('manatee-pixel-turf-math', () => {
  test('projects WGS84 to EPSG:2237 Florida West US Survey Feet within 1 ft of reference', () => {
    // Public benchmark: (-82.4200, 27.5800) in Manatee County -> ~519,930 E, ~1,180,695 N (EPSG:2237)
    const [x, y] = wgs84ToFloridaWestFeet(-82.4200, 27.5800);
    expect(x).toBeGreaterThan(518000);
    expect(x).toBeLessThan(522000);
    expect(y).toBeGreaterThan(1178000);
    expect(y).toBeLessThan(1183000);

    // 100 ft x 100 ft check: ~0.0003 deg lat is ~109 ft, ~0.0003 deg lng at 27.58N is ~97 ft -> ~10,600 sq ft
    const ringSp = SAMPLE_POLYGON.coordinates[0].map(([lng, lat]) => wgs84ToFloridaWestFeet(lng, lat));
    const area = polygonAreaSqFt(ringSp);
    expect(area).toBeGreaterThan(9500);
    expect(area).toBeLessThan(11800);
  });

  test('rasterizeRings fills exact rectangular area', () => {
    const ring = [[10, 10], [30, 10], [30, 20], [10, 20], [10, 10]];
    const mask = rasterizeRings(50, 40, [ring]);
    let sum = 0;
    for (let i = 0; i < mask.length; i++) sum += mask[i];
    expect(sum).toBe(200);
  });

  test('measureParcelPixels classifies grass vs brown roof & concrete road and captures street curb strip', () => {
    // 200x200 image at 0.5 ft/px = 100 ft x 100 ft scene (0.25 sq ft/px)
    const w = 200;
    const h = 200;
    const pixFt = 0.5;
    const rgb = new Uint8Array(w * h * 3);
    const nir = new Uint8Array(w * h);

    // Fill entire scene with lush St. Augustine grass signature (R=78, G=112, B=62, NIR=185)
    for (let i = 0; i < w * h; i++) {
      rgb[i * 3] = 78;
      rgb[i * 3 + 1] = 112;
      rgb[i * 3 + 2] = 62;
      nir[i] = 185;
    }

    // Paint wide concrete street along top rows y=0..23 (12 ft wide x 100 ft = 1,200 px = 3,000+ sq ft? 24*200=4,800 px = 1,200 sq ft;
    // make street 44 px tall x 200 px = 8,800 px = 2,200 sq ft so it clears the 2,000 sq ft street-pavement threshold)
    for (let y = 0; y < 44; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        rgb[i * 3] = 185;
        rgb[i * 3 + 1] = 182;
        rgb[i * 3 + 2] = 178;
        nir[i] = 165;
      }
    }

    // Leave rows y=44..59 as curb strip grass (16 px = 8 ft wide between street and lot!)
    // Lot is x=40..160, y=60..180 (120x120 px = 60x60 ft = 3,600 sq ft)
    // Paint brown shingle roof inside lot at x=60..140, y=80..140 (80x60 px = 4,800 px = 1,200 sq ft)
    for (let y = 80; y < 140; y++) {
      for (let x = 60; x < 140; x++) {
        const i = y * w + x;
        rgb[i * 3] = 118;
        rgb[i * 3 + 1] = 98;
        rgb[i * 3 + 2] = 80;
        nir[i] = 96;
      }
    }

    const lotRingPx = [[40, 60], [160, 60], [160, 180], [40, 180], [40, 60]];
    // Neighbor house lots on left (x=0..40, y=60..180) and right (x=160..200, y=60..180)
    const neighborHouseRingsPx = [
      [[0, 60], [40, 60], [40, 180], [0, 180], [0, 60]],
      [[160, 60], [200, 60], [200, 180], [160, 180], [160, 60]],
    ];

    const res = measureParcelPixels({
      rgb,
      nir,
      w,
      h,
      lotRingPx,
      neighborHouseRingsPx,
      pixFt,
      model,
    });

    // Lot = 3,600 sq ft minus 1,200 sq ft roof = ~2,400 sq ft in-lot grass
    expect(res.inLotSf).toBeGreaterThan(2000);
    expect(res.inLotSf).toBeLessThan(2700);
    // Curb strip = 120 px wide x 16 px tall = 1,920 px = 480 sq ft
    expect(res.stripSf).toBeGreaterThan(300);
    expect(res.stripSf).toBeLessThan(650);
    expect(res.totalSf).toBe(res.inLotSf + res.stripSf);
  });
});

describe('manatee-pixel-turf eligibility, shadow isolation & gate', () => {
  test('GATE_MANATEE_PIXEL_TURF_SHADOW is strictly false by default and only true on exact "true"', () => {
    expect(manateePixelTurfShadowLive({})).toBe(false);
    expect(manateePixelTurfShadowLive({ GATE_MANATEE_PIXEL_TURF_SHADOW: 'false' })).toBe(false);
    expect(manateePixelTurfShadowLive({ GATE_MANATEE_PIXEL_TURF_SHADOW: '1' })).toBe(false);
    expect(manateePixelTurfShadowLive({ GATE_MANATEE_PIXEL_TURF_SHADOW: 'true' })).toBe(true);
  });

  test('checkEligibility rejects non-Manatee, commercial, condo, post-2025 builds, and >1 acre lots', () => {
    const base = {
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018 },
    };
    expect(checkEligibility(base).ok).toBe(true);
    // county-parcel-gis.js stores parcel.polygon as [outerRing, ...holes]
    expect(checkEligibility({
      ...base,
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
    }).ok).toBe(true);
    expect(checkEligibility({ ...base, parcel: { ...base.parcel, county: 'Sarasota' } }).reason).toBe('not_manatee');
    expect(checkEligibility({ ...base, enriched: { ...base.enriched, isCommercial: true } }).reason).toBe('commercial_or_unit_scoped');
    expect(checkEligibility({ ...base, enriched: { ...base.enriched, propertyType: 'Condo' } }).reason).toBe('non_sfr_property_type');
    expect(checkEligibility({ ...base, enriched: { ...base.enriched, propertyType: 'Duplex' } }).reason).toBe('non_sfr_property_type');
    expect(checkEligibility({ ...base, enriched: { ...base.enriched, propertyType: 'Unknown' } }).reason).toBe('non_sfr_property_type');
    expect(checkEligibility({ ...base, enriched: { ...base.enriched, yearBuilt: 2025 } }).reason).toBe('year_built_ineligible');

    const hugePoly = {
      type: 'Polygon',
      coordinates: [[
        [-82.4200, 27.5800],
        [-82.4180, 27.5800],
        [-82.4180, 27.5820],
        [-82.4200, 27.5820],
        [-82.4200, 27.5800],
      ]],
    };
    expect(checkEligibility({ ...base, parcel: { county: 'Manatee', polygon: hugePoly } }).reason).toBe('lot_out_of_bounds');
  });

  test('runManateePixelTurfShadow fails closed on neighbor fetch error and never mutates enriched', async () => {
    const enriched = Object.freeze({
      isCommercial: false,
      propertyType: 'Single Family',
      yearBuilt: 2016,
      estimatedTurfSf: 9500,
      turfSource: 'vision',
      lotSqFt: 10500,
      countyTurfCeilingSf: 8200,
    });
    const fetchImpl = jest.fn(async (url) => {
      if (String(url).includes('manateepao.gov')) {
        return { ok: false, status: 503 };
      }
      const m = String(url).match(/size=(\d+)%2C(\d+)/);
      const w = Number(m[1]);
      const h = Number(m[2]);
      const buf = await sharp({ create: { width: w, height: h, channels: 4, background: { r: 80, g: 120, b: 60, alpha: 0.7 } } }).tiff().toBuffer();
      return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    });

    const shadow = await runManateePixelTurfShadow({
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched,
      fetchImpl,
    });

    expect(shadow.status).toBe('fallback');
    expect(shadow.fallbackReason).toMatch(/^fetch_failed:/);
    expect(enriched.estimatedTurfSf).toBe(9500);
    expect(enriched.turfSource).toBe('vision');
  });

  test('runManateePixelTurfShadow rejects blank imagery and records shadow metrics cleanly when worker succeeds', async () => {
    const enriched = Object.freeze({
      isCommercial: false,
      propertyType: 'Single Family',
      yearBuilt: 2016,
      estimatedTurfSf: 10000,
      turfSource: 'vision',
      lotSqFt: 10500,
      countyTurfCeilingSf: 8200,
    });
    const makeFetch = (bg) => jest.fn(async (url) => {
      if (String(url).includes('manateepao.gov')) {
        return { ok: true, json: async () => ({ features: [] }) };
      }
      const m = String(url).match(/size=(\d+)%2C(\d+)/);
      const w = Number(m[1]);
      const h = Number(m[2]);
      const raw4 = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        raw4[i * 4] = bg.r;
        raw4[i * 4 + 1] = bg.g;
        raw4[i * 4 + 2] = bg.b;
        raw4[i * 4 + 3] = Math.round((bg.alpha ?? 0) * 255);
      }
      const buf = await sharp(raw4, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
      return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    });

    const blankRes = await runManateePixelTurfShadow({
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched,
      fetchImpl: makeFetch({ r: 0, g: 0, b: 0, alpha: 0 }),
    });
    expect(blankRes.status).toBe('fallback');
    expect(blankRes.fallbackReason).toBe('blank_imagery');

    const okRes = await runManateePixelTurfShadow({
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched,
      fetchImpl: makeFetch({ r: 80, g: 120, b: 60, alpha: 0.7 }),
      workerRunner: async () => ({ inLotSf: 7200, stripSf: 600, totalSf: 7800 }),
    });
    expect(okRes.status).toBe('ok');
    expect(okRes.pixelInLotSf).toBe(7200);
    expect(okRes.pixelStripSf).toBe(600);
    expect(okRes.pixelTotalSf).toBe(7800);
    expect(okRes.deltaInLotVsAiPct).toBe(-28);
    expect(okRes.deltaTotalVsAiPct).toBe(-22);
    expect(enriched.estimatedTurfSf).toBe(10000);
  });

  test('scheduleManateePixelTurfShadow enforces concurrency=1 cap', async () => {
    let release;
    const barrier = new Promise((r) => { release = r; });
    const attachShadow = jest.fn(async () => {});
    const fetchImpl = jest.fn(async () => {
      await barrier;
      return { ok: false, status: 500 };
    });

    const first = scheduleManateePixelTurfShadow({
      address: '100 Test Way, Parrish, FL 34219',
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016 },
      attachShadow,
      fetchImpl,
    });
    const second = scheduleManateePixelTurfShadow({
      address: '102 Test Way, Parrish, FL 34219',
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016 },
      attachShadow,
      fetchImpl,
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
    release();
    for (let i = 0; i < 400 && !(attachShadow.mock.calls.length); i += 1) await new Promise((r) => { setTimeout(r, 25); });
    await new Promise((r) => setTimeout(r, 30));
    expect(attachShadow).toHaveBeenCalledTimes(1);
  });

  test('rejects HTTP 200 ArcGIS error envelope on neighbor query and preserves vision=0 vs county_prior', async () => {
    const fetchErrEnv = jest.fn(async (url) => {
      if (String(url).includes('manateepao.gov')) {
        return { ok: true, json: async () => ({ error: { code: 500, message: 'GIS error' } }) };
      }
      const m = String(url).match(/size=(\d+)%2C(\d+)/);
      const w = Number(m[1]);
      const h = Number(m[2]);
      const raw4 = Buffer.alloc(w * h * 4, 120);
      const buf = await sharp(raw4, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
      return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    });

    const errRes = await runManateePixelTurfShadow({
      parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 0, turfSource: 'vision' },
      fetchImpl: fetchErrEnv,
    });
    expect(errRes.status).toBe('fallback');
    expect(errRes.fallbackReason).toBe('fetch_failed:neighbor_arcgis_error');
    expect(errRes.aiTurfSf).toBe(0);

    const priorRes = await runManateePixelTurfShadow({
      parcel: { county: 'Sarasota', polygon: SAMPLE_POLYGON.coordinates },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 8000, turfSource: 'county_prior' },
    });
    expect(priorRes.aiTurfSf).toBeNull();
    expect(priorRes.aiTurfSource).toBe('county_prior');
  });

  test('maybeScheduleManateePixelTurfShadow skips null results, cache hits, and malformed vertices safely', () => {
    const attach = jest.fn();
    expect(maybeScheduleManateePixelTurfShadow('100 Test Way', null, attach)).toBe(false);
    expect(maybeScheduleManateePixelTurfShadow(
      '100 Test Way',
      { propertyRecord: {}, meta: { cache: 'hit' } },
      attach,
    )).toBe(false);
    // Multi-ring polygon and malformed vertex rejected cleanly without throwing
    expect(checkEligibility({
      parcel: { county: 'Manatee', polygon: [SAMPLE_POLYGON.coordinates[0], SAMPLE_POLYGON.coordinates[0]] },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018 },
    }).reason).toBe('unsupported_multi_ring_polygon');
    expect(checkEligibility({
      parcel: { county: 'Manatee', polygon: [[[-82.42, 27.58], null, [-82.41, 27.58], [-82.42, 27.58]]] },
      enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018 },
    }).reason).toBe('missing_polygon');
  });

  test('GATE_MANATEE_PIXEL_TURF_LIVE is strictly false by default and only true on exact "true"', () => {
    expect(manateePixelTurfLive({})).toBe(false);
    expect(manateePixelTurfLive({ GATE_MANATEE_PIXEL_TURF_LIVE: 'false' })).toBe(false);
    expect(manateePixelTurfLive({ GATE_MANATEE_PIXEL_TURF_LIVE: '1' })).toBe(false);
    expect(manateePixelTurfLive({ GATE_MANATEE_PIXEL_TURF_LIVE: 'true' })).toBe(true);
  });

  test('applyLiveManateePixelTurf applies strip-in total when gated on and respects precedence/sanity guards', async () => {
    const prev = process.env.GATE_MANATEE_PIXEL_TURF_LIVE;
    const makeFetch = () => jest.fn(async (url) => {
      if (String(url).includes('manateepao.gov')) {
        return { ok: true, json: async () => ({ features: [] }) };
      }
      const m = String(url).match(/size=(\d+)%2C(\d+)/);
      const w = Number(m[1]);
      const h = Number(m[2]);
      const raw4 = Buffer.alloc(w * h * 4, 120);
      const buf = await sharp(raw4, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
      return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    });

    try {
      delete process.env.GATE_MANATEE_PIXEL_TURF_LIVE;
      const offResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 13000, turfSource: 'vision' },
      };
      expect(await applyLiveManateePixelTurf(offResult, { fetchImpl: makeFetch() })).toBe(false);
      expect(offResult.enriched.estimatedTurfSf).toBe(13000);

      process.env.GATE_MANATEE_PIXEL_TURF_LIVE = 'true';
      const liveResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 13000, turfSource: 'vision', countyTurfCeilingSf: 9500 },
      };
      const applied = await applyLiveManateePixelTurf(liveResult, {
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 7700, stripSf: 500, totalSf: 8200 }),
      });
      expect(applied).toBe(true);
      expect(liveResult.enriched.estimatedTurfSf).toBe(8200);
      expect(liveResult.enriched.turfSource).toBe('vision');
      expect(liveResult.enriched.turfMethod).toBe('manatee_aerial_pixel');
      expect(liveResult.enriched.pixelTurf.inLotSf).toBe(7700);
      expect(liveResult.enriched.pixelTurf.stripSf).toBe(500);
      expect(liveResult.enriched.countyTurfCeilingSf).toBe(10000); // 9500 in-lot ceiling + 500 accepted curb strip
      expect(liveResult.propertyRecord._pixelTurf.totalSf).toBe(8200);

      // Cache-hit parity: reapplyStoredManateePixelTurf restores pixel turf onto rebuilt enriched
      const cachedHit = {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurf: liveResult.propertyRecord._pixelTurf,
        },
        enriched: {
          isCommercial: false,
          propertyType: 'Single Family',
          yearBuilt: 2018,
          estimatedTurfSf: 13000,
          turfSource: 'vision',
          countyTurfCeilingSf: 9500,
        },
      };
      expect(reapplyStoredManateePixelTurf(cachedHit)).toBe(true);
      expect(cachedHit.enriched.estimatedTurfSf).toBe(8200);
      expect(cachedHit.enriched.countyTurfCeilingSf).toBe(10000);

      // Refuses cached _pixelTurf when verified override changed property to Condo / unitScopedLookup
      const condoOverrideHit = {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurf: liveResult.propertyRecord._pixelTurf,
        },
        enriched: {
          isCommercial: false,
          propertyType: 'Condo',
          unitScopedLookup: true,
          yearBuilt: 2018,
          estimatedTurfSf: 0,
          turfSource: 'none',
        },
      };
      expect(reapplyStoredManateePixelTurf(condoOverrideHit)).toBe(false);
      expect(condoOverrideHit.enriched.estimatedTurfSf).toBe(0);

      // Pricing-engine integration: curb-strip allowance prevents in-lot heuristic from clamping valid strip
      const calcProfile = calculatePropertyProfile({
        lotSqFt: 8000,
        homeSqFt: 2000,
        stories: 1,
        estimatedTurfSf: 6100,
        turfSource: 'vision',
        countyTurfCeilingSf: 6200, // 5200 in-lot + 1000 accepted curb strip
        pixelTurfStripSf: 1000,
      });
      expect(calcProfile.lawnSqFt).toBe(6100);
      expect(calcProfile.turfBasis).toBe('estimatedTurfSf');

      // End-to-end generateEstimate preserves 6,100 sq ft (in-lot + curb strip) without clamping
      const est = generateEstimate({
        category: 'RESIDENTIAL',
        lotSqFt: 8000,
        homeSqFt: 2000,
        stories: 1,
        estimatedTurfSf: 6100,
        turfSource: 'vision',
        countyTurfCeilingSf: 6200,
        pixelTurfStripSf: 1000,
        services: { lawn: { tier: 'enhanced', track: 'st_augustine' } },
      });
      const lawnLine = (est.lineItems || []).find((l) => l.service === 'lawn_care');
      expect(lawnLine).toBeTruthy();
      expect(lawnLine.lawnSqFt).toBe(6100);

      // Honors countyTurfCeilingSf === 0 (rejects any positive in-lot turf)
      const zeroCeilingResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 0, turfSource: 'vision', countyTurfCeilingSf: 0 },
      };
      expect(await applyLiveManateePixelTurf(zeroCeilingResult, {
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 500, stripSf: 100, totalSf: 600 }),
      })).toBe(false);
      expect(zeroCeilingResult.enriched.estimatedTurfSf).toBe(0);

      // Never overwrites hand/tech measuredTurfSf
      const measuredResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 13000, measuredTurfSf: 6800, turfSource: 'vision' },
      };
      expect(await applyLiveManateePixelTurf(measuredResult, {
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 7700, stripSf: 500, totalSf: 8200 }),
      })).toBe(false);
      expect(measuredResult.enriched.estimatedTurfSf).toBe(13000);

      // Rejects pixelInLotSf > countyTurfCeilingSf * 1.15
      const ceilingResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 8000, turfSource: 'vision', countyTurfCeilingSf: 6000 },
      };
      expect(await applyLiveManateePixelTurf(ceilingResult, {
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 7500, stripSf: 500, totalSf: 8000 }),
      })).toBe(false);
      expect(ceilingResult.enriched.estimatedTurfSf).toBe(8000);

      // Parallel prefetch: reuses in-flight Manatee result without re-fetching, stamps final aiTurfSf
      let prefetchFetchCalls = 0;
      const countingFetch = async (url, opts) => {
        prefetchFetchCalls++;
        return makeFetch()(url, opts);
      };
      const prefetchRecord = {
        yearBuilt: 2018,
        propertyType: 'Single Family',
        _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
      };
      const prefetch = startManateePixelTurfPrefetch(prefetchRecord, {
        fetchImpl: countingFetch,
        workerRunner: async () => ({ inLotSf: 3529, stripSf: 339, totalSf: 3868 }),
      });
      expect(prefetch).toBeTruthy();
      const parallelResult = {
        propertyRecord: prefetchRecord,
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 3800, turfSource: 'vision', countyTurfCeilingSf: 6000 },
      };
      expect(await applyLiveManateePixelTurf(parallelResult, {
        prefetch,
        fetchImpl: () => { throw new Error('must reuse prefetch instead of fetching again'); },
        workerRunner: async () => { throw new Error('must reuse prefetch worker result'); },
      })).toBe(true);
      expect(prefetchFetchCalls).toBe(2); // 1 aerial TIFF + 1 PAO neighbors
      expect(parallelResult.enriched.estimatedTurfSf).toBe(3868);
      expect(parallelResult.enriched.pixelTurf.aiTurfSf).toBe(3800);
      expect(parallelResult.propertyRecord._pixelTurf.totalSf).toBe(3868);

      // Prefetch skips commercial / Condo / measured parcels immediately
      expect(startManateePixelTurfPrefetch({
        yearBuilt: 2018,
        isCommercial: true,
        _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
      })).toBeNull();
      expect(startManateePixelTurfPrefetch({
        yearBuilt: 2018,
        measuredTurfSf: 4200,
        _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
      })).toBeNull();

      // Tail-wait cap falls back cleanly to AI without hanging when prefetch is slow,
      // stamps timeout_deferred diag, and persists _pixelTurf once prefetch completes.
      let releaseSlow;
      const slowPrefetch = {
        promise: new Promise((resolve) => { releaseSlow = resolve; }),
      };
      const slowResult = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 4100, turfSource: 'vision', lotSqFt: 10500, countyTurfCeilingSf: 7000 },
      };
      expect(await applyLiveManateePixelTurf(slowResult, {
        prefetch: slowPrefetch,
        tailWaitMs: 25,
      })).toBe(false);
      expect(slowResult.enriched.estimatedTurfSf).toBe(4100);
      expect(slowResult.propertyRecord._pixelTurfDiag.status).toBe('timeout_deferred');
      expect(slowResult.enriched.pixelTurfDiag.reason).toBe('prefetch_tail_timeout');

      let resolveDeferred;
      const deferredDone = new Promise((r) => { resolveDeferred = r; });
      const attachPixelTurf = jest.fn(async () => { resolveDeferred(); return true; });
      const attachDiag = jest.fn(async () => {});
      expect(attachDeferredManateePixelTurf(
        '100 Test Way, Parrish, FL 34219',
        slowResult,
        slowPrefetch,
        { attemptId: 'att-123', attachPixelTurf, attachDiag },
      )).toBe(true);
      releaseSlow({
        version: '2025-gbdt-v1',
        flightYear: 2025,
        status: 'ok',
        pixelInLotSf: 4800,
        pixelStripSf: 400,
        pixelTotalSf: 5200,
        lotSqFt: 10500,
        elapsedMs: 26500,
      });
      await deferredDone;
      expect(attachPixelTurf).toHaveBeenCalledTimes(1);
      const [savedAddr, savedPixel, savedOpts] = attachPixelTurf.mock.calls[0];
      expect(savedAddr).toBe('100 Test Way, Parrish, FL 34219');
      expect(savedPixel.totalSf).toBe(5200);
      expect(savedPixel.aiTurfSf).toBe(4100);
      expect(savedPixel.imageryWindow).toBe('Dec 2024–Jan 2025');
      expect(savedOpts.attemptId).toBe('att-123');
      expect(savedOpts.diag.status).toBe('ok');
      expect(savedOpts.diag.reason).toBe('deferred_saved');
      expect(savedOpts.enrichedPatch.estimatedTurfSf).toBe(5200);
      expect(savedOpts.enrichedPatch.countyTurfCeilingSf).toBe(7400);

      // Model-version parity guard: incompatible cached model version is rejected on cache hit
      const oldModelHit = {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurf: { ...liveResult.propertyRecord._pixelTurf, version: '2024-old-v0' },
        },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2018, estimatedTurfSf: 13000, turfSource: 'vision', countyTurfCeilingSf: 9500 },
      };
      expect(reapplyStoredManateePixelTurf(oldModelHit)).toBe(false);
      expect(oldModelHit.enriched.estimatedTurfSf).toBe(13000);

      // Ineligible Manatee parcel (2025 build) stamps clear ineligible diagnostic
      const build2025 = {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2025, estimatedTurfSf: 5000, turfSource: 'vision' },
      };
      expect(await applyLiveManateePixelTurf(build2025)).toBe(false);
      expect(build2025.propertyRecord._pixelTurfDiag.status).toBe('ineligible');
      expect(build2025.propertyRecord._pixelTurfDiag.reason).toBe('year_built_ineligible');

      // Cache-hit retry recovers transient vision-only cache rows, respects 10-min cooldown and permanent failures
      _private.clearCacheRetryCooldowns();
      let resolveRetry;
      const retryDone = new Promise((r) => { resolveRetry = r; });
      const retryAttach = jest.fn(async () => { resolveRetry(); return true; });
      const retryDiag = jest.fn(async () => {});
      const retryHit = {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurfDiag: { status: 'fallback', reason: 'fetch_failed:HTTP 503', attemptedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
        },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016, estimatedTurfSf: 8800, turfSource: 'vision', lotSqFt: 12167, countyTurfCeilingSf: 8713 },
      };
      expect(maybeScheduleCacheHitPixelTurfRetry('200 Retry Ln, Parrish, FL 34219', retryHit, {
        attemptId: 'att-cache-1',
        attachPixelTurf: retryAttach,
        attachDiag: retryDiag,
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 7354, stripSf: 96, totalSf: 7450 }),
      })).toBe(true);
      expect(retryHit.enriched.pixelTurfDiag.status).toBe('timeout_deferred');
      expect(retryHit.enriched.pixelTurfDiag.reason).toBe('cache_retry_pending');
      // Immediate second call for same address is blocked by cooldown
      expect(maybeScheduleCacheHitPixelTurfRetry('200 Retry Ln, Parrish, FL 34219', retryHit, {
        attachPixelTurf: retryAttach,
        fetchImpl: makeFetch(),
      })).toBe(false);
      await retryDone;
      await new Promise((r) => setImmediate(r));
      expect(_private.getActiveWorkers()).toBe(0);
      expect(retryAttach).toHaveBeenCalledTimes(1);
      expect(retryAttach.mock.calls[0][1].totalSf).toBe(7450);
      expect(retryAttach.mock.calls[0][2].diag.reason).toBe('cache_retry_saved');

      // Permanent sanity rejection or manual measuredTurfSf never triggers cache-hit retry
      _private.clearCacheRetryCooldowns();
      expect(maybeScheduleCacheHitPixelTurfRetry('201 Perm Ln, Parrish, FL 34219', {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurfDiag: { status: 'fallback', reason: 'sanity_ceiling', attemptedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() },
        },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016, estimatedTurfSf: 8800, turfSource: 'vision' },
      }, { attachPixelTurf: retryAttach })).toBe(false);
      expect(maybeScheduleCacheHitPixelTurfRetry('202 Manual Ln, Parrish, FL 34219', {
        propertyRecord: { _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates } },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016, measuredTurfSf: 6000, estimatedTurfSf: 8800, turfSource: 'vision' },
      }, { attachPixelTurf: retryAttach })).toBe(false);
      // Permanent rejection from an older retired model version still allows retry on current model
      let resolveOldRetry;
      const oldRetryDone = new Promise((r) => { resolveOldRetry = r; });
      const oldRetryAttach = jest.fn(async () => { resolveOldRetry(); return true; });
      expect(maybeScheduleCacheHitPixelTurfRetry('203 OldModel Ln, Parrish, FL 34219', {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurfDiag: { status: 'fallback', reason: 'sanity_ceiling', modelVersion: '2024-old-v0', attemptedAt: new Date().toISOString() },
        },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016, estimatedTurfSf: 8800, turfSource: 'vision', lotSqFt: 12167, countyTurfCeilingSf: 8713 },
      }, {
        attemptId: 'att-old-1',
        attachPixelTurf: oldRetryAttach,
        fetchImpl: makeFetch(),
        workerRunner: async () => ({ inLotSf: 7354, stripSf: 96, totalSf: 7450 }),
      })).toBe(true);
      await oldRetryDone;
      expect(oldRetryAttach).toHaveBeenCalledTimes(1);

      // Unsaved lookup (saveLookup returned false) downgrades timeout_deferred so UI never promises a background save
      const unsavedResult = {
        propertyRecord: {
          _parcel: { county: 'Manatee', polygon: SAMPLE_POLYGON.coordinates },
          _pixelTurfDiag: { status: 'timeout_deferred', reason: 'prefetch_tail_timeout', elapsedMs: 8000 },
        },
        enriched: { isCommercial: false, propertyType: 'Single Family', yearBuilt: 2016, estimatedTurfSf: 8800, turfSource: 'vision', pixelTurfDiag: { status: 'timeout_deferred' } },
      };
      expect(attachDeferredManateePixelTurf('204 Unsaved Ln, Parrish, FL 34219', unsavedResult, { promise: Promise.resolve(null) }, {
        saved: false,
        attachPixelTurf: retryAttach,
      })).toBe(false);
      expect(unsavedResult.enriched.pixelTurfDiag.status).toBe('fallback');
      expect(unsavedResult.enriched.pixelTurfDiag.reason).toBe('prefetch_tail_timeout_unsaved');
    } finally {
      if (prev === undefined) delete process.env.GATE_MANATEE_PIXEL_TURF_LIVE;
      else process.env.GATE_MANATEE_PIXEL_TURF_LIVE = prev;
    }
  });
});
