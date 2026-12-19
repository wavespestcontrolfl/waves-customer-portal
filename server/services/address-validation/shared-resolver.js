'use strict';

/**
 * Shared $0 Address Resolver — County Parcel GIS fallback + SWFL town/postal-city
 * corroboration for phone calls, inbound website estimates, and SMS lead intake.
 *
 * Gated by GATE_SHARED_ADDRESS_RESOLVER (off | shadow | live, default off).
 * Strict safety contract (Fable 5.2 + Astra + pre-push Codex audit, owner 2026-12-18):
 *   - $0 external API spend (free Manatee and Sarasota ArcGIS rolls with authoritative
 *     situsAddress + situsCity + situsZip; Charlotte and Hillsborough explicitly return
 *     unsupported_county until situs-ZIP layers are wired).
 *   - Fail closed on ANY county timeout, error, or ArcGIS truncation (strictTruncated).
 *   - Requires ZIP or recognizable SWFL city/alias corroboration (never bare house + street).
 *   - ZIP-scoped aliases: when a ZIP is known, only that ZIP's verified postal group applies.
 *   - Corroborates every spoken direction, suffix, and unit; refuses mixed master+unit
 *     condo stacks when unit is omitted.
 *   - Deduplicates by (county, parcelId) and requires exactly 1 matching parcel.
 *   - Fuzzy single-typo matches return suggestion_only, never auto-adopt.
 *   - Excludes Punta Gorda, DeSoto, and non-served Hillsborough ZIPs; stores zero owner names.
 */

const logger = require('../logger');
const { normalizeState, normalizeStreetLine, parseRawAddress, premiseUnitKey, splitStreetLineUnit, unitAnywhereOnLine, STREET_SUFFIX_ALIASES } = require('../../utils/address-normalizer');
const { isExcludedLocality, isExcludedZip } = require('../excluded-localities');
const { SERVICE_AREA_COUNTY_ZIPS } = require('../../config/county-zips');
const { zipToCity, cityAcceptedForZip } = require('../../utils/zip-to-city');
const { lookupCountyParcelsByAddress } = require('../property-lookup/county-parcel-gis');

const DEFAULT_TIMEOUT_MS = 3500;
const MEMO_TTL_MS = 24 * 60 * 60 * 1000;
const MEMO_MAX = 500;
const memo = new Map();
const inFlight = new Map();

const SWFL_TOWN_TYPO_MAP = Object.freeze({
  paris: 'parrish',
  parish: 'parrish',
  parrsh: 'parrish',
  bradinton: 'bradenton',
  bradeton: 'bradenton',
  bradentn: 'bradenton',
  sarsota: 'sarasota',
  sarasotta: 'sarasota',
  'lakewood ranche': 'lakewood ranch',
  'lake wood ranch': 'lakewood ranch',
  venis: 'venice',
  vennice: 'venice',
  palmeto: 'palmetto',
  palmetoo: 'palmetto',
  elenton: 'ellenton',
  nokomas: 'nokomis',
  engelwood: 'englewood',
  northport: 'north port',
  myaka: 'myakka city',
  'myaka city': 'myakka city',
  rusken: 'ruskin',
  'apolo beach': 'apollo beach',
});

// Additional verified SWFL postal-city aliases layered on top of zip-to-city.js
// strictly for live GATE_SHARED_ADDRESS_RESOLVER consumers (zero off/shadow impact).
const RESOLVER_EXTRA_ZIP_ALIASES = Object.freeze({
  34201: ['sarasota', 'university park'],
  34202: ['lakewood ranch', 'sarasota'],
  34228: ['sarasota', 'bradenton'],
  34238: ['palmer ranch'],
  34240: ['lakewood ranch'],
  34243: ['sarasota', 'bradenton'],
});

const CITY_ALIAS_PAIRS = Object.freeze([
  ['lakewood ranch', 'bradenton'],
  ['lakewood ranch', 'sarasota'],
  ['university park', 'bradenton'],
  ['university park', 'sarasota'],
  ['palmer ranch', 'sarasota'],
  ['siesta key', 'sarasota'],
  ['longboat key', 'sarasota'],
  ['longboat key', 'bradenton'],
]);

