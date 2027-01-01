/**
 * Token Health / Credential Lifecycle Management
 *
 * Checks the health of all third-party API tokens and credentials.
 * Results are persisted to the token_credentials table for dashboard display
 * and daily SMS alerting via the scheduler.
 */

const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const { TYPESAFE_SYSTEMONE_API, TYPESAFE_PINNED_MODEL_RE, WORKERS_AI_ACCOUNTS_API, workersAiDecisionModel } = require('./llm/call');

const { etDateString } = require('../utils/datetime-et');
const { ADMIN_INTEGRATIONS } = require('../config/integration-registry');
const { listWords, fitAction } = require('./admin-alert-names');
const { MAX_WHY_CHARS } = require('./admin-alert-compose');
const { OPS_PLATFORMS, checkOpsPlatform, checkAllOps, workingUntil } = require('./token-health-ops');

const GBP_LOCATION_KEYS = ['LWR', 'PARRISH', 'SARASOTA', 'VENICE'];

// One wrong answer from a provider is not a credential problem. On 2026-11-10 OpenAI's model list answered
// HTTP 504 once at 7:00 AM and the check told the owner to renew a credential that worked. A result of 'error'
// is checked once more after this wait, on the scheduled run only (the admin "check now" button answers at
// once). 'expired' is not checked again: a 401 or 403 is the provider's own verdict on the credential.
const RECHECK_DELAY_MS = 60 * 1000;

// The owner's alert row for the 7 AM check (owner-alerts.js kind 'credential-check'): its ops digest key.
const OWNER_ALERT_KEY = 'owner-alert:credential-check';

const EXPIRING = 'expiring-soon';
// What the owner hears about: a key that stopped working, and one about to.
const isFailure = (r) => ['expired', 'error', EXPIRING].includes(r.status);
const platformName = (platform) => ADMIN_INTEGRATIONS.find((entry) => entry.health?.key === platform)?.name.replace(/ \(.*\)$/, '') || platform.replace(/_/g, ' ');
const tokenAlertKey = (platform) => `token_alert:${platform}`;

// Every platform checkAll() maintains. Rows outside this set are deprecated
// leftovers, pruned by pruneStaleCredentials() (scheduled path only).
const KNOWN_PLATFORMS = new Set([
  'facebook', 'instagram', 'linkedin',
  'meta_ads', 'meta_capi', 'meta_audiences',
  'gbp_lwr', 'gbp_parrish', 'gbp_sarasota', 'gbp_venice',
  'bouncie', 'dataforseo',
  'stripe', 'twilio', 'anthropic', 'openai', 'gemini', 'typesafe', 'cloudflare_workers_ai', 'google',
  'sendgrid',
  'github',
  ...OPS_PLATFORMS,
]);

// Location ids used by google-business.js for OAuth token storage in
// system_settings (`gbp.oauth_tokens.{locationId}`). Must stay in sync with
// LOCATION_ENV_KEYS in services/google-business.js.
const GBP_LOCATION_IDS = { LWR: 'bradenton', PARRISH: 'parrish', SARASOTA: 'sarasota', VENICE: 'venice' };

// OAuth tokens are written to system_settings by the admin connect flow;
// the GBP_REFRESH_TOKEN_* env vars are a legacy bootstrap fallback only.
async function getStoredGbpRefreshToken(locationKey) {
  const locationId = GBP_LOCATION_IDS[locationKey];
  if (!locationId) return null;
  try {
    const row = await db('system_settings').where({ key: `gbp.oauth_tokens.${locationId}` }).first();
    if (!row?.value) return null;
    const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return parsed?.refresh_token || null;
  } catch (err) {
    logger.warn(`[token-health] GBP stored token lookup failed for ${locationKey}: ${err.message}`);
    return null;
  }
}

async function fetchGraph(path, token, version = 'v25.0', { method, body } = {}) {
  const separator = path.includes('?') ? '&' : '?';
  const url = `https://graph.facebook.com/${version}${path}${separator}access_token=${encodeURIComponent(token)}`;
  // Plain reads keep the bare fetch(url) shape; only non-GET probes send an init.
  const res = method
    ? await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    : await fetch(url);
  const data = await res.json();
  return { res, data };
}

function graphErrorStatus(errorCode) {
  return (errorCode === 190 || errorCode === 463) ? 'expired' : 'error';
}

function graphErrorMessage(data, fallbackStatus) {
  return data?.error?.message || `HTTP ${fallbackStatus}`;
}

// ── Helper: upsert result into token_credentials ──
async function upsertResult({ platform, tokenType, status, lastError, expiresAt, envVarName }) {
  try {
    const existing = await db('token_credentials').where({ platform }).first();
    const data = {
      platform,
      token_type: tokenType || null,
      status,
      last_verified_at: new Date(),
      last_error: lastError || null,
      expires_at: expiresAt || null,
      env_var_name: envVarName || null,
      updated_at: new Date(),
    };

    if (existing) {
      await db('token_credentials').where({ id: existing.id }).update(data);
    } else {
      await db('token_credentials').insert(data);
    }
  } catch (err) {
    logger.error(`[token-health] DB upsert failed for ${platform}: ${err.message}`);
  }
}

// ── Individual platform checks ──

