/**
 * BigQuery Export Read-Only Query Helper (GSC + GA4)
 *
 * Queries BigQuery REST API using existing Google Service Account credentials
 * via two fixed, parameterized read-only SQL templates (GSC search data and
 * GA4 conversion attribution). Caps each query at `maximumBytesBilled <= 1 GiB`
 * as a per-query cost guard.
 * Note: BigQuery's free tier is 1 TiB/month aggregate across all queries, so
 * callers/schedulers must also bound query frequency before relying on $0 usage.
 *
 * ENV:
 *   GOOGLE_BIGQUERY_PROJECT_ID  — GCP project ID hosting the BigQuery datasets
 *   GSC_BIGQUERY_DATASET        — Search Console bulk export dataset name
 *   GA4_BIGQUERY_DATASET        — GA4 BigQuery export dataset name (e.g. analytics_487785917)
 *   GOOGLE_SERVICE_ACCOUNT_JSON — shared Google service account JSON credentials
 *                                 (or optional GOOGLE_BIGQUERY_SERVICE_ACCOUNT_JSON)
 */

const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const BIGQUERY_API_BASE = 'https://bigquery.googleapis.com/bigquery/v2/projects';
const BIGQUERY_READONLY_SCOPE = 'https://www.googleapis.com/auth/bigquery.readonly';
const DEFAULT_MAX_BYTES_BILLED = 1024 * 1024 * 1024; // 1 GiB per query
const HARD_MAX_BYTES_BILLED = 1024 * 1024 * 1024; // 1 GiB hard per-query ceiling
const DEFAULT_CLIENT_TIMEOUT_MS = 30000;
const SERVER_TIMEOUT_BUFFER_MS = 5000;
const DEFAULT_MAX_PAGES = 20;

const PROJECT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const DATASET_ID_RE = /^[A-Za-z0-9_]{1,128}$/;
const DOMAIN_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const INT64_RE = /^-?\d+$/;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

// Lazy-load googleapis (~71MB) — only when BigQuery auth is actually needed
let _googleapis;
function getGoogle() {
  if (_googleapis === undefined) {
    try {
      _googleapis = require('googleapis').google;
    } catch {
      _googleapis = null;
    }
  }
  return _googleapis;
}

function parseServiceAccountJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let jsonStr = raw.trim();
  if (!jsonStr) return null;
  if (jsonStr.startsWith('{') && !jsonStr.endsWith('}')) {
    jsonStr += '\n}';
  }
  return JSON.parse(jsonStr);
}

function resolveServiceAccountRaw(env = process.env) {
  return env.GOOGLE_BIGQUERY_SERVICE_ACCOUNT_JSON || env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
}

async function getBigQueryAccessToken(env = process.env) {
  const saRaw = resolveServiceAccountRaw(env);
  if (!saRaw) return null;
  const g = getGoogle();
  if (!g) {
    logger.error('[BigQuery] googleapis not installed');
    return null;
  }
  const credentials = parseServiceAccountJson(saRaw);
  const auth = new g.auth.GoogleAuth({
    credentials,
    scopes: [BIGQUERY_READONLY_SCOPE],
  });
  const tokenResponse = await auth.getAccessToken();
  return typeof tokenResponse === 'string' ? tokenResponse : tokenResponse?.token || null;
}

function clampMaximumBytesBilled(requested) {
  if (requested === undefined || requested === null) {
    return DEFAULT_MAX_BYTES_BILLED;
  }
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    throw new Error('BigQuery: maximumBytesBilled must be a positive finite number');
  }
  return Math.min(Math.floor(requested), HARD_MAX_BYTES_BILLED);
}

function clampInt(value, fallback, min, max) {
  const num = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.floor(num), min), max);
}

function assertSafeProjectId(projectId) {
  if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) {
    throw new Error('BigQuery: invalid GOOGLE_BIGQUERY_PROJECT_ID');
  }
  return projectId;
}

function assertSafeDatasetId(datasetId, label) {
  if (typeof datasetId !== 'string' || !DATASET_ID_RE.test(datasetId)) {
    throw new Error(`BigQuery: invalid ${label}`);
  }
  return datasetId;
}

function normalizeDomainFilter(domain) {
  if (domain === undefined || domain === null) return null;
  const raw = String(domain).trim().toLowerCase();
  if (!raw) return null;
  let host = raw.replace(/^sc-domain:/, '');
  if (/^https?:\/\//.test(host)) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      throw new Error('BigQuery: invalid domain filter');
    }
  } else {
    host = host.split('/')[0].split(':')[0];
  }
  host = host.replace(/\.$/, '');
  if (!DOMAIN_HOST_RE.test(host)) {
    throw new Error('BigQuery: invalid domain filter');
  }
  return host;
}

