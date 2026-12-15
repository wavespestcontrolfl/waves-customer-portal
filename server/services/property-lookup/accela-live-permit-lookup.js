'use strict';

/**
 * On-demand live Accela Citizen Access (ACA) building-permit lookup for
 * unassessed new-construction homes (Manatee County + City of North Port /
 * Wellen Park). Triggered ONLY when county home size is missing (~2-4/mo).
 */
const logger = require('../logger');
const {
  decodeEntities, stripTagsText, hiddenInputs, labelValuePairs, parseCount, isBlockedAcaPage, fetchAcaPage,
} = require('./accela-http');

const PARSER_VERSION = 1;
const ACA_HOST = 'aca-prod.accela.com';
const DEFAULT_BUDGET_MS = 12000;
const DEFAULT_HOP_GAP_MS = 250;
const MAX_DETAIL_HOPS = 3;
const CIRCUIT_OPEN_MS = 15 * 60 * 1000;
const PERMIT_SQFT_MIN = 400;
const PERMIT_SQFT_MAX = 15000;
const MIN_CONDITIONED_RATIO = 0.45;
const CONFLICT_TOLERANCE = 0.10;
const DEFAULT_START_DATE = '01/01/2018';
const EMPTY_SEARCH_RE = /your search returned no results/i;

const SEARCH_NUM_FROM = 'ctl00$PlaceHolderMain$generalSearchForm$txtGSNumber$ChildControl0';
const SEARCH_NUM_TO = 'ctl00$PlaceHolderMain$generalSearchForm$txtGSNumber$ChildControl1';
const SEARCH_STREET = 'ctl00$PlaceHolderMain$generalSearchForm$txtGSStreetName';
const SEARCH_START_DATE = 'ctl00$PlaceHolderMain$generalSearchForm$txtGSStartDate';
const SEARCH_TARGET = 'ctl00$PlaceHolderMain$btnNewSearch';

const MANATEE_ZIPS = new Set([
  '34201', '34202', '34203', '34205', '34207', '34208', '34209', '34210', '34211', '34212', '34215',
  '34216', '34217', '34218', '34219', '34221', '34222', '34228', '34243', '34250', '34251', '34260',
  '34264', '34270', '34280', '34281', '34282',
]);
// City of North Port municipality includes Wellen Park (Venice 34293 mailing city).
const NORTHPORT_ZIPS = new Set(['34286', '34287', '34288', '34289', '34291', '34293']);

const AGENCIES = Object.freeze({
  MANATEE: Object.freeze({
    code: 'MANATEE', label: 'Manatee', baseUrl: `https://${ACA_HOST}/MANATEE/Cap/`,
    homeUrl: `https://${ACA_HOST}/MANATEE/Cap/CapHome.aspx?module=Building&TabName=Building`, detailPath: '/MANATEE/Cap/CapDetail.aspx',
  }),
  NORTHPORT: Object.freeze({
    code: 'NORTHPORT', label: 'North Port', baseUrl: `https://${ACA_HOST}/NORTHPORT/Cap/`,
    homeUrl: `https://${ACA_HOST}/NORTHPORT/Cap/CapHome.aspx?module=Building&TabName=Building`, detailPath: '/NORTHPORT/Cap/CapDetail.aspx',
  }),
});

const ALLOWED_STATUSES = new Set([
  'closed', 'complete', 'completed', 'issued', 'permit issued', 'active', 'open', 'schedule inspection',
  'finaled', 'final', 'co issued', 'c.o. issued', 'certificate of occupancy', 'inspection', 'in progress',
  'approved', 'ready to issue', 'temp co', 'tco',
]);
const DIRECTIONALS = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'NORTH', 'SOUTH', 'EAST', 'WEST']);
const NON_NEW_BUILD_WORK_RE = /alteration|addition|remodel|renovation|reroof|roof|demo|demolition|accessory|garage|shed|fence|pool|screen|enclosure|solar|generator|mechanical|electrical|plumbing|gas/i;