async function checkFacebook() {
  const platform = 'facebook';
  const envVarName = 'FACEBOOK_ACCESS_TOKEN';
  const token = process.env.FACEBOOK_ACCESS_TOKEN;
  const pageId = process.env.FACEBOOK_PAGE_ID;

  if (!token || !pageId) {
    const missing = [];
    if (!token) missing.push('FACEBOOK_ACCESS_TOKEN');
    if (!pageId) missing.push('FACEBOOK_PAGE_ID');
    const result = { platform, status: 'not_configured', lastError: `Missing: ${missing.join(', ')}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }

  try {
    const { res, data } = await fetchGraph(`/${pageId}?fields=id,name,instagram_business_account{id,username}`, token);

    if (res.ok && !data.error && data.id === pageId) {
      const linkedIgId = data.instagram_business_account?.id || null;
      const configuredIg = process.env.INSTAGRAM_ACCOUNT_ID;
      // If an IG account is configured, the Page must actually link to THAT
      // account — otherwise FB and IG posts would target different assets while
      // the UI still reads "healthy".
      if (configuredIg && linkedIgId !== configuredIg) {
        const result = {
          platform,
          status: 'error',
          lastError: linkedIgId
            ? `Page's linked Instagram (${linkedIgId}) does not match INSTAGRAM_ACCOUNT_ID (${configuredIg})`
            : `Page has no linked Instagram account, but INSTAGRAM_ACCOUNT_ID is set (${configuredIg})`,
          expiresAt: null,
          details: {
            pageId: data.id,
            pageName: data.name || null,
            linkedInstagramAccountId: linkedIgId,
            linkedInstagramUsername: data.instagram_business_account?.username || null,
            checks: { pageResolved: true, pageMatchesConfig: true, instagramLinkMatches: false },
          },
        };
        await upsertResult({ ...result, tokenType: 'oauth', envVarName });
        return result;
      }
      // A token can READ the Page yet lack publish rights, in which case every
      // postToFacebook (/photos, /feed) fails while the strip shows green.
      //
      // We previously probed this via the Page node's `tasks` field, but `tasks`
      // is NOT a valid field on a Page node — it only exists on the
      // `/me/accounts` edge. Requesting it made the ENTIRE Page call fail with
      // `(#100) Tried accessing nonexisting field (tasks) on node type (Page)`,
      // which tripped the error branch below and false-flagged a working token.
      //
      // Instead introspect the token's granted scopes via debug_token (the same
      // token-introspects-itself pattern used in knowledge-base.js) and require
      // `pages_manage_posts`. Only treat an EXPLICIT absence as an error — if
      // the scopes can't be read, leave the capability unknown rather than
      // re-introducing a false alarm.
      let canCreateContent = null;
      try {
        const { data: dbg } = await fetchGraph(`/debug_token?input_token=${encodeURIComponent(token)}`, token);
        const scopes = Array.isArray(dbg?.data?.scopes) ? dbg.data.scopes : [];
        const granular = Array.isArray(dbg?.data?.granular_scopes) ? dbg.data.granular_scopes : [];
        // FB expresses a granted permission in `scopes` (flat) and/or
        // `granular_scopes` (per-resource). When a granular entry exists for
        // pages_manage_posts its `target_ids` are authoritative: the permission
        // applies only to those Pages (no target_ids = all Pages). A flat-only
        // grant with no granular entry is a broad grant. Only render a verdict
        // when introspection actually returned scope data — otherwise leave the
        // capability unknown rather than false-flagging.
        const granularPublish = granular.find((g) => g && g.scope === 'pages_manage_posts');
        if (granularPublish) {
          const targets = Array.isArray(granularPublish.target_ids) ? granularPublish.target_ids.map(String) : null;
          canCreateContent = !targets || targets.includes(String(pageId));
        } else if (scopes.length || granular.length) {
          canCreateContent = scopes.includes('pages_manage_posts');
        }
      } catch {
        // network/parse failure — leave capability unknown, never false-flag
      }
      if (canCreateContent === false) {
        const result = {
          platform,
          status: 'error',
          lastError: 'Facebook token can read the Page but lacks publish rights (no pages_manage_posts scope) — Page posts will fail',
          expiresAt: null,
          details: {
            pageId: data.id,
            pageName: data.name || null,
            linkedInstagramAccountId: linkedIgId,
            linkedInstagramUsername: data.instagram_business_account?.username || null,
            checks: { pageResolved: true, pageMatchesConfig: true, instagramLinkMatches: configuredIg ? true : null, canCreateContent: false },
          },
        };
        await upsertResult({ ...result, tokenType: 'oauth', envVarName });
        return result;
      }
      const result = {
        platform,
        status: 'healthy',
        lastError: null,
        expiresAt: null,
        details: {
          pageId: data.id,
          pageName: data.name || null,
          linkedInstagramAccountId: linkedIgId,
          linkedInstagramUsername: data.instagram_business_account?.username || null,
          checks: {
            pageResolved: true,
            pageMatchesConfig: true,
            instagramLinkMatches: configuredIg ? true : null,
            canCreateContent,
          },
        },
      };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName });
      return result;
    }

    const errorCode = data.error?.code;
    const status = graphErrorStatus(errorCode);
    const lastError = data.id && data.id !== pageId
      ? `FACEBOOK_ACCESS_TOKEN resolved page ${data.id}, expected ${pageId}`
      : graphErrorMessage(data, res.status);
    const result = { platform, status, lastError, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }
}

