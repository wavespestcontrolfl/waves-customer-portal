jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mockDbCounts = new Map();
const mockDbRaw = jest.fn(async (sql, params) => {
  expect(sql).toContain('INSERT INTO public_llm_daily_usage');
  expect(sql).toContain('WHERE public_llm_daily_usage.count < ?');
  const [bucket, day, cap] = params;
  const key = `${bucket}|${day}`;
  const current = mockDbCounts.get(key) || 0;
  if (current >= cap) return { rows: [] };
  const next = current + 1;
  mockDbCounts.set(key, next);
  return { rows: [{ count: next }] };
});

jest.mock('../models/db', () => ({
  raw: (...args) => mockDbRaw(...args),
}));

const {
  SQFT_PER_SQM,
  DEFAULT_SOLAR_MONTHLY_CAP,
  DEFAULT_STREETVIEW_MONTHLY_CAP,
  SOLAR_QUOTA_BUCKET,
  STREETVIEW_QUOTA_BUCKET,
  fetchSolarBuildingInsights,
  fetchStreetViewContext,
  getMonthlyUsage,
  _resetMonthlyCounters,
} = require('../services/solar-streetview');

const ORIGINAL_ENV = {
  GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY,
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
  NODE_ENV: process.env.NODE_ENV,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDbCounts.clear();
  _resetMonthlyCounters();
  process.env.GOOGLE_MAPS_API_KEY = 'test-maps-key';
  delete process.env.GOOGLE_API_KEY;
  process.env.NODE_ENV = 'test';
});

