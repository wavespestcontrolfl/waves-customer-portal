/**
 * Recent observed rainfall cache for the 24-hour lawn booking rule (owner 2026-12-14).
 *
 * Source: free IEM ASOS hourly observations (work-hour-rain.js fetchHourlyObs,
 * includeSpeci: true, which takes Math.max per station-hour so running hourly
 * totals are never double-counted). Refreshed in the background every 30 minutes
 * into system_settings ('weather.asos_observed_recent') so public booking routes
 * NEVER make a blocking outbound HTTP call for observed rain (<2ms DB read with
 * 5-minute in-memory cache; fail-open when missing or stale > 3 hours).
 *
 * Nearest-station-only rule: each property maps to its single nearest SWFL ASOS
 * station (SRQ, VNC, PGD, SPG) so rain at a distant station never marks another
 * county wet. Threshold: >= 0.10" cumulative over the elapsed past hours inside
 * [slotStart - beforeHours, min(slotStart, now)) (single threshold, no thunder
 * trigger).
 */
const logger = require('../logger');
const { fetchHourlyObs, stationsNear, STATIONS } = require('./work-hour-rain');
const { isInServiceAreaCoarseBox } = require('../service-area');
const { etDateString, addETDays, etParts, parseETDateTime } = require('../../utils/datetime-et');

const SETTINGS_KEY = 'weather.asos_observed_recent';
const OBSERVED_LAWN_RAIN_INCHES = 0.10;
const HOUR_MS = 60 * 60 * 1000;
const SNAPSHOT_STALE_MS = 3 * 60 * 60 * 1000;
const MEMORY_CACHE_TTL_MS = 5 * 60 * 1000;
const EPSILON = 1e-9;

let _memCache = null; // { at: number, snapshot: object|null }

function stripMeta(obs) {
  if (!obs || typeof obs !== 'object') return null;
  const out = {};
  for (const [station, hours] of Object.entries(obs)) {
    if (station.startsWith('_') || !hours || typeof hours !== 'object') continue;
    const valid = {};
    for (const [hr, val] of Object.entries(hours)) {
      const n = Number(val);
      if (Number.isFinite(n)) valid[hr] = n;
    }
    if (Object.keys(valid).length > 0) out[station] = valid;
  }
  return Object.keys(out).length ? out : null;
}

function mergeDayObs(priorDay, freshDay) {
  if (!priorDay) return freshDay;
  if (!freshDay) return priorDay;
  const merged = {};
  for (const station of new Set([...Object.keys(priorDay), ...Object.keys(freshDay)])) {
    const pHours = priorDay[station] || {};
    const fHours = freshDay[station] || {};
    const hours = {};
    for (const hr of new Set([...Object.keys(pHours), ...Object.keys(fHours)])) {
      const pVal = Number(pHours[hr]);
      const fVal = Number(fHours[hr]);
      if (Number.isFinite(pVal) && Number.isFinite(fVal)) hours[hr] = Math.max(pVal, fVal);
      else if (Number.isFinite(fVal)) hours[hr] = fVal;
      else if (Number.isFinite(pVal)) hours[hr] = pVal;
    }
    if (Object.keys(hours).length > 0) merged[station] = hours;
  }
  return Object.keys(merged).length ? merged : null;
}

function parseSnapshot(raw) {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || !obj.days || typeof obj.days !== 'object') return null;
    return obj;
  } catch {
    return null;
  }
}

function isFreshSnapshot(snapshot, nowMs) {
  const updatedMs = Date.parse(snapshot?.updatedAt || '');
  return Number.isFinite(updatedMs) && nowMs - updatedMs >= -60 * 60 * 1000 && nowMs - updatedMs <= SNAPSHOT_STALE_MS;
}

async function readSettingRowStrict(conn) {
  if (!conn || typeof conn !== 'function') return null;
  const row = await conn('system_settings').where({ key: SETTINGS_KEY }).first('value');
  return parseSnapshot(row?.value);
}

async function readSettingRow(conn) {
  try {
    return await readSettingRowStrict(conn);
  } catch {
    return null;
  }
}

function isFreshWithin(updatedAt, nowMs, minIntervalMs) {
  if (!(minIntervalMs > 0) || !updatedAt) return false;
  const ageMs = nowMs - Date.parse(updatedAt);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < minIntervalMs;
}

async function readDaySafe(readDay, day) {
  try {
    return stripMeta(await readDay(day));
  } catch {
    return null;
  }
}

