/**
 * Read-only Google Ads Keyword Planner wrapper (KeywordPlanIdeaService.generateKeywordIdeas).
 *
 * Scoped by default to Waves Pest Control's SWFL footprint (Manatee & Sarasota
 * counties plus Bradenton, Sarasota, Lakewood Ranch, Parrish, and Venice) in
 * English, so Waves SEO and Ads tools can read first-party Google search
 * volumes and top-of-page bids at $0 using existing GOOGLE_ADS_* credentials.
 *
 * Read-only: mutates nothing in Google Ads and sends nothing to customers.
 */

const logger = require('../logger');
const { isConfigured, errorText } = require('./google-ads-config');

const ENGLISH_LANGUAGE_CONSTANT = 'languageConstants/1000';

// Verified against Google Ads Geo Targets CSV (geotargets-2026-10-06.csv, Active US targets).
// Parrish has no City criterion in Google Ads; 9012291 is its active 34219 Postal Code
// (and it sits inside Manatee County 9057283).
const SWFL_GEO_TARGETS = Object.freeze({
  manatee_county: 'geoTargetConstants/9057283',
  sarasota_county: 'geoTargetConstants/9057299',
  bradenton: 'geoTargetConstants/1014963',
  sarasota: 'geoTargetConstants/1015192',
  lakewood_ranch: 'geoTargetConstants/9196651',
  parrish: 'geoTargetConstants/9012291',
  venice: 'geoTargetConstants/1015223',
});

const DEFAULT_SWFL_GEO_TARGET_CONSTANTS = Object.freeze(Object.values(SWFL_GEO_TARGETS));

const MAX_SEED_KEYWORDS = 20;
const MAX_GEO_TARGETS = 10;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 1000;

const COMPETITION_BY_ENUM = Object.freeze({
  0: 'UNSPECIFIED',
  1: 'UNKNOWN',
  2: 'LOW',
  3: 'MEDIUM',
  4: 'HIGH',
});

const MONTH_BY_ENUM = Object.freeze({
  2: 'JANUARY',
  3: 'FEBRUARY',
  4: 'MARCH',
  5: 'APRIL',
  6: 'MAY',
  7: 'JUNE',
  8: 'JULY',
  9: 'AUGUST',
  10: 'SEPTEMBER',
  11: 'OCTOBER',
  12: 'NOVEMBER',
  13: 'DECEMBER',
});

const NETWORK_VALUES = Object.freeze({
  GOOGLE_SEARCH: 'GOOGLE_SEARCH',
  GOOGLE_SEARCH_AND_PARTNERS: 'GOOGLE_SEARCH_AND_PARTNERS',
});

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function cleanCustomerId(value) {
  return String(value || '').replace(/[^\d]/g, '');
}

function cleanKeywords(keywords) {
  if (keywords == null) return [];
  const rawList = Array.isArray(keywords) ? keywords : [keywords];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length > MAX_SEED_KEYWORDS) {
    throw validationError(`At most ${MAX_SEED_KEYWORDS} seed keywords are allowed per request`);
  }
  return out;
}

function cleanUrl(url) {
  if (url == null || url === '') return null;
  const trimmed = String(url).trim();
  if (!/^https?:\/\/\S+/i.test(trimmed)) {
    throw validationError('url must be a valid http(s) URL');
  }
  return trimmed;
}

function resolveSingleGeoTarget(entry) {
  const raw = String(entry || '').trim();
  if (!raw) return null;
  const presetKey = raw.toLowerCase().replace(/[\s-]+/g, '_');
  if (SWFL_GEO_TARGETS[presetKey]) return SWFL_GEO_TARGETS[presetKey];
  if (/^geoTargetConstants\/\d+$/.test(raw)) return raw;
  if (/^\d+$/.test(raw)) return `geoTargetConstants/${raw}`;
  throw validationError(`Invalid geo target "${raw}". Use a SWFL preset name, numeric ID, or geoTargetConstants/<id>.`);
}