afterAll(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('fetchSolarBuildingInsights', () => {
  it('extracts deterministic roof footprint (m2 -> sqft), segments, sunshine hours, and imagery date', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        imageryDate: { year: 2025, month: 4, day: 9 },
        solarPotential: {
          wholeRoofStats: { areaMeters2: 200 },
          roofSegmentStats: [{}, {}, {}, {}],
          maxSunshineHoursPerYear: 1742.6,
        },
      }),
    });

    const result = await fetchSolarBuildingInsights(27.3364, -82.5307);

    expect(result).toEqual({
      buildingFootprintSqft: Math.round(200 * SQFT_PER_SQM),
      roofSegmentCount: 4,
      maxSunshineHoursPerYear: 1743,
      imageryDate: '2025-04-09',
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const calledUrl = String(global.fetch.mock.calls[0][0]);
    expect(calledUrl).toContain('https://solar.googleapis.com/v1/buildingInsights:findClosest');
    expect(calledUrl).toContain('location.latitude=27.3364');
    expect(calledUrl).toContain('location.longitude=-82.5307');
    expect(calledUrl).toContain('requiredQuality=MEDIUM');
    expect(getMonthlyUsage().solar).toBe(1);
  });

  it('prefers full-building buildingStats.groundAreaMeters2 over segmented wholeRoofStats.groundAreaMeters2', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        solarPotential: {
          buildingStats: { areaMeters2: 260, groundAreaMeters2: 215 },
          wholeRoofStats: { areaMeters2: 230, groundAreaMeters2: 190 },
          roofSegmentStats: [{}, {}],
          maxSunshineHoursPerYear: 1650,
        },
      }),
    });

    const result = await fetchSolarBuildingInsights(27.3364, -82.5307);

    expect(result.buildingFootprintSqft).toBe(Math.round(215 * SQFT_PER_SQM));
  });

  it('prefers projected wholeRoofStats.groundAreaMeters2 over pitched roof areaMeters2 when buildingStats is absent', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        solarPotential: {
          wholeRoofStats: { areaMeters2: 240, groundAreaMeters2: 190 },
          roofSegmentStats: [{}, {}],
          maxSunshineHoursPerYear: 1650,
        },
      }),
    });

    const result = await fetchSolarBuildingInsights(27.3364, -82.5307);

    expect(result.buildingFootprintSqft).toBe(Math.round(190 * SQFT_PER_SQM));
  });

  it('falls back to buildingStats.areaMeters2 when wholeRoofStats.areaMeters2 is absent', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        solarPotential: {
          buildingStats: { areaMeters2: 150 },
          roofSegmentStats: [{}, {}],
          maxSunshineHoursPerYear: 1600,
        },
      }),
    });

    const result = await fetchSolarBuildingInsights(27.3364, -82.5307);

    expect(result).toEqual({
      buildingFootprintSqft: Math.round(150 * SQFT_PER_SQM),
      roofSegmentCount: 2,
      maxSunshineHoursPerYear: 1600,
      imageryDate: null,
    });
  });

  it('returns null gracefully on 404, 403, or network errors without throwing', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockRejectedValueOnce(new Error('network timeout'));

    expect(await fetchSolarBuildingInsights(27.3, -82.5)).toBeNull();
    expect(await fetchSolarBuildingInsights(27.3, -82.5)).toBeNull();
    expect(await fetchSolarBuildingInsights(27.3, -82.5)).toBeNull();
  });

  it('enforces the free-tier monthly safety cap and resets at Pacific midnight (not UTC)', async () => {
    expect(DEFAULT_SOLAR_MONTHLY_CAP).toBeLessThan(10000);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        solarPotential: { buildingStats: { groundAreaMeters2: 100 } },
      }),
    });

    const novMid = new Date('2026-11-15T12:00:00Z');
    // Dec 1 03:00 UTC is Nov 30 19:00 PST — still Google's November billing month
    const utcDecBeforePacificMidnight = new Date('2026-12-01T03:00:00Z');
    // Dec 1 08:05 UTC is Dec 1 00:05 PST — rolled into Google's December billing month
    const decAfterPacificMidnight = new Date('2026-12-01T08:05:00Z');

    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 2, now: novMid })).not.toBeNull();
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 2, now: novMid })).not.toBeNull();
    // 3rd call in November is blocked before fetch
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 2, now: novMid })).toBeNull();
    // Still blocked after UTC midnight while Pacific time is still Nov 30
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 2, now: utcDecBeforePacificMidnight })).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(mockDbCounts.get(`${SOLAR_QUOTA_BUCKET}|2026-11-01`)).toBe(2);
    expect(mockDbCounts.get(`${SOLAR_QUOTA_BUCKET}|2026-12-01`)).toBeUndefined();

    // Pacific midnight rollover resets the counter into December
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 2, now: decAfterPacificMidnight })).not.toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(mockDbCounts.get(`${SOLAR_QUOTA_BUCKET}|2026-12-01`)).toBe(1);
    expect(getMonthlyUsage(decAfterPacificMidnight).solar).toBe(1);
  });

  it('returns null without calling fetch when coordinates or API key are missing', async () => {
    global.fetch = jest.fn();
    expect(await fetchSolarBuildingInsights(null, -82.5)).toBeNull();
    expect(await fetchSolarBuildingInsights(95, -82.5)).toBeNull();

    delete process.env.GOOGLE_MAPS_API_KEY;
    expect(await fetchSolarBuildingInsights(27.3, -82.5)).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('fetchStreetViewContext', () => {
  it('calls free metadata first and fetches front-of-house image only when status is OK', async () => {
    const fakeJpeg = Buffer.from('fake-jpeg-bytes');
    global.fetch = jest.fn((url) => {
      const target = String(url);
      if (target.includes('/streetview/metadata')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ status: 'OK', pano_id: 'pano-123', date: '2025-02' }),
        });
      }
      if (target.includes('/maps/api/streetview?')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          arrayBuffer: async () => fakeJpeg.buffer.slice(fakeJpeg.byteOffset, fakeJpeg.byteOffset + fakeJpeg.byteLength),
        });
      }
      return Promise.reject(new Error(`unexpected url: ${target}`));
    });

    const result = await fetchStreetViewContext(27.3364, -82.5307);

    expect(result).toEqual({
      imageBase64: fakeJpeg.toString('base64'),
      mimeType: 'image/jpeg',
      panoId: 'pano-123',
      captureDate: '2025-02',
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(String(global.fetch.mock.calls[0][0])).toContain('/maps/api/streetview/metadata?');
    expect(String(global.fetch.mock.calls[0][0])).toContain('source=outdoor');
    const imgUrl = String(global.fetch.mock.calls[1][0]);
    expect(imgUrl).toContain('/maps/api/streetview?');
    expect(imgUrl).toContain('size=640x480');
    expect(imgUrl).toContain('fov=80');
    expect(imgUrl).toContain('pitch=5');
    expect(imgUrl).toContain('source=outdoor');
    expect(getMonthlyUsage().streetView).toBe(1);
  });

  it('skips the paid image fetch and does not burn monthly quota when metadata is not OK', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ZERO_RESULTS' }),
    });

    const result = await fetchStreetViewContext(27.3364, -82.5307);

    expect(result).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][0])).toContain('/maps/api/streetview/metadata?');
    expect(getMonthlyUsage().streetView).toBe(0);
  });

  it('returns null gracefully on 403/404 metadata or image failures', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'OK', pano_id: 'p1' }),
      })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    expect(await fetchStreetViewContext(27.3, -82.5)).toBeNull();
    expect(await fetchStreetViewContext(27.3, -82.5)).toBeNull();
  });

  it('enforces the Street View Static monthly safety cap before fetching the paid image', async () => {
    expect(DEFAULT_STREETVIEW_MONTHLY_CAP).toBeLessThan(10000);
    const fakeJpeg = Buffer.from('img');
    global.fetch = jest.fn((url) => {
      if (String(url).includes('/streetview/metadata')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ status: 'OK', pano_id: 'p1' }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => fakeJpeg.buffer.slice(fakeJpeg.byteOffset, fakeJpeg.byteOffset + fakeJpeg.byteLength),
      });
    });

    expect(await fetchStreetViewContext(27.3, -82.5, { monthlyCap: 1 })).not.toBeNull();
    // Second call runs free metadata, then stops before paid image fetch
    expect(await fetchStreetViewContext(27.3, -82.5, { monthlyCap: 1 })).toBeNull();
    const imageCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('/maps/api/streetview?'));
    expect(imageCalls).toHaveLength(1);
  });
});