const AGENCY_DETAIL_LABELS = Object.freeze({
  NORTHPORT: Object.freeze({
    units: ['how many dwelling units are in the structure'],
    conditioned: ['what is the square footage under air conditioning'],
    underRoof: ['what is the total square footage of the entire structure'],
    stories: ['how many floors does the structure have'],
    bedrooms: ['how many bedrooms'],
    bathrooms: ['how many bathrooms with a toilet', 'how many bathrooms'],
  }),
  MANATEE: Object.freeze({
    units: ['number of units', 'dwelling units'],
    conditioned: ['square footage (conditioned)'],
    underRoof: ['total square footage (under roof)'],
    stories: ['number of stories'],
    bedrooms: ['number of bedrooms'],
    bathrooms: ['number of bathrooms'],
  }),
});

const hostCircuitUntil = new Map();
const inFlightLookups = new Map();

function isLivePermitLookupDisabled() {
  return ['1', 'true', 'on'].includes(String(process.env.LIVE_PERMIT_LOOKUP_DISABLED || '').trim().toLowerCase());
}

function extractZip5(text) {
  const m = String(text || '').match(/\b(34\d{3})(?:-\d{4})?\b/);
  return m ? m[1] : null;
}

function resolveAccelaAgency({ address, county, zip } = {}) {
  const resolvedZip = extractZip5(zip) || extractZip5(address);
  if (!resolvedZip) return null;
  const countyNorm = String(county || '').trim().toLowerCase();
  if (NORTHPORT_ZIPS.has(resolvedZip) && countyNorm !== 'manatee') return 'NORTHPORT';
  if (MANATEE_ZIPS.has(resolvedZip) && countyNorm !== 'sarasota') return 'MANATEE';
  return null;
}

