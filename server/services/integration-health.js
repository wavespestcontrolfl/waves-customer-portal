const { ADMIN_INTEGRATIONS, getIntegrationEnvKeys } = require('../config/integration-registry');
const { gates, isYouTubeAutoPostLive } = require('../config/feature-gates');
const db = require('../models/db');
const logger = require('./logger');
const tokenHealth = require('./token-health');
const googleAdsConfig = require('./ads/google-ads-config');
const googleLsa = require('./ads/google-lsa');
const plaidSync = require('./plaid-sync');
const youtubeApi = require('./youtube-api');
const { getIntegrationActivityCounts } = require('./integration-activity');

const AD_SYNC_STALE_MS = 36 * 60 * 60 * 1000;
const GSC_STALE_DAYS = 4;
const PERPLEXITY_STALE_DAYS = 14;
const SECRET_RE = /(Bearer\s+\S+|(?:access_token|refresh_token|api_key|token|key|secret)=[^&\s]+)/gi;

const TOKEN_STATUS_MAP = {
  healthy: 'connected',
  expired: 'expired',
  'expiring-soon': 'expiring_soon',
  expiring_soon: 'expiring_soon',
  error: 'error',
  not_configured: 'not_configured',
};

function safeReason(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.replace(SECRET_RE, '[redacted]').trim().slice(0, 200);
}

function isGateEnabled(key) {
  if (key === 'youtubeAutoPost') return isYouTubeAutoPostLive();
  return !!gates[key];
}

function getEnvPresence(env = process.env) {
  return Object.fromEntries(
    getIntegrationEnvKeys().map((key) => [key, !!(env[key] && String(env[key]).trim())]),
  );
}

function normalizeTokenStatus(status) {
  return TOKEN_STATUS_MAP[status] || 'unknown';
}

function statusLabel(status) {
  return {
    connected: 'Connected',
    degraded: 'Degraded',
    expired: 'Expired',
    expiring_soon: 'Expiring soon',
    'expiring-soon': 'Expiring soon',
    missing: 'Missing config',
    not_configured: 'Not configured',
    error: 'Check failed',
    unknown: 'Unknown',
  }[status] || 'Unknown';
}

function summarizeEnv(integration, present) {
  const required = integration.env?.required || [];
  const oneOfRequired = integration.env?.oneOfRequired || [];
  const supporting = integration.env?.supporting || [];
  const degradeWhenMissing = new Set(integration.readiness?.degradeWhenMissing || []);
  const oneOfSatisfied = oneOfRequired.some((key) => present[key]);
  const rows = [
    ...required.map((key) => ({ key, required: true, present: !!present[key] })),
    ...oneOfRequired.map((key) => ({
      key,
      required: false,
      requiredGroup: 'one_of',
      groupSatisfied: oneOfSatisfied,
      present: !!present[key],
    })),
    ...supporting.map((key) => ({
      key,
      required: false,
      readinessImpact: degradeWhenMissing.has(key),
      present: !!present[key],
    })),
  ];
  const missingOneOf = oneOfRequired.length && !oneOfSatisfied
    ? [`one of ${oneOfRequired.join(', ')}`]
    : [];
  return {
    rows,
    missingRequired: [
      ...required.filter((key) => !present[key]),
      ...missingOneOf,
    ],
    missingReadiness: rows
      .filter((row) => row.readinessImpact && !row.present)
      .map((row) => row.key),
  };
}

function latestDate(rows) {
  const times = rows
    .map((row) => row?.last_verified_at || row?.lastVerifiedAt || row?.lastCheckedAt)
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter((value) => Number.isFinite(value));
  if (!times.length) return null;
  return new Date(Math.max(...times)).toISOString();
}

const CREDENTIAL_STATUS_REASONS = {
  expired: 'Credential is expired or unauthorized.',
  expiring_soon: 'Credential is expiring soon.',
  error: 'Credential check failed.',
  not_configured: 'Credential is not configured.',
};