// Counties whose live ArcGIS layers carry authoritative situsAddress + situsCity + situsZip.
const GIS_SUPPORTED_SHARED_ZIPS = Object.freeze({
  34202: ['Manatee', 'Sarasota'],
  34228: ['Manatee', 'Sarasota'],
  34240: ['Manatee', 'Sarasota'],
  34243: ['Manatee', 'Sarasota'],
});

const GIS_COUNTY_ZIP_SETS = {
  Manatee: new Set(SERVICE_AREA_COUNTY_ZIPS.Manatee),
  Sarasota: new Set(SERVICE_AREA_COUNTY_ZIPS.Sarasota),
};

const ALL_SERVED_ZIPS = new Set([
  ...SERVICE_AREA_COUNTY_ZIPS.Manatee,
  ...SERVICE_AREA_COUNTY_ZIPS.Sarasota,
  ...SERVICE_AREA_COUNTY_ZIPS.Charlotte,
]);

const GIS_COUNTY_CITIES = {
  Manatee: new Set([
    'anna maria', 'bayshore gardens', 'bradenton', 'bradenton beach', 'cortez',
    'duette', 'ellenton', 'holmes beach', 'lakewood ranch', 'longboat key', 'myakka city',
    'palmetto', 'parrish', 'samoset', 'sarasota', 'south bradenton', 'tallevast', 'university park',
  ]),
  Sarasota: new Set([
    'bee ridge', 'bradenton', 'englewood', 'fruitville', 'gulf gate estates', 'lakewood ranch',
    'laurel', 'longboat key', 'myakka city', 'nokomis', 'north port', 'osprey', 'palmer ranch',
    'sarasota', 'siesta key', 'university park', 'venice',
  ]),
};

const ALL_SERVED_CITIES = new Set([
  ...GIS_COUNTY_CITIES.Manatee,
  ...GIS_COUNTY_CITIES.Sarasota,
  'babcock ranch', 'boca grande', 'charlotte harbor', 'el jobean', 'grove city',
  'manasota key', 'placida', 'port charlotte', 'rotonda', 'rotonda west', 'south gulf cove',
]);

const DIR_MAP = Object.freeze({
  n: 'n', north: 'n', s: 's', south: 's', e: 'e', east: 'e', w: 'w', west: 'w',
  ne: 'ne', northeast: 'ne', nw: 'nw', northwest: 'nw', se: 'se', southeast: 'se', sw: 'sw', southwest: 'sw',
});
const MULTI_HOUSE_ADDRESS_RE = /\b\d{2,6}\s*(?:and|&)\s*\d{2,6}\b/i;
const SECOND_STREET_ADDRESS_RE = /(?:,|\band\b|&)\s*\d{1,6}\s+(?:[nsew]\s+)?(?!(?:fl|florida)\b)[a-z0-9]/i;
const cleanCityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const zip5Of = (v) => (String(v || '').match(/\d{5}/) || [''])[0];

function normalizeSwflTown(city) {
  const key = cleanCityKey(city);
  return key ? (SWFL_TOWN_TYPO_MAP[key] || key) : '';
}

function isRecognizedSwflTown(city) {
  const norm = normalizeSwflTown(city);
  return Boolean(norm) && ALL_SERVED_CITIES.has(norm);
}

function isServedServiceAreaZip(zip) {
  const z = zip5Of(zip);
  return Boolean(z) && ALL_SERVED_ZIPS.has(z) && !isExcludedZip(z);
}

function resolverCityAcceptedForZip(z, normCity) {
  if (cityAcceptedForZip(z, normCity)) return true;
  return (RESOLVER_EXTRA_ZIP_ALIASES[z] || []).includes(normCity);
}

function swflCitiesCorroborate(spokenCity, resolvedCity, resolvedZip = null) {
  const a = normalizeSwflTown(spokenCity);
  const b = normalizeSwflTown(resolvedCity);
  if (!a || !b) return false;
  if (isExcludedLocality(a) || isExcludedLocality(b)) return false;
  if (a === b) return true;
  const z = zip5Of(resolvedZip);
  // Consolidate ZIP-scoped aliases on the shared zip-to-city.js registry + live resolver extras.
  if (z) {
    return Boolean(zipToCity(z)) && resolverCityAcceptedForZip(z, a) && resolverCityAcceptedForZip(z, b);
  }
  return CITY_ALIAS_PAIRS.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
}