function parseSearchAddressParts(address, fallbackZip = null) {
  const raw = String(address || '').trim();
  const numMatch = raw.split(',')[0].trim().match(/^(\d{1,7})\s+(.+)$/);
  if (!numMatch) return null;
  const tokens = numMatch[2].replace(/[^A-Za-z0-9\s-]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const idx = tokens.length > 1 && DIRECTIONALS.has(tokens[0].toUpperCase()) ? 1 : 0;
  const streetWord = (tokens[idx] || '').toUpperCase();
  const zip = extractZip5(fallbackZip) || extractZip5(raw);
  return streetWord.length >= 2 && zip ? { houseNumber: numMatch[1], streetWord, zip } : null;
}

const isAllowedPermitStatus = (status) => ALLOWED_STATUSES.has(String(status || '').trim().toLowerCase().replace(/\s+/g, ' '));

function classifyPermitType(agencyCode, recordType) {
  const norm = String(recordType || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (agencyCode === 'NORTHPORT') {
    if (norm === 'residential new') return 'building';
    if (norm === 'residential pool') return 'pool';
    return norm === 'residential screen enclosure' ? 'enclosure' : null;
  }
  if (agencyCode === 'MANATEE') {
    if (norm === 'residential' || norm === 'new single family') return 'building';
    if (norm === 'pool-spa' || norm === 'pool_spa' || norm === 'pool/spa') return 'pool';
    return norm === 'aluminum structure' ? 'enclosure' : null;
  }
  return null;
}

function validateDetailUrl(rawLink, agency) {
  if (!rawLink) return null;
  try {
    const resolved = new URL(decodeEntities(rawLink), agency.baseUrl);
    if (resolved.protocol !== 'https:' || resolved.hostname !== ACA_HOST) return null;
    return resolved.pathname.toLowerCase() === agency.detailPath.toLowerCase() ? resolved.toString() : null;
  } catch { return null; }
}

function parseMdyToIso(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

function mapHeaderColumns(headerHtml) {
  const headers = [...headerHtml.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => stripTagsText(m[1]).toLowerCase());
  const findIdx = (patterns) => headers.findIndex((h) => patterns.some((p) => h === p || h.includes(p)));
  return {
    date: findIdx(['date']), recordNumber: findIdx(['record number', 'permit number']),
    recordType: findIdx(['record type', 'permit type']), address: findIdx(['address']),
    status: findIdx(['status']), description: findIdx(['description']),
  };
}

function detectPagination(html) {
  const m = String(html || '').match(/Showing\s+(\d+)\s*-\s*(\d+)\s+of\s+(\d+)/i);
  if (m && Number(m[2]) < Number(m[3])) return true;
  return /<a[^>]*class="[^"]*aca_pagination_next[^"]*"[^>]*href=/i.test(String(html || ''));
}

function parseGridRow(rowHtml, cols, agency) {
  const tds = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => stripTagsText(c[1]));
  const cell = (idx) => (idx >= 0 ? (tds[idx] || '') : '');
  const rawLink = rowHtml.match(/CapDetail\.aspx[^"'<>\s]*/i)?.[0] || null;
  return {
    date: cell(cols.date), permitNo: cell(cols.recordNumber), recordType: cell(cols.recordType),
    address: cell(cols.address), status: cell(cols.status), description: cell(cols.description),
    detailUrl: validateDetailUrl(rawLink, agency),
  };
}

function parseSearchResultsGrid(html, agency) {
  const src = String(html || '');
  if (EMPTY_SEARCH_RE.test(src)) return { kind: 'empty', rows: [], hasMore: false };
  const headerMatch = src.match(/<tr[^>]*class="[^"]*ACA_TabRow_Header[^"]*"[^>]*>([\s\S]*?)<\/tr>/i);
  if (!headerMatch || !/gdvPermitList/i.test(src)) return { kind: 'unrecognized', rows: [], hasMore: false };
  const cols = mapHeaderColumns(headerMatch[1]);
  if (cols.recordType < 0 || cols.address < 0) return { kind: 'unrecognized', rows: [], hasMore: false };
  const rows = [...src.matchAll(/<tr[^>]*class="[^"]*ACA_TabRow_(?:Odd|Even)[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((m) => parseGridRow(m[1], cols, agency));
  return { kind: 'grid', rows, hasMore: detectPagination(src) };
}

function rowMatchesAddressAndZip(typedAddress, typedZip, rowAddress, streetMatcher) {
  const rowZip = extractZip5(rowAddress);
  return Boolean(rowAddress && typedZip && rowZip === typedZip && streetMatcher(typedAddress, rowAddress) === true);
}

const findPairValue = (pairs, prefixes) => (pairs.find(([l]) => prefixes.some((p) => l.startsWith(p)))?.[1] ?? null);
const parseOptionalCount = (raw, rules) => (raw !== null && raw !== '' ? parseCount(raw, rules) : null);

function validateAreaPair(conditionedRaw, underRoofRaw) {
  const cond = parseOptionalCount(conditionedRaw, { min: PERMIT_SQFT_MIN, max: PERMIT_SQFT_MAX, decimals: true });
  if (cond === null) return null;
  const conditionedSqft = Math.round(cond);
  const underParsed = parseOptionalCount(underRoofRaw, { min: PERMIT_SQFT_MIN, max: 60000, decimals: true });
  const underRoofSqft = underParsed !== null ? Math.round(underParsed) : null;
  if (underRoofSqft !== null && (conditionedSqft > underRoofSqft || (conditionedSqft / underRoofSqft) < MIN_CONDITIONED_RATIO)) return null;
  return { conditionedSqft, underRoofSqft };
}

function parseDetailBuildingFacts(html, agencyCode) {
  const pairs = labelValuePairs(html);
  const labels = AGENCY_DETAIL_LABELS[agencyCode];
  if (!pairs.length || !labels) return null;
  const workType = agencyCode === 'MANATEE' ? findPairValue(pairs, ['type of work']) : null;
  if (workType && NON_NEW_BUILD_WORK_RE.test(workType)) return null;
  const unitsRaw = findPairValue(pairs, labels.units);
  if (unitsRaw !== null && unitsRaw !== '' && parseCount(unitsRaw, { min: 1, max: 100 }) !== 1) return null;
  const areas = validateAreaPair(findPairValue(pairs, labels.conditioned), findPairValue(pairs, labels.underRoof));
  if (!areas) return null;
  return {
    ...areas,
    stories: parseOptionalCount(findPairValue(pairs, labels.stories), { min: 1, max: 4 }),
    bedrooms: parseOptionalCount(findPairValue(pairs, labels.bedrooms), { min: 0, max: 20 }),
    bathrooms: parseOptionalCount(findPairValue(pairs, labels.bathrooms), { min: 0.5, max: 20, decimals: true }),
  };
}

function parseSingleRedirectMeta(html) {
  const text = stripTagsText(html);
  const rec = text.match(/Record\s+([A-Z0-9-]+)\s*:\s*([^\n]+?)\s+Record Status\s*:\s*([^\n]+?)(?:\s+Expiration|\s+Create|\s+Record Info)/i);
  const loc = text.match(/Work Location\s+(.+?)(?:\s+United States|\s+Record Details|\s+Owner|\s+Applicant)/i);
  return { permitNo: rec?.[1]?.trim() || null, recordType: rec?.[2]?.trim() || null, status: rec?.[3]?.trim() || null, address: loc?.[1]?.trim() || null };
}

function keepNewestPermit(current, candidate) {
  if (!candidate) return current;
  if (!current || (candidate.issuedAt && (!current.issuedAt || candidate.issuedAt > current.issuedAt))) return candidate;
  return current;
}

function extractPoolPermitsFromRows(rows, agencyCode) {
  let poolPermit = null;
  let enclosurePermit = null;
  for (const row of rows) {
    const kind = classifyPermitType(agencyCode, row.recordType);
    if (kind !== 'pool' && kind !== 'enclosure') continue;
    const item = { permitNo: row.permitNo || null, type: row.recordType || null, issuedAt: parseMdyToIso(row.date), status: row.status || null, source: 'accela_live' };
    if (kind === 'pool') poolPermit = keepNewestPermit(poolPermit, item);
    else enclosurePermit = keepNewestPermit(enclosurePermit, item);
  }
  return poolPermit || enclosurePermit ? { poolPermit, enclosurePermit } : null;
}

function permitsConflict(foundList) {
  if (foundList.length < 2) return false;
  const sizes = foundList.map((f) => f.conditionedSqft);
  const max = Math.max(...sizes);
  return max > 0 && ((max - Math.min(...sizes)) / max) > CONFLICT_TOLERANCE;
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new Error('aca_aborted')); return; }
    const onAbort = () => { clearTimeout(t); reject(signal.reason || new Error('aca_aborted')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildFormPostBody(homeHtml, parts) {
  const hidden = hiddenInputs(homeHtml);
  if (!hidden.__VIEWSTATE || !String(homeHtml || '').includes(`name="${SEARCH_STREET}"`)) return null;
  const form = new URLSearchParams(hidden);
  form.set(SEARCH_NUM_FROM, parts.houseNumber);
  if (String(homeHtml).includes(`name="${SEARCH_NUM_TO}"`)) form.set(SEARCH_NUM_TO, parts.houseNumber);
  form.set(SEARCH_STREET, parts.streetWord);
  if (String(homeHtml).includes(`name="${SEARCH_START_DATE}"`)) form.set(SEARCH_START_DATE, DEFAULT_START_DATE);
  form.set('__EVENTTARGET', SEARCH_TARGET);
  form.set('__EVENTARGUMENT', '');
  return form.toString();
}

function buildFactRecord(agency, row, parsed, nowIso) {
  return {
    source: 'accela_live', agency: agency.code, agencyLabel: agency.label, matchedBy: 'address',
    permitNo: row.permitNo || null, rowAddress: row.address || null, status: row.status || null,
    issuedAt: parseMdyToIso(row.date), coIssuedAt: null, fetchedAt: nowIso, parserVersion: PARSER_VERSION,
    ...parsed,
  };
}

function handleSingleRedirectResult({ agency, address, parts, streetMatcher, searchRes, nowIso, hops }) {
  const meta = parseSingleRedirectMeta(searchRes.text);
  if (!rowMatchesAddressAndZip(address, parts.zip, meta.address, streetMatcher) || !isAllowedPermitStatus(meta.status)) {
    return { outcome: 'not_found', facts: null, poolPermits: null, hops };
  }
  if (classifyPermitType(agency.code, meta.recordType) === 'building') {
    const parsed = parseDetailBuildingFacts(searchRes.text, agency.code);
    if (parsed) return { outcome: 'found', facts: buildFactRecord(agency, meta, parsed, nowIso), poolPermits: null, hops };
  }
  return { outcome: 'not_found', facts: null, poolPermits: extractPoolPermitsFromRows([meta], agency.code), hops };
}

async function fetchBuildingFactsFromGrid({ agency, buildingRows, hasMore, poolPermits, searchUrl, hopFetch, remaining, now, nowIso }) {
  const validFacts = [];
  for (const row of buildingRows) {
    if (remaining() < 1000) return { outcome: 'timeout', facts: null, poolPermits };
    const det = await hopFetch(row.detailUrl, { referer: searchUrl });
    if (isBlockedAcaPage(det.status, det.text)) {
      hostCircuitUntil.set(ACA_HOST, now() + CIRCUIT_OPEN_MS);
      return { outcome: 'unavailable', facts: null, poolPermits };
    }
    const parsed = parseDetailBuildingFacts(det.text, agency.code);
    if (parsed) validFacts.push(buildFactRecord(agency, row, parsed, nowIso));
  }
  if (permitsConflict(validFacts)) return { outcome: 'ambiguous', facts: null, poolPermits };
  if (validFacts.length) return { outcome: 'found', facts: validFacts[0], poolPermits };
  return { outcome: hasMore ? 'incomplete' : 'not_found', facts: null, poolPermits };
}

async function runAccelaSearch({ agency, address, parts, streetMatcher, budgetMs, hopGapMs, fetchImpl, now }) {
  const deadline = now() + budgetMs;
  const controller = new AbortController();
  const hardTimer = setTimeout(() => controller.abort(new Error('aca_budget_exceeded')), budgetMs);
  const cookies = [];
  let hops = 0;
  const remaining = () => Math.max(0, deadline - now());
  const hopFetch = async (url, opts) => {
    if (hops > 0) await sleepWithSignal(Math.min(hopGapMs, remaining()), controller.signal);
    const left = remaining();
    if (left < 500) throw new Error('aca_budget_exceeded');
    hops += 1;
    return fetchAcaPage(url, { ...opts, cookies, timeoutMs: left, signal: controller.signal, fetchImpl });
  };
  try {
    const home = await hopFetch(agency.homeUrl, { referer: agency.homeUrl });
    if (isBlockedAcaPage(home.status, home.text)) { hostCircuitUntil.set(ACA_HOST, now() + CIRCUIT_OPEN_MS); return { outcome: 'unavailable', facts: null, poolPermits: null, hops }; }
    const postBody = buildFormPostBody(home.text, parts);
    if (!postBody) return { outcome: 'unavailable', facts: null, poolPermits: null, hops };
    const searchRes = await hopFetch(agency.homeUrl, { body: postBody, referer: agency.homeUrl });
    if (isBlockedAcaPage(searchRes.status, searchRes.text)) { hostCircuitUntil.set(ACA_HOST, now() + CIRCUIT_OPEN_MS); return { outcome: 'unavailable', facts: null, poolPermits: null, hops }; }
    const nowIso = new Date(now()).toISOString();
    if (/CapDetail\.aspx/i.test(searchRes.url)) return handleSingleRedirectResult({ agency, address, parts, streetMatcher, searchRes, nowIso, hops });
    const grid = parseSearchResultsGrid(searchRes.text, agency);
    if (grid.kind === 'empty') return { outcome: 'not_found', facts: null, poolPermits: null, hops };
    if (grid.kind !== 'grid') return { outcome: 'unavailable', facts: null, poolPermits: null, hops };
    const matchingRows = grid.rows.filter((r) => isAllowedPermitStatus(r.status) && rowMatchesAddressAndZip(address, parts.zip, r.address, streetMatcher));
    const poolPermits = extractPoolPermitsFromRows(matchingRows, agency.code);
    const buildingRows = matchingRows.filter((r) => classifyPermitType(agency.code, r.recordType) === 'building' && r.detailUrl).slice(0, MAX_DETAIL_HOPS);
    if (!buildingRows.length) return { outcome: grid.hasMore ? 'incomplete' : 'not_found', facts: null, poolPermits, hops };
    const detailOut = await fetchBuildingFactsFromGrid({ agency, buildingRows, hasMore: grid.hasMore, poolPermits, searchUrl: searchRes.url, hopFetch, remaining, now, nowIso });
    return { ...detailOut, hops };
  } catch (err) {
    return { outcome: /timeout|budget|abort/i.test(String(err?.message || err?.name || '')) ? 'timeout' : 'unavailable', facts: null, poolPermits: null, hops };
  } finally {
    clearTimeout(hardTimer);
  }
}

function logLivePermitOutcome(agencyCode, out, elapsedMs) {
  logger.info('[accela-live-permit] lookup', {
    agency: agencyCode, outcome: out.outcome, elapsedMs, hops: out.hops || 0,
    hasFacts: Boolean(out.facts), hasPool: Boolean(out.poolPermits?.poolPermit), hasEnclosure: Boolean(out.poolPermits?.enclosurePermit),
  });
}

function precheckLiveLookup({ address, county, zip, streetMatcher, now }) {
  if (isLivePermitLookupDisabled()) return { skip: { outcome: 'disabled', facts: null, poolPermits: null, agency: null } };
  const agencyCode = resolveAccelaAgency({ address, county, zip });
  if (!agencyCode) return { skip: { outcome: 'unsupported', facts: null, poolPermits: null, agency: null } };
  const parts = parseSearchAddressParts(address, zip);
  if (!parts || typeof streetMatcher !== 'function') return { skip: { outcome: 'unsupported', facts: null, poolPermits: null, agency: agencyCode } };
  if (now() < (hostCircuitUntil.get(ACA_HOST) || 0)) {
    logger.info('[accela-live-permit] lookup', { agency: agencyCode, outcome: 'circuit_open', elapsedMs: 0, hops: 0 });
    return { skip: { outcome: 'unavailable', facts: null, poolPermits: null, agency: agencyCode } };
  }
  return { agencyCode, parts };
}

function normalizeDedupeStreet(address) {
  return String(address || '')
    .split(',')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function lookupLiveAccelaPermits({
  address, county = null, zip = null, streetMatcher,
  budgetMs = DEFAULT_BUDGET_MS, hopGapMs = DEFAULT_HOP_GAP_MS, fetchImpl = global.fetch, now = Date.now,
} = {}) {
  const check = precheckLiveLookup({ address, county, zip, streetMatcher, now });
  if (check.skip) return check.skip;
  const { agencyCode, parts } = check;
  const dedupeKey = `${agencyCode}:${normalizeDedupeStreet(address)}:${parts.zip}`;
  if (inFlightLookups.has(dedupeKey)) return inFlightLookups.get(dedupeKey);
  const t0 = now();
  const cappedBudget = Math.min(DEFAULT_BUDGET_MS, Math.max(1500, Number(budgetMs) || DEFAULT_BUDGET_MS));
  const runPromise = runAccelaSearch({ agency: AGENCIES[agencyCode], address, parts, streetMatcher, budgetMs: cappedBudget, hopGapMs, fetchImpl, now })
    .then((res) => { const out = { ...res, agency: agencyCode, parserVersion: PARSER_VERSION }; logLivePermitOutcome(agencyCode, out, now() - t0); return out; })
    .finally(() => inFlightLookups.delete(dedupeKey));
  inFlightLookups.set(dedupeKey, runPromise);
  return runPromise;
}

function resetLivePermitStateForTests() { hostCircuitUntil.clear(); inFlightLookups.clear(); }

module.exports = {
  PARSER_VERSION, DEFAULT_BUDGET_MS, AGENCIES, isLivePermitLookupDisabled, resolveAccelaAgency, lookupLiveAccelaPermits,
  _private: {
    extractZip5, parseSearchAddressParts, isAllowedPermitStatus, classifyPermitType, validateDetailUrl, parseMdyToIso,
    parseSearchResultsGrid, rowMatchesAddressAndZip, parseDetailBuildingFacts, parseSingleRedirectMeta,
    extractPoolPermitsFromRows, permitsConflict, resetLivePermitStateForTests,
  },
};