async function upsertSnapshot(conn, snapshot, now) {
  await conn('system_settings')
    .insert({
      key: SETTINGS_KEY,
      value: JSON.stringify(snapshot),
      category: 'schedule',
      description: 'Cached 48h SWFL airport ASOS hourly rainfall (free IEM) for 24h lawn booking checks',
    })
    .onConflict('key')
    .merge({ value: JSON.stringify(snapshot), updated_at: now });
}

const STATION_COUNT = Object.keys(STATIONS).length;

function stationDayComplete(hours) {
  if (!hours || typeof hours !== 'object') return false;
  const keys = Object.keys(hours).map(Number).filter(Number.isFinite);
  return keys.length >= 18 && keys.some((hr) => hr >= 20);
}

function hasCompleteYesterdayCoverage(obs) {
  if (!obs || typeof obs !== 'object') return false;
  const completeStations = Object.keys(STATIONS).filter((st) => stationDayComplete(obs[st]));
  return completeStations.length >= Math.max(1, STATION_COUNT - 1);
}

async function resolveYesterdayObs({ prior, yesterday, now, readDay }) {
  const existing = prior?.days?.[yesterday] || null;
  const alreadyFinalized = prior?.finalizedDays?.[yesterday] === true;
  if (existing && alreadyFinalized && etParts(now).hour >= 3) {
    return { obs: existing, finalized: true };
  }
  const fresh = await readDaySafe(readDay, yesterday);
  const obs = mergeDayObs(existing, fresh);
  // Mark finalized only after a next-day read (>= 1 AM ET) yields near-full
  // station & evening coverage so partial IEM replies keep retrying.
  const finalized = alreadyFinalized || Boolean(fresh && etParts(now).hour >= 1 && hasCompleteYesterdayCoverage(obs));
  return { obs, finalized };
}

function buildSnapshot({ now, today, yesterday, todayObs, yesterdayObs, yesterdayFinalized }) {
  const days = { [today]: todayObs };
  if (yesterdayObs) days[yesterday] = yesterdayObs;
  const finalizedDays = yesterdayFinalized ? { [yesterday]: true } : {};
  return { updatedAt: now.toISOString(), days, finalizedDays };
}

/**
 * Refresh the 2-day (yesterday + today ET) ASOS hourly rainfall snapshot in
 * system_settings. Runs in the background scheduler at $0/mo (free IEM ASOS).
 * Never throws; aborts on DB read failure, rejects header-only empty replies,
 * and merges with previously observed buckets so confirmed rain is never erased.
 */
async function refreshRecentObservedRain({ db = null, now = new Date(), fetchObs = null, minIntervalMs = 0 } = {}) {
  const conn = db || require('../../models/db');
  const readDay = fetchObs || ((day) => fetchHourlyObs(day, { includeSpeci: true }));
  const today = etDateString(now);
  const yesterday = etDateString(addETDays(now, -1));
  try {
    const prior = await readSettingRowStrict(conn);
    if (isFreshWithin(prior?.updatedAt, now.getTime(), minIntervalMs)) {
      return { ok: true, skipped: 'fresh', today, yesterday };
    }
    const todayFresh = await readDaySafe(readDay, today);
    if (!todayFresh) {
      logger.warn(`[recent-observed-rain] refresh skipped: ${today} ASOS read unavailable or empty`);
      return { ok: false, reason: 'today_unread', today, yesterday };
    }
    const todayObs = mergeDayObs(prior?.days?.[today], todayFresh);
    const { obs: yesterdayObs, finalized: yesterdayFinalized } = await resolveYesterdayObs({ prior, yesterday, now, readDay });
    const snapshot = buildSnapshot({ now, today, yesterday, todayObs, yesterdayObs, yesterdayFinalized });
    await upsertSnapshot(conn, snapshot, now);
    _memCache = { at: now.getTime(), snapshot };
    return { ok: true, today, yesterday, hasYesterday: Boolean(yesterdayObs) };
  } catch (err) {
    logger.warn(`[recent-observed-rain] refresh failed: ${err.message}`);
    return { ok: false, reason: 'error', error: err.message };
  }
}

/**
 * Fast web-side reader for the cached ASOS observed-rain snapshot.
 * Uses a 5-minute in-memory cache and never makes an outbound HTTP call.
 * Returns null (fail-open) when missing, stale (>3h), or unreadable.
 */