async function checkInstagram() {
  const platform = 'instagram';
  const token = process.env.FACEBOOK_ACCESS_TOKEN;
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID;

  if (!token || !accountId) {
    const missing = [];
    if (!token) missing.push('FACEBOOK_ACCESS_TOKEN');
    if (!accountId) missing.push('INSTAGRAM_ACCOUNT_ID');
    const result = { platform, status: 'not_configured', lastError: `Missing: ${missing.join(', ')}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName: 'INSTAGRAM_ACCOUNT_ID' });
    return result;
  }

  try {
    const account = await fetchGraph(`/${accountId}?fields=id,username,name`, token);
    if (!account.res.ok || account.data.error) {
      const errorCode = account.data.error?.code;
      const status = graphErrorStatus(errorCode);
      const result = { platform, status, lastError: graphErrorMessage(account.data, account.res.status), expiresAt: null };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName: 'INSTAGRAM_ACCOUNT_ID' });
      return result;
    }

    const limit = await fetchGraph(`/${accountId}/content_publishing_limit`, token);
    if (!limit.res.ok || limit.data.error) {
      const errorCode = limit.data.error?.code;
      const status = graphErrorStatus(errorCode);
      const result = { platform, status, lastError: graphErrorMessage(limit.data, limit.res.status), expiresAt: null };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName: 'INSTAGRAM_ACCOUNT_ID' });
      return result;
    }

    const quotaUsage = Array.isArray(limit.data.data) ? limit.data.data[0]?.quota_usage : null;
    const result = {
      platform,
      status: 'healthy',
      lastError: null,
      expiresAt: null,
      details: {
        accountId: account.data.id,
        username: account.data.username || null,
        name: account.data.name || null,
        quotaUsage: quotaUsage ?? null,
        checks: {
          accountResolved: true,
          contentPublishingAllowed: true,
        },
      },
    };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName: 'INSTAGRAM_ACCOUNT_ID' });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName: 'INSTAGRAM_ACCOUNT_ID' });
    return result;
  }
}

async function checkLinkedIn() {
  const platform = 'linkedin';
  // OAuth model (services/linkedin.js): app creds in env, page token DB-stored.
  // The legacy LINKEDIN_ACCESS_TOKEN env path is retired, so health derives from
  // the stored connection + its real token expiry, not a static env token.
  const envVarName = 'LINKEDIN_CLIENT_ID';
  let linkedin;
  try { linkedin = require('./linkedin'); } catch { linkedin = null; }

  if (!linkedin || !linkedin.configured) {
    const result = { platform, status: 'not_configured', lastError: 'LINKEDIN_CLIENT_ID/SECRET not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }

  try {
    const status = await linkedin.getStatus();
    if (!status.connected) {
      const result = { platform, status: 'not_configured', lastError: 'Not connected — authorize via Admin Settings → Integrations', expiresAt: null };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName });
      return result;
    }

    if (!status.companyId) {
      // Creds + OAuth present but no org to post to — createPost() would throw
      // ("LINKEDIN_COMPANY_ID not configured"), so don't show a green card the
      // publish path can't honor.
      const result = { platform, status: 'not_configured', lastError: 'LINKEDIN_COMPANY_ID not set', expiresAt: status.tokenExpiresAt || null };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName });
      return result;
    }

    const expiresAt = status.tokenExpiresAt || null;
    const expired = expiresAt ? new Date(expiresAt).getTime() <= Date.now() : false;

    if (expired) {
      // Access token expired: don't trust stored metadata — actually run the
      // refresh exchange (known token endpoint) so a revoked grant (invalid_grant)
      // surfaces here instead of silently passing until the next publish 401s.
      const refresh = await linkedin.tryRefresh();
      const result = refresh.ok
        ? { platform, status: 'healthy', lastError: null, expiresAt: refresh.expiresAt || expiresAt }
        : { platform, status: 'expired', lastError: `Re-authorize — ${refresh.error}`, expiresAt: refresh.expiresAt || expiresAt };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName });
      return result;
    }

    // Access token still valid by stored expiry. (We refresh-validate only on expiry to avoid a network call on every
    // healthy check.) With a refresh token it renews itself; without one, someone signs in again before that day.
    const result = { platform, ...(status.hasRefreshToken ? { status: 'healthy', lastError: null, expiresAt } : workingUntil(expiresAt)) };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }
}

async function checkGBP(locationKey) {
  const platform = `gbp_${locationKey.toLowerCase()}`;
  const clientId = process.env[`GBP_CLIENT_ID_${locationKey}`];
  const clientSecret = process.env[`GBP_CLIENT_SECRET_${locationKey}`];
  const refreshToken = (await getStoredGbpRefreshToken(locationKey)) || process.env[`GBP_REFRESH_TOKEN_${locationKey}`];
  const envVarName = `GBP_REFRESH_TOKEN_${locationKey}`;

  if (!clientId || !clientSecret || !refreshToken) {
    const missing = [];
    if (!clientId) missing.push(`GBP_CLIENT_ID_${locationKey}`);
    if (!clientSecret) missing.push(`GBP_CLIENT_SECRET_${locationKey}`);
    const lastError = missing.length
      ? `Missing: ${missing.join(', ')}`
      : 'Not connected — authorize via Admin Settings → Integrations';
    const result = { platform, status: 'not_configured', lastError, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'refresh_token', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    const data = await res.json();

    if (res.ok && data.access_token) {
      const expiresAt = data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null;
      const result = { platform, status: 'healthy', lastError: null, expiresAt };
      await upsertResult({ ...result, tokenType: 'refresh_token', envVarName });
      return result;
    }

    // Google's OAuth endpoint reports dead refresh tokens as HTTP 400 with
    // error=invalid_grant (revoked/expired) or error=unauthorized_client
    // (token minted by a different OAuth client), so classify from the error
    // body rather than only from the HTTP status.
    const tokenRejected = res.status === 401 || res.status === 403
      || data.error === 'invalid_grant' || data.error === 'unauthorized_client';
    const status = tokenRejected ? 'expired' : 'error';
    const result = { platform, status, lastError: data.error_description || data.error || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'refresh_token', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'refresh_token', envVarName });
    return result;
  }
}

// The Meta ADS lanes use their own long-lived tokens (separate from the social
// FACEBOOK_ACCESS_TOKEN checked above): campaign/insight ingestion, CAPI
// conversion uploads, and Custom Audience uploads. When one expires the affected
// lane silently returns no data / stops uploading, so surface it here too.
//
// debug_token alone is NOT enough: a token can be is_valid=true yet lack the
// lane's capability (ads_read/ads_management), belong to another ad account,
// or have lost pixel access — all of which leave the lane dead while the
// monitor shows green. Each check therefore also probes the lane's actual
// configured resource with the lane's token.
async function probeMetaResource(token, path, laneLabel, version) {
  try {
    const { res, data } = await fetchGraph(path, token, version);
    if (res.ok && !data?.error) return null; // lane reachable
    const code = data?.error?.code;
    return { status: graphErrorStatus(code), message: `${laneLabel} probe failed: ${data?.error?.message || `HTTP ${res.status}`}` };
  } catch (err) {
    return { status: 'error', message: `${laneLabel} probe failed: ${err.message}` };
  }
}

// The CAPI lane POSTs events to /{pixel}/events — a capability a system-user
// token can hold WITHOUT being able to read the pixel object itself (GET
// /{pixel} needs ads_read-style asset access the lane never uses; prod's
// working token fails that read with "(#100) Missing Permission"). So probe
// the events edge directly with an empty batch: Graph authorizes the request
// BEFORE validating the payload, so "param data must be non-empty" proves
// access without sending anything, while permission/token errors surface as
// themselves.
async function probeCapiEventsAccess(token, pixelId, version) {
  try {
    const { res, data } = await fetchGraph(`/${encodeURIComponent(pixelId)}/events`, token, version, {
      method: 'POST',
      body: { data: [] },
    });
    const message = data?.error?.message || '';
    if (/param data\b.*non-?empty|data (is )?required/i.test(message)) return null; // authorized, payload rejected as designed
    if (res.ok && !data?.error) return null;
    return { status: graphErrorStatus(data?.error?.code), message: `pixel Events API probe failed: ${message || `HTTP ${res.status}`}` };
  } catch (err) {
    return { status: 'error', message: `pixel Events API probe failed: ${err.message}` };
  }
}

function metaAdsActId() {
  const raw = String(process.env.META_ADS_ACCOUNT_ID || '').trim();
  if (!raw) return null;
  return raw.startsWith('act_') ? raw : `act_${raw}`;
}

// Each lane's probe (and its debug_token call) runs on the SAME Graph API
// version the lane's client uses — the shared default (v25) can diverge from
// the lane's pinned version, making the monitor disagree with the lane.
function metaLaneVersion(laneEnvVar) {
  return process.env[laneEnvVar] || process.env.META_ADS_API_VERSION || 'v23.0';
}

async function checkMetaAdToken(platform, envVarName, probe, version) {
  const token = String(process.env[envVarName] || '').trim();
  if (!token) {
    const result = { platform, status: 'not_configured', lastError: `Missing: ${envVarName}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }
  try {
    const { res, data } = await fetchGraph(`/debug_token?input_token=${encodeURIComponent(token)}`, token, version);
    const info = data?.data || {};
    if (res.ok && info.is_valid) {
      // expires_at is unix seconds; 0 = never (system-user tokens).
      const expiresAt = info.expires_at ? new Date(info.expires_at * 1000) : null;
      const laneErr = probe ? await probe(token) : null;
      const result = laneErr
        ? { platform, status: laneErr.status, lastError: laneErr.message, expiresAt }
        : { platform, ...workingUntil(expiresAt) };
      await upsertResult({ ...result, tokenType: 'oauth', envVarName });
      return result;
    }
    const error = data?.error || info.error || {};
    const status = ([190, 463].includes(error.code) || info.is_valid === false) ? 'expired' : 'error';
    const lastError = error.message || 'Token reported not valid';
    const result = { platform, status, lastError, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }
}

const checkMetaAds = () => {
  const version = metaLaneVersion('META_ADS_API_VERSION');
  return checkMetaAdToken('meta_ads', 'META_ADS_ACCESS_TOKEN', async (token) => {
    const actId = metaAdsActId();
    if (!actId) return { status: 'not_configured', message: 'META_ADS_ACCOUNT_ID is not set — the ads ingestion lane cannot run' };
    // Reading the ad account requires ads_read on THIS account — the capability
    // meta-ads.js ingestion actually uses.
    return probeMetaResource(token, `/${actId}?fields=id,account_status`, 'ad account read', version);
  }, version);
};
const checkMetaCapi = () => {
  const version = metaLaneVersion('META_CAPI_API_VERSION');
  return checkMetaAdToken('meta_capi', 'META_CAPI_ACCESS_TOKEN', async (token) => {
    const pixel = String(process.env.META_CAPI_PIXEL_ID || '').trim();
    if (!pixel) return { status: 'not_configured', message: 'META_CAPI_PIXEL_ID is not set — the CAPI lane cannot run' };
    // Probe the events edge the lane actually posts to — see probeCapiEventsAccess.
    return probeCapiEventsAccess(token, pixel, version);
  }, version);
};
const checkMetaAudiences = () => {
  const version = metaLaneVersion('META_AUDIENCES_API_VERSION');
  return checkMetaAdToken('meta_audiences', 'META_AUDIENCES_ACCESS_TOKEN', async (token) => {
    const actId = metaAdsActId();
    if (!actId) return { status: 'not_configured', message: 'META_ADS_ACCOUNT_ID is not set — the audience upload lane cannot run' };
    // Listing custom audiences requires ads_management on the account — the
    // capability meta-audiences.js uploads actually need (ads_read is not enough).
    return probeMetaResource(token, `/${actId}/customaudiences?fields=id&limit=1`, 'custom audiences access', version);
  }, version);
};

async function checkBouncie() {
  const platform = 'bouncie';
  const envVarName = 'BOUNCIE_REFRESH_TOKEN';
  let accessToken = String(process.env.BOUNCIE_ACCESS_TOKEN || '').trim();
  let refreshToken = String(process.env.BOUNCIE_REFRESH_TOKEN || '').trim();
  try {
    const tokenStore = require('./bouncie-token-store');
    const stored = await tokenStore.loadTokens();
    accessToken = String(stored?.accessToken || accessToken || '').trim();
    refreshToken = String(stored?.refreshToken || refreshToken || '').trim();
  } catch (_) {
    // fall back to env bootstrap token
  }

  if (!accessToken && !refreshToken) {
    const result = { platform, status: 'not_configured', lastError: 'No Bouncie OAuth token in DB or env', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }

  try {
    const bouncie = require('./bouncie');
    await bouncie.checkAuth();
    const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  } catch (err) {
    const status = /\b(401|403)\b/.test(String(err.message)) ? 'expired' : 'error';
    const result = { platform, status, lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'oauth', envVarName });
    return result;
  }
}

async function checkDataForSEO() {
  const platform = 'dataforseo';
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;

  if (!login || !password) {
    const missing = [];
    if (!login) missing.push('DATAFORSEO_LOGIN');
    if (!password) missing.push('DATAFORSEO_PASSWORD');
    const result = { platform, status: 'not_configured', lastError: `Missing: ${missing.join(', ')}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'DATAFORSEO_LOGIN' });
    return result;
  }

  try {
    const auth = Buffer.from(`${login}:${password}`).toString('base64');
    const res = await fetch('https://api.dataforseo.com/v3/appendix/user_data', {
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'DATAFORSEO_LOGIN' });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const result = { platform, status, lastError: `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'DATAFORSEO_LOGIN' });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'DATAFORSEO_LOGIN' });
    return result;
  }
}

