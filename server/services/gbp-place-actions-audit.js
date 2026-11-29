/**
 * Google Business Profile "Book Online" Place Action Links — Strictly Read-Only Audit.
 *
 * Owner ruling (2026-10-30, gbp-listing-edits-need-explicit-ok): the portal NEVER
 * edits live Google Business Profile listings automatically. This service issues
 * GET requests only (zero POST/PATCH/PUT/DELETE calls) and returns the expected
 * canonical URL so the owner can copy-paste any fix into Google Business Profile
 * manually.
 */
const { WAVES_LOCATIONS, findGbpLocationByUtmContent } = require('../config/locations');
const featureGates = require('../config/feature-gates');
const defaultGbpService = require('./google-business');
const logger = require('./logger');

const PLACE_ACTIONS_API_BASE = 'https://mybusinessplaceactions.googleapis.com/v1';
const BOOK_ONLINE_BASE_URL = 'https://www.wavespestcontrol.com/book/';
const PUBLIC_BOOKING_ORIGINS = new Set([
  'https://www.wavespestcontrol.com',
  'https://wavespestcontrol.com',
]);
const PORTAL_BOOKING_ORIGIN = 'https://portal.wavespestcontrol.com';
const ALLOWED_BOOKING_ORIGINS = new Set([
  ...PUBLIC_BOOKING_ORIGINS,
  PORTAL_BOOKING_ORIGIN,
]);
const BOOK_ONLINE_UTM = Object.freeze({
  source: 'gbp',
  medium: 'organic',
  campaign: 'book-online',
});
const ACCEPTED_BOOK_CAMPAIGNS = new Set(['book-online', 'book_online']);
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const DEFAULT_TIMEOUT_MS = 10_000;

function buildExpectedBookOnlineUrl(locationOrId) {
  const loc = typeof locationOrId === 'string'
    ? WAVES_LOCATIONS.find((item) => item.id === locationOrId)
    : locationOrId;
  if (!loc) return null;
  const url = new URL(BOOK_ONLINE_BASE_URL);
  url.searchParams.set('utm_source', BOOK_ONLINE_UTM.source);
  url.searchParams.set('utm_medium', BOOK_ONLINE_UTM.medium);
  url.searchParams.set('utm_campaign', BOOK_ONLINE_UTM.campaign);
  url.searchParams.set('utm_content', loc.gbpUtmContent || loc.id);
  return url.href;
}

function resolveGoogleLocationId(loc) {
  if (!loc) return null;
  if (loc.googleLocationId) return String(loc.googleLocationId).trim();
  const match = String(loc.googleLocationResourceName || '').match(/locations\/([^/]+)/);
  return match ? match[1] : null;
}

function googleErrorWord(body) {
  try {
    const word = JSON.parse(body)?.error?.status;
    return typeof word === 'string' && /^[A-Z_]{2,40}$/.test(word) ? word : '';
  } catch {
    return '';
  }
}

