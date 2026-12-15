'use strict';

/**
 * $0/mo free pin resolver for Calendar Reminders & Drive-Bys.
 *
 * Strictly zero paid API calls (never calls Google Geocoding or Google Places):
 *   1. Manatee / Sarasota County GIS parcel centroid (`countyLotPinForAddress`)
 *   2. US Census Bureau Geocoder (`geocoding.geo.census.gov`, 3 s timeout,
 *      address-only query, service-area bounded)
 *
 * Writes coordinates off the HTTP request path with an address-equality CAS
 * guard so an in-flight lookup never overwrites a newer address edit.
 */

const db = require('../models/db');
const logger = require('./logger');
const { isInServiceAreaBox } = require('./service-area');
const { countyLotPinForAddress } = require('./property-lookup/county-lot-pin');

const CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const DEFAULT_TIMEOUT_MS = 3000;
const ZIP5_RE = /\b(\d{5})(?:-\d{4})?\b/;

function cleanReminderAddressForGeocode(raw) {
  if (!raw || typeof raw !== 'string') return null;
  // Strip parenthetical instructions like "(DL Branch; East Manatee ...)" before geocoding.
  const stripped = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/,\s*,+/g, ',')
    .replace(/^[,\s-]+|[,\s-]+$/g, '')
    .trim();
  if (!stripped || stripped.length < 5) return null;
  const zipMatch = stripped.match(ZIP5_RE);
  const zip = zipMatch ? zipMatch[1] : null;
  const line1 = stripped.split(',')[0].trim();
  return { full: stripped, line1, zip };
}

function validPin(lat, lng, zip = null) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng) || nLat === 0 || nLng === 0) return false;
  return isInServiceAreaBox(nLat, nLng, zip ? { zip } : undefined);
}

function parseCensusMatch(data, cleanedZip) {
  const matches = Array.isArray(data?.result?.addressMatches) ? data.result.addressMatches : [];
  if (!matches.length) return { pin: null, definitive: true };
  const first = matches[0] || {};
  const lat = Number(first.coordinates?.y);
  const lng = Number(first.coordinates?.x);
  const matchedZip = String(first.addressComponents?.zip || cleanedZip || '').slice(0, 5) || null;
  if (!validPin(lat, lng, matchedZip)) return { pin: null, definitive: true };
  return {
    pin: { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)), source: 'census' },
    definitive: true,
  };
}

async function lookupCensusPin(cleaned, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!cleaned?.full || typeof fetchImpl !== 'function') return { pin: null, definitive: false };
  const url = `${CENSUS_URL}?address=${encodeURIComponent(cleaned.full)}&benchmark=Public_AR_Current&format=json`;
  const resp = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp || !resp.ok) return { pin: null, definitive: false };
  return parseCensusMatch(await resp.json(), cleaned.zip);
}

async function tryCountyPin(cleaned, countyLookup) {
  if (!cleaned.line1 || !cleaned.zip) return { pin: null, checked: false };
  try {
    const lot = await countyLookup({ address_line1: cleaned.line1, zip: cleaned.zip });
    if (lot && validPin(lot.lat, lot.lng, cleaned.zip)) {
      return { pin: { lat: Number(lot.lat), lng: Number(lot.lng), source: 'county' }, checked: true };
    }
    return { pin: null, checked: true };
  } catch (err) {
    logger.warn(`[calendar-reminders-geo] county lookup skipped (${err.code || err.name || 'error'})`);
    return { pin: null, checked: false };
  }
}

/**
 * Resolve a free map pin for a reminder address.
 * Returns `{ pin: { lat, lng, source } | null, definitive: boolean }`.
 * Never throws and never calls a paid API.
 */
async function resolveReminderPin(rawAddress, deps = {}) {
  const cleaned = cleanReminderAddressForGeocode(rawAddress);
  if (!cleaned) return { pin: null, definitive: true };

  const county = await tryCountyPin(cleaned, deps.countyLotPinForAddress || countyLotPinForAddress);
  if (county.pin) return { pin: county.pin, definitive: true };

  try {
    const census = await lookupCensusPin(cleaned, deps);
    if (census.pin) return census;
    return { pin: null, definitive: census.definitive || county.checked };
  } catch (err) {
    logger.warn(`[calendar-reminders-geo] census lookup failed (${err.code || err.name || 'error'})`);
    return { pin: null, definitive: false };
  }
}

/**
 * Resolve and persist a pin with an address-equality CAS guard so an older
 * lookup never clobbers a concurrent address edit.
 */
async function geocodeAndStoreReminderPin({ id, address, conn = db, resolver = resolveReminderPin } = {}) {
  if (!id || !address) return null;
  const result = await resolver(address);
  if (!result || (!result.pin && !result.definitive)) return null;
  const now = new Date();
  const patch = result.pin
    ? { lat: result.pin.lat, lng: result.pin.lng, geocode_attempted_at: now, updated_at: now }
    : { lat: null, lng: null, geocode_attempted_at: now, updated_at: now };
  const updated = await conn('calendar_reminders')
    .where({ id, address })
    .update(patch);
  return updated > 0 ? (result.pin || null) : null;
}

/**
 * Kick off free geocoding off the HTTP request path.
 * No-op in `NODE_ENV=test` unless an explicit `resolver` is injected.
 */
function scheduleReminderGeocode({ id, address, conn = db, resolver = null } = {}) {
  if (!id || !address) return;
  if (process.env.NODE_ENV === 'test' && typeof resolver !== 'function') return;
  const run = () => {
    geocodeAndStoreReminderPin({ id, address, conn, resolver: resolver || resolveReminderPin }).catch((err) => {
      logger.warn(`[calendar-reminders-geo] background geocode failed (${err.code || err.name || 'error'})`);
    });
  };
  if (typeof setImmediate === 'function') setImmediate(run);
  else Promise.resolve().then(run);
}

module.exports = {
  cleanReminderAddressForGeocode,
  lookupCensusPin,
  resolveReminderPin,
  geocodeAndStoreReminderPin,
  scheduleReminderGeocode,
};