/**
 * Coerce BigQuery cell values while preserving precision:
 * - INT64/INTEGER: Number only when within JS safe integer range; otherwise exact string.
 * - FLOAT/FLOAT64: Number when finite.
 * - NUMERIC/BIGNUMERIC: preserved as exact decimal string.
 * - BOOLEAN/BOOL: boolean.
 */
function coerceFieldValue(rawValue, fieldType) {
  if (rawValue === null || rawValue === undefined) return null;
  const type = String(fieldType || '').toUpperCase();
  if (type === 'INTEGER' || type === 'INT64') {
    const str = String(rawValue);
    if (!INT64_RE.test(str)) return rawValue;
    const big = BigInt(str);
    return big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT ? Number(str) : str;
  }
  if (type === 'FLOAT' || type === 'FLOAT64') {
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : rawValue;
  }
  if (type === 'NUMERIC' || type === 'BIGNUMERIC') {
    return String(rawValue);
  }
  if (type === 'BOOLEAN' || type === 'BOOL') {
    return rawValue === true || rawValue === 'true';
  }
  return rawValue;
}

function parseBigQueryRows(schema, rows) {
  const fields = Array.isArray(schema?.fields) ? schema.fields : [];
  if (!Array.isArray(rows) || rows.length === 0 || fields.length === 0) return [];

  return rows.map((row) => {
    const cells = Array.isArray(row?.f) ? row.f : [];
    const obj = {};
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i];
      obj[field.name] = coerceFieldValue(cells[i]?.v, field.type);
    }
    return obj;
  });
}

/**
 * Build inclusive Eastern-calendar date range covering exactly `days` days
 * ending on today's Eastern date (e.g. days=7 selects 7 calendar dates).
 */
function buildEasternDateRange(days, now = new Date()) {
  const endDate = etDateString(now);
  const startDate = etDateString(addETDays(now, -(days - 1)));
  return {
    startDate,
    endDate,
    startSuffix: startDate.replace(/-/g, ''),
    endSuffix: endDate.replace(/-/g, ''),
  };
}

/**
 * Extract structured error reason from a failed BigQuery response without
 * ever logging raw response text (which can echo service-account email or inputs).
 */
async function buildSafeBigQueryError(response) {
  let reason = 'unknown';
  try {
    const body = await response.json();
    const firstReason = body?.error?.errors?.[0]?.reason;
    const statusCode = body?.error?.status;
    if (typeof firstReason === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(firstReason)) {
      reason = firstReason;
    } else if (typeof statusCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(statusCode)) {
      reason = statusCode;
    }
  } catch {
    reason = 'unparseable_error_body';
  }
  const msg = `BigQuery HTTP ${response.status} (${reason})`;
  logger.error(`[BigQuery] ${msg}`);
  const err = new Error(msg);
  err.status = response.status;
  err.reason = reason;
  return err;
}

function computeTimeoutBudget(requestedTimeoutMs) {
  const clientTimeoutMs = clampInt(requestedTimeoutMs, DEFAULT_CLIENT_TIMEOUT_MS, 2000, 120000);
  // Keep server wait shorter than client abort deadline so BigQuery can return jobId cleanly.
  const serverTimeoutMs = Math.max(1000, clientTimeoutMs - SERVER_TIMEOUT_BUFFER_MS);
  return { clientTimeoutMs, serverTimeoutMs };
}

async function fetchQueryResultsPage({
  fetchFn,
  accessToken,
  projectId,
  jobId,
  location,
  pageToken,
  clientTimeoutMs,
  serverTimeoutMs,
}) {
  const qs = new URLSearchParams({ timeoutMs: String(serverTimeoutMs) });
  if (location) qs.set('location', location);
  if (pageToken) qs.set('pageToken', pageToken);

  const url = `${BIGQUERY_API_BASE}/${encodeURIComponent(projectId)}/queries/${encodeURIComponent(jobId)}?${qs.toString()}`;
  const response = await fetchFn(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(clientTimeoutMs),
  });

  if (!response.ok) {
    throw await buildSafeBigQueryError(response);
  }
  return response.json();
}

async function collectRemainingQueryResults({
  initialData,
  fetchFn,
  accessToken,
  projectId,
  clientTimeoutMs,
  serverTimeoutMs,
  maxPages,
}) {
  let data = initialData;
  let schema = data.schema;
  const allRows = data.jobComplete !== false ? parseBigQueryRows(schema, data.rows) : [];
  const jobId = data.jobReference?.jobId;
  const location = data.jobReference?.location;

  let hops = 0;
  while (jobId && (data.jobComplete === false || data.pageToken) && hops < maxPages) {
    hops += 1;
    data = await fetchQueryResultsPage({
      fetchFn,
      accessToken,
      projectId,
      jobId,
      location,
      pageToken: data.jobComplete === false ? undefined : data.pageToken,
      clientTimeoutMs,
      serverTimeoutMs,
    });
    if (data.schema) schema = data.schema;
    if (data.jobComplete !== false) {
      allRows.push(...parseBigQueryRows(schema, data.rows));
    }
  }

  if (data.jobComplete === false || data.pageToken) {
    throw new Error('BigQuery: query did not complete or exceeded maximum result page limit');
  }

  return { rows: allRows, finalData: data };
}