async function readPlaceActionsPage(res) {
  if (!res.ok) {
    const word = googleErrorWord(await res.text().catch(() => ''));
    const message = `GBP listPlaceActionLinks ${res.status}${word ? ` ${word}` : ''}`;
    throw Object.assign(new Error(message), { googleStatus: res.status, googleErrorWord: word || null });
  }
  const text = await res.text();
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  const trimmed = text.trimStart();
  if (!contentType.includes('application/json') && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    throw Object.assign(
      new Error(`GBP listPlaceActionLinks returned non-JSON response (status ${res.status})`),
      { googleStatus: res.status },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(
      new Error(`GBP listPlaceActionLinks returned malformed JSON (status ${res.status})`),
      { googleStatus: res.status },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(
      new Error(`GBP listPlaceActionLinks returned invalid payload shape (status ${res.status})`),
      { googleStatus: res.status, code: 'invalid_payload' },
    );
  }
  if (parsed.placeActionLinks !== undefined) {
    if (!Array.isArray(parsed.placeActionLinks)) {
      throw Object.assign(
        new Error(`GBP listPlaceActionLinks returned non-array placeActionLinks (status ${res.status})`),
        { googleStatus: res.status, code: 'invalid_payload' },
      );
    }
    const hasInvalidRecord = parsed.placeActionLinks.some(
      (item) => !item || typeof item !== 'object' || Array.isArray(item) || typeof item.placeActionType !== 'string' || !item.placeActionType.trim(),
    );
    if (hasInvalidRecord) {
      throw Object.assign(
        new Error(`GBP listPlaceActionLinks returned malformed link record (status ${res.status})`),
        { googleStatus: res.status, code: 'invalid_payload' },
      );
    }
  }
  return parsed;
}

function buildPlaceActionsUrl(googleLocationId, pageToken) {
  const params = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
  if (pageToken) params.set('pageToken', pageToken);
  return `${PLACE_ACTIONS_API_BASE}/locations/${encodeURIComponent(googleLocationId)}/placeActionLinks?${params.toString()}`;
}

async function fetchSinglePage(url, headers, { fetchImpl, timeoutMs }) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
    return await readPlaceActionsPage(res);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function listPlaceActionLinks(loc, {
  gbpService = defaultGbpService,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const googleLocationId = resolveGoogleLocationId(loc);
  if (!googleLocationId) {
    throw Object.assign(new Error(`No Google location ID configured for ${loc?.id || 'unknown'}`), {
      code: 'missing_google_location_id',
    });
  }

  const headers = await gbpService._getHeaders(loc.id);
  const links = [];
  const seenTokens = new Set();
  let pageToken = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = buildPlaceActionsUrl(googleLocationId, pageToken);
    const data = await fetchSinglePage(url, headers, { fetchImpl, timeoutMs });
    if (Array.isArray(data?.placeActionLinks)) {
      links.push(...data.placeActionLinks);
    }
    const nextToken = data?.nextPageToken || null;
    if (!nextToken) return links;
    if (seenTokens.has(nextToken)) {
      throw Object.assign(
        new Error('GBP listPlaceActionLinks pagination failed: repeated nextPageToken'),
        { code: 'incomplete_pagination' },
      );
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  throw Object.assign(
    new Error(`GBP listPlaceActionLinks pagination exceeded ${MAX_PAGES} pages`),
    { code: 'incomplete_pagination' },
  );
}

function isBookingPath(pathname) {
  const normalized = String(pathname || '').replace(/\/+$/, '') || '/';
  return normalized.toLowerCase() === '/book';
}

function checkUtmParams(searchParams, loc) {
  const issues = [];
  const source = String(searchParams.get('utm_source') || '').trim().toLowerCase();
  const medium = String(searchParams.get('utm_medium') || '').trim().toLowerCase();
  const campaign = String(searchParams.get('utm_campaign') || '').trim().toLowerCase();
  const content = String(searchParams.get('utm_content') || '').trim();

  if (!source) issues.push('missing_utm_source');
  else if (source !== BOOK_ONLINE_UTM.source) issues.push('utm_source_mismatch');

  if (!medium) issues.push('missing_utm_medium');
  else if (medium !== BOOK_ONLINE_UTM.medium) issues.push('utm_medium_mismatch');

  if (!campaign) issues.push('missing_utm_campaign');
  else if (!ACCEPTED_BOOK_CAMPAIGNS.has(campaign)) issues.push('utm_campaign_mismatch');

  if (!content) {
    issues.push('missing_utm_content');
  } else {
    const matchedLoc = findGbpLocationByUtmContent(content);
    if (!matchedLoc || matchedLoc.id !== loc.id) issues.push('utm_content_mismatch');
  }

  return { issues, utm: { source: source || null, medium: medium || null, campaign: campaign || null, content: content || null } };
}

function isPortalBookingOpenToProspects({ bookingCustomersOnly, selfBooking } = {}) {
  const selfBookingEnabled = typeof selfBooking === 'boolean'
    ? selfBooking
    : Boolean(featureGates.isEnabled('selfBooking'));
  const customersOnly = typeof bookingCustomersOnly === 'boolean'
    ? bookingCustomersOnly
    : Boolean(featureGates.isEnabled('bookingCustomersOnly'));
  return { selfBookingEnabled, customersOnly };
}

function inspectBookOnlineUri(uri, loc, { bookingCustomersOnly, selfBooking } = {}) {
  if (!uri || typeof uri !== 'string') {
    return { ok: false, issues: ['missing_uri'], parsed: null };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(uri);
  } catch {
    return { ok: false, issues: ['invalid_url'], parsed: null };
  }

  const issues = [];
  if (parsedUrl.protocol !== 'https:') issues.push('non_https_protocol');
  const origin = parsedUrl.origin.toLowerCase();
  if (!ALLOWED_BOOKING_ORIGINS.has(origin)) {
    issues.push('unexpected_host');
  } else if (origin === PORTAL_BOOKING_ORIGIN) {
    const { selfBookingEnabled, customersOnly } = isPortalBookingOpenToProspects({ bookingCustomersOnly, selfBooking });
    if (!selfBookingEnabled) issues.push('portal_self_booking_disabled');
    else if (customersOnly) issues.push('portal_host_customers_only');
  }
  if (!isBookingPath(parsedUrl.pathname)) issues.push('unexpected_path');

  const utmCheck = checkUtmParams(parsedUrl.searchParams, loc);
  issues.push(...utmCheck.issues);

  return {
    ok: issues.length === 0,
    issues,
    parsed: { origin, host: parsedUrl.hostname.toLowerCase(), path: parsedUrl.pathname, utm: utmCheck.utm },
  };
}

function summarizeAppointmentLink(link, loc, opts) {
  const evaluation = inspectBookOnlineUri(link?.uri, loc, opts);
  return {
    name: link?.name || null,
    uri: link?.uri || null,
    providerType: link?.providerType || null,
    placeActionType: link?.placeActionType || null,
    isPreferred: Boolean(link?.isPreferred),
    isDisabled: Boolean(link?.isDisabled),
    isEditable: link?.isEditable ?? null,
    updateTime: link?.updateTime || null,
    ok: evaluation.ok,
    issues: evaluation.issues,
  };
}

function classifyAppointmentLinks(links, loc, opts = {}) {
  const expectedUrl = buildExpectedBookOnlineUrl(loc);
  const appointmentLinks = (Array.isArray(links) ? links : [])
    .filter((link) => String(link?.placeActionType || '').toUpperCase() === 'APPOINTMENT')
    .map((link) => summarizeAppointmentLink(link, loc, opts));

  const activeAppointmentLinks = appointmentLinks.filter((l) => !l.isDisabled);
  if (activeAppointmentLinks.length === 0) {
    return {
      status: 'missing',
      expectedUrl,
      issues: ['missing_appointment_link'],
      matchedLink: null,
      appointmentLinks,
    };
  }

  const primaryLinks = activeAppointmentLinks.filter(
    (l) => String(l.providerType || '').toUpperCase() === 'MERCHANT' || l.isPreferred,
  );
  const candidates = primaryLinks.length > 0 ? primaryLinks : activeAppointmentLinks;
  const matchedLink = candidates.find((l) => l.ok) || null;
  const allCandidatesOk = candidates.every((l) => l.ok);

  if (allCandidatesOk) {
    return {
      status: 'ok',
      expectedUrl,
      issues: [],
      matchedLink,
      appointmentLinks,
    };
  }

  const issueSet = new Set();
  for (const link of candidates) {
    for (const issue of link.issues) issueSet.add(issue);
  }
  return {
    status: 'drift',
    expectedUrl,
    issues: Array.from(issueSet),
    matchedLink,
    appointmentLinks,
  };
}

const DIRECT_ERROR_CODES = new Set([
  'missing_google_location_id',
  'incomplete_pagination',
  'invalid_payload',
]);
const HTTP_STATUS_ERROR_CODES = {
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
};

function classifyFetchError(err, gbpService, locationId) {
  const msg = String(err?.message || 'Unknown error');
  const httpStatus = err?.googleStatus || null;
  if (DIRECT_ERROR_CODES.has(err?.code)) {
    return { status: 'error', errorCode: err.code, httpStatus: err.code === 'invalid_payload' ? httpStatus : null, error: msg };
  }
  if (/no gbp credentials/i.test(msg)) {
    const tokenLookupError = gbpService?._tokenLookupErrors?.[locationId];
    if (tokenLookupError) {
      return { status: 'error', errorCode: 'token_lookup_failed', httpStatus: null, error: `GBP token lookup failed for ${locationId}: ${tokenLookupError}` };
    }
    return { status: 'unconfigured', errorCode: 'unconfigured', httpStatus: null, error: msg };
  }
  if (HTTP_STATUS_ERROR_CODES[httpStatus]) {
    return { status: 'error', errorCode: HTTP_STATUS_ERROR_CODES[httpStatus], httpStatus, error: msg };
  }
  if (err?.name === 'AbortError') {
    return { status: 'error', errorCode: 'timeout', httpStatus: null, error: 'GBP Place Actions request timed out' };
  }
  return { status: 'error', errorCode: 'api_error', httpStatus, error: msg };
}

async function auditLocationBookOnlineLinks(loc, opts = {}) {
  const expectedUrl = buildExpectedBookOnlineUrl(loc);
  const googleLocationId = resolveGoogleLocationId(loc);
  const base = {
    locationId: loc.id,
    locationName: loc.name,
    area: loc.area,
    googleLocationId,
    expectedUrl,
  };

  try {
    const links = await listPlaceActionLinks(loc, opts);
    const classified = classifyAppointmentLinks(links, loc, opts);
    return {
      ...base,
      ...classified,
      totalPlaceActionLinks: links.length,
      error: null,
      errorCode: null,
      httpStatus: 200,
    };
  } catch (err) {
    const failure = classifyFetchError(err, opts.gbpService || defaultGbpService, loc.id);
    logger.warn(`[gbp-place-actions-audit] ${loc.id} failed (${failure.errorCode}): ${failure.error}`);
    return {
      ...base,
      status: failure.status,
      issues: [failure.errorCode],
      matchedLink: null,
      appointmentLinks: [],
      totalPlaceActionLinks: 0,
      error: failure.error,
      errorCode: failure.errorCode,
      httpStatus: failure.httpStatus,
    };
  }
}

async function auditAllBookOnlineLinks({
  locationId = null,
  gbpService = defaultGbpService,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  bookingCustomersOnly,
  selfBooking,
} = {}) {
  const targetLocations = locationId
    ? WAVES_LOCATIONS.filter((loc) => loc.id === locationId)
    : WAVES_LOCATIONS;

  const locations = await Promise.all(
    targetLocations.map((loc) => auditLocationBookOnlineLinks(loc, {
      gbpService,
      fetchImpl,
      timeoutMs,
      bookingCustomersOnly,
      selfBooking,
    })),
  );

  const summary = {
    total: locations.length,
    ok: 0,
    missing: 0,
    drift: 0,
    unconfigured: 0,
    error: 0,
  };
  for (const row of locations) {
    if (Object.prototype.hasOwnProperty.call(summary, row.status)) {
      summary[row.status] += 1;
    }
  }

  return {
    readOnly: true,
    checkedAt: new Date().toISOString(),
    summary,
    locations,
  };
}

module.exports = {
  PLACE_ACTIONS_API_BASE,
  BOOK_ONLINE_BASE_URL,
  BOOK_ONLINE_UTM,
  ALLOWED_BOOKING_ORIGINS,
  buildExpectedBookOnlineUrl,
  resolveGoogleLocationId,
  listPlaceActionLinks,
  inspectBookOnlineUri,
  classifyAppointmentLinks,
  auditLocationBookOnlineLinks,
  auditAllBookOnlineLinks,
};