function reasonForSingle({ integration, cred, credentialStatus, envSummary }) {
  if (credentialStatus === 'connected') {
    if (envSummary.missingReadiness.length) {
      return `Credential check passed, but ${envSummary.missingReadiness.join(', ')} is missing.`;
    }
    return integration.health?.primaryEnvKey
      ? `Credential check passed using ${integration.health.primaryEnvKey}.`
      : 'Credential check passed.';
  }
  if (envSummary.missingRequired.length) {
    return `Missing required config: ${envSummary.missingRequired.join(', ')}.`;
  }
  const fallback = CREDENTIAL_STATUS_REASONS[credentialStatus];
  if (fallback) return cred?.last_error || fallback;
  return 'No credential check has run yet.';
}

function composeSingle(integration, credByPlatform, present) {
  const cred = credByPlatform[integration.health.key];
  const envSummary = summarizeEnv(integration, present);
  const credentialStatus = cred ? normalizeTokenStatus(cred.status) : 'unknown';
  let status = credentialStatus;

  if (envSummary.missingRequired.length) {
    status = credentialStatus === 'connected' ? 'degraded' : 'not_configured';
  } else if (credentialStatus === 'connected' && envSummary.missingReadiness.length) {
    status = 'degraded';
  }

  return {
    status,
    label: statusLabel(status),
    reason: reasonForSingle({ integration, cred, credentialStatus, envSummary }),
    lastCheckedAt: cred?.last_verified_at || null,
    expiresAt: cred?.expires_at ? new Date(cred.expires_at).toISOString() : null,
    tokenPlatform: integration.health.key,
    credentialStatus,
    connectedChecks: status === 'connected' ? 1 : 0,
    totalChecks: 1,
    children: [],
    env: envSummary.rows,
  };
}

function composeGrouped(integration, credByPlatform, present) {
  const envSummary = summarizeEnv(integration, present);
  const children = integration.health.children.map((child) => {
    const cred = credByPlatform[child.key];
    const status = cred ? normalizeTokenStatus(cred.status) : 'unknown';
    return {
      id: child.key,
      label: child.label,
      status,
      statusLabel: statusLabel(status),
      reason: cred?.last_error || null,
      lastCheckedAt: cred?.last_verified_at || null,
    };
  });
  const knownChildren = children.filter((child) => child.status !== 'unknown');
  const connectedChecks = children.filter((child) => child.status === 'connected').length;
  const totalChecks = children.length;
  let status = 'unknown';

  if (connectedChecks === totalChecks) {
    status = envSummary.missingRequired.length ? 'degraded' : 'connected';
  } else if (knownChildren.length === 0 && envSummary.missingRequired.length) status = 'not_configured';
  else if (connectedChecks > 0) status = 'degraded';
  else if (children.some((child) => child.status === 'expired')) status = 'expired';
  else if (children.some((child) => child.status === 'error')) status = 'error';
  else if (children.some((child) => child.status === 'expiring_soon')) status = 'expiring_soon';
  else if (envSummary.missingRequired.length) status = 'not_configured';
  else if (knownChildren.length) status = 'not_configured';

  const missingConfigReason = envSummary.missingRequired.length
    ? ` Missing required config: ${envSummary.missingRequired.join(', ')}.`
    : '';
  const reason = status === 'connected'
    ? `${connectedChecks} of ${totalChecks} checks passed.`
    : `${connectedChecks} of ${totalChecks} checks passed.${missingConfigReason}`;

  return {
    status,
    label: status === 'connected'
      ? `Connected · ${connectedChecks}/${totalChecks}`
      : `${statusLabel(status)} · ${connectedChecks}/${totalChecks}`,
    reason,
    lastCheckedAt: latestDate(children),
    tokenPlatform: null,
    credentialStatus: status,
    connectedChecks,
    totalChecks,
    children,
    env: envSummary.rows,
  };
}

function baseHealth(fields) {
  return {
    tokenPlatform: null,
    credentialStatus: fields.status,
    connectedChecks: fields.status === 'connected' ? 1 : 0,
    totalChecks: 1,
    children: [],
    checkMode: 'probe',
    ...fields,
  };
}