function isMultiHouseAddress(text) {
  const s = String(text || '');
  return MULTI_HOUSE_ADDRESS_RE.test(s) || SECOND_STREET_ADDRESS_RE.test(s);
}

function peelTrailingDirAndSuffix(tokens) {
  const rest = [...tokens];
  let preDir = '';
  let postDir = '';
  if (rest.length > 1 && DIR_MAP[rest[0]]) preDir = DIR_MAP[rest.shift()];
  if (rest.length > 1 && DIR_MAP[rest[rest.length - 1]]) postDir = DIR_MAP[rest.pop()];
  let suffix = '';
  if (rest.length > 1 && STREET_SUFFIX_ALIASES[rest[rest.length - 1]]) {
    suffix = String(STREET_SUFFIX_ALIASES[rest.pop()]).toLowerCase();
  }
  return { core: rest, preDir, postDir, suffix };
}

const BARE_TRAILING_UNIT_RE = /^(?:[a-z]{0,3}\d+[a-z]?|[a-z0-9]+-[a-z0-9]+|[a-z])$/i;

function isBareUnitToken(tok) {
  return Boolean(tok) && BARE_TRAILING_UNIT_RE.test(tok) && !DIR_MAP[tok] && !STREET_SUFFIX_ALIASES[tok];
}

function peelBareTrailingUnit(tokens) {
  if (tokens.length < 3) return '';
  const last = tokens[tokens.length - 1];
  if (!isBareUnitToken(last)) return '';
  const prev = tokens[tokens.length - 2];
  const prev2 = tokens.length >= 4 ? tokens[tokens.length - 3] : '';
  const afterSuffix = Boolean(STREET_SUFFIX_ALIASES[prev]) || (Boolean(DIR_MAP[prev]) && Boolean(STREET_SUFFIX_ALIASES[prev2]));
  return afterSuffix ? tokens.pop() : '';
}

function parseStreetComponents(rawStreet, rawUnit = '') {
  const { street } = splitStreetLineUnit(String(rawStreet || '').trim());
  const tokens = normalizeStreetLine(street || '').toLowerCase().split(/\s+/).filter(Boolean);
  const houseNumber = /^\d{1,6}$/.test(tokens[0] || '') ? tokens.shift() : null;
  if (!houseNumber || !tokens.length) return null;
  const labeledUnit = premiseUnitKey(rawStreet, rawUnit);
  const bareUnit = labeledUnit ? '' : peelBareTrailingUnit(tokens);
  const unit = labeledUnit || (bareUnit ? premiseUnitKey('', bareUnit) : '');
  const { core, preDir, postDir, suffix } = peelTrailingDirAndSuffix(tokens);
  const pick = core.find((w) => /[a-z0-9]{2,}/.test(w) && !/^\d+$/.test(w)) || core[0] || '';
  const streetWord = pick.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!core.length || streetWord.length < 2) return null;
  return { houseNumber, streetWord, coreText: core.join(' '), preDir, postDir, suffix, unit };
}

