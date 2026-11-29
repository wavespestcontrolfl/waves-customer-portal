/**
 * Google Maps Solar API & Street View Static Property Enrichment
 *
 * Provides deterministic building roof footprint metrics via the Solar API
 * (`buildingInsights:findClosest`) and front-of-house visual context via
 * Street View Static (gated behind a free metadata availability preflight).
 *
 * Safety guardrails:
 *  - Monthly per-SKU call caps sit safely below Google Maps Platform's
 *    10,000/month free tiers (default 8,000/month each) and are reserved
 *    atomically in Postgres (`public_llm_daily_usage`, keyed by SKU bucket and
 *    UTC billing month start date) so counts persist across restarts and
 *    multiple replicas. In production, DB reservation failures fail closed;
 *    in non-production/test environments without a live DB, an in-memory
 *    fallback counter is used.
 *  - Every network call is timeout-guarded and returns `null` on 403/404/429,
 *    quota exhaustion, or transport failure without breaking the quote flow.
 *  - API keys are never logged or returned to callers.
 */

const logger = require('./logger');

const SQFT_PER_SQM = 10.7639;
const DEFAULT_SOLAR_MONTHLY_CAP = 8000;
const DEFAULT_STREETVIEW_MONTHLY_CAP = 8000;
const DEFAULT_TIMEOUT_MS = 5000;

const SOLAR_QUOTA_BUCKET = 'google-solar-monthly';
const STREETVIEW_QUOTA_BUCKET = 'google-streetview-monthly';
const QUOTA_BUCKETS = {
  solar: SOLAR_QUOTA_BUCKET,
  streetView: STREETVIEW_QUOTA_BUCKET,
};

const SOLAR_ENDPOINT = 'https://solar.googleapis.com/v1/buildingInsights:findClosest';
const STREETVIEW_METADATA_ENDPOINT = 'https://maps.googleapis.com/maps/api/streetview/metadata';
const STREETVIEW_IMAGE_ENDPOINT = 'https://maps.googleapis.com/maps/api/streetview';

const monthlyState = {
  monthKey: '',
  solar: 0,
  streetView: 0,
};

function currentMonthKey(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function monthStartDate(now = new Date()) {
  return `${currentMonthKey(now)}-01`;
}

function syncMonthBucket(now = new Date()) {
  const key = currentMonthKey(now);
  if (monthlyState.monthKey !== key) {
    monthlyState.monthKey = key;
    monthlyState.solar = 0;
    monthlyState.streetView = 0;
  }
}

function tryConsumeInMemoryQuota(bucket, cap, now = new Date()) {
  if (cap <= 0) return false;
  syncMonthBucket(now);
  if (monthlyState[bucket] >= cap) return false;
  monthlyState[bucket] += 1;
  return true;
}

function resolveDb(options = {}) {
  if (options.db !== undefined) return options.db;
  try {
    return require('../models/db');
  } catch {
    return null;
  }
}

async function tryConsumeMonthlyQuota(bucket, cap, options = {}) {
  if (cap <= 0) return false;
  const now = options.now || new Date();
  const db = resolveDb(options);

  if (db && typeof db.raw === 'function') {
    try {
      const dbBucket = QUOTA_BUCKETS[bucket];
      const result = await db.raw(
        `INSERT INTO public_llm_daily_usage (bucket, day, count)
         VALUES (?, ?::date, 1)
         ON CONFLICT (bucket, day)
         DO UPDATE SET count = public_llm_daily_usage.count + 1, updated_at = now()
         WHERE public_llm_daily_usage.count < ?
         RETURNING count`,
        [dbBucket, monthStartDate(now), cap],
      );
      const count = Number(result?.rows?.[0]?.count);
      if (!Number.isFinite(count)) return false;
      syncMonthBucket(now);
      monthlyState[bucket] = Math.max(monthlyState[bucket], count);
      return true;
    } catch (err) {
      logger.warn(`Solar/StreetView monthly quota DB reservation failed (${bucket}): ${err.message}`);
      if (process.env.NODE_ENV === 'production') return false;
    }
  } else if (process.env.NODE_ENV === 'production') {
    logger.warn(`Solar/StreetView monthly quota DB unavailable in production (${bucket}); failing closed`);
    return false;
  }

  return tryConsumeInMemoryQuota(bucket, cap, now);
}

function getMonthlyUsage(now = new Date()) {
  syncMonthBucket(now);
  return {
    monthKey: monthlyState.monthKey,
    solar: monthlyState.solar,
    streetView: monthlyState.streetView,
  };
}

function _resetMonthlyCounters() {
  monthlyState.monthKey = '';
  monthlyState.solar = 0;
  monthlyState.streetView = 0;
}

function resolveApiKey(options = {}) {
  return options.apiKey || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY || '';
}

function parseCoordinates(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || typeof lat === 'boolean') return null;
  if (lng === null || lng === undefined || lng === '' || typeof lng === 'boolean') return null;
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return null;
  if (latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) return null;
  return { lat: latNum, lng: lngNum };
}