async function checkStripe() {
  const platform = 'stripe';
  const envVarName = 'STRIPE_SECRET_KEY';
  const key = process.env.STRIPE_SECRET_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'STRIPE_SECRET_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://api.stripe.com/v1/account', {
      headers: { Authorization: `Bearer ${key}` },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.error?.message || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

async function checkTwilio() {
  const platform = 'twilio';
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;

  if (!sid || !token) {
    const missing = [];
    if (!sid) missing.push('TWILIO_ACCOUNT_SID');
    if (!token) missing.push('TWILIO_AUTH_TOKEN');
    const result = { platform, status: 'not_configured', lastError: `Missing: ${missing.join(', ')}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'TWILIO_AUTH_TOKEN' });
    return result;
  }

  try {
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, {
      headers: { Authorization: `Basic ${auth}` },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'TWILIO_AUTH_TOKEN' });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const result = { platform, status, lastError: `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'TWILIO_AUTH_TOKEN' });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName: 'TWILIO_AUTH_TOKEN' });
    return result;
  }
}

async function checkAnthropic() {
  const platform = 'anthropic';
  const envVarName = 'ANTHROPIC_API_KEY';
  const key = process.env.ANTHROPIC_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'ANTHROPIC_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.error?.message || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

async function checkOpenAI() {
  const platform = 'openai';
  const envVarName = 'OPENAI_API_KEY';
  const key = process.env.OPENAI_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'OPENAI_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.error?.message || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

async function checkGemini() {
  const platform = 'gemini';
  const envVarName = 'GEMINI_API_KEY';
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'GEMINI_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': key } });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 400 || res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.error?.message || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