const AD_SYNC_JOB_NAMES = [
  'google-ads-sync',
  'google-lsa-sync',
  'meta-ads-campaigns',
  'meta-ads-performance',
  'bid-desk-sam',
];
const META_ADS_SYNC_JOBS = ['meta-ads-campaigns', 'meta-ads-performance'];
const GBP_CHILD_LOCATION_ID = { gbp_lwr: 'bradenton', gbp_parrish: 'parrish', gbp_sarasota: 'sarasota', gbp_venice: 'venice' };

async function readAuxHealthSnapshots() {
  const readSafe = async (label, fn, fallback) => {
    try { return await fn(); } catch (err) {
      logger.warn(`[integration-health] ${label} lookup failed: ${err.message}`);
      return { __error: safeReason(err.message) || `${label} unavailable`, ...fallback };
    }
  };
  const [adJobs, plaidStatus, gscSummary, gbpPerf, gmailState, perplexityRun] = await Promise.all([
    readSafe('job_health', async () => {
      const rows = await db('job_health').whereIn('job_name', AD_SYNC_JOB_NAMES);
      return { byJob: new Map((rows || []).map((r) => [r.job_name, r])) };
    }, { byJob: new Map() }),
    readSafe('plaid', async () => plaidSync.getStatus(), { configured: false, tokenKey: false, items: [] }),
    readSafe('gsc', async () => {
      const [{ count }] = await db('gsc_performance_daily').count('* as count');
      const latest = await db('gsc_performance_daily').max('date as max').first();
      return { count: parseInt(count || 0, 10), lastDate: latest?.max || null };
    }, { count: 0, lastDate: null }),
    readSafe('gbp_perf', async () => {
      const rows = await db('gbp_performance_daily').select('location_id').count('* as count').groupBy('location_id');
      return { byLocation: new Map((rows || []).map((r) => [String(r.location_id).toLowerCase(), parseInt(r.count || 0, 10)])) };
    }, { byLocation: new Map() }),
    readSafe('gmail', async () => {
      const row = await db('email_sync_state').first('refresh_token', 'last_sync_at', 'errors');
      return {
        hasRefreshToken: Boolean(row?.refresh_token),
        lastSyncAt: row?.last_sync_at ? new Date(row.last_sync_at).toISOString() : null,
        errors: safeReason(row?.errors),
      };
    }, { hasRefreshToken: false, lastSyncAt: null, errors: null }),
    readSafe('perplexity', async () => {
      const latest = await db('seo_llm_mentions').where({ llm_platform: 'perplexity' }).max('created_at as max').first();
      return { lastRunAt: latest?.max ? new Date(latest.max).toISOString() : null };
    }, { lastRunAt: null }),
  ]);
  return { adJobs, plaidStatus, gscSummary, gbpPerf, gmailState, perplexityRun };
}

function evaluateAdSyncRow(row, syncOnly) {
  const lastSuccessIso = row?.last_success_at ? new Date(row.last_success_at).toISOString() : null;
  const lastErr = safeReason(row?.last_error);
  if (row?.last_status === 'failed' || Number(row?.consecutive_failures) > 0) {
    return { status: 'error', reason: lastErr ? `Latest sync failed: ${lastErr}` : 'Latest sync failed.', lastCheckedAt: lastSuccessIso };
  }
  if (!lastSuccessIso) {
    return { status: 'unknown', reason: 'No sync recorded yet.', lastCheckedAt: null };
  }
  if (Date.now() - new Date(lastSuccessIso).getTime() > AD_SYNC_STALE_MS) {
    return { status: 'degraded', reason: 'Last sync was over 36 hours ago.', lastCheckedAt: lastSuccessIso };
  }
  const reason = syncOnly
    ? 'Last sync succeeded (last sync status only; no live key probe).'
    : 'Last sync succeeded.';
  return { status: 'connected', reason, lastCheckedAt: lastSuccessIso };
}

