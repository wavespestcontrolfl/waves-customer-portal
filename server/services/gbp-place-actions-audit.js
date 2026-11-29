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
const { cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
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

const ALERT_AREA = 'Content';
const ALERT_LINK = '/admin/seo';
const ALERT_DONE_WHEN = 'gbp_book_online_ok';
const MAX_ACTION_CHARS = MAX_HEADLINE_CHARS - `${ALERT_AREA} — `.length;

const ISSUE_LABELS = Object.freeze({
  missing_appointment_link: 'missing active Book Online link',
  missing_uri: 'missing booking URL',
  invalid_url: 'invalid booking URL',
  non_https_protocol: 'non-HTTPS URL',
  unexpected_host: 'wrong booking host',
  portal_self_booking_disabled: 'portal self-booking disabled',
  portal_host_customers_only: 'portal host restricted to customers',
  unexpected_path: 'wrong booking path',
  missing_utm_source: 'missing UTM source',
  utm_source_mismatch: 'wrong UTM source',
  missing_utm_medium: 'missing UTM medium',
  utm_medium_mismatch: 'wrong UTM medium',
  missing_utm_campaign: 'missing UTM campaign',
  utm_campaign_mismatch: 'wrong UTM campaign',
  missing_utm_content: 'missing UTM location tag',
  utm_content_mismatch: 'wrong UTM location tag',
});

const alertKey = (locationId) => `gbp-place-actions-audit:${locationId}`;

function formatIssueList(issues) {
  const list = Array.isArray(issues) ? issues.filter(Boolean) : [];
  if (!list.length) return 'link check failed';
  return list.map((issue) => ISSUE_LABELS[issue] || String(issue).toLowerCase().replace(/_/g, ' ')).join(', ');
}

function resolveActualUri(loc) {
  if (!loc || loc.status === 'missing') return null;
  const active = (Array.isArray(loc.appointmentLinks) ? loc.appointmentLinks : []).filter((l) => !l.isDisabled);
  const failingPrimary = active.find((l) => !l.ok && (String(l.providerType || '').toUpperCase() === 'MERCHANT' || l.isPreferred));
  const failingAny = failingPrimary || active.find((l) => !l.ok);
  return failingAny?.uri || loc.matchedLink?.uri || active[0]?.uri || null;
}

function buildLocationAlertContent(loc, actualUri, expectedUri) {
  const locLabel = loc.locationName || loc.locationId;
  if (loc.status === 'missing') {
    const action = cutAtWord(`add ${locLabel} GBP booking link`, MAX_ACTION_CHARS);
    const why = cutAtWord(`The ${locLabel} Google Business Profile has no active Book Online link.`, MAX_WHY_CHARS);
    const detail = `Location: ${locLabel} (${loc.locationId}). Status: missing active Book Online link. Expected URL: ${expectedUri || 'unknown'}.`;
    return { action, why, detail };
  }

  const issueText = formatIssueList(loc.issues);
  const action = cutAtWord(`fix ${locLabel} GBP booking link`, MAX_ACTION_CHARS);
  const why = cutAtWord(`${locLabel} GBP Book Online link failed checks: ${issueText}.`, MAX_WHY_CHARS);
  const detail = `Location: ${locLabel} (${loc.locationId}). Status: drift (${issueText}). Current URL: ${actualUri || 'none'}. Expected URL: ${expectedUri || 'unknown'}.`;
  return { action, why, detail };
}

async function runWeeklyGbpPlaceActionsAudit(options = {}) {
  const report = await auditAllBookOnlineLinks(options);
  const now = options.now || new Date();
  const db = options.db || require('../models/db');
  const { raiseAdminAlert } = options.raiseAdminAlert
    ? { raiseAdminAlert: options.raiseAdminAlert }
    : require('./admin-alert-compose');
  const episodes = options.episodes || require('./admin-alert-episodes');

  let alerted = 0;
  let closed = 0;

  for (const loc of report.locations) {
    const key = alertKey(loc.locationId);
    if (loc.status === 'missing' || loc.status === 'drift') {
      const actualUri = resolveActualUri(loc);
      const expectedUri = loc.expectedUrl || null;
      const { action, why, detail } = buildLocationAlertContent(loc, actualUri, expectedUri);
      const dedupeVersion = `${loc.status}:${[...(loc.issues || [])].sort().join(',')}:${actualUri || ''}`;
      const raised = await raiseAdminAlert('system', {
        area: ALERT_AREA,
        action,
        why,
        severity: 'needs-you',
        link: ALERT_LINK,
        subject: { type: 'check', id: key },
        doneWhen: ALERT_DONE_WHEN,
        who: 'person',
      }, {
        detail,
        bellDefault: true,
        dedupeKey: key,
        dedupeVersion,
        dedupeOpenOnly: true,
        refreshOnDedupe: true,
        metadata: {
          source: 'gbp-place-actions-audit',
          locationId: loc.locationId,
          status: loc.status,
          issues: loc.issues || [],
          actualUri,
          expectedUri,
        },
      });
      if (!raised) {
        logger.warn(`[gbp-place-actions-audit] ${loc.locationId}: failed to persist alert`);
      } else if (!raised.suppressed) {
        alerted += 1;
      }
    } else if (loc.status === 'ok') {
      const openKeys = await episodes.openAdminAlertKeys(db, key);
      if (openKeys.includes(key)) {
        closed += Number(await episodes.closeAdminAlertKeys(db, [key], ALERT_DONE_WHEN, {
          now,
          resolution: 'Google Business Profile Book Online link matches expected booking URL and UTMs',
        })) || 0;
      }
    } else if (loc.status === 'error' || loc.status === 'unconfigured') {
      logger.warn(`[gbp-place-actions-audit] ${loc.locationId}: audit ${loc.status}${loc.errorCode ? ` (${loc.errorCode})` : ''}; leaving alerts unchanged`);
    }
  }

  return {
    ...report,
    alerted,
    closed,
  };
}

module.exports = {
  PLACE_ACTIONS_API_BASE,
  BOOK_ONLINE_BASE_URL,
  BOOK_ONLINE_UTM,
  ALLOWED_BOOKING_ORIGINS,
  alertKey,
  buildExpectedBookOnlineUrl,
  resolveGoogleLocationId,
  listPlaceActionLinks,
  inspectBookOnlineUri,
  classifyAppointmentLinks,
  auditLocationBookOnlineLinks,
  auditAllBookOnlineLinks,
  runWeeklyGbpPlaceActionsAudit,
};