// TypeSafe Jev (typed decisions, GATE_TYPED_DECISIONS). The provider has no
// cheap list-models call, so the probe is the smallest real request: one
// yes/no question over a one-word state against the pinned model. 401/403 =
// the key is bad (expired); 429/529 = the key works but the service is busy
// (healthy for credential purposes); anything else is an error.
const TYPESAFE_PROBE_TIMEOUT_MS = 15000;
async function checkTypeSafe() {
  const platform = 'typesafe';
  const envVarName = 'TYPESAFE_API_KEY';
  const key = process.env.TYPESAFE_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'TYPESAFE_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
  // The adapter refuses an unpinned model before any request (jev-latest moves),
  // so a green credential with an unusable pin would lie: same check here.
  if (!TYPESAFE_PINNED_MODEL_RE.test(String(MODELS.TYPESAFE_JEV || ''))) {
    const result = { platform, status: 'error', lastError: `MODEL_TYPESAFE_JEV must be a pinned version (jev-N.N.N), got ${MODELS.TYPESAFE_JEV}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch(TYPESAFE_SYSTEMONE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: MODELS.TYPESAFE_JEV, state: 'ping', questions: { ok: { type: 'noul', instructions: 'Is the state the word ping?' } } }),
      // Same ceiling as the adapter (callTypeSafe's 15 s): checkAll runs
      // providers sequentially, so a stalled probe here would hold up every
      // check after it and the credential alert.
      signal: AbortSignal.timeout(TYPESAFE_PROBE_TIMEOUT_MS),
    });

    if (res.ok || res.status === 429 || res.status === 529) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.error?.message || data.message || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

// Cloudflare Clef on Workers AI (typed decisions' second provider,
// GATE_TYPED_DECISIONS_CLEF). Like TypeSafe, the probe is the smallest real
// request: one yes/no question over a one-word state against the configured
// model. 401/403 = the token is bad or lacks the Workers AI permission
// (expired); 429/529 = the token works but the service is busy (healthy for
// credential purposes); anything else, or a 200 whose envelope reports
// failure, is an error.
const WORKERS_AI_PROBE_TIMEOUT_MS = 15000;
async function checkCloudflareWorkersAI() {
  const platform = 'cloudflare_workers_ai';
  const envVarName = process.env.CF_WORKERS_AI_TOKEN ? 'CF_WORKERS_AI_TOKEN' : 'CF_API_TOKEN';
  const token = process.env.CF_WORKERS_AI_TOKEN || process.env.CF_API_TOKEN;
  const account = process.env.CF_ACCOUNT_ID;

  if (!token || !account) {
    const result = { platform, status: 'not_configured', lastError: !account ? 'CF_ACCOUNT_ID not set' : 'CF_WORKERS_AI_TOKEN or CF_API_TOKEN not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
  // The adapter refuses a model the catalog does not register as a Cloudflare
  // decision model, so a green credential with an unusable model would lie.
  if (!workersAiDecisionModel(MODELS.CLOUDFLARE_CLEF)) {
    const result = { platform, status: 'error', lastError: `MODEL_CLOUDFLARE_CLEF must be a registered Cloudflare decision model (clef-flash or clef), got ${MODELS.CLOUDFLARE_CLEF}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch(`${WORKERS_AI_ACCOUNTS_API}/${encodeURIComponent(account)}/ai/run/@cf/cloudflare/${MODELS.CLOUDFLARE_CLEF}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ state: 'ping', questions: { ok: { type: 'noul', instructions: 'Is the state the word ping?' } } }),
      signal: AbortSignal.timeout(WORKERS_AI_PROBE_TIMEOUT_MS),
    });

    if (res.status === 429 || res.status === 529) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success !== false) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }
    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const message = (Array.isArray(data.errors) && data.errors[0] && data.errors[0].message) || data.error?.message || data.message || `HTTP ${res.status}`;
    const result = { platform, status, lastError: message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

async function checkGoogle() {
  const platform = 'google';
  const envVarName = process.env.GOOGLE_MAPS_API_KEY ? 'GOOGLE_MAPS_API_KEY' : 'GOOGLE_API_KEY';
  const key = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'GOOGLE_MAPS_API_KEY or GOOGLE_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    // Geocoding ping — free tier covers this handily.
    const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=Bradenton,FL&key=${encodeURIComponent(key)}`);
    const data = await res.json().catch(() => ({}));

    if (res.ok && (data.status === 'OK' || data.status === 'ZERO_RESULTS')) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const authFailed = data.status === 'REQUEST_DENIED' || data.status === 'INVALID_REQUEST';
    const status = authFailed ? 'expired' : 'error';
    const result = { platform, status, lastError: data.error_message || data.status || `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}

async function checkSendGrid() {
  const platform = 'sendgrid';
  const envVarName = 'SENDGRID_API_KEY';
  const key = process.env.SENDGRID_API_KEY;

  if (!key) {
    const result = { platform, status: 'not_configured', lastError: 'SENDGRID_API_KEY not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }

  try {
    const res = await fetch('https://api.sendgrid.com/v3/user/account', {
      headers: { Authorization: `Bearer ${key}` },
    });

    if (res.ok) {
      const result = { platform, status: 'healthy', lastError: null, expiresAt: null };
      await upsertResult({ ...result, tokenType: 'api_key', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403) ? 'expired' : 'error';
    const result = { platform, status, lastError: `HTTP ${res.status}`, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'api_key', envVarName });
    return result;
  }
}


async function checkGitHub() {
  const platform = 'github';
  const envVarName = 'GITHUB_TOKEN';
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER || 'wavespestcontrolfl';
  const repo = process.env.GITHUB_ASTRO_REPO || 'wavespestcontrol-astro';

  if (!token) {
    const result = { platform, status: 'not_configured', lastError: 'GITHUB_TOKEN not set', expiresAt: null };
    await upsertResult({ ...result, tokenType: 'pat', envVarName });
    return result;
  }

  try {
    // /repos/:owner/:repo is auth-gated for fine-grained PATs scoped to
    // specific repos — it's the right probe for "can this token write
    // content?" without burning rate limit on larger endpoints.
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'waves-portal-token-health',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    // Fine-grained PATs carry their expiration in a response header —
    // captured when present so the Tool Health Dashboard can surface the
    // amber <14-day / red <3-day countdown the user asked for.
    const expiresHeader = res.headers.get('github-authentication-token-expiration');
    const expiresAt = expiresHeader ? new Date(expiresHeader) : null;

    if (res.ok) {
      const result = { platform, ...workingUntil(expiresAt) };
      await upsertResult({ ...result, tokenType: 'pat', envVarName });
      return result;
    }

    const status = (res.status === 401 || res.status === 403 || res.status === 404) ? 'expired' : 'error';
    const data = await res.json().catch(() => ({}));
    const result = { platform, status, lastError: data.message || `HTTP ${res.status}`, expiresAt };
    await upsertResult({ ...result, tokenType: 'pat', envVarName });
    return result;
  } catch (err) {
    const result = { platform, status: 'error', lastError: err.message, expiresAt: null };
    await upsertResult({ ...result, tokenType: 'pat', envVarName });
    return result;
  }
}

// ── Alerts ──

async function recheckErrors(results, delayMs) {
  if (!(delayMs > 0) || !results.some((r) => r.status === 'error')) return results;
  await new Promise((resolve) => { setTimeout(resolve, delayMs); });
  const settled = [];
  for (const r of results) settled.push(r.status === 'error' ? await TokenHealthService.checkSingle(r.platform) : r);
  return settled;
}

// Claude's row for a platform whose check broke (dedupe key token_alert:<platform>), through the alert episodes helper
// (admin-alert-episodes.js): one standing row, closed when the platform passes, rung again when it breaks again. An
// expired or expiring key gets none: only a person can renew it, and the owner's row names it (owner 2027-01-01,
// "one alert per problem"). ALERT_EPISODES off is a plain write with no close.
const PASSED_RESOLUTION = 'Cleared: the check passed, or the key is on the owner\'s list to renew';

async function settleTokenAlerts(results) {
  const failures = results.filter((r) => r.status === 'error');
  const live = require('../config/feature-gates').alertEpisodesLive();
  if (!failures.length && !live) return;
  try {
    const NotificationService = require('./notification-service');
    const episodes = require('./admin-alert-episodes');
    const title = (f) => `${f.platform} credential ${f.status.replace('-', ' ')}`;
    const body = (f) => f.lastError || 'Check token health dashboard';
    const opts = { icon: '\u{1F511}', link: '/admin/social-media' };
    if (!live) {
      for (const f of failures) await NotificationService.notifyAdmin('token_alert', title(f), body(f), opts);
      return;
    }
    const keyed = [];
    for (const f of failures) {
      const row = await episodes.raiseAdminAlertWithReopen('token_alert', title(f), body(f), { ...opts, dedupeKey: tokenAlertKey(f.platform), refreshOnDedupe: true });
      if (row?.id) keyed.push(f.platform);
    }
    const passed = results.filter((r) => ['healthy', 'expired', EXPIRING].includes(r.status)).map((r) => r.platform);
    const closed = (Number(await episodes.closeAdminAlertKeys(db, passed.map(tokenAlertKey), 'credential_check_passed', { resolution: PASSED_RESOLUTION })) || 0)
      + await closeUnkeyedRows(episodes, passed, 'credential_check_passed', PASSED_RESOLUTION)
      + await closeUnkeyedRows(episodes, keyed, 'credential_alert_keyed', 'Replaced by the one standing alert row of this platform');
    if (closed) logger.info(`[token-health] closed ${closed} alert row(s)`);
  } catch (e) { logger.error(`[notifications] Token alert notification failed: ${e.message}`); }
}

// Open rows with no platform key: written before the key existed, or while ALERT_EPISODES was off (that write
// carries none). Their title is "<platform> credential <status>". One closes when its platform passes, or when
// the platform's keyed row now stands beside it (a failing platform whose keyed write left no row keeps it).
async function closeUnkeyedRows(episodes, platforms, reason, resolution) {
  if (!platforms.length) return 0;
  const rows = await db('notifications')
    .where({ recipient_type: 'admin', category: 'token_alert' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' IS NULL")
    .select('id', 'title');
  const ids = rows.filter((r) => platforms.some((platform) => String(r.title).startsWith(`${platform} credential `))).map((r) => r.id);
  if (!ids.length) return 0;
  return Number(await episodes.closeAdminAlertIds(db, ids, reason, { resolution })) || 0;
}

// What the owner's row says: which key to renew, by the service's own name ("renew the Mercury key").
const namesOf = (results, statuses) => results.filter((r) => statuses.includes(r.status)).map((r) => platformName(r.platform));
function credentialWords(failures) {
  // One sentence whatever the mix: the alert rule refuses a second one. Too long with names: counts, so no group is cut off.
  const groups = [[['expired'], 'refused our key'], [['error'], 'did not pass the 7 AM check'], [[EXPIRING], 'will need a new key soon']]
    .map(([statuses, how]) => [namesOf(failures, statuses), how]).filter(([who]) => who.length);
  const sentence = (say) => `${groups.map(([who, how]) => `${say(who)} ${how}`).join('; ')}.`;
  const named = sentence((who) => listWords(who.slice(0, 3), who.length - 3));
  const why = named.length <= MAX_WHY_CHARS ? named : sentence((who) => who.length);
  const renew = namesOf(failures, ['expired', EXPIRING]);
  const names = renew.length ? renew : namesOf(failures, ['error']);
  const many = (one, more) => (names.length === 1 ? [(who) => one(who)] : [() => more(names.length)]);
  const words = renew.length
    ? many((who) => `renew the ${who} key`, (n) => `renew ${n} service keys`)
    : many((who) => `check why ${who} failed`, (n) => `check why ${n} services failed`);
  return { action: fitAction('System', names[0], words), why };
}

// ── Public API ──

const PLATFORM_CHECKERS = {
  facebook: checkFacebook,
  instagram: checkInstagram,
  linkedin: checkLinkedIn,
  meta_ads: checkMetaAds,
  meta_capi: checkMetaCapi,
  meta_audiences: checkMetaAudiences,
  gbp_lwr: () => checkGBP('LWR'),
  gbp_parrish: () => checkGBP('PARRISH'),
  gbp_sarasota: () => checkGBP('SARASOTA'),
  gbp_venice: () => checkGBP('VENICE'),
  bouncie: checkBouncie,
  dataforseo: checkDataForSEO,
  stripe: checkStripe,
  twilio: checkTwilio,
  anthropic: checkAnthropic,
  openai: checkOpenAI,
  gemini: checkGemini,
  typesafe: checkTypeSafe,
  cloudflare_workers_ai: checkCloudflareWorkersAI,
  google: checkGoogle,
  sendgrid: checkSendGrid,
  github: checkGitHub,
  ...Object.fromEntries(OPS_PLATFORMS.map((p) => [p, () => checkOpsPlatform(p, upsertResult)])),
};

const TokenHealthService = {
  /**
   * Check a single platform by name.
   */
  async checkSingle(platform) {
    const checker = Object.prototype.hasOwnProperty.call(PLATFORM_CHECKERS, platform)
      ? PLATFORM_CHECKERS[platform]
      : null;
    if (!checker) {
      return { platform, status: 'error', lastError: `Unknown platform: ${platform}`, expiresAt: null };
    }
    return checker();
  },

  /**
   * Run all checks. Returns array of results and upserts into DB.
   * recheckDelayMs > 0: a platform that read 'error' is checked once more after that wait (RECHECK_DELAY_MS).
   */
  async checkAll({ recheckDelayMs = 0 } = {}) {
    logger.info('[token-health] Running credential health checks...');
    // Prune BEFORE checking so this pass's upserts land on clean rows.
    await TokenHealthService.pruneStaleCredentials();
    let results = [];

    // Run checks sequentially to avoid overwhelming APIs
    results.push(await checkFacebook());
    results.push(await checkInstagram());
    results.push(await checkLinkedIn());
    results.push(await checkMetaAds());
    results.push(await checkMetaCapi());
    results.push(await checkMetaAudiences());

    for (const key of GBP_LOCATION_KEYS) {
      results.push(await checkGBP(key));
    }

    results.push(await checkBouncie());
    results.push(await checkDataForSEO());
    results.push(await checkStripe());
    results.push(await checkTwilio());
    results.push(await checkAnthropic());
    results.push(await checkOpenAI());
    results.push(await checkGemini());
    results.push(await checkTypeSafe());
    results.push(await checkCloudflareWorkersAI());
    results.push(await checkGoogle());
    results.push(await checkSendGrid());
    results.push(await checkGitHub());
    results.push(...(await checkAllOps(upsertResult)));

    results = await recheckErrors(results, recheckDelayMs);

    const healthy = results.filter(r => r.status === 'healthy').length;
    const failures = results.filter(isFailure);
    logger.info(`[token-health] Check complete: ${healthy} healthy, ${failures.length} issues, ${results.length} total`);

    // In-app notifications for credential failures, and the close of a row whose platform passed
    await settleTokenAlerts(results);

    return results;
  },

  /**
   * The scheduled 7 AM run: every check (an 'error' is checked twice), then the owner's alert row.
   * Failures: one row for the day; the failing platforms are its items, so a ringing alert rings again only
   * on a new one, and the row of an earlier morning closes when this one lands (supersedePrior).
   * No failure: the rows earlier mornings wrote close, because the problem they name is gone.
   */
  async runDailyCheck() {
    const results = await TokenHealthService.checkAll({ recheckDelayMs: RECHECK_DELAY_MS });
    const failures = results.filter(isFailure);
    if (!failures.length) {
      await require('./ops-digest-fall-off').retireIfClean(OWNER_ALERT_KEY);
      return { failures: 0, total: results.length };
    }
    const msg = `Token Alert: ${failures.length} credential(s) need attention:\n` +
      failures.map(f => `- ${f.platform}: ${f.status} — ${f.lastError || 'check dashboard'}`).join('\n');
    await require('./owner-alerts').recordOwnerAlert('credential-check', {
      ...credentialWords(failures),
      subject: { type: 'check', id: 'credential-check' },
      text: msg,
      link: '/admin/settings?tab=integrations',
      dedupeKey: `${OWNER_ALERT_KEY}:${etDateString()}`,
      itemKeys: [...new Set(failures.map(f => String(f.platform)))].sort(),
      supersedePrior: true,
    });
    return { failures: failures.length, total: results.length };
  },

  /**
   * Delete deprecated-platform rows and duplicate rows per platform.
   * Runs from the scheduled checkAll() pass — NEVER from getAll(): reads
   * (including the IB get_integration_token_health tool) must stay
   * side-effect free.
   */
  async pruneStaleCredentials() {
    try {
      await db('token_credentials').whereNotIn('platform', [...KNOWN_PLATFORMS]).del();

      const rows = await db('token_credentials').orderBy('platform');
      const byPlatform = new Map();
      for (const r of rows) {
        const prev = byPlatform.get(r.platform);
        const ts = (r.last_verified_at && new Date(r.last_verified_at).getTime()) || 0;
        const prevTs = prev ? (prev.last_verified_at && new Date(prev.last_verified_at).getTime()) || 0 : -1;
        if (!prev || ts >= prevTs) byPlatform.set(r.platform, r);
      }
      const duplicateIds = rows
        .filter(r => byPlatform.get(r.platform)?.id !== r.id)
        .map(r => r.id);
      if (duplicateIds.length) {
        await db('token_credentials').whereIn('id', duplicateIds).del();
      }
    } catch (e) {
      logger.warn(`[token-health] Prune failed: ${e.message}`);
    }
  },

  /**
   * Get all credential statuses from the database (no live checks, no
   * writes). Unknown platforms are filtered and duplicates collapsed
   * in-memory only — physical cleanup happens in pruneStaleCredentials().
   */
  async getAll() {
    try {
      const rows = await db('token_credentials')
        .whereIn('platform', [...KNOWN_PLATFORMS])
        .orderBy('platform');
      const byPlatform = new Map();
      for (const r of rows) {
        const prev = byPlatform.get(r.platform);
        const ts = (r.last_verified_at && new Date(r.last_verified_at).getTime()) || 0;
        const prevTs = prev ? (prev.last_verified_at && new Date(prev.last_verified_at).getTime()) || 0 : -1;
        if (!prev || ts >= prevTs) byPlatform.set(r.platform, r);
      }
      return [...byPlatform.values()].sort((a, b) => a.platform.localeCompare(b.platform));
    } catch {
      return [];
    }
  },
};

module.exports = TokenHealthService;
module.exports.KNOWN_PLATFORMS = KNOWN_PLATFORMS;
module.exports._private = { recheckErrors, settleTokenAlerts, RECHECK_DELAY_MS };