function composeAdSync(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  const configured = integration.id === 'google_lsa'
    ? googleLsa.isConfigured()
    : googleAdsConfig.isConfigured();
  if (!configured) {
    const reason = envSummary.missingRequired.length
      ? `Missing required config: ${envSummary.missingRequired.join(', ')}.`
      : 'Sync is turned off in config.';
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason, lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  if (aux.adJobs.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read sync history.', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  const evaluated = evaluateAdSyncRow(aux.adJobs.byJob.get(integration.health.jobName), integration.health.syncOnly);
  return baseHealth({ ...evaluated, label: statusLabel(evaluated.status), env: envSummary.rows, checkMode: 'sync' });
}

function mapPlaidChild(item) {
  let status = 'degraded';
  if (item.status === 'active' && item.tokenReadable) status = 'connected';
  else if (item.status === 'login_required') status = 'expired';
  else if (item.status === 'error' || !item.tokenReadable) status = 'error';
  const reason = safeReason(item.lastError)
    || (!item.tokenReadable ? 'Stored bank token cannot be read.' : null)
    || (item.status === 'setup' ? 'Finish account setup in Banking.' : null);
  return {
    id: String(item.id),
    label: item.institutionName || 'Bank account',
    status,
    statusLabel: statusLabel(status),
    reason,
    lastCheckedAt: item.lastSyncedAt ? new Date(item.lastSyncedAt).toISOString() : null,
  };
}

function aggregatePlaidChildren(children) {
  const connectedChecks = children.filter((c) => c.status === 'connected').length;
  const totalChecks = children.length;
  let status = 'degraded';
  if (connectedChecks === totalChecks) status = 'connected';
  else if (connectedChecks === 0 && children.some((c) => c.status === 'expired')) status = 'expired';
  else if (connectedChecks === 0 && children.some((c) => c.status === 'error')) status = 'error';
  const firstReason = children.find((c) => c.reason)?.reason;
  const reason = status === 'connected'
    ? `${connectedChecks} ${connectedChecks === 1 ? 'bank' : 'banks'} connected.`
    : firstReason || `${connectedChecks} of ${totalChecks} bank connections active.`;
  const label = status === 'connected'
    ? `Connected · ${connectedChecks}/${totalChecks}`
    : `${statusLabel(status)} · ${connectedChecks}/${totalChecks}`;
  return { status, label, reason, connectedChecks, totalChecks };
}

function composePlaid(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  const st = aux.plaidStatus;
  if (st.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read bank feed status.', lastCheckedAt: null, env: envSummary.rows });
  }
  if (!st.configured) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: 'Plaid credentials are not configured.', lastCheckedAt: null, env: envSummary.rows });
  }
  if (!st.tokenKey) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Missing PLAID_TOKEN_KEY encryption key.', lastCheckedAt: null, env: envSummary.rows });
  }
  const items = Array.isArray(st.items) ? st.items : [];
  if (!items.length) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: 'No bank connected yet. Open Banking to connect.', lastCheckedAt: null, env: envSummary.rows });
  }
  const children = items.map(mapPlaidChild);
  const summary = aggregatePlaidChildren(children);
  return baseHealth({
    ...summary,
    lastCheckedAt: latestDate(children),
    children,
    env: envSummary.rows,
    checkMode: 'sync',
  });
}

function composeYouTube(integration, present) {
  const envSummary = summarizeEnv(integration, present);
  if (youtubeApi.isYouTubeConfigured()) {
    return baseHealth({ status: 'connected', label: statusLabel('connected'), reason: 'YouTube OAuth credentials are configured.', lastCheckedAt: null, env: envSummary.rows });
  }
  return baseHealth({
    status: 'not_configured',
    label: statusLabel('not_configured'),
    reason: 'Set YOUTUBE_REFRESH_TOKEN and Google OAuth client credentials.',
    lastCheckedAt: null,
    env: envSummary.rows,
  });
}

