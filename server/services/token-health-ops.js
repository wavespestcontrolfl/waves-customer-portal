/**
 * $0 read-only & local-key health checks for actively used Waves infrastructure,
 * mobile/push, email, weather, and SEO integrations.
 *
 * Hard safety rules:
 * - Zero paid completions or credit-burning calls (Perplexity & SAM.gov use DB/job_health instead).
 * - Zero emails sent (SMTP uses transporter.verify() only).
 * - Zero push notifications sent (APNS/VAPID validate keys locally; FCM exchanges OAuth token only).
 * - Every outbound request has an 8s AbortSignal timeout and redacts secrets from errors.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { parseWidgetSecrets } = require('../utils/turnstile');
const { etDateString, formatETDateWithYear } = require('../utils/datetime-et');

const PROBE_TIMEOUT_MS = 8000;
const CERT_WARN_DAYS = 30;
const EXPIRY_WARN_DAYS = 14;
const SECRET_RE = /(Bearer\s+\S+|(?:apikey|api_key|access_token|refresh_token|token|key|secret|password)=[^&\s]+)/gi;

const DEFAULT_RAILWAY_GQL = 'https://backboard.railway.com/graphql/v2';
const DEFAULT_SENTRY_BASE = 'https://sentry.io/api/0';
const DEFAULT_SENTRY_ORG = '4511171673849856';
const DEFAULT_GROWTHBOOK_BASE = 'https://api.growthbook.io';
const DEFAULT_ASC_BASE = 'https://api.appstoreconnect.apple.com';
const DEFAULT_ASC_APP_ID = '6782775654';
const POSTHOG_DECIDE_URL = 'https://us.i.posthog.com/decide?v=3';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const GOOGLE_OIDC_URL = 'https://accounts.google.com/.well-known/openid-configuration';

function cleanErr(value) {
  return String(value || 'Check failed').replace(SECRET_RE, '[redacted]').trim().slice(0, 200);
}

function fetchWithTimeout(url, options = {}) {
  const signal = AbortSignal.timeout ? AbortSignal.timeout(PROBE_TIMEOUT_MS) : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function saveAndReturn(upsertResult, payload) {
  if (typeof upsertResult === 'function') await upsertResult(payload);
  return {
    platform: payload.platform,
    status: payload.status,
    lastError: payload.lastError || null,
    expiresAt: payload.expiresAt || null,
  };
}

const dayOf = (date) => formatETDateWithYear(etDateString(new Date(date)));

// The status of a key that works: 'healthy', or 'expiring-soon' in its last 14 days. Only for a date the key does not
// renew by itself. The text names the day, never the days left: new text would ring the same alert again every morning.
function workingUntil(expiresAt) {
  const soon = expiresAt && new Date(expiresAt).getTime() - Date.now() <= EXPIRY_WARN_DAYS * 86_400_000;
  return soon
    ? { status: 'expiring-soon', lastError: `Expires ${dayOf(expiresAt)}. Renew it before then.`, expiresAt }
    : { status: 'healthy', lastError: null, expiresAt: expiresAt || null };
}

function statusFromHttp(statusCode) {
  return statusCode === 401 || statusCode === 403 ? 'expired' : 'error';
}

function buildRailwayRequest(projToken, apiToken) {
  if (projToken) {
    return {
      envVarName: 'RAILWAY_TOKEN',
      headers: { 'Content-Type': 'application/json', 'Project-Access-Token': projToken },
      query: '{ projectToken { projectId environmentId } }',
    };
  }
  return {
    envVarName: 'RAILWAY_API_TOKEN',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
    query: '{ me { id } }',
  };
}

function isRailwayAuthFailure(httpStatus, msg) {
  return httpStatus === 401 || httpStatus === 403 || /unauthori|invalid token|not authorized/i.test(msg);
}

async function checkRailway(upsert) {
  const platform = 'railway';
  const projToken = process.env.RAILWAY_TOKEN;
  const apiToken = process.env.RAILWAY_API_TOKEN;
  if (!projToken && !apiToken) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'RAILWAY_TOKEN', status: 'not_configured', lastError: 'Missing RAILWAY_TOKEN' });
  }
  const { envVarName, headers, query } = buildRailwayRequest(projToken, apiToken);
  try {
    const url = process.env.RAILWAY_GRAPHQL_URL || DEFAULT_RAILWAY_GQL;
    const res = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify({ query }) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.errors?.length) {
      return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: 'healthy' });
    }
    const msg = data.errors?.[0]?.message || `HTTP ${res.status}`;
    const status = isRailwayAuthFailure(res.status, msg) ? 'expired' : 'error';
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status, lastError: cleanErr(msg) });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: 'error', lastError: cleanErr(err.message) });
  }
}

function readAwsS3Config() {
  const s3 = config.s3 || {};
  return {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || s3.accessKeyId || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || s3.secretAccessKey || '',
    bucket: process.env.S3_BUCKET || s3.bucket || '',
    region: process.env.AWS_REGION || s3.region || 'us-east-1',
  };
}

async function checkAwsS3(upsert) {
  const platform = 'aws_s3';
  const { accessKeyId, secretAccessKey, bucket, region } = readAwsS3Config();
  if (!accessKeyId || !secretAccessKey || !bucket) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'AWS_ACCESS_KEY_ID', status: 'not_configured', lastError: 'Missing AWS S3 credentials or S3_BUCKET' });
  }
  let client;
  try {
    const { S3Client, HeadBucketCommand } = require('@aws-sdk/client-s3');
    client = new S3Client({ region, credentials: { accessKeyId, secretAccessKey } });
    await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'AWS_ACCESS_KEY_ID', status: 'healthy' });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'AWS_ACCESS_KEY_ID', status: statusFromHttp(err?.$metadata?.httpStatusCode), lastError: cleanErr(err.message) });
  } finally {
    if (client && typeof client.destroy === 'function') client.destroy();
  }
}

async function checkSentry(upsert) {
  const platform = 'sentry';
  const token = process.env.SENTRY_API_TOKEN;
  if (!token) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'SENTRY_API_TOKEN', status: 'not_configured', lastError: 'Missing SENTRY_API_TOKEN' });
  }
  try {
    const base = process.env.SENTRY_API_BASE || DEFAULT_SENTRY_BASE;
    const org = process.env.SENTRY_ORG || DEFAULT_SENTRY_ORG;
    const res = await fetchWithTimeout(`${base}/organizations/${encodeURIComponent(org)}/`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'SENTRY_API_TOKEN', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'SENTRY_API_TOKEN', status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'SENTRY_API_TOKEN', status: 'error', lastError: cleanErr(err.message) });
  }
}

async function checkGrowthBook(upsert) {
  const platform = 'growthbook';
  const key = process.env.GROWTHBOOK_API_KEY;
  if (!key) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'GROWTHBOOK_API_KEY', status: 'not_configured', lastError: 'Missing GROWTHBOOK_API_KEY' });
  }
  try {
    const base = process.env.GROWTHBOOK_API_BASE || DEFAULT_GROWTHBOOK_BASE;
    const res = await fetchWithTimeout(`${base}/api/v1/features?limit=1`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'GROWTHBOOK_API_KEY', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'GROWTHBOOK_API_KEY', status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'GROWTHBOOK_API_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

async function checkPostHog(upsert) {
  const platform = 'posthog';
  const key = process.env.VITE_POSTHOG_KEY;
  if (!key) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'VITE_POSTHOG_KEY', status: 'not_configured', lastError: 'Missing VITE_POSTHOG_KEY' });
  }
  try {
    const res = await fetchWithTimeout(POSTHOG_DECIDE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, distinct_id: 'waves-health-check' }),
    });
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'VITE_POSTHOG_KEY', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'VITE_POSTHOG_KEY', status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'VITE_POSTHOG_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

const TURNSTILE_TOKEN_FAILURE_CODES = new Set([
  'invalid-input-response',
  'timeout-or-duplicate',
  'missing-input-response',
]);
const URLSAFE_B64_RE = /^[A-Za-z0-9_-]+$/;

async function verifyTurnstileWidget(secret) {
  const body = new URLSearchParams({ secret, response: 'waves-health-check' });
  const res = await fetchWithTimeout(TURNSTILE_VERIFY_URL, { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  const codes = Array.isArray(data['error-codes']) ? data['error-codes'] : [];
  if (codes.includes('invalid-input-secret') || codes.includes('missing-input-secret')) {
    return { status: 'expired', error: 'Turnstile secret rejected by Cloudflare' };
  }
  if (!res.ok) return { status: 'error', error: `HTTP ${res.status}` };
  if (data.success === true || codes.some((c) => TURNSTILE_TOKEN_FAILURE_CODES.has(c))) {
    return { status: 'healthy', error: null };
  }
  return { status: 'error', error: codes.length ? `Turnstile error: ${codes.join(', ')}` : 'Turnstile verification failed' };
}

async function checkCloudflareTurnstile(upsert) {
  const platform = 'cloudflare_turnstile';
  const widgets = parseWidgetSecrets(process.env.TURNSTILE_SECRET_KEY);
  if (!widgets.length) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'TURNSTILE_SECRET_KEY', status: 'not_configured', lastError: 'Missing or invalid TURNSTILE_SECRET_KEY' });
  }
  try {
    let firstError = null;
    for (const widget of widgets) {
      const outcome = await verifyTurnstileWidget(widget.secret);
      if (outcome.status === 'expired') {
        return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'TURNSTILE_SECRET_KEY', status: 'expired', lastError: outcome.error });
      }
      if (outcome.status === 'error' && !firstError) firstError = outcome.error;
    }
    if (firstError) {
      return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'TURNSTILE_SECRET_KEY', status: 'error', lastError: firstError });
    }
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'TURNSTILE_SECRET_KEY', status: 'healthy' });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'TURNSTILE_SECRET_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

// One verify call. Returns null when the token is active, else { status, lastError }.
async function verifyCloudflareToken(url, token) {
  try {
    const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success && data.result?.status === 'active') return null;
    return { status: statusFromHttp(res.status), lastError: cleanErr(data.errors?.[0]?.message || `HTTP ${res.status}`) };
  } catch (err) {
    return { status: 'error', lastError: cleanErr(err.message) };
  }
}

async function checkCloudflareBrowser(upsert) {
  const base = { platform: 'cloudflare_browser', tokenType: 'api_key', envVarName: 'CF_BROWSER_RENDERING_TOKEN' };
  const token = process.env.CF_BROWSER_RENDERING_TOKEN;
  const accountId = process.env.CF_ACCOUNT_ID;
  if (!token || !accountId) {
    return saveAndReturn(upsert, { ...base, status: 'not_configured', lastError: 'Missing CF_ACCOUNT_ID or CF_BROWSER_RENDERING_TOKEN' });
  }
  // Each address knows only its own kind of key: an account-owned key gets a 401
  // from the user address, and the reverse. Only two refusals mean "expired"; any
  // other mix is "error", which the daily run tries again.
  const accountFailure = await verifyCloudflareToken(`${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/tokens/verify`, token);
  const userFailure = accountFailure && await verifyCloudflareToken(`${CF_API_BASE}/user/tokens/verify`, token);
  if (!accountFailure || !userFailure) return saveAndReturn(upsert, { ...base, status: 'healthy' });
  const failure = [accountFailure, userFailure].find((f) => f.status !== 'expired') || accountFailure;
  return saveAndReturn(upsert, { ...base, ...failure });
}

async function checkApns(upsert) {
  const platform = 'apns';
  const rawKey = (process.env.APNS_KEY || '').trim().replace(/\\n/g, '\n');
  if (!rawKey || !process.env.APNS_KEY_ID || !process.env.APNS_TEAM_ID) {
    return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'APNS_KEY', status: 'not_configured', lastError: 'Missing APNS_KEY, APNS_KEY_ID, or APNS_TEAM_ID' });
  }
  try {
    crypto.createPrivateKey(rawKey);
    return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'APNS_KEY', status: 'healthy' });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'APNS_KEY', status: 'error', lastError: `Invalid APNS_KEY: ${cleanErr(err.message)}` });
  }
}

function earliestWalletCertExpiry(signerCert, wwdrCert) {
  const signerExp = new Date(signerCert.validTo);
  const wwdrExp = new Date(wwdrCert.validTo);
  if (!Number.isFinite(signerExp.getTime()) || !Number.isFinite(wwdrExp.getTime())) return null;
  if (wwdrExp.getTime() < signerExp.getTime()) {
    return { label: 'WWDR', expiresAt: wwdrExp };
  }
  return { label: 'signing', expiresAt: signerExp };
}

async function checkAppleWallet(upsert) {
  const platform = 'apple_wallet';
  const certB64 = process.env.PASS_SIGNER_CERT_B64;
  const keyB64 = process.env.PASS_SIGNER_KEY_B64;
  const wwdrB64 = process.env.PASS_WWDR_CERT_B64;
  if (!certB64 || !keyB64 || !wwdrB64) {
    return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'not_configured', lastError: 'Missing Apple Wallet signing cert env vars' });
  }
  try {
    const signerCert = new crypto.X509Certificate(Buffer.from(certB64, 'base64'));
    const wwdrCert = new crypto.X509Certificate(Buffer.from(wwdrB64, 'base64'));
    crypto.createPrivateKey(Buffer.from(keyB64, 'base64'));
    const earliest = earliestWalletCertExpiry(signerCert, wwdrCert);
    if (!earliest) {
      return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'error', lastError: 'Apple Wallet certificate expiry date could not be read.' });
    }
    const { label, expiresAt } = earliest;
    const daysLeft = Math.floor((expiresAt.getTime() - Date.now()) / 86_400_000);
    if (daysLeft < 0) {
      return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'expired', expiresAt, lastError: `Apple Wallet Pass ${label} certificate is expired.` });
    }
    if (daysLeft <= CERT_WARN_DAYS) {
      return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'expiring-soon', expiresAt, lastError: `Apple Wallet Pass ${label} certificate expires ${dayOf(expiresAt)}.` });
    }
    return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'healthy', expiresAt });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'certificate', envVarName: 'PASS_SIGNER_CERT_B64', status: 'error', lastError: `Invalid Apple Wallet cert/key: ${cleanErr(err.message)}` });
  }
}

function parseGoogleServiceAccount(raw, requireProjectId) {
  const credentials = JSON.parse(raw);
  if (typeof credentials.private_key === 'string') {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
  }
  if (requireProjectId && (!credentials.project_id || !credentials.client_email || !credentials.private_key)) {
    throw new Error('Service account JSON is missing project_id, client_email, or private_key');
  }
  return credentials;
}

async function checkGoogleServiceAccountToken(platform, envVarName, scope, upsert) {
  const raw = (process.env[envVarName] || '').trim();
  if (!raw) {
    return saveAndReturn(upsert, { platform, tokenType: 'service_account', envVarName, status: 'not_configured', lastError: `Missing ${envVarName}` });
  }
  try {
    const credentials = parseGoogleServiceAccount(raw, platform === 'fcm');
    const { google } = require('googleapis');
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: [scope],
      clientOptions: { transporterOptions: { timeout: PROBE_TIMEOUT_MS } },
    });
    const tokenRes = await withTimeout(
      auth.getClient().then((client) => client.getAccessToken()),
      PROBE_TIMEOUT_MS,
      'Google OAuth token exchange timed out',
    );
    const token = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;
    if (token) return saveAndReturn(upsert, { platform, tokenType: 'service_account', envVarName, status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'service_account', envVarName, status: 'expired', lastError: 'Google OAuth returned no access token' });
  } catch (err) {
    const status = /invalid_grant|unauthorized|401|403/i.test(err.message || '') ? 'expired' : 'error';
    return saveAndReturn(upsert, { platform, tokenType: 'service_account', envVarName, status, lastError: cleanErr(err.message) });
  }
}

function validateVapidConfig(pub, priv, rawSubject) {
  if (!URLSAFE_B64_RE.test(pub) || Buffer.from(pub, 'base64url').length !== 65) {
    return 'VAPID_PUBLIC_KEY must be URL-safe base64 decoding to 65 bytes';
  }
  if (!URLSAFE_B64_RE.test(priv) || Buffer.from(priv, 'base64url').length !== 32) {
    return 'VAPID_PRIVATE_KEY must be URL-safe base64 decoding to 32 bytes';
  }
  const subject = (rawSubject || 'mailto:contact@wavespestcontrol.com').trim()
    .replace(/^mailto:\s*<?/, 'mailto:')
    .replace(/>$/, '')
    .replace(/\s+/g, '');
  try {
    const parsed = new URL(subject);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') {
      return 'VAPID_SUBJECT must use https: or mailto:';
    }
  } catch {
    return 'VAPID_SUBJECT is not a valid URL';
  }
  return null;
}

async function checkWebPush(upsert) {
  const platform = 'web_push';
  const pub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const priv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  if (!pub || !priv) {
    return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'VAPID_PUBLIC_KEY', status: 'not_configured', lastError: 'Missing VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY' });
  }
  const errMsg = validateVapidConfig(pub, priv, process.env.VAPID_SUBJECT);
  if (errMsg) {
    return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'VAPID_PUBLIC_KEY', status: 'error', lastError: errMsg });
  }
  return saveAndReturn(upsert, { platform, tokenType: 'signing_key', envVarName: 'VAPID_PUBLIC_KEY', status: 'healthy' });
}

async function checkAppStoreConnect(upsert) {
  const platform = 'app_store_connect';
  const keyId = process.env.ASC_KEY_ID;
  const issuerId = process.env.ASC_ISSUER_ID;
  const rawKey = (process.env.ASC_PRIVATE_KEY || '').trim().replace(/\\n/g, '\n');
  if (!keyId || !issuerId || !rawKey) {
    return saveAndReturn(upsert, { platform, tokenType: 'jwt', envVarName: 'ASC_PRIVATE_KEY', status: 'not_configured', lastError: 'Missing ASC_KEY_ID, ASC_ISSUER_ID, or ASC_PRIVATE_KEY' });
  }
  try {
    const token = jwt.sign({}, rawKey, { algorithm: 'ES256', issuer: issuerId, audience: 'appstoreconnect-v1', expiresIn: '5m', keyid: keyId });
    const base = process.env.ASC_API_BASE || DEFAULT_ASC_BASE;
    const appId = process.env.ASC_APP_ID || DEFAULT_ASC_APP_ID;
    const res = await fetchWithTimeout(`${base}/v1/apps/${encodeURIComponent(appId)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'jwt', envVarName: 'ASC_PRIVATE_KEY', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'jwt', envVarName: 'ASC_PRIVATE_KEY', status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'jwt', envVarName: 'ASC_PRIVATE_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

async function checkGoogleStaffSignin(upsert) {
  const platform = 'google_staff_signin';
  const clientId = (process.env.GOOGLE_STAFF_SIGNIN_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_STAFF_SIGNIN_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID', status: 'not_configured', lastError: 'Missing GOOGLE_STAFF_SIGNIN_CLIENT_ID or GOOGLE_STAFF_SIGNIN_CLIENT_SECRET' });
  }
  if (!clientId.endsWith('.apps.googleusercontent.com')) {
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID', status: 'error', lastError: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID format looks invalid' });
  }
  try {
    const res = await fetchWithTimeout(GOOGLE_OIDC_URL);
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID', status: 'error', lastError: `Google OIDC HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName: 'GOOGLE_STAFF_SIGNIN_CLIENT_ID', status: 'error', lastError: cleanErr(err.message) });
  }
}

async function resolvePostmasterRefreshToken() {
  const dedicated = (process.env.POSTMASTER_REFRESH_TOKEN || '').trim();
  if (dedicated) return { refresh: dedicated, envVarName: 'POSTMASTER_REFRESH_TOKEN' };
  try {
    const row = await db('email_sync_state').first('refresh_token');
    const stored = (row?.refresh_token || '').trim();
    if (stored) return { refresh: stored, envVarName: 'GMAIL_CLIENT_ID' };
  } catch { /* fall through to not_configured when DB row unavailable */ }
  return { refresh: '', envVarName: 'POSTMASTER_REFRESH_TOKEN' };
}

