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
const { isInServiceAreaBox, zipFromAddressText } = require('./service-area');
const { countyLotPinForAddress } = require('./property-lookup/county-lot-pin');
const { redactAccessCodes } = require('./context-aggregator');
const { containsReportAccessCode } = require('./service-report/technician-report-copy');
const { parseRawAddress } = require('../utils/address-normalizer');

const CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const DEFAULT_TIMEOUT_MS = 3000;
const RETRY_DELAYS_MS = [15_000, 60_000];
const ACCESS_NOTE_SPLIT_RE = /\s*(?:\[redacted\]|[;|—–]|\s--\s|\bgate\s*(?:code|pin|combo|#|is|:|\d)|\b(?:code|pin|combo|combination|garage|lock\s?box|alarm|keypad|buzzer|passcode|password|call|text|ask\s+for|ring)\b)/i;
const STREET_NUMBER_RE = /^\d+[A-Za-z]?\s+\S/;
const CITY_WORDS_RE = /^[A-Za-z][A-Za-z.\s'-]{1,40}$/;

function trimToZipBoundary(text, zip) {
  if (!zip) return text;
  const idx = text.lastIndexOf(zip);
  if (idx < 0) return text;
  return text.slice(0, idx + zip.length).trim();
}

function maskLeadingHouseNumber(text) {
  return String(text || '').replace(/^(\s*)\d+[A-Za-z]?(\s+)/, '$1NUM$2');
}

function redactPreservingHouseAndZip(bounded) {
  const lead = bounded.match(/^(\s*\d+[A-Za-z]?\s+)/);
  const tail = bounded.match(/(\b(?:FL|Florida)\.?,?\s+\d{5}(?:-\d{4})?\s*)$/i);
  const start = lead ? lead[1].length : 0;
  const end = tail ? bounded.length - tail[1].length : bounded.length;
  if (end <= start) return bounded;
  return bounded.slice(0, start) + redactAccessCodes(bounded.slice(start, end)) + bounded.slice(end);
}

function hasPrivateAccessCode(text) {
  const s = String(text || '');
  return redactPreservingHouseAndZip(s) !== s || containsReportAccessCode(maskLeadingHouseNumber(s));
}

function formatStructuredAddress(line1, parsed, zip) {
  const city = parsed?.city && CITY_WORDS_RE.test(parsed.city) && !hasPrivateAccessCode(parsed.city)
    ? parsed.city.trim()
    : null;
  const state = parsed?.state && /^[A-Z]{2}$/i.test(parsed.state) ? parsed.state.toUpperCase() : null;
  // Never send free-form text to an external geocoder: require a street line
  // plus either a 5-digit ZIP or a validated city + 2-letter state.
  if (!zip && !(city && state)) return null;
  const tail = state && zip ? `${state} ${zip}` : (zip || state);
  return [line1, city, tail].filter(Boolean).join(', ');
}

const STATE_ZIP_RE = /\b(?:FL|Florida)\.?,?\s+(\d{5})(?:-\d{4})?\b/i;

function trimToStateZipOrFull(text) {
  const m = text.match(STATE_ZIP_RE);
  if (!m) return text;
  return text.slice(0, m.index + m[0].length).trim();
}

function cleanReminderAddressForGeocode(raw) {
  if (!raw || typeof raw !== 'string') return null;
  // Slice at an explicit FL+ZIP boundary first so a real ZIP is not mistaken
  // for a reverse-order code before trailing notes, then redact any remaining
  // access codes (preserving leading house numbers for streets like "Golden
  // Gate Point") BEFORE splitting so "48219 gate code" can never become a ZIP.
  const noParens = raw.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
  const bounded = trimToStateZipOrFull(noParens);
  const redacted = redactPreservingHouseAndZip(bounded);
  const beforeNote = redacted.split(ACCESS_NOTE_SPLIT_RE)[0] || '';
  const compact = beforeNote
    .replace(/\s+/g, ' ')
    .replace(/,\s*,+/g, ',')
    .replace(/^[,\s-]+|[,\s-]+$/g, '')
    .trim();
  const zip = zipFromAddressText(compact);
  const candidate = trimToZipBoundary(compact, zip).replace(/[,\s-]+$/, '').trim();
  if (!candidate || candidate.length < 5 || !STREET_NUMBER_RE.test(candidate) || hasPrivateAccessCode(candidate)) {
    return null;
  }
  const parsed = parseRawAddress(candidate);
  const line1 = String(parsed?.line1 || candidate.split(',')[0] || '').trim();
  if (!STREET_NUMBER_RE.test(line1) || hasPrivateAccessCode(line1)) return null;
  const full = formatStructuredAddress(line1, parsed, zip);
  if (!full || hasPrivateAccessCode(full)) return null;
  return { full, line1, zip };
}

function validPin(lat, lng, zip = null) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng) || nLat === 0 || nLng === 0) return false;
  return isInServiceAreaBox(nLat, nLng, zip ? { zip } : undefined);
}