function composeGsc(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  if (!present.GOOGLE_SERVICE_ACCOUNT_JSON) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: 'Missing required config: GOOGLE_SERVICE_ACCOUNT_JSON.', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  if (aux.gscSummary.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read Search Console sync status.', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  const { count, lastDate } = aux.gscSummary;
  const lastIso = lastDate ? new Date(lastDate).toISOString() : null;
  if (!count) {
    return baseHealth({ status: 'degraded', label: statusLabel('degraded'), reason: 'Configured, but 0 daily rows have synced yet.', lastCheckedAt: lastIso, env: envSummary.rows, checkMode: 'sync' });
  }
  const staleDays = lastIso ? Math.floor((Date.now() - new Date(lastIso).getTime()) / 86_400_000) : null;
  if (staleDays != null && staleDays > GSC_STALE_DAYS) {
    return baseHealth({ status: 'degraded', label: statusLabel('degraded'), reason: `Last Search Console sync was ${staleDays} days ago.`, lastCheckedAt: lastIso, env: envSummary.rows, checkMode: 'sync' });
  }
  return baseHealth({ status: 'connected', label: statusLabel('connected'), reason: 'Daily Search Console sync is active.', lastCheckedAt: lastIso, env: envSummary.rows, checkMode: 'sync' });
}

function composeGmail(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  if (envSummary.missingRequired.length) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: `Missing required config: ${envSummary.missingRequired.join(', ')}.`, lastCheckedAt: null, env: envSummary.rows });
  }
  if (aux.gmailState.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read Gmail sync status.', lastCheckedAt: null, env: envSummary.rows });
  }
  if (!aux.gmailState.hasRefreshToken) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: 'Gmail is not connected yet.', lastCheckedAt: null, env: envSummary.rows });
  }
  if (aux.gmailState.errors) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: `Sync error: ${aux.gmailState.errors}`, lastCheckedAt: aux.gmailState.lastSyncAt, env: envSummary.rows });
  }
  return baseHealth({ status: 'connected', label: statusLabel('connected'), reason: 'Shared Gmail inbox is connected.', lastCheckedAt: aux.gmailState.lastSyncAt, env: envSummary.rows, checkMode: 'sync' });
}

function overlayMetaAdsSync(single, aux) {
  if (single.status !== 'connected' || aux.adJobs.__error) return single;
  const rows = META_ADS_SYNC_JOBS.map((name) => aux.adJobs.byJob.get(name)).filter(Boolean);
  if (!rows.length) return single;
  const checks = rows.map((row) => evaluateAdSyncRow(row, false));
  const issue = checks.find((c) => c.status === 'error')
    || checks.find((c) => c.status === 'degraded')
    || checks.find((c) => c.status === 'unknown');
  if (!issue) return single;
  const status = issue.status === 'unknown' ? 'degraded' : issue.status;
  return {
    ...single,
    status,
    label: statusLabel(status),
    reason: issue.reason,
    connectedChecks: 0,
  };
}

function overlayGbpPerformance(grouped, aux) {
  const byLoc = !aux.gbpPerf?.__error && aux.gbpPerf?.byLocation;
  if (!byLoc) return grouped;
  let missing = false;
  const children = grouped.children.map((c) => {
    const loc = GBP_CHILD_LOCATION_ID[c.id];
    if (c.status !== 'connected' || !loc || (byLoc.get(loc) || 0) > 0) return c;
    missing = true;
    return { ...c, status: 'degraded', statusLabel: statusLabel('degraded'), reason: 'No GBP performance rows synced yet.' };
  });
  if (!missing) return grouped;
  const connectedChecks = children.filter((c) => c.status === 'connected').length;
  return { ...grouped, status: 'degraded', label: `${statusLabel('degraded')} · ${connectedChecks}/${grouped.totalChecks}`, reason: 'Connected GBP office has 0 performance rows synced yet.', connectedChecks, children };
}