describe('persistent monthly quota across restarts and DB failures', () => {
  it('persists Solar and Street View monthly counts across simulated process restarts', async () => {
    const fakeJpeg = Buffer.from('img');
    global.fetch = jest.fn((url) => {
      const target = String(url);
      if (target.includes('solar.googleapis.com')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ solarPotential: { wholeRoofStats: { groundAreaMeters2: 150 } } }),
        });
      }
      if (target.includes('/streetview/metadata')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ status: 'OK', pano_id: 'p1' }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => fakeJpeg.buffer.slice(fakeJpeg.byteOffset, fakeJpeg.byteOffset + fakeJpeg.byteLength),
      });
    });

    const nov = new Date('2026-11-18T12:00:00Z');
    // Process 1 consumes the full monthly cap for both SKUs
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 1, now: nov })).not.toBeNull();
    expect(await fetchStreetViewContext(27.3, -82.5, { monthlyCap: 1, now: nov })).not.toBeNull();
    expect(mockDbCounts.get(`${SOLAR_QUOTA_BUCKET}|2026-11-01`)).toBe(1);
    expect(mockDbCounts.get(`${STREETVIEW_QUOTA_BUCKET}|2026-11-01`)).toBe(1);

    // Simulate process restart: clear in-memory counters while shared DB retains counts
    _resetMonthlyCounters();
    expect(getMonthlyUsage(nov)).toEqual({ monthKey: '2026-11', solar: 0, streetView: 0 });

    // Process 2 must STILL be blocked by the shared DB counter
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 1, now: nov })).toBeNull();
    expect(await fetchStreetViewContext(27.3, -82.5, { monthlyCap: 1, now: nov })).toBeNull();

    const solarCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('solar.googleapis.com'));
    const svImageCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('/maps/api/streetview?'));
    expect(solarCalls).toHaveLength(1);
    expect(svImageCalls).toHaveLength(1);
  });

  it('falls back to in-memory quota in non-production when DB is unavailable', async () => {
    const failingDb = { raw: jest.fn().mockRejectedValue(new Error('db offline')) };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ solarPotential: { wholeRoofStats: { groundAreaMeters2: 120 } } }),
    });

    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 1, db: failingDb })).not.toBeNull();
    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 1, db: failingDb })).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed in production when DB quota reservation fails', async () => {
    process.env.NODE_ENV = 'production';
    const failingDb = { raw: jest.fn().mockRejectedValue(new Error('db offline')) };
    global.fetch = jest.fn();

    expect(await fetchSolarBuildingInsights(27.3, -82.5, { monthlyCap: 10, db: failingDb })).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