function resolveGeoTargetConstants(geoTargets) {
  if (geoTargets == null || (Array.isArray(geoTargets) && geoTargets.length === 0)) {
    return [...DEFAULT_SWFL_GEO_TARGET_CONSTANTS];
  }
  const rawList = Array.isArray(geoTargets) ? geoTargets : [geoTargets];
  const resolved = [...new Set(rawList.map(resolveSingleGeoTarget).filter(Boolean))];
  if (!resolved.length) return [...DEFAULT_SWFL_GEO_TARGET_CONSTANTS];
  if (resolved.length > MAX_GEO_TARGETS) {
    throw validationError(`At most ${MAX_GEO_TARGETS} geo targets are allowed per request`);
  }
  return resolved;
}

function resolveLanguage(language) {
  if (!language) return ENGLISH_LANGUAGE_CONSTANT;
  const raw = String(language).trim();
  if (/^languageConstants\/\d+$/.test(raw)) return raw;
  if (/^\d+$/.test(raw)) return `languageConstants/${raw}`;
  throw validationError(`Invalid language constant "${raw}"`);
}

function microsToDollars(micros) {
  if (micros == null || micros === '') return null;
  const n = Number(micros);
  if (!Number.isFinite(n)) return null;
  return Math.round((n / 1_000_000) * 100) / 100;
}

function normalizeCompetition(raw) {
  if (typeof raw === 'number') return COMPETITION_BY_ENUM[raw] || 'UNKNOWN';
  const text = String(raw || '').trim().toUpperCase();
  return text || 'UNKNOWN';
}

function normalizeMonth(raw) {
  if (typeof raw === 'number') return MONTH_BY_ENUM[raw] || null;
  const text = String(raw || '').trim().toUpperCase();
  return text || null;
}