/**
 * Private executor used only by the fixed parameterized query templates below.
 */
async function executeFixedQuery(
  { projectId, query, queryParameters = [], maximumBytesBilled, timeoutMs },
  options = {}
) {
  const safeProject = assertSafeProjectId(projectId);
  const cappedBytes = clampMaximumBytesBilled(maximumBytesBilled);
  const maxPages = clampInt(options.maxPages, DEFAULT_MAX_PAGES, 1, 100);
  const { clientTimeoutMs, serverTimeoutMs } = computeTimeoutBudget(timeoutMs);

  const env = options.env || process.env;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const tokenProvider = options.getAccessToken || (() => getBigQueryAccessToken(env));
  const accessToken = await tokenProvider();

  if (!accessToken) {
    return { configured: false, rows: [] };
  }

  const url = `${BIGQUERY_API_BASE}/${encodeURIComponent(safeProject)}/queries`;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      useLegacySql: false,
      parameterMode: 'NAMED',
      queryParameters,
      maximumBytesBilled: String(cappedBytes),
      timeoutMs: serverTimeoutMs,
    }),
    signal: AbortSignal.timeout(clientTimeoutMs),
  });

  if (!response.ok) {
    throw await buildSafeBigQueryError(response);
  }

  const initialData = await response.json();
  const { rows, finalData } = await collectRemainingQueryResults({
    initialData,
    fetchFn,
    accessToken,
    projectId: safeProject,
    clientTimeoutMs,
    serverTimeoutMs,
    maxPages,
  });

  return {
    configured: true,
    rows,
    totalBytesProcessed: finalData.totalBytesProcessed != null ? Number(finalData.totalBytesProcessed) : 0,
    maximumBytesBilled: cappedBytes,
    cacheHit: Boolean(finalData.cacheHit),
    jobComplete: true,
  };
}

/**
 * Query Google Search Console BigQuery bulk export (`searchdata_url_impression`).
 * Uses inclusive Eastern-calendar date bounds covering exactly `days` days.
 * Gracefully returns { configured: false, rows: [] } when env vars aren't set.
 */
async function queryGscSearchData({ days = 28, domain, limit = 1000 } = {}, options = {}) {
  const env = options.env || process.env;
  const projectId = String(env.GOOGLE_BIGQUERY_PROJECT_ID || '').trim();
  const dataset = String(env.GSC_BIGQUERY_DATASET || '').trim();
  const hasCreds = Boolean(options.getAccessToken || resolveServiceAccountRaw(env));

  if (!projectId || !dataset || !hasCreds) {
    return { configured: false, rows: [] };
  }

  const safeProject = assertSafeProjectId(projectId);
  const safeDataset = assertSafeDatasetId(dataset, 'GSC_BIGQUERY_DATASET');
  const safeDays = clampInt(days, 28, 1, 365);
  const safeLimit = clampInt(limit, 1000, 1, 10000);
  const normalizedDomain = normalizeDomainFilter(domain);
  const { startDate, endDate } = buildEasternDateRange(safeDays, options.now);

  const queryParameters = [
    { name: 'start_date', parameterType: { type: 'DATE' }, parameterValue: { value: startDate } },
    { name: 'end_date', parameterType: { type: 'DATE' }, parameterValue: { value: endDate } },
    { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: String(safeLimit) } },
  ];

  const siteHostExpr = `RTRIM(
        CASE
          WHEN STARTS_WITH(LOWER(site_url), 'sc-domain:')
            THEN REGEXP_REPLACE(LOWER(site_url), r'^sc-domain:', '')
          ELSE LOWER(NET.HOST(site_url))
        END,
        '.'
      )`;

  const domainFilter = normalizedDomain
    ? `AND (
        ${siteHostExpr} = @domain
        OR ENDS_WITH(${siteHostExpr}, CONCAT('.', @domain))
      )`
    : '';
  if (normalizedDomain) {
    queryParameters.push({
      name: 'domain',
      parameterType: { type: 'STRING' },
      parameterValue: { value: normalizedDomain },
    });
  }

  const query = `
    SELECT
      data_date,
      site_url,
      url,
      query,
      SUM(clicks) AS clicks,
      SUM(impressions) AS impressions,
      SAFE_DIVIDE(SUM(clicks), NULLIF(SUM(impressions), 0)) AS ctr,
      SAFE_DIVIDE(SUM(sum_position), NULLIF(SUM(impressions), 0)) + 1 AS avg_position
    FROM \`${safeProject}.${safeDataset}.searchdata_url_impression\`
    WHERE data_date BETWEEN @start_date AND @end_date
      ${domainFilter}
    GROUP BY data_date, site_url, url, query
    ORDER BY impressions DESC, clicks DESC
    LIMIT @limit
  `.trim();

  return executeFixedQuery(
    {
      projectId: safeProject,
      query,
      queryParameters,
      maximumBytesBilled: options.maximumBytesBilled,
      timeoutMs: options.timeoutMs,
    },
    options
  );
}