async function checkGooglePostmaster(upsert) {
  const platform = 'google_postmaster';
  const cid = process.env.GMAIL_CLIENT_ID;
  const csec = process.env.GMAIL_CLIENT_SECRET;
  const { refresh, envVarName } = await resolvePostmasterRefreshToken();
  if (!refresh || !cid || !csec) {
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName, status: 'not_configured', lastError: 'Missing POSTMASTER_REFRESH_TOKEN (or connected Gmail OAuth)' });
  }
  try {
    const body = new URLSearchParams({ client_id: cid, client_secret: csec, refresh_token: refresh, grant_type: 'refresh_token' });
    const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', { method: 'POST', body });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.access_token) return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName, status: 'healthy' });
    const status = data.error === 'invalid_grant' || res.status === 401 ? 'expired' : 'error';
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName, status, lastError: cleanErr(data.error_description || data.error || `HTTP ${res.status}`) });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'oauth', envVarName, status: 'error', lastError: cleanErr(err.message) });
  }
}

async function checkGoogleSmtp(upsert) {
  const platform = 'google_smtp';
  const pass = process.env.GOOGLE_SMTP_PASSWORD;
  if (!pass) {
    return saveAndReturn(upsert, { platform, tokenType: 'smtp', envVarName: 'GOOGLE_SMTP_PASSWORD', status: 'not_configured', lastError: 'Missing GOOGLE_SMTP_PASSWORD' });
  }
  let transporter;
  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      connectionTimeout: PROBE_TIMEOUT_MS,
      greetingTimeout: PROBE_TIMEOUT_MS,
      socketTimeout: PROBE_TIMEOUT_MS,
      auth: { user: 'contact@wavespestcontrol.com', pass },
    });
    await withTimeout(transporter.verify(), PROBE_TIMEOUT_MS, 'Google SMTP verify timed out');
    return saveAndReturn(upsert, { platform, tokenType: 'smtp', envVarName: 'GOOGLE_SMTP_PASSWORD', status: 'healthy' });
  } catch (err) {
    const status = err.responseCode === 535 || /auth|invalid login|username and password/i.test(err.message || '') ? 'expired' : 'error';
    return saveAndReturn(upsert, { platform, tokenType: 'smtp', envVarName: 'GOOGLE_SMTP_PASSWORD', status, lastError: cleanErr(err.message) });
  } finally {
    transporter?.close?.();
  }
}