async function fetchWithTimeout(url, timeoutMs, readBody) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    return await readBody(resp);
  } finally {
    clearTimeout(timer);
  }
}

function formatImageryDate(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  if (typeof raw === 'object' && Number.isFinite(Number(raw.year))) {
    const y = String(Math.trunc(Number(raw.year))).padStart(4, '0');
    const m = Number.isFinite(Number(raw.month)) ? String(Math.trunc(Number(raw.month))).padStart(2, '0') : '01';
    const d = Number.isFinite(Number(raw.day)) ? String(Math.trunc(Number(raw.day))).padStart(2, '0') : '01';
    return `${y}-${m}-${d}`;
  }
  return null;
}

function pickPositiveNumber(...candidates) {
  for (const raw of candidates) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function extractSolarMetrics(data) {
  const potential = data?.solarPotential;
  if (!potential || typeof potential !== 'object') return null;

  // Prefer full-building projected groundAreaMeters2 (which includes unassigned
  // roof sections omitted by wholeRoofStats), falling back to segmented
  // wholeRoofStats.groundAreaMeters2, then surface areaMeters2 when absent.
  const areaSqm = pickPositiveNumber(
    potential.buildingStats?.groundAreaMeters2,
    potential.wholeRoofStats?.groundAreaMeters2,
    potential.buildingStats?.areaMeters2,
    potential.wholeRoofStats?.areaMeters2,
  );

  const buildingFootprintSqft = areaSqm !== null ? Math.round(areaSqm * SQFT_PER_SQM) : null;
  const roofSegmentCount = Array.isArray(potential.roofSegmentStats)
    ? potential.roofSegmentStats.length
    : null;
  const rawSunshine = Number(potential.maxSunshineHoursPerYear);
  const maxSunshineHoursPerYear = Number.isFinite(rawSunshine) && rawSunshine >= 0
    ? Math.round(rawSunshine)
    : null;
  const imageryDate = formatImageryDate(data.imageryDate);

  if (buildingFootprintSqft === null && roofSegmentCount === null && maxSunshineHoursPerYear === null) {
    return null;
  }

  return {
    buildingFootprintSqft,
    roofSegmentCount,
    maxSunshineHoursPerYear,
    imageryDate,
  };
}

/**
 * Fetch deterministic building roof insights from Google Solar API.
 * Returns null on missing key, cap reached, 403/404/429, or network failure.
 */
async function fetchSolarBuildingInsights(lat, lng, options = {}) {
  const coords = parseCoordinates(lat, lng);
  const apiKey = resolveApiKey(options);
  if (!coords || !apiKey) return null;

  const cap = Number.isFinite(Number(options.monthlyCap)) ? Number(options.monthlyCap) : DEFAULT_SOLAR_MONTHLY_CAP;
  if (!(await tryConsumeMonthlyQuota('solar', cap, options))) {
    logger.warn('Solar API monthly free-tier safety cap reached; skipping buildingInsights call');
    return null;
  }

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const params = new URLSearchParams({
    'location.latitude': String(coords.lat),
    'location.longitude': String(coords.lng),
    requiredQuality: options.requiredQuality || 'MEDIUM',
    key: apiKey,
  });

  try {
    return await fetchWithTimeout(`${SOLAR_ENDPOINT}?${params.toString()}`, timeoutMs, async (resp) => {
      if (!resp || !resp.ok) {
        logger.warn(`Solar API buildingInsights unavailable (HTTP ${resp?.status || 'unknown'})`);
        return null;
      }
      const data = await resp.json();
      return extractSolarMetrics(data);
    });
  } catch (err) {
    logger.warn(`Solar API buildingInsights failed: ${err.message}`);
    return null;
  }
}

async function fetchStreetViewMetadata(location, apiKey, timeoutMs) {
  const metaParams = new URLSearchParams({ location, source: 'outdoor', key: apiKey });
  try {
    return await fetchWithTimeout(`${STREETVIEW_METADATA_ENDPOINT}?${metaParams.toString()}`, timeoutMs, async (metaResp) => {
      if (!metaResp || !metaResp.ok) {
        logger.warn(`Street View metadata unavailable (HTTP ${metaResp?.status || 'unknown'})`);
        return null;
      }
      return metaResp.json();
    });
  } catch (err) {
    logger.warn(`Street View metadata check failed: ${err.message}`);
    return null;
  }
}

async function fetchStreetViewImage(location, apiKey, timeoutMs) {
  const imageParams = new URLSearchParams({
    size: '640x480',
    fov: '80',
    pitch: '5',
    source: 'outdoor',
    location,
    key: apiKey,
  });
  try {
    return await fetchWithTimeout(`${STREETVIEW_IMAGE_ENDPOINT}?${imageParams.toString()}`, timeoutMs, async (imgResp) => {
      if (!imgResp || !imgResp.ok) {
        logger.warn(`Street View image fetch unavailable (HTTP ${imgResp?.status || 'unknown'})`);
        return null;
      }
      const buffer = await imgResp.arrayBuffer();
      if (!buffer || buffer.byteLength === 0) return null;

      const rawMime = imgResp.headers?.get?.('content-type') || 'image/jpeg';
      const mimeType = rawMime.split(';')[0].trim() || 'image/jpeg';
      return { imageBase64: Buffer.from(buffer).toString('base64'), mimeType };
    });
  } catch (err) {
    logger.warn(`Street View image fetch failed: ${err.message}`);
    return null;
  }
}

/**
 * Fetch a front-of-house Street View image as base64.
 * Always calls the free metadata endpoint first; only fetches the paid Static
 * image when metadata returns `status === 'OK'` and the monthly cap has room.
 */
async function fetchStreetViewContext(lat, lng, options = {}) {
  const coords = parseCoordinates(lat, lng);
  const apiKey = resolveApiKey(options);
  if (!coords || !apiKey) return null;

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const location = `${coords.lat},${coords.lng}`;

  const meta = await fetchStreetViewMetadata(location, apiKey, timeoutMs);
  if (meta?.status !== 'OK') return null;

  const cap = Number.isFinite(Number(options.monthlyCap)) ? Number(options.monthlyCap) : DEFAULT_STREETVIEW_MONTHLY_CAP;
  if (!(await tryConsumeMonthlyQuota('streetView', cap, options))) {
    logger.warn('Street View Static monthly free-tier safety cap reached; skipping image fetch');
    return null;
  }

  const img = await fetchStreetViewImage(location, apiKey, timeoutMs);
  if (!img) return null;

  return {
    imageBase64: img.imageBase64,
    mimeType: img.mimeType,
    panoId: meta.pano_id || null,
    captureDate: meta.date || null,
  };
}

module.exports = {
  SQFT_PER_SQM,
  DEFAULT_SOLAR_MONTHLY_CAP,
  DEFAULT_STREETVIEW_MONTHLY_CAP,
  SOLAR_QUOTA_BUCKET,
  STREETVIEW_QUOTA_BUCKET,
  fetchSolarBuildingInsights,
  fetchStreetViewContext,
  getMonthlyUsage,
  _resetMonthlyCounters,
};