/**
 * Query GA4 BigQuery daily export (`events_*`) for offline & online conversion attribution.
 * Uses inclusive Eastern-calendar date suffixes covering exactly `days` days.
 * Gracefully returns { configured: false, rows: [] } when env vars aren't set.
 */
async function queryGa4Attribution({ days = 28, limit = 500 } = {}, options = {}) {
  const env = options.env || process.env;
  const projectId = String(env.GOOGLE_BIGQUERY_PROJECT_ID || '').trim();
  const dataset = String(env.GA4_BIGQUERY_DATASET || '').trim();
  const hasCreds = Boolean(options.getAccessToken || resolveServiceAccountRaw(env));

  if (!projectId || !dataset || !hasCreds) {
    return { configured: false, rows: [] };
  }

  const safeProject = assertSafeProjectId(projectId);
  const safeDataset = assertSafeDatasetId(dataset, 'GA4_BIGQUERY_DATASET');
  const safeDays = clampInt(days, 28, 1, 365);
  const safeLimit = clampInt(limit, 500, 1, 5000);
  const { startSuffix, endSuffix } = buildEasternDateRange(safeDays, options.now);

  const queryParameters = [
    { name: 'start_suffix', parameterType: { type: 'STRING' }, parameterValue: { value: startSuffix } },
    { name: 'end_suffix', parameterType: { type: 'STRING' }, parameterValue: { value: endSuffix } },
    { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: String(safeLimit) } },
  ];

  const query = `
    SELECT
      COALESCE(traffic_source.source, '(direct)') AS source,
      COALESCE(traffic_source.medium, '(none)') AS medium,
      COALESCE(traffic_source.name, '(not set)') AS campaign,
      event_name,
      COUNT(*) AS event_count,
      COUNT(DISTINCT user_pseudo_id) AS users,
      COALESCE(SUM((
        SELECT COALESCE(ep.value.double_value, CAST(ep.value.int_value AS FLOAT64), 0.0)
        FROM UNNEST(event_params) ep
        WHERE ep.key = 'value'
      )), 0.0) AS total_value
    FROM \`${safeProject}.${safeDataset}.events_*\`
    WHERE _TABLE_SUFFIX BETWEEN @start_suffix AND @end_suffix
      AND event_name IN (
        'phone_booking',
        'estimate_accepted',
        'job_completed_revenue',
        'generate_lead',
        'purchase'
      )
    GROUP BY source, medium, campaign, event_name
    ORDER BY total_value DESC, event_count DESC
    LIMIT @limit
  `.trim();

  return executeFixedQuery(
    {
      projectId: safeProject,
      query,
      queryParameters,
      maximumBytesBilled: options.maximumBytesBilled,
      timeoutMs: options.timeoutMs,
    },
    options
  );
}

function getStatus(env = process.env) {
  const projectIdSet = Boolean(String(env.GOOGLE_BIGQUERY_PROJECT_ID || '').trim());
  const gscDatasetSet = Boolean(String(env.GSC_BIGQUERY_DATASET || '').trim());
  const ga4DatasetSet = Boolean(String(env.GA4_BIGQUERY_DATASET || '').trim());
  const credentialsConfigured = Boolean(resolveServiceAccountRaw(env));
  return {
    configured: projectIdSet && credentialsConfigured && (gscDatasetSet || ga4DatasetSet),
    gscConfigured: projectIdSet && credentialsConfigured && gscDatasetSet,
    ga4Configured: projectIdSet && credentialsConfigured && ga4DatasetSet,
    projectIdSet,
    gscDatasetSet,
    ga4DatasetSet,
    credentialsConfigured,
    maxBytesBilled: HARD_MAX_BYTES_BILLED,
  };
}

module.exports = {
  BIGQUERY_API_BASE,
  BIGQUERY_READONLY_SCOPE,
  DEFAULT_MAX_BYTES_BILLED,
  HARD_MAX_BYTES_BILLED,
  buildEasternDateRange,
  clampMaximumBytesBilled,
  normalizeDomainFilter,
  parseBigQueryRows,
  queryGscSearchData,
  queryGa4Attribution,
  getStatus,
};