async function checkOpenMeteo(upsert) {
  const platform = 'open_meteo';
  const key = (process.env.OPEN_METEO_API_KEY || '').trim();
  if (!key) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'OPEN_METEO_API_KEY', status: 'not_configured', lastError: 'Missing OPEN_METEO_API_KEY' });
  }
  try {
    const url = `https://customer-api.open-meteo.com/v1/forecast?latitude=27.3364&longitude=-82.5307&current=temperature_2m&apikey=${encodeURIComponent(key)}`;
    const res = await fetchWithTimeout(url);
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'OPEN_METEO_API_KEY', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'OPEN_METEO_API_KEY', status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'OPEN_METEO_API_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

async function checkIndexNow(upsert) {
  const platform = 'indexnow';
  const key = (process.env.INDEXNOW_KEY || '').trim();
  if (!key) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'INDEXNOW_KEY', status: 'not_configured', lastError: 'Missing INDEXNOW_KEY' });
  }
  try {
    const host = process.env.INDEXNOW_HOST || 'www.wavespestcontrol.com';
    const res = await fetchWithTimeout(`https://${host}/${encodeURIComponent(key)}.txt`);
    const body = res.ok ? (await res.text()).trim() : '';
    if (res.ok && body === key) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'INDEXNOW_KEY', status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'INDEXNOW_KEY', status: 'error', lastError: res.ok ? 'Hosted IndexNow key file does not match INDEXNOW_KEY' : `Key file HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName: 'INDEXNOW_KEY', status: 'error', lastError: cleanErr(err.message) });
  }
}

// A free read with a bearer key: it works when the service answers it.
async function checkBearerRead(platform, envVarName, url, upsert) {
  const key = (process.env[envVarName] || '').trim();
  if (!key) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: 'not_configured', lastError: `Missing ${envVarName}` });
  try {
    const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${key}` } });
    if (res.ok) return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: 'healthy' });
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return saveAndReturn(upsert, { platform, tokenType: 'api_key', envVarName, status: 'error', lastError: cleanErr(err.message) });
  }
}

