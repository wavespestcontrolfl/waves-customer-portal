/**
 * BigQuery Export Read-Only Query Helper (GSC + GA4)
 *
 * Queries BigQuery REST API using existing Google Service Account credentials
 * with `maximumBytesBilled` strictly capped at <= 1 GB per query so usage
 * always stays inside BigQuery's free tier (1 TB/mo queries, 10 GB storage).
 *
 * ENV:
 *   GOOGLE_BIGQUERY_PROJECT_ID  — GCP project ID hosting the BigQuery datasets
 *   GSC_BIGQUERY_DATASET        — Search Console bulk export dataset name
 *   GA4_BIGQUERY_DATASET        — GA4 BigQuery export dataset name (e.g. analytics_487785917)
 *   GOOGLE_SERVICE_ACCOUNT_JSON — shared Google service account JSON credentials
 *                                 (or optional GOOGLE_BIGQUERY_SERVICE_ACCOUNT_JSON)
 */

const logger = require('../logger');

const BIGQUERY_API_BASE = 'https://bigquery.googleapis.com/bigquery/v2/projects';
const BIGQUERY_READONLY_SCOPE = 'https://www.googleapis.com/auth/bigquery.readonly';
const DEFAULT_MAX_BYTES_BILLED = 1024 * 1024 * 1024; // 1 GB
const HARD_MAX_BYTES_BILLED = 1024 * 1024 * 1024; // 1 GB hard ceiling (free-tier guard)
const DEFAULT_TIMEOUT_MS = 30000;

const PROJECT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const DATASET_ID_RE = /^[A-Za-z0-9_]{1,128}$/;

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

function assertReadOnlyQuery(sql) {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new Error('BigQuery: SQL query is required');
  }
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim();
  if (!/^(?:SELECT|WITH)\b/i.test(stripped)) {
    throw new Error('BigQuery: only read-only SELECT/WITH queries are allowed');
  }
  if (stripped.includes(';')) {
    throw new Error('BigQuery: multi-statement SQL is not allowed');
  }
}

function coerceFieldValue(rawValue, fieldType) {
  if (rawValue === null || rawValue === undefined) return null;
  const type = String(fieldType || '').toUpperCase();
  if (type === 'INTEGER' || type === 'INT64') {
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : rawValue;
  }
  if (type === 'FLOAT' || type === 'FLOAT64' || type === 'NUMERIC' || type === 'BIGNUMERIC') {
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : rawValue;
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

function formatUtcSuffix(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function buildDateSuffixRange(days, now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime());
  start.setUTCDate(start.getUTCDate() - days);
  return {
    startSuffix: formatUtcSuffix(start),
    endSuffix: formatUtcSuffix(end),
  };
}

/**
 * Execute a read-only parameterized BigQuery SQL query via REST API.
 */
async function runBigQueryQuery(
  { projectId, query, queryParameters = [], maximumBytesBilled, timeoutMs = DEFAULT_TIMEOUT_MS },
  options = {}
) {
  const safeProject = assertSafeProjectId(projectId);
  assertReadOnlyQuery(query);
  const cappedBytes = clampMaximumBytesBilled(maximumBytesBilled);

  const env = options.env || process.env;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const tokenProvider = options.getAccessToken || (() => getBigQueryAccessToken(env));
  const accessToken = await tokenProvider();

  if (!accessToken) {
    return { configured: false, rows: [] };
  }

  const url = `${BIGQUERY_API_BASE}/${encodeURIComponent(safeProject)}/queries`;
  const requestBody = {
    query,
    useLegacySql: false,
    parameterMode: 'NAMED',
    queryParameters,
    maximumBytesBilled: String(cappedBytes),
    timeoutMs,
  };

  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '';
    }
    const msg = `BigQuery HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`;
    logger.error(`[BigQuery] ${msg}`);
    const err = new Error(msg);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  return {
    configured: true,
    rows: parseBigQueryRows(data.schema, data.rows),
    totalBytesProcessed: data.totalBytesProcessed != null ? Number(data.totalBytesProcessed) : 0,
    maximumBytesBilled: cappedBytes,
    cacheHit: Boolean(data.cacheHit),
    jobComplete: data.jobComplete !== false,
  };
}

/**
 * Query Google Search Console BigQuery bulk export (`searchdata_url_impression`).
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
  const normalizedDomain = domain != null && String(domain).trim() ? String(domain).trim() : null;

  const queryParameters = [
    { name: 'days', parameterType: { type: 'INT64' }, parameterValue: { value: String(safeDays) } },
    { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: String(safeLimit) } },
  ];

  const domainFilter = normalizedDomain
    ? 'AND LOWER(site_url) LIKE CONCAT(\'%\', LOWER(@domain), \'%\')'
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
    WHERE data_date >= DATE_SUB(CURRENT_DATE(), INTERVAL @days DAY)
      ${domainFilter}
    GROUP BY data_date, site_url, url, query
    ORDER BY impressions DESC, clicks DESC
    LIMIT @limit
  `.trim();

  return runBigQueryQuery(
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
  const { startSuffix, endSuffix } = buildDateSuffixRange(safeDays, options.now);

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

  return runBigQueryQuery(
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
  clampMaximumBytesBilled,
  parseBigQueryRows,
  runBigQueryQuery,
  queryGscSearchData,
  queryGa4Attribution,
  getStatus,
};
