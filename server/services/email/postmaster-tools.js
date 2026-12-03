/**
 * Gmail Postmaster Tools API v2 — daily email deliverability & spam-rate monitor.
 *
 * Read-only, $0 Google API. Checks configured sending domains (defaults:
 * wavespestcontrol.com and news.wavespestcontrol.com) once a day for:
 *   1. Bulk-sender compliance (SPF, DKIM, DMARC alignment, TLS, one-click unsubscribe)
 *      via GET /v2/domains/{domain}/complianceStatus
 *   2. User-reported spam rate over the last 7 inclusive days against Google's 0.3%
 *      ceiling (warning >= 0.1%, critical >= 0.3%) via POST /v2/domains/{domain}/domainStats:query
 *
 * Raises an admin bell via raiseAdminAlert when a domain fails compliance or
 * crosses the spam-rate threshold, and closes the open bell via
 * closeAdminAlertKeys only when both checks return positive evidence of recovery.
 *
 * Gracefully no-ops when OAuth credentials or the postmaster.traffic.readonly
 * scope are not yet granted so the daily cron never crashes or emits noisy
 * error alerts.
 */
const { google } = require('googleapis');
const logger = require('../logger');
const gmailClient = require('./gmail-client');
const { cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');

const POSTMASTER_API_BASE = 'https://gmailpostmastertools.googleapis.com/v2';
const POSTMASTER_SCOPE = 'https://www.googleapis.com/auth/postmaster.traffic.readonly';
const DEFAULT_DOMAINS = Object.freeze(['wavespestcontrol.com', 'news.wavespestcontrol.com']);
const DEFAULT_DOMAIN = DEFAULT_DOMAINS[0];
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_STATS_PAGES = 10;
const SPAM_RATE_WARN = 0.001; // 0.1%
const SPAM_RATE_CRITICAL = 0.003; // 0.3% (Google bulk-sender ceiling)
const LOW_VOLUME_EXEMPT_REQUIREMENT = 'DELIVERABILITY_STATUS';
const LOW_VOLUME_REASON = 'MESSAGE_VOLUME_LOW';
const REQUIRED_TECHNICAL_CHECKS = Object.freeze([
  'SPF_AND_DKIM',
  'DMARC_ALIGNMENT',
  'DMARC_POLICY',
  'ENCRYPTION',
  'USER_REPORTED_SPAM_RATE',
  'DNS_RECORDS',
  'ONE_CLICK_UNSUBSCRIBE',
  'HONOR_UNSUBSCRIBE',
]);

const REQUIREMENT_LABELS = {
  SPF: 'SPF',
  DKIM: 'DKIM',
  SPF_AND_DKIM: 'SPF and DKIM',
  DMARC_POLICY: 'DMARC policy',
  DMARC_ALIGNMENT: 'DMARC alignment',
  MESSAGE_FORMATTING: 'message formatting',
  DNS_RECORDS: 'DNS records',
  ENCRYPTION: 'TLS encryption',
  USER_REPORTED_SPAM_RATE: 'spam rate',
  ONE_CLICK_UNSUBSCRIBE: 'one-click unsubscribe',
  HONOR_UNSUBSCRIBE: 'honor unsubscribe',
  DELIVERABILITY_STATUS: 'deliverability status',
};

// Track scope-missing notice once per process so daily cron logs stay quiet.
const scopeMissingLogged = new Set();

const alertKey = (domain) => `postmaster-tools:${domain}`;

function getConfiguredDomains() {
  const raw = process.env.POSTMASTER_DOMAINS;
  if (!raw || !String(raw).trim()) return [...DEFAULT_DOMAINS];
  const domains = String(raw)
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return domains.length ? [...new Set(domains)] : [...DEFAULT_DOMAINS];
}

function isAuthStatus(status) {
  return status === 401 || status === 403;
}

function isScopeMissingMessage(text) {
  const msg = String(text || '').toLowerCase();
  return msg.includes('insufficient authentication scopes')
    || msg.includes('access_token_scope_insufficient')
    || msg.includes('insufficientpermissions')
    || msg.includes('invalid_scope');
}

function isScopeMissingResponse(status, data) {
  if (!isAuthStatus(status)) return false;
  if (isScopeMissingMessage(data?.error?.message)) return true;
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  if (details.some((d) => d?.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) return true;
  const errors = Array.isArray(data?.error?.errors) ? data.error.errors : [];
  return errors.some((e) => e?.reason === 'insufficientPermissions');
}

function isScopeMissingError(err) {
  return isScopeMissingMessage(err?.message)
    || isScopeMissingResponse(Number(err?.response?.status || err?.status), err?.response?.data);
}

async function getPostmasterAccessToken({ authClient } = {}) {
  try {
    let client = authClient || null;
    if (!client && process.env.POSTMASTER_REFRESH_TOKEN) {
      if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET) {
        return { configured: false, token: null, reason: 'missing_oauth_client_env' };
      }
      client = new google.auth.OAuth2(
        process.env.GMAIL_CLIENT_ID,
        process.env.GMAIL_CLIENT_SECRET,
        process.env.GMAIL_REDIRECT_URI
      );
      client.setCredentials({ refresh_token: process.env.POSTMASTER_REFRESH_TOKEN });
    }
    if (!client) {
      client = await gmailClient.getAuthClient();
    }
    if (!client) {
      return { configured: false, token: null, reason: 'gmail_not_connected' };
    }
    const res = await client.getAccessToken();
    const token = typeof res === 'string' ? res : res?.token;
    if (!token) {
      return { configured: false, token: null, reason: 'empty_access_token' };
    }
    return { configured: true, token };
  } catch (err) {
    if (isScopeMissingError(err)) {
      return { configured: true, token: null, scopeMissing: true, error: err.message };
    }
    return { configured: true, token: null, error: err.message };
  }
}

async function parseJsonBody(res) {
  const text = typeof res.text === 'function' ? await res.text() : '';
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function classifyFetchError(err, timeoutMs) {
  const timedOut = err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('aborted');
  return { ok: false, configured: true, timedOut, error: timedOut ? `Request timed out after ${timeoutMs}ms` : err.message };
}

async function postmasterFetch(url, { method = 'GET', token, body, fetchImpl = global.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const init = { method, headers, signal: controller.signal };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(url, init);
    const data = await parseJsonBody(res);
    const errMsg = data?.error?.message || `HTTP ${res.status}`;
    if (isScopeMissingResponse(res.status, data)) {
      return { ok: false, configured: true, scopeMissing: true, status: res.status, error: errMsg };
    }
    if (!res.ok) {
      return { ok: false, configured: true, authFailed: isAuthStatus(res.status), status: res.status, error: errMsg };
    }
    return { ok: true, configured: true, status: res.status, data: data || {} };
  } catch (err) {
    return classifyFetchError(err, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

function selectComplianceSection(data, domain) {
  const target = String(domain || '').toLowerCase();
  const sub = data?.subdomainComplianceData;
  const main = data?.complianceData;
  const subId = String(sub?.domainId || '').toLowerCase();
  const mainId = String(main?.domainId || '').toLowerCase();
  if (sub && subId && subId === target) return sub;
  if (main && (!mainId || mainId === target)) return main;
  if (sub && !subId && mainId && mainId !== target) return sub;
  return null;
}

function normalizeComplianceStatus(raw) {
  let val = raw;
  while (val && typeof val === 'object') {
    if ('status' in val) val = val.status;
    else if ('state' in val) val = val.state;
    else break;
  }
  return typeof val === 'string' && val.trim() ? val.trim() : 'STATE_UNSPECIFIED';
}

function extractDeliverabilityReason(section) {
  const verdict = section?.deliverabilityStatusVerdict;
  if (!verdict || typeof verdict !== 'object') return null;
  const raw = verdict.reason ?? verdict.state?.reason ?? null;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function isLowVolumeDeliverabilityOnly(byReq, deliverabilityReason) {
  if (byReq.get(LOW_VOLUME_EXEMPT_REQUIREMENT) !== 'NEEDS_WORK') return false;
  if (deliverabilityReason !== LOW_VOLUME_REASON) return false;
  if (!REQUIRED_TECHNICAL_CHECKS.every((req) => byReq.get(req) === 'COMPLIANT')) return false;
  for (const [req, status] of byReq.entries()) {
    if (req !== LOW_VOLUME_EXEMPT_REQUIREMENT && status !== 'COMPLIANT') return false;
  }
  return true;
}

function parseComplianceRows(data, domain) {
  const section = selectComplianceSection(data, domain);
  const byReq = new Map();
  const rows = Array.isArray(section?.rowData) ? section.rowData : [];
  for (const row of rows) {
    const requirement = String(row?.requirement || '').trim();
    if (requirement) byReq.set(requirement, normalizeComplianceStatus(row?.status));
  }
  const verdictFields = [
    ['ONE_CLICK_UNSUBSCRIBE', section?.oneClickUnsubscribeVerdict],
    ['HONOR_UNSUBSCRIBE', section?.honorUnsubscribeVerdict],
    ['DELIVERABILITY_STATUS', section?.deliverabilityStatusVerdict],
  ];
  for (const [requirement, verdict] of verdictFields) {
    if (verdict != null) byReq.set(requirement, normalizeComplianceStatus(verdict));
  }
  const deliverabilityReason = extractDeliverabilityReason(section);
  const lowVolumeDeliverability = isLowVolumeDeliverabilityOnly(byReq, deliverabilityReason);
  const requirements = [...byReq.entries()].map(([requirement, status]) => ({ requirement, status }));
  const failing = requirements
    .filter((r) => (r.status === 'NEEDS_WORK' || r.status === 'NON_COMPLIANT')
      && !(lowVolumeDeliverability && r.requirement === LOW_VOLUME_EXEMPT_REQUIREMENT))
    .map((r) => r.requirement);
  const allExplicitlyCompliant = requirements.length > 0 && requirements.every(
    (r) => r.status === 'COMPLIANT' || (lowVolumeDeliverability && r.requirement === LOW_VOLUME_EXEMPT_REQUIREMENT),
  );
  return { requirements, failing, allExplicitlyCompliant, lowVolumeDeliverability, deliverabilityReason };
}

async function getComplianceStatus(domain = DEFAULT_DOMAIN, options = {}) {
  const auth = await getPostmasterAccessToken(options);
  if (!auth.configured) {
    return { ok: false, configured: false, domain, reason: auth.reason };
  }
  if (!auth.token) {
    return { ok: false, configured: true, domain, scopeMissing: Boolean(auth.scopeMissing), error: auth.error };
  }

  const url = `${POSTMASTER_API_BASE}/domains/${encodeURIComponent(domain)}/complianceStatus`;
  const res = await postmasterFetch(url, { method: 'GET', token: auth.token, ...options });
  if (!res.ok) {
    return { ...res, domain };
  }

  const { requirements, failing, allExplicitlyCompliant, lowVolumeDeliverability, deliverabilityReason } = parseComplianceRows(res.data, domain);
  return {
    ok: true,
    configured: true,
    domain,
    compliant: failing.length === 0 && allExplicitlyCompliant,
    lowVolumeDeliverability,
    deliverabilityReason,
    failing,
    requirements,
  };
}

function utcDateParts(date) {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function formatProtoDate(d) {
  if (!d || !d.year || !d.month || !d.day) return null;
  const mm = String(d.month).padStart(2, '0');
  const dd = String(d.day).padStart(2, '0');
  return `${d.year}-${mm}-${dd}`;
}

function extractNumericStat(valueObj) {
  if (typeof valueObj === 'number' && Number.isFinite(valueObj)) return valueObj;
  if (!valueObj || typeof valueObj !== 'object') return null;
  for (const key of ['doubleValue', 'floatValue', 'intValue']) {
    if (valueObj[key] != null && Number.isFinite(Number(valueObj[key]))) {
      return Number(valueObj[key]);
    }
  }
  if (valueObj.stringValue != null && Number.isFinite(Number(valueObj.stringValue))) {
    return Number(valueObj.stringValue);
  }
  return null;
}

function classifySpamRate(maxRate) {
  if (maxRate == null) return 'no_data';
  if (maxRate >= SPAM_RATE_CRITICAL) return 'critical';
  if (maxRate >= SPAM_RATE_WARN) return 'warning';
  return 'healthy';
}

function summarizeSpamPoints(domainStats) {
  const points = [];
  for (const stat of Array.isArray(domainStats) ? domainStats : []) {
    const spamRate = extractNumericStat(stat?.value);
    if (spamRate == null) continue;
    points.push({ date: formatProtoDate(stat.date), spamRate });
  }
  points.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  if (!points.length) {
    return { points: [], latestRate: null, maxRate: null, avgRate: null, status: 'no_data' };
  }
  const latestRate = points[0].spamRate;
  const maxRate = points.reduce((m, p) => Math.max(m, p.spamRate), 0);
  const avgRate = points.reduce((s, p) => s + p.spamRate, 0) / points.length;
  return { points, latestRate, maxRate, avgRate, status: classifySpamRate(maxRate) };
}

function buildSpamStatsBody(days, now, pageToken) {
  const safeDays = Math.max(1, days);
  const endDate = new Date(now.getTime());
  // Google DateRange is inclusive of both start and end, so N calendar dates subtract (N - 1) days.
  const startDate = new Date(now.getTime() - (safeDays - 1) * 24 * 60 * 60 * 1000);
  const body = {
    metricDefinitions: [
      {
        name: 'user_reported_spam_rate',
        baseMetric: { standardMetric: 'SPAM_RATE' },
      },
    ],
    timeQuery: {
      dateRanges: {
        dateRanges: [
          { start: utcDateParts(startDate), end: utcDateParts(endDate) },
        ],
      },
    },
    aggregationGranularity: 'DAILY',
    pageSize: Math.max(10, safeDays + 3),
  };
  if (pageToken) body.pageToken = pageToken;
  return body;
}

async function querySpamStats(domain = DEFAULT_DOMAIN, { days = 7, now = new Date(), ...options } = {}) {
  const auth = await getPostmasterAccessToken(options);
  if (!auth.configured) {
    return { ok: false, configured: false, domain, reason: auth.reason };
  }
  if (!auth.token) {
    return { ok: false, configured: true, domain, scopeMissing: Boolean(auth.scopeMissing), error: auth.error };
  }

  const url = `${POSTMASTER_API_BASE}/domains/${encodeURIComponent(domain)}/domainStats:query`;
  const allStats = [];
  let pageToken = null;
  for (let page = 0; page < MAX_STATS_PAGES; page += 1) {
    const body = buildSpamStatsBody(days, now, pageToken);
    const res = await postmasterFetch(url, { method: 'POST', token: auth.token, body, ...options });
    if (!res.ok) return { ...res, domain };
    if (Array.isArray(res.data?.domainStats)) allStats.push(...res.data.domainStats);
    pageToken = res.data?.nextPageToken || null;
    if (!pageToken) break;
  }
  if (pageToken) {
    return { ok: false, configured: true, domain, error: `domainStats pagination exceeded ${MAX_STATS_PAGES} pages` };
  }

  return {
    ok: true,
    configured: true,
    domain,
    days,
    ...summarizeSpamPoints(allStats),
  };
}

function formatRequirementList(failing) {
  return failing.map((req) => REQUIREMENT_LABELS[req] || req.toLowerCase().replace(/_/g, ' ')).join(', ');
}

function buildAlertContent(domain, { compliance, spam }) {
  const failing = compliance?.ok ? compliance.failing : [];
  const hasComplianceFail = failing.length > 0;
  const spamCritical = spam?.ok && spam.status === 'critical';
  const spamWarning = spam?.ok && spam.status === 'warning';
  const pct = spam?.maxRate != null ? `${(spam.maxRate * 100).toFixed(2)}%` : '0.00%';

  let action = 'check email deliverability';
  let why = `Gmail flagged deliverability issues for ${domain}.`;
  if (spamCritical && hasComplianceFail) {
    action = 'fix email spam rate and DNS setup';
    why = `Spam rate hit ${pct} and Gmail sender checks failed on ${domain}.`;
  } else if (spamCritical) {
    action = 'fix high email spam rate';
    why = `Spam rate hit ${pct} on ${domain}, over Gmail's 0.3% limit.`;
  } else if (hasComplianceFail) {
    action = 'fix email deliverability setup';
    why = `${domain} failed Gmail sender checks (${formatRequirementList(failing)}).`;
  } else if (spamWarning) {
    action = 'check rising email spam rate';
    why = `Spam rate reached ${pct} on ${domain}, nearing Gmail's 0.3% limit.`;
  }

  const detailParts = [`Domain: ${domain}.`];
  if (hasComplianceFail) {
    detailParts.push(`Failing Gmail sender requirements: ${formatRequirementList(failing)}.`);
  }
  if (spam?.ok && spam.maxRate != null) {
    const latestPct = `${(spam.latestRate * 100).toFixed(2)}%`;
    detailParts.push(`7-day peak spam rate: ${pct} (latest: ${latestPct}; warning at 0.10%, limit at 0.30%).`);
  }

  return { action, why: cutAtWord(why, MAX_WHY_CHARS), detail: detailParts.join(' ') };
}

function mergeUnresolvedRequirements(prevFailing, compliance) {
  const compliantNow = new Set(
    compliance?.ok && Array.isArray(compliance.requirements)
      ? compliance.requirements.filter((r) => r.status === 'COMPLIANT').map((r) => r.requirement)
      : []
  );
  const retained = (Array.isArray(prevFailing) ? prevFailing : []).filter((r) => !compliantNow.has(r));
  const currentFailing = compliance?.ok && Array.isArray(compliance.failing) ? compliance.failing : [];
  return [...new Set([...retained, ...currentFailing])];
}

async function raiseDeliverabilityAlert(domain, { compliance, spam, loadFailing = loadOpenAlertFailingRequirements }) {
  const db = require('../../models/db');
  const { raiseAdminAlert } = require('../admin-alert-compose');
  const dedupeKey = alertKey(domain);
  const prevFailing = await loadFailing(db, dedupeKey);
  const failingRequirements = mergeUnresolvedRequirements(prevFailing, compliance);
  const spamStatus = spam?.ok ? spam.status : null;
  const { action, why, detail } = buildAlertContent(domain, { compliance, spam });
  return raiseAdminAlert('system', {
    area: 'Comms',
    action,
    why,
    severity: 'needs-you',
    link: '/admin/communications',
    subject: { type: 'check', id: dedupeKey },
    doneWhen: 'deliverability_healthy',
    who: 'person',
  }, {
    detail,
    bellDefault: true,
    dedupeKey,
    dedupeVersion: [...failingRequirements].sort().join(','),
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    ringOnRefresh: (prev) => {
      if (spamStatus === 'critical' && prev?.metadata?.spamStatus !== 'critical') return true;
      const prevSet = new Set(Array.isArray(prev?.metadata?.failingRequirements) ? prev.metadata.failingRequirements : []);
      return failingRequirements.some((req) => !prevSet.has(req));
    },
    metadata: {
      source: 'postmaster-tools',
      domain,
      spamStatus,
      maxSpamRate: spam?.ok ? spam.maxRate : null,
      failingRequirements,
    },
  });
}

async function loadOpenAlertFailingRequirements(db, dedupeKey) {
  if (typeof db !== 'function') return [];
  const query = db('notifications');
  if (!query || typeof query.where !== 'function') return [];
  const rows = await query
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
    .select('metadata');
  const reqs = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const meta = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : (row?.metadata || {});
    for (const req of Array.isArray(meta?.failingRequirements) ? meta.failingRequirements : []) {
      if (req) reqs.add(String(req));
    }
  }
  return [...reqs];
}

function allPreviouslyFailingRecovered(prevFailing, compliance) {
  if (!prevFailing.length) return true;
  const requirements = Array.isArray(compliance?.requirements) ? compliance.requirements : [];
  const compliantSet = new Set(
    requirements
      .filter((r) => r.status === 'COMPLIANT')
      .map((r) => r.requirement)
  );
  return prevFailing.every(
    (req) => compliantSet.has(req) || (compliance?.lowVolumeDeliverability === true && req === LOW_VOLUME_EXEMPT_REQUIREMENT),
  );
}

async function openAlertHasSpamIssue(db, dedupeKey) {
  const query = typeof db === 'function' ? db('notifications') : null;
  if (!query || typeof query.where !== 'function') return false;
  const rows = await query.where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey]).select('metadata');
  return (rows || []).some((row) => ['warning', 'critical'].includes((typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : row?.metadata)?.spamStatus));
}

async function closeDeliverabilityAlert(domain, { now = new Date(), compliance = null, loadFailing = loadOpenAlertFailingRequirements, requireLowVolumeOnly = false } = {}) {
  const db = require('../../models/db');
  const episodes = require('../admin-alert-episodes');
  const dedupeKey = alertKey(domain);
  const openKeys = await episodes.openAdminAlertKeys(db, dedupeKey);
  if (!openKeys.includes(dedupeKey)) return { closed: 0, recovered: true };
  const prevFailing = await loadFailing(db, dedupeKey);
  if (requireLowVolumeOnly) {
    const lowVolOnly = Array.isArray(prevFailing) && prevFailing.length > 0 && prevFailing.every((req) => req === LOW_VOLUME_EXEMPT_REQUIREMENT);
    if (!lowVolOnly || await openAlertHasSpamIssue(db, dedupeKey)) return { closed: 0, recovered: false };
  }
  if (!allPreviouslyFailingRecovered(prevFailing, compliance)) {
    return { closed: 0, recovered: false };
  }
  const closed = Number(await episodes.closeAdminAlertKeys(db, [dedupeKey], 'deliverability_healthy', {
    now,
    resolution: 'Email deliverability and spam rate are back within Gmail limits',
  })) || 0;
  return { closed, recovered: true };
}

function logScopeMissingOnce(domain) {
  if (scopeMissingLogged.has(domain)) return;
  scopeMissingLogged.add(domain);
  logger.info(`[postmaster-tools] ${domain}: skipping check until OAuth scope ${POSTMASTER_SCOPE} is granted`);
}

async function handleDomainAlert(domain, compliance, spam, options) {
  const raised = await raiseDeliverabilityAlert(domain, { compliance, spam, loadFailing: options.loadFailing });
  if (!raised) {
    logger.warn(`[postmaster-tools] ${domain}: failed to persist deliverability alert`);
    return { domain, status: 'error', alerted: false, closed: 0, error: 'alert_write_failed', compliance, spam };
  }
  if (raised.suppressed) {
    return { domain, status: 'suppressed', alerted: false, closed: 0, compliance, spam };
  }
  return { domain, status: 'alerted', alerted: true, closed: 0, compliance, spam };
}

async function handleDomainHealthy(domain, compliance, spam, { now, loadFailing }) {
  const allowLowVolNoData = compliance.lowVolumeDeliverability === true && spam.status === 'no_data';
  const spamHealthy = spam.status === 'healthy' || allowLowVolNoData;
  if (!compliance.compliant || !spamHealthy) {
    return { domain, status: 'inconclusive', alerted: false, closed: 0, compliance, spam };
  }
  const outcome = await closeDeliverabilityAlert(domain, {
    now,
    compliance,
    loadFailing,
    requireLowVolumeOnly: allowLowVolNoData,
  });
  const status = outcome.recovered ? 'healthy' : 'inconclusive';
  return { domain, status, alerted: false, closed: outcome.closed, compliance, spam };
}

async function checkSingleDomain(domain, options = {}) {
  const now = options.now || new Date();
  const [compliance, spam] = await Promise.all([
    getComplianceStatus(domain, options),
    querySpamStats(domain, { days: options.days || 7, now, ...options }),
  ]);

  if (!compliance.configured && !spam.configured) {
    return { domain, status: 'not_configured', alerted: false, closed: 0, compliance, spam };
  }
  const hasIssue = (compliance.ok && compliance.failing.length > 0)
    || (spam.ok && (spam.status === 'warning' || spam.status === 'critical'));
  if (hasIssue) return handleDomainAlert(domain, compliance, spam, options);
  if (compliance.scopeMissing || spam.scopeMissing) {
    logScopeMissingOnce(domain);
    return { domain, status: 'scope_missing', alerted: false, closed: 0, compliance, spam };
  }
  if (compliance.ok && spam.ok) {
    return handleDomainHealthy(domain, compliance, spam, { now, loadFailing: options.loadFailing });
  }
  logger.warn(`[postmaster-tools] ${domain}: check incomplete (compliance=${compliance.error || 'ok'}, spam=${spam.error || 'ok'})`);
  return { domain, status: 'error', alerted: false, closed: 0, compliance, spam };
}

async function runDailyPostmasterCheck(options = {}) {
  const domains = options.domains || getConfiguredDomains();
  const results = [];
  for (const domain of domains) {
    try {
      results.push(await checkSingleDomain(domain, options));
    } catch (err) {
      logger.warn(`[postmaster-tools] ${domain}: unexpected error: ${err.message}`);
      results.push({ domain, status: 'error', alerted: false, closed: 0, error: err.message });
    }
  }
  return {
    checked: results.length,
    alerted: results.filter((r) => r.alerted).length,
    closed: results.reduce((sum, r) => sum + (r.closed || 0), 0),
    scopeMissing: results.filter((r) => r.status === 'scope_missing').length,
    results,
  };
}

module.exports = {
  POSTMASTER_API_BASE,
  POSTMASTER_SCOPE,
  DEFAULT_DOMAIN,
  DEFAULT_DOMAINS,
  SPAM_RATE_WARN,
  SPAM_RATE_CRITICAL,
  alertKey,
  getConfiguredDomains,
  getComplianceStatus,
  querySpamStats,
  runDailyPostmasterCheck,
  _private: {
    getPostmasterAccessToken,
    parseComplianceRows,
    summarizeSpamPoints,
    buildAlertContent,
    buildSpamStatsBody,
    isScopeMissingResponse,
    scopeMissingLogged,
  },
};