// Asks for the property itself, so a service account that lost access to it fails here too.
async function checkGoogleAnalytics(upsert) {
  const save = (result) => saveAndReturn(upsert, { platform: 'google_analytics', tokenType: 'service_account', envVarName: 'GOOGLE_SERVICE_ACCOUNT_JSON', ...result });
  const property = (process.env.GA4_PROPERTY_ID || '').trim();
  const raw = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!property || !raw) return save({ status: 'not_configured', lastError: `Missing ${property ? 'GOOGLE_SERVICE_ACCOUNT_JSON' : 'GA4_PROPERTY_ID'}` });
  try {
    const { google } = require('googleapis');
    const auth = new google.auth.GoogleAuth({
      credentials: parseGoogleServiceAccount(raw, false),
      scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
      clientOptions: { transporterOptions: { timeout: PROBE_TIMEOUT_MS } },
    });
    const answer = await withTimeout(auth.getClient().then((client) => client.getAccessToken()), PROBE_TIMEOUT_MS, 'Google OAuth token exchange timed out');
    const res = await fetchWithTimeout(`https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(property)}/metadata`, { headers: { Authorization: `Bearer ${answer?.token || answer}` } });
    return save(res.ok ? { status: 'healthy' } : { status: statusFromHttp(res.status), lastError: `HTTP ${res.status}` });
  } catch (err) {
    return save({ status: /invalid_grant|unauthorized|401|403/i.test(err.message || '') ? 'expired' : 'error', lastError: cleanErr(err.message) });
  }
}