function matchZip5(match) {
  return String(match?.addressComponents?.zip || '').slice(0, 5) || null;
}

function parseCensusMatch(data, cleanedZip) {
  const matches = Array.isArray(data?.result?.addressMatches) ? data.result.addressMatches : [];
  if (!matches.length) return { pin: null, definitive: true };
  // Require a unique, ZIP-consistent match so ambiguous multi-candidates or a
  // contradicting ZIP never pin the wrong stop.
  const candidates = cleanedZip
    ? matches.filter((m) => matchZip5(m) === cleanedZip)
    : matches;
  if (candidates.length !== 1) return { pin: null, definitive: true };
  const first = candidates[0] || {};
  const lat = Number(first.coordinates?.y);
  const lng = Number(first.coordinates?.x);
  const matchedZip = matchZip5(first) || cleanedZip || null;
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
  if (!cleaned.line1 || !cleaned.zip) return { pin: null, transientError: false };
  try {
    const lot = await countyLookup({ address_line1: cleaned.line1, zip: cleaned.zip });
    if (lot && validPin(lot.lat, lot.lng, cleaned.zip)) {
      return { pin: { lat: Number(lot.lat), lng: Number(lot.lng), source: 'county' }, transientError: false };
    }
    return { pin: null, transientError: false };
  } catch (err) {
    logger.warn(`[calendar-reminders-geo] county lookup skipped (${err.code || err.name || 'error'})`);
    return { pin: null, transientError: true };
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
    return { pin: null, definitive: Boolean(census.definitive && !county.transientError) };
  } catch (err) {
    logger.warn(`[calendar-reminders-geo] census lookup failed (${err.code || err.name || 'error'})`);
    return { pin: null, definitive: false };
  }
}

/**
 * Resolve and persist a pin with an address-equality CAS guard so an older
 * lookup never clobbers a concurrent address edit, and a slower no-match write
 * never erases an already-resolved pin.
 */
async function geocodeAndStoreReminderPin({ id, address, conn = db, resolver = resolveReminderPin } = {}) {
  const outcome = await attemptReminderPinStore({ id, address, conn, resolver });
  return outcome.pin;
}

async function attemptReminderPinStore({ id, address, conn = db, resolver = resolveReminderPin } = {}) {
  if (!id || !address) return { pin: null, retryable: false };
  const result = await resolver(address);
  if (!result || (!result.pin && !result.definitive)) return { pin: null, retryable: true };
  const now = new Date();
  const patch = result.pin
    ? { lat: result.pin.lat, lng: result.pin.lng, geocode_attempted_at: now, updated_at: now }
    : { lat: null, lng: null, geocode_attempted_at: now, updated_at: now };
  const query = conn('calendar_reminders').where({ id, address });
  if (!result.pin && typeof query.whereNull === 'function') {
    query.whereNull('lat').whereNull('lng');
  }
  const updated = await query.update(patch);
  return { pin: updated > 0 ? (result.pin || null) : null, retryable: false };
}

/**
 * Kick off free geocoding off the HTTP request path, with bounded retries for
 * transient county/Census outages (preserving the address-equality CAS guard).
 * No-op in `NODE_ENV=test` unless an explicit `resolver` is injected.
 */
function scheduleReminderGeocode({
  id,
  address,
  conn = db,
  resolver = null,
  retryDelaysMs = RETRY_DELAYS_MS,
} = {}) {
  if (!id || !address) return;
  if (process.env.NODE_ENV === 'test' && typeof resolver !== 'function') return;
  const effectiveResolver = resolver || resolveReminderPin;
  const runAttempt = (attemptIdx) => {
    attemptReminderPinStore({ id, address, conn, resolver: effectiveResolver })
      .then((outcome) => {
        if (!outcome.retryable || attemptIdx >= retryDelaysMs.length) return;
        const timer = setTimeout(() => runAttempt(attemptIdx + 1), retryDelaysMs[attemptIdx]);
        if (typeof timer.unref === 'function') timer.unref();
      })
      .catch((err) => {
        logger.warn(`[calendar-reminders-geo] background geocode failed (${err.code || err.name || 'error'})`);
      });
  };
  if (typeof setImmediate === 'function') setImmediate(() => runAttempt(0));
  else Promise.resolve().then(() => runAttempt(0));
}

module.exports = {
  cleanReminderAddressForGeocode,
  lookupCensusPin,
  resolveReminderPin,
  geocodeAndStoreReminderPin,
  scheduleReminderGeocode,
};