function composeJobSync(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  if (envSummary.missingRequired.length) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: `Missing required config: ${envSummary.missingRequired.join(', ')}.`, lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  if (aux.adJobs.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read sync history.', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  const evaluated = evaluateAdSyncRow(aux.adJobs.byJob.get(integration.health.jobName), integration.health.syncOnly);
  return baseHealth({ ...evaluated, label: statusLabel(evaluated.status), env: envSummary.rows, checkMode: 'sync' });
}

function composePerplexity(integration, aux, present) {
  const envSummary = summarizeEnv(integration, present);
  if (envSummary.missingRequired.length) {
    return baseHealth({ status: 'not_configured', label: statusLabel('not_configured'), reason: `Missing required config: ${envSummary.missingRequired.join(', ')}.`, lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  // Same default as the prober (llm-mention-prober.js): unset = 300, and 0 = paused on purpose.
  if (Number(process.env.LLM_MENTIONS_MAX_PROBES || 300) === 0) {
    return baseHealth({ status: 'unknown', label: statusLabel('unknown'), reason: 'Paused: the daily AI mention checks are turned off.', lastCheckedAt: aux.perplexityRun?.lastRunAt || null, env: envSummary.rows, checkMode: 'sync' });
  }
  if (aux.perplexityRun?.__error) {
    return baseHealth({ status: 'error', label: statusLabel('error'), reason: 'Could not read Perplexity mention history.', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  const lastRunAt = aux.perplexityRun?.lastRunAt || null;
  if (!lastRunAt) {
    return baseHealth({ status: 'unknown', label: statusLabel('unknown'), reason: 'No Perplexity mention check recorded yet (last run only; no paid ping).', lastCheckedAt: null, env: envSummary.rows, checkMode: 'sync' });
  }
  const ageDays = Math.floor((Date.now() - new Date(lastRunAt).getTime()) / 86_400_000);
  if (ageDays > PERPLEXITY_STALE_DAYS) {
    return baseHealth({ status: 'degraded', label: statusLabel('degraded'), reason: `Last Perplexity mention check was ${ageDays} days ago.`, lastCheckedAt: lastRunAt, env: envSummary.rows, checkMode: 'sync' });
  }
  return baseHealth({ status: 'connected', label: statusLabel('connected'), reason: 'Last mention check recorded (last run only; no paid ping).', lastCheckedAt: lastRunAt, env: envSummary.rows, checkMode: 'sync' });
}

function composeIntegrationHealth(integration, credByPlatform, present, aux) {
  const type = integration.health?.type;
  if (type === 'grouped') {
    const grouped = composeGrouped(integration, credByPlatform, present);
    return integration.id === 'google_business_profile' ? overlayGbpPerformance(grouped, aux) : grouped;
  }
  if (type === 'ad-sync') return composeAdSync(integration, aux, present);
  if (type === 'job-sync') return composeJobSync(integration, aux, present);
  if (type === 'perplexity') return composePerplexity(integration, aux, present);
  if (type === 'plaid') return composePlaid(integration, aux, present);
  if (type === 'youtube') return composeYouTube(integration, present);
  if (type === 'gsc') return composeGsc(integration, aux, present);
  if (type === 'gmail') return composeGmail(integration, aux, present);
  const single = composeSingle(integration, credByPlatform, present);
  return integration.id === 'meta_ads' ? overlayMetaAdsSync(single, aux) : single;
}

async function getIntegrationHealth() {
  const [credentials, aux, activityById] = await Promise.all([
    tokenHealth.getAll(),
    readAuxHealthSnapshots(),
    getIntegrationActivityCounts().catch((err) => {
      logger.warn(`[integration-health] activity counts failed: ${err.message}`);
      return {};
    }),
  ]);
  const credByPlatform = credentials.reduce((acc, cred) => {
    acc[cred.platform] = cred;
    return acc;
  }, {});
  const present = getEnvPresence();

  const integrations = ADMIN_INTEGRATIONS.map((integration) => {
    const health = composeIntegrationHealth(integration, credByPlatform, present, aux);
    const gateRows = (integration.gates || []).map((gate) => ({
      key: gate.key,
      label: gate.label,
      enabled: isGateEnabled(gate.key),
    }));

    return {
      id: integration.id,
      category: integration.category,
      name: integration.name,
      platform: integration.platform,
      description: integration.description,
      deprecating: !!integration.deprecating,
      env: health.env,
      gates: gateRows,
      activity: activityById[integration.id] || null,
      health: {
        status: health.status,
        label: health.label,
        reason: health.reason,
        lastCheckedAt: health.lastCheckedAt,
        expiresAt: health.expiresAt || null,
        tokenPlatform: health.tokenPlatform,
        credentialStatus: health.credentialStatus,
        connectedChecks: health.connectedChecks,
        totalChecks: health.totalChecks,
        children: health.children,
        checkMode: health.checkMode || 'probe',
      },
    };
  });

  return { generatedAt: new Date().toISOString(), integrations };
}

module.exports = {
  getEnvPresence,
  getIntegrationHealth,
  statusLabel,
};