function editDistanceOne(a, b) {
  if (!a || !b || a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    diffs += 1;
    if (diffs > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else { i += 1; j += 1; }
  }
  return diffs + (a.length - i) + (b.length - j) === 1;
}

function candidateCountiesFor({ city, zip }) {
  const z = zip5Of(zip);
  if (z) {
    if (GIS_SUPPORTED_SHARED_ZIPS[z]) return [...GIS_SUPPORTED_SHARED_ZIPS[z]];
    // Exclude Charlotte-shared Sarasota ZIPs (34223/34224) until Charlotte carries situsZip.
    if (z === '34223' || z === '34224') return [];
    return Object.entries(GIS_COUNTY_ZIP_SETS).filter(([, set]) => set.has(z)).map(([c]) => c);
  }
  const normCity = normalizeSwflTown(city);
  if (!normCity || normCity === 'englewood') return [];
  return Object.entries(GIS_COUNTY_CITIES).filter(([, set]) => set.has(normCity)).map(([c]) => c);
}

function zipServedByGisCounty(county, zip) {
  if (!zip) return false;
  return Boolean(GIS_COUNTY_ZIP_SETS[county]?.has(zip) || GIS_SUPPORTED_SHARED_ZIPS[zip]?.includes(county));
}

function parcelInServedArea(parcel) {
  const zip = zip5Of(parcel?.situsZip);
  if (!zipServedByGisCounty(parcel?.county, zip)) return false;
  const city = String(parcel?.situsCity || zipToCity(zip) || '').trim();
  return !isExcludedLocality(city) && !isExcludedZip(zip);
}

// Every prefix/suffix direction and suffix spoken by the caller must match positionally.
function dirsCorroborated(spoken, parcel) {
  return spoken.preDir === parcel.preDir && spoken.postDir === parcel.postDir;
}

function coreMatchKind(parsed, p) {
  if (parsed.suffix !== p.suffix) return null;
  if (p.coreText === parsed.coreText) return 'exact';
  const alphaOnly = !/\d/.test(parsed.coreText) && !/\d/.test(p.coreText);
  if (!alphaOnly) return null;
  // Exact collapsed-whitespace match ("oak ridge" === "oakridge"): exact same
  // letter sequence differing only by ASR word spacing, still requiring exact
  // house number, directional, suffix, unit, locality, and 1 unique parcel.
  const collapsedSpoken = parsed.coreText.replace(/\s+/g, '');
  const collapsedParcel = p.coreText.replace(/\s+/g, '');
  if (collapsedSpoken.length >= 6 && collapsedSpoken === collapsedParcel) return 'exact';
  return (parsed.coreText.length >= 6 && editDistanceOne(parsed.coreText, p.coreText)) ? 'fuzzy' : null;
}

function localityMatchesParcel(pCity, pZip, { city, zip }) {
  const inZip = zip5Of(zip);
  if (!pZip) return false;
  if (inZip && inZip !== pZip) return false;
  if (city && (!pCity || !swflCitiesCorroborate(city, pCity, pZip))) return false;
  return Boolean(inZip || (city && pCity));
}

function parcelLocalityEvidence(parcel, locality) {
  const pZip = zip5Of(parcel.situsZip);
  const countyCity = String(parcel.situsCity || '').trim();
  const displayCity = countyCity || zipToCity(pZip) || '';
  const checkCity = zip5Of(locality.zip) ? displayCity : countyCity;
  return localityMatchesParcel(checkCity, pZip, locality) ? { city: displayCity, zip: pZip } : null;
}

function matchParcelAgainstInput(parcel, parsed, locality) {
  if (!parcel?.situsAddress || !parcelInServedArea(parcel)) return null;
  const p = parseStreetComponents(parcel.situsAddress);
  if (!p || p.houseNumber !== parsed.houseNumber || !dirsCorroborated(parsed, p)) return null;
  if (parsed.unit && parsed.unit !== p.unit) return null;
  const loc = parcelLocalityEvidence(parcel, locality);
  const kind = loc ? coreMatchKind(parsed, p) : null;
  if (!kind) return null;
  const unrequestedUnit = !parsed.unit && Boolean(p.unit || Number(parcel.residentialUnits) > 1);
  return { kind, parcel, city: loc.city, zip: loc.zip, unit: p.unit, unrequestedUnit };
}

function formatResolvedParcel(match) {
  return {
    street_line_1: String(match.parcel.situsAddress || '').trim(),
    city: match.city || null,
    state: 'FL',
    postal_code: match.zip || null,
    county: match.parcel.county || null,
  };
}

// Deduplicate strictly by (county, parcelId) so two distinct parcels on the same street never collapse into one.
function dedupeByParcelId(matches) {
  const byId = new Map();
  for (const m of matches) {
    const id = `${m.parcel.county || ''}|${m.parcel.parcelId || m.parcel.situsAddress}`;
    if (!byId.has(id)) byId.set(id, m);
  }
  return [...byId.values()];
}

function summarizeParcelMatches(parcels, parsed, locality) {
  if (parcels === null) return { status: 'county_error', resolved: null };
  const matched = parcels.map((parcel) => matchParcelAgainstInput(parcel, parsed, locality)).filter(Boolean);
  const exact = dedupeByParcelId(matched.filter((m) => m.kind === 'exact'));
  // If caller gave no unit and ANY matching parcel carries a unit (pure unit stack or mixed master+unit), hold as unit_missing.
  if (exact.some((m) => m.unrequestedUnit)) return { status: 'unit_missing', resolved: null };
  if (exact.length === 1) return { status: 'resolved', resolved: formatResolvedParcel(exact[0]), matchType: 'exact_county_parcel' };
  if (exact.length > 1) return { status: 'ambiguous', resolved: null, matchCount: exact.length };
  const fuzzy = dedupeByParcelId(matched.filter((m) => m.kind === 'fuzzy' && !m.unrequestedUnit));
  if (fuzzy.length === 1) return { status: 'suggestion_only', resolved: null, suggestion: formatResolvedParcel(fuzzy[0]), matchType: 'fuzzy_suggestion' };
  return { status: 'not_found', resolved: null };
}

function precheckResolverInput({ street, unit = '', city, state, zip }) {
  if (!street || isMultiHouseAddress(street)) return { error: 'not_eligible' };
  const normState = normalizeState(state);
  if (normState && normState !== 'FL') return { error: 'out_of_state' };
  const normCity = normalizeSwflTown(city);
  if (isExcludedLocality(city) || (normCity && isExcludedLocality(normCity)) || isExcludedZip(zip)) {
    return { error: 'excluded_locality' };
  }
  const parsed = parseStreetComponents(street, unit);
  if (!parsed) return { error: 'not_eligible' };
  const counties = candidateCountiesFor({ city, zip });
  if (!counties.length) {
    const unsupportedServed = isServedServiceAreaZip(zip) || isRecognizedSwflTown(city);
    return { error: unsupportedServed ? 'unsupported_county' : 'no_locality_corroboration' };
  }
  return { parsed, counties };
}

async function queryCountiesStrict(counties, { houseNumber, streetWord }, { lookupParcels, timeoutMs }) {
  const results = await Promise.allSettled(
    counties.map((county) => lookupParcels(
      county,
      { houseNumber, streetWord },
      { timeoutMs, strictTruncated: true },
    )),
  );
  if (results.some((r) => r.status === 'rejected')) return null;
  return results.flatMap((r) => (Array.isArray(r.value) ? r.value : []));
}

const COLLAPSED_MATCH_STATUSES = new Set(['resolved', 'unit_missing', 'ambiguous']);

async function tryCollapsedStreetCountyLookup(pre, locality, deadline, { lookupParcels }) {
  if (!pre.parsed.coreText.includes(' ') || /\d/.test(pre.parsed.coreText)) return null;
  const collapsedWord = pre.parsed.coreText.replace(/\s+/g, '').toUpperCase().slice(0, 6);
  const remCollapsed = deadline - Date.now();
  if (collapsedWord.length < 4 || collapsedWord === pre.parsed.streetWord || remCollapsed < 250) return null;
  const collapsedParcels = await queryCountiesStrict(
    pre.counties,
    { houseNumber: pre.parsed.houseNumber, streetWord: collapsedWord },
    { lookupParcels, timeoutMs: remCollapsed },
  );
  if (collapsedParcels === null) return { status: 'county_error', resolved: null };
  const collapsedOut = summarizeParcelMatches(collapsedParcels, pre.parsed, locality);
  return COLLAPSED_MATCH_STATUSES.has(collapsedOut.status) ? collapsedOut : null;
}

async function runCountyLookupPipeline(pre, locality, { lookupParcels, timeoutMs }) {
  const deadline = Date.now() + Math.max(250, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const exactParcels = await queryCountiesStrict(pre.counties, pre.parsed, { lookupParcels, timeoutMs: Math.max(250, deadline - Date.now()) });
  const exactOut = summarizeParcelMatches(exactParcels, pre.parsed, locality);
  if (exactOut.status !== 'not_found') return exactOut;
  // Collapsed-whitespace lookup for ASR-split compound streets ("Oak Ridge"
  // -> "OAKRIDGE", "La Costa" -> "LACOSTA"): exact letter sequence only.
  const collapsedOut = await tryCollapsedStreetCountyLookup(pre, locality, deadline, { lookupParcels });
  if (collapsedOut) return collapsedOut;
  if (pre.parsed.streetWord.length < 5 || /\d/.test(pre.parsed.coreText)) return exactOut;
  const remaining = deadline - Date.now();
  if (remaining < 250) return exactOut;
  const prefixParcels = await queryCountiesStrict(
    pre.counties,
    { houseNumber: pre.parsed.houseNumber, streetWord: pre.parsed.streetWord.slice(0, 4) },
    { lookupParcels, timeoutMs: remaining },
  );
  if (prefixParcels === null) return { status: 'county_error', resolved: null };
  const prefixOut = summarizeParcelMatches(prefixParcels, pre.parsed, locality);
  return prefixOut.status === 'suggestion_only' ? prefixOut : exactOut;
}

function storeMemoResult(key, out) {
  if (out.status === 'county_error') return;
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value);
  memo.set(key, { at: Date.now(), value: out });
}

function readCachedOrInFlight(key, skipCache) {
  if (skipCache) return null;
  const cached = memo.get(key);
  if (cached && Date.now() - cached.at < MEMO_TTL_MS) return cached.value;
  return inFlight.get(key) || null;
}

async function resolveAddressViaCountyGis({
  street, unit = '', city = '', state = '', zip = '',
  lookupParcels = lookupCountyParcelsByAddress,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  skipCache = false,
} = {}) {
  const pre = precheckResolverInput({ street, unit, city, state, zip });
  if (pre.error) return { status: pre.error, resolved: null };

  const key = `${String(street).trim().toLowerCase()}|${premiseUnitKey(street, unit)}|${normalizeSwflTown(city)}|${zip5Of(zip)}`;
  const existing = readCachedOrInFlight(key, skipCache);
  if (existing) return existing;

  const run = runCountyLookupPipeline(pre, { city, zip }, { lookupParcels, timeoutMs });
  if (!skipCache) inFlight.set(key, run);
  try {
    const out = await run;
    if (!skipCache) storeMemoResult(key, out);
    logger.info('[shared-address-resolver] county GIS result', { status: out.status, counties: pre.counties.length });
    return out;
  } finally {
    if (!skipCache) inFlight.delete(key);
  }
}

const RAW_UNIT_DESIGNATOR_RE = /\b(?:apt|apartment|unit|ste|suite|bldg|building|lot|spc|space|trlr|rm|floor)\b(?:\.?\s+#?|\.?#\s*)([A-Z0-9]+(?:-[A-Z0-9]+)*)\b|#\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)\b/gi;

function extractUnitFromRawAddress(raw) {
  const s = String(raw || '').trim();
  const matches = [...s.matchAll(RAW_UNIT_DESIGNATOR_RE)].map((m) => m[0].trim());
  if (matches.length) return matches.join(' ');
  return unitAnywhereOnLine(s) || '';
}

function hasUnconsumedTailSegments(raw, parsed, unit) {
  const parts = String(raw || '').split(',').slice(1);
  if (!parts.length) return false;
  const strip = [
    parsed.city, parsed.state, parsed.zip,
    'united states of america', 'united states', 'usa', 'us', 'fl', 'florida',
    ...(unit ? unit.split(/\s+/) : []),
  ].filter(Boolean).map((t) => String(t).trim().toLowerCase());
  for (const seg of parts) {
    let rem = seg.trim().toLowerCase();
    for (const tok of strip) {
      rem = rem.replace(new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' ');
    }
    if (/[a-z0-9]/i.test(rem)) return true;
  }
  return false;
}

function parseGisQueryFromRawAddress(rawAddress, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const raw = String(rawAddress || '').trim();
  if (isMultiHouseAddress(raw)) {
    return { street: '', unit: '', city: '', state: 'FL', zip: '', timeoutMs };
  }
  const parsed = parseRawAddress(raw);
  const unit = extractUnitFromRawAddress(raw);
  if (/\d/.test(parsed.city || '') || hasUnconsumedTailSegments(raw, parsed, unit)) {
    return { street: '', unit: '', city: '', state: 'FL', zip: '', timeoutMs };
  }
  return {
    street: parsed.line1 || raw,
    unit,
    city: parsed.city || '',
    state: parsed.state || 'FL',
    zip: parsed.zip || '',
    timeoutMs,
  };
}

module.exports = {
  normalizeSwflTown,
  isRecognizedSwflTown,
  isServedServiceAreaZip,
  swflCitiesCorroborate,
  isMultiHouseAddress,
  parseStreetComponents,
  parseGisQueryFromRawAddress,
  candidateCountiesFor,
  resolveAddressViaCountyGis,
  _private: { memo, inFlight, editDistanceOne, extractUnitFromRawAddress },
};