// Through the one Mercury client, which sends its key to Mercury's own host only. Reads the account, moves nothing.
async function checkMercury(upsert) {
  const save = (result) => saveAndReturn(upsert, { platform: 'mercury', tokenType: 'api_key', envVarName: 'MERCURY_API_TOKEN', ...result });
  const mercury = require('./mercury-client').createClient();
  if (!mercury.configured) return save({ status: 'not_configured', lastError: 'Missing MERCURY_API_TOKEN or MERCURY_ACCOUNT_ID' });
  try {
    await mercury.getBalance();
    return save({ status: 'healthy' });
  } catch (err) {
    return save({ status: err.kind === 'auth' ? 'expired' : 'error', lastError: cleanErr(err.message) });
  }
}

const OPS_CHECKERS = {
  railway: checkRailway,
  aws_s3: checkAwsS3,
  sentry: checkSentry,
  growthbook: checkGrowthBook,
  posthog: checkPostHog,
  cloudflare_turnstile: checkCloudflareTurnstile,
  cloudflare_browser: checkCloudflareBrowser,
  apns: checkApns,
  apple_wallet: checkAppleWallet,
  fcm: (u) => checkGoogleServiceAccountToken('fcm', 'FCM_SERVICE_ACCOUNT', 'https://www.googleapis.com/auth/firebase.messaging', u),
  web_push: checkWebPush,
  app_store_connect: checkAppStoreConnect,
  google_play: (u) => checkGoogleServiceAccountToken('google_play', 'PLAY_SERVICE_ACCOUNT_JSON', 'https://www.googleapis.com/auth/androidpublisher', u),
  google_staff_signin: checkGoogleStaffSignin,
  google_postmaster: checkGooglePostmaster,
  google_smtp: checkGoogleSmtp,
  open_meteo: checkOpenMeteo,
  indexnow: checkIndexNow,
  apify: (u) => checkBearerRead('apify', 'APIFY_API_TOKEN', 'https://api.apify.com/v2/users/me/limits', u),
  sticker_mule: (u) => checkBearerRead('sticker_mule', 'STICKERMULE_API_KEY', 'https://www.stickermule.com/api/orders?limit=1', u),
  zernio: (u) => checkBearerRead('zernio', 'ZERNIO_API_KEY', 'https://api.zernio.com/v2/accounts', u),
  google_analytics: checkGoogleAnalytics,
  mercury: checkMercury,
};

const OPS_PLATFORMS = Object.keys(OPS_CHECKERS);

async function checkOpsPlatform(platform, upsertResult) {
  const fn = OPS_CHECKERS[platform];
  if (!fn) return null;
  return fn(upsertResult);
}

async function checkAllOps(upsertResult) {
  const results = [];
  for (const platform of OPS_PLATFORMS) {
    results.push(await OPS_CHECKERS[platform](upsertResult));
  }
  return results;
}

module.exports = {
  OPS_PLATFORMS,
  checkOpsPlatform,
  checkAllOps,
  workingUntil,
};