async function loadRecentObservedRain(db, { now = new Date(), bypassCache = false } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!bypassCache && _memCache && nowMs - _memCache.at >= 0 && nowMs - _memCache.at < MEMORY_CACHE_TTL_MS) {
    return isFreshSnapshot(_memCache.snapshot, nowMs) ? _memCache.snapshot : null;
  }
  const snapshot = await readSettingRow(db);
  const fresh = snapshot && isFreshSnapshot(snapshot, nowMs) ? snapshot : null;
  _memCache = { at: nowMs, snapshot: fresh };
  return fresh;
}

function slotStartEpochMs(slot) {
  const date = String(slot?.date || '').slice(0, 10);
  const start = String(slot?.start_time || slot?.windowStart || '').slice(0, 5);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start)) return null;
  const dt = parseETDateTime(`${date}T${start}`);
  return dt ? dt.getTime() : null;
}

function floorHourMs(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

const EMPTY_OBSERVED = Object.freeze({ station: null, inches: 0, wet: false });

function validPoint(point) {
  if (!point || point.lat == null || point.lng == null || point.lat === '' || point.lng === '') return null;
  const lat = Number(point.lat);
  const lng = Number(point.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && isInServiceAreaCoarseBox(lat, lng) ? { lat, lng } : null;
}

function readStationHourInches(days, day, station, hour) {
  const stationDay = days[day]?.[station];
  if (!stationDay) return 0;
  const val = Number(stationDay[hour] ?? stationDay[String(hour)]);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function sumObservedStationInches(days, station, windowStartMs, upperMs) {
  const seenBuckets = new Set();
  let total = 0;
  for (let t = windowStartMs; t < upperMs; t += HOUR_MS) {
    const dt = new Date(t);
    const day = etDateString(dt);
    const { hour } = etParts(dt);
    const bucketKey = `${day}|${hour}`;
    if (seenBuckets.has(bucketKey)) continue;
    seenBuckets.add(bucketKey);
    total += readStationHourInches(days, day, station, hour);
  }
  return total;
}

/**
 * Cumulative observed rainfall (inches) at the property's SINGLE nearest ASOS
 * station over the elapsed past hours inside [slotStart - beforeHours, min(slotStart, now)).
 * Pure, DST-safe (walks UTC epoch hours and deduplicates ET date/hour buckets).
 * Returns { station, inches, wet } with wet = inches >= minInches (default 0.10").
 */
function observedRainInchesBefore(snapshot, point, slot, { beforeHours = 24, minInches = OBSERVED_LAWN_RAIN_INCHES, now = new Date() } = {}) {
  const pt = validPoint(point);
  const startMs = slotStartEpochMs(slot);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!snapshot?.days || !pt || startMs == null || !Number.isFinite(nowMs) || !(beforeHours > 0)) {
    return { ...EMPTY_OBSERVED };
  }
  const windowStartMs = floorHourMs(startMs - beforeHours * HOUR_MS);
  const upperMs = Math.min(startMs, nowMs);
  const station = windowStartMs < upperMs ? (stationsNear(pt)[0] || null) : null;
  if (!station) return { ...EMPTY_OBSERVED };

  const total = sumObservedStationInches(snapshot.days, station, windowStartMs, upperMs);
  return { station, inches: Math.round(total * 100) / 100, wet: total >= minInches - EPSILON };
}

function isObservedRainWetBefore(snapshot, point, slot, opts = {}) {
  return observedRainInchesBefore(snapshot, point, slot, opts).wet === true;
}

/**
 * Filter out confirmed observed-wet slots ONLY when `allowHide` is true (multi-day
 * customer picker browse) AND at least one slot remains so a picker can never empty.
 * Single-day views / commit re-validations keep all slots (demote only).
 */
function filterObservedWetSlots(slots, isWetFn, { allowHide = true } = {}) {
  if (!allowHide || typeof isWetFn !== 'function' || !Array.isArray(slots) || slots.length <= 1) return slots;
  const kept = slots.filter((slot) => !isWetFn(slot));
  return kept.length > 0 ? kept : slots;
}

module.exports = {
  SETTINGS_KEY,
  OBSERVED_LAWN_RAIN_INCHES,
  SNAPSHOT_STALE_MS,
  refreshRecentObservedRain,
  loadRecentObservedRain,
  observedRainInchesBefore,
  isObservedRainWetBefore,
  filterObservedWetSlots,
  _clearCache: () => { _memCache = null; },
};