function optionalCount(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeMonthlySearchVolumes(volumes) {
  if (!Array.isArray(volumes)) return [];
  return volumes.map((entry) => ({
    year: entry?.year != null ? Number(entry.year) : null,
    month: normalizeMonth(entry?.month),
    monthlySearches: optionalCount(entry?.monthly_searches ?? entry?.monthlySearches),
  }));
}

function normalizeKeywordIdea(row) {
  const metrics = row?.keyword_idea_metrics || row?.keywordIdeaMetrics || {};
  const avgMonthlySearches = optionalCount(metrics.avg_monthly_searches ?? metrics.avgMonthlySearches);
  return {
    keyword: String(row?.text || ''),
    avgMonthlySearches,
    competition: normalizeCompetition(metrics.competition),
    lowTopOfPageBidDollars: microsToDollars(metrics.low_top_of_page_bid_micros ?? metrics.lowTopOfPageBidMicros),
    highTopOfPageBidDollars: microsToDollars(metrics.high_top_of_page_bid_micros ?? metrics.highTopOfPageBidMicros),
    monthlySearchVolumes: normalizeMonthlySearchVolumes(metrics.monthly_search_volumes ?? metrics.monthlySearchVolumes),
  };
}

function buildSeed(keywords, url) {
  if (keywords.length && url) return { keyword_and_url_seed: { keywords, url } };
  if (keywords.length) return { keyword_seed: { keywords } };
  return { url_seed: { url } };
}

function clampPageSize(pageSize) {
  const parsed = parseInt(pageSize, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(parsed, MAX_PAGE_SIZE);
}

function buildGenerateKeywordIdeasRequest({
  customerId,
  keywords,
  url,
  geoTargetConstants,
  language,
  includeAdultKeywords,
  pageSize,
  pageToken,
  network,
}) {
  const networkKey = NETWORK_VALUES[String(network || 'GOOGLE_SEARCH').toUpperCase()] || 'GOOGLE_SEARCH';
  const request = {
    customer_id: customerId,
    language,
    geo_target_constants: geoTargetConstants,
    include_adult_keywords: Boolean(includeAdultKeywords),
    keyword_plan_network: networkKey,
    page_size: clampPageSize(pageSize),
    ...buildSeed(keywords, url),
  };
  if (pageToken) request.page_token = String(pageToken);
  return request;
}

function getCustomerHandle(injectedCustomer) {
  if (injectedCustomer) return injectedCustomer;
  const googleAds = require('./google-ads');
  return googleAds.getCustomer();
}

function emptyPlannerResult(geoTargetConstants, language) {
  return {
    configured: false,
    ideas: [],
    nextPageToken: null,
    totalSize: 0,
    geoTargetConstants,
    language,
  };
}

function parseGenerateResponse(response, pageSize) {
  if (Array.isArray(response)) {
    const sliced = response.slice(0, pageSize).map(normalizeKeywordIdea);
    return { ideas: sliced, nextPageToken: null, totalSize: response.length };
  }
  const rawResults = response?.results || [];
  const ideas = rawResults.slice(0, pageSize).map(normalizeKeywordIdea);
  const nextPageToken = response?.next_page_token || response?.nextPageToken || null;
  const totalSize = response?.total_size != null ? Number(response.total_size) : ideas.length;
  return { ideas, nextPageToken, totalSize };
}

async function fetchKeywordIdeasPage(customer, request) {
  // google-ads-api's customer.keywordPlanIdeas.generateKeywordIdeas() calls GAPIC
  // without autoPaginate:false, which drains every page and drops next_page_token.
  // Calling the underlying GAPIC service with autoPaginate:false preserves a
  // single page, its continuation token, and total_size.
  if (typeof customer.loadService === 'function') {
    const service = customer.loadService('KeywordPlanIdeaServiceClient');
    const [values, nextPageRequest, rawResponse] = await service.generateKeywordIdeas(request, {
      autoPaginate: false,
      otherArgs: { headers: customer.callHeaders || {} },
    });
    return {
      results: Array.isArray(values) ? values : (rawResponse?.results || []),
      next_page_token: nextPageRequest?.page_token || rawResponse?.next_page_token || null,
      total_size: rawResponse?.total_size,
    };
  }
  return customer.keywordPlanIdeas.generateKeywordIdeas(request);
}

function resolvePlannerCustomer(injectedCustomer) {
  if (injectedCustomer) return injectedCustomer;
  if (!isConfigured()) return null;
  return getCustomerHandle(null);
}

/**
 * Query Google Ads KeywordPlanIdeaService.generateKeywordIdeas scoped to SWFL by default.
 */
async function generateKeywordIdeas(options = {}) {
  const cleanedKeywords = cleanKeywords(options.keywords);
  const cleanedUrl = cleanUrl(options.url);
  if (!cleanedKeywords.length && !cleanedUrl) {
    throw validationError('Provide at least one seed keyword or a url');
  }

  const geoTargetConstants = resolveGeoTargetConstants(options.geoTargets);
  const resolvedLanguage = resolveLanguage(options.language);
  const customer = resolvePlannerCustomer(options.customer);
  if (!customer) {
    return emptyPlannerResult(geoTargetConstants, resolvedLanguage);
  }

  const customerId = cleanCustomerId(process.env.GOOGLE_ADS_CUSTOMER_ID || customer.credentials?.customer_id);
  const request = buildGenerateKeywordIdeasRequest({
    customerId,
    keywords: cleanedKeywords,
    url: cleanedUrl,
    geoTargetConstants,
    language: resolvedLanguage,
    includeAdultKeywords: Boolean(options.includeAdultKeywords),
    pageSize: options.pageSize ?? DEFAULT_PAGE_SIZE,
    pageToken: options.pageToken || null,
    network: options.network || 'GOOGLE_SEARCH',
  });

  try {
    logger.info(`[google-keyword-planner] Generating keyword ideas (seeds=${cleanedKeywords.length}, hasUrl=${Boolean(cleanedUrl)}, geos=${geoTargetConstants.length})`);
    const response = await fetchKeywordIdeasPage(customer, request);
    const parsed = parseGenerateResponse(response, request.page_size);
    return {
      configured: true,
      ...parsed,
      geoTargetConstants,
      language: resolvedLanguage,
    };
  } catch (err) {
    const reason = errorText(err);
    logger.error(`[google-keyword-planner] generateKeywordIdeas failed: ${reason}`);
    const wrapped = new Error(`Google Ads Keyword Planner failed: ${reason}`);
    wrapped.statusCode = 502;
    wrapped.cause = err;
    throw wrapped;
  }
}

module.exports = {
  isConfigured,
  ENGLISH_LANGUAGE_CONSTANT,
  SWFL_GEO_TARGETS,
  DEFAULT_SWFL_GEO_TARGET_CONSTANTS,
  generateKeywordIdeas,
  _private: {
    cleanKeywords,
    cleanUrl,
    resolveGeoTargetConstants,
    resolveLanguage,
    microsToDollars,
    normalizeKeywordIdea,
    buildGenerateKeywordIdeasRequest,
  },
};
