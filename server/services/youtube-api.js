/**
 * YouTube Data API v3 Auto-Posting + YouTube Analytics Stats service.
 *
 * - Wired to `POST /api/admin/social-media/youtube/upload/:momentId` and
 *   the routes in `server/routes/admin-social-media.js` (still gated dark; no screen since 2026-12-27).
 * - Uploads technician-approved field video clips (`visual_service_moments`
 *   with `media_type = 'video'` and `youtube_ok_at IS NOT NULL`) as YouTube
 *   Shorts via Data API v3 resumable upload.
 * - Live upload bytes are loaded exclusively from the approved row's
 *   `media_storage_key` via S3 (never from an arbitrary caller-supplied buffer).
 * - Gated behind `GATE_YOUTUBE_AUTO_POST` (`isYouTubeAutoPostLive()`, dark by
 *   default). When off or unconfigured, `uploadShortClip` returns a dry-run
 *   result with zero network or DB calls.
 * - Provides read-only YouTube Analytics API v2 + Data API v3 channel/video
 *   stats via `fetchYouTubeChannelStats`, degrading gracefully when
 *   unconfigured or unauthorized (401/403).
 */

const crypto = require('crypto');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const db = require('../models/db');
const config = require('../config');
const logger = require('./logger');
const { isYouTubeAutoPostLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { redact: detectContentPii } = require('./content/pii-redactor');

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const YOUTUBE_ANALYTICS_URL = 'https://youtubeanalytics.googleapis.com/v2/reports';
const YOUTUBE_DATA_BASE = 'https://www.googleapis.com/youtube/v3';
const VISUAL_MOMENT_MEDIA_PREFIX = 'visual-service-notes/';

const TOKEN_TIMEOUT_MS = 10_000;
const API_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;

const MAX_TITLE_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 5000;
const MAX_TAGS_TOTAL_LENGTH = 500;
const ALLOWED_PRIVACY_STATUSES = new Set(['private', 'unlisted', 'public']);
const DEFAULT_CATEGORY_ID = '26'; // Howto & Style

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const TITLE_NAME_SIGNAL_RE = /\b(?:customer|homeowner|resident|client|mr\.|mrs\.|ms\.)\s+[A-Z][a-z]{1,20}\b/i;
const STRUCTURED_PII_TYPES = new Set(['phone', 'email', 'address', 'ssn', 'card', 'zip', 'url']);
// Explicit pest-control & field-clip Title-Case domain terms that are never
// customer names (e.g., "Fire Ant Mound Treatment", "Mosquito Mist Demo").
const DOMAIN_TITLE_WORDS_RE = /\b(?:Ant|Ants|Attic|Backyard|Barrier|Bugs|Cage|Chinch|Clip|Clips|Control|Crawl|Demo|Disease|Driveway|Edge|Entry|Exclusion|Field|Fire|Flea|Florida|Front|Fungus|Garage|Gaps|Home|Inspection|Irrigation|Lanai|Lawn|Mist|Mosquito|Mosquitoes|Mound|Nest|Palm|Perimeter|Pest|Pests|Point|Pool|Quick|Roach|Roaches|Rodent|Rodents|Roof|Roofline|Sarasota|Scale|Screen|Seal|Sealing|Service|Short|Shorts|Shrub|Shrubs|Side|Spider|Spiders|Spot|Station|Swarm|Swarmer|Swarmers|Termite|Termites|Tick|Tip|Tips|Trail|Trap|Treatment|Tree|Trees|Turf|Video|Wasp|Wasps|WaveGuard|Waves|Webs|Weed|Weeds|Whitefly|Work|Yard)\b/g;
const BANNED_BRAND_RE = /\bwaves\s+(?:pest\s+control\s*(?:&|and)\s*lawn(?:\s+care)?|lawn\s*(?:&|and)\s*pest(?:\s+control)?|pest\s*(?:&|and)\s*lawn(?:\s+care)?)\b/i;

// Safe non-PII columns from visual_service_moments (excludes customer_id,
// property_id, gps_latitude, gps_longitude, note, captions, metadata, and
// storage keys that embed original upload filenames).
const SAFE_CLIP_COLUMNS = [
  'id',
  'job_id',
  'technician_id',
  'tag_code',
  'tag_label',
  'tag_group',
  'service_type',
  'location_area',
  'media_type',
  'media_duration_seconds',
  'upload_status',
  'processing_status',
  'captured_at',
  'youtube_ok_at',
];

let _s3Client = null;
function getS3Client() {
  if (!_s3Client) {
    _s3Client = new S3Client({
      region: config.s3?.region,
      credentials: config.s3?.accessKeyId
        ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
        : undefined,
    });
  }
  return _s3Client;
}

let tokenCache = { key: null, accessToken: null, expiresAt: 0 };

function clearTokenCache() {
  tokenCache = { key: null, accessToken: null, expiresAt: 0 };
}

function getOAuthConfig(env = process.env) {
  return {
    clientId: String(env.YOUTUBE_CLIENT_ID || env.GMAIL_CLIENT_ID || '').trim(),
    clientSecret: String(env.YOUTUBE_CLIENT_SECRET || env.GMAIL_CLIENT_SECRET || '').trim(),
    refreshToken: String(env.YOUTUBE_REFRESH_TOKEN || '').trim(),
  };
}

function isYouTubeConfigured(env = process.env) {
  const { clientId, clientSecret, refreshToken } = getOAuthConfig(env);
  return Boolean(clientId && clientSecret && refreshToken);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactSecrets(input, { env = process.env, extraSecrets = [] } = {}) {
  let text = String(input == null ? '' : input);
  const { clientSecret, refreshToken } = getOAuthConfig(env);
  const secrets = [clientSecret, refreshToken, ...extraSecrets].filter((s) => typeof s === 'string' && s.length >= 6);

  for (const secret of secrets) {
    text = text.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
  }

  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/("(?:access_token|refresh_token|client_secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
    .replace(/((?:access_token|refresh_token|client_secret)=)[^&\s]+/gi, '$1[REDACTED]');

  return text;
}

function createValidationError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function assertNoPiiOrBadBrand(text, fieldName, { names = true } = {}) {
  if (!text) return;
  if (BANNED_BRAND_RE.test(text)) {
    throw createValidationError(
      `YouTube ${fieldName} must use company name "Waves Pest Control"`,
      'METADATA_BRAND_REJECTED'
    );
  }
  if (EMAIL_RE.test(text) || PHONE_RE.test(text)) {
    throw createValidationError(
      `YouTube ${fieldName} must not contain phone numbers or email addresses`,
      'METADATA_PII_REJECTED'
    );
  }
  // 1. Always check structured PII on the unmodified text.
  const rawPii = detectContentPii(text);
  const structuredFindings = (rawPii.findings || []).filter((f) => STRUCTURED_PII_TYPES.has(f.type));
  if (structuredFindings.length > 0) {
    const types = structuredFindings.map((f) => f.type).join(', ');
    throw createValidationError(
      `YouTube ${fieldName} must not contain customer PII (${types})`,
      'METADATA_PII_REJECTED'
    );
  }

  if (!names) return;
  // 2. Check customer names across ALL fields (title, description, tags).
  // For Title-Case titles/tags, lowercase explicit pest-control domain words
  // so terms like "Fire Ant Mound Treatment" don't false-positive while real
  // customer names like "John Smith" are still caught and rejected.
  const nameCheckText = fieldName === 'description'
    ? text
    : text.replace(DOMAIN_TITLE_WORDS_RE, (w) => w.toLowerCase());
  const nameFindings = (detectContentPii(nameCheckText).findings || []).filter((f) => f.type === 'name');
  if (nameFindings.length > 0 || TITLE_NAME_SIGNAL_RE.test(text)) {
    throw createValidationError(
      `YouTube ${fieldName} must not contain customer PII (name)`,
      'METADATA_PII_REJECTED'
    );
  }
}

function normalizeTags(tags) {
  if (tags == null) return [];
  if (!Array.isArray(tags)) {
    throw createValidationError('YouTube tags must be an array of strings', 'METADATA_INVALID_TAGS');
  }
  const cleaned = tags
    .map((t) => (typeof t === 'string' ? t.trim() : ''))
    .filter(Boolean);
  let totalChars = 0;
  for (const tag of cleaned) {
    assertNoPiiOrBadBrand(tag, 'tags');
    totalChars += tag.length;
  }
  if (totalChars > MAX_TAGS_TOTAL_LENGTH) {
    throw createValidationError(
      `YouTube tags total length must not exceed ${MAX_TAGS_TOTAL_LENGTH} characters`,
      'METADATA_TAGS_TOO_LONG'
    );
  }
  return cleaned;
}

function validateClipMetadata({
  title,
  description = '',
  tags = [],
  mimeType = 'video/mp4',
  privacyStatus = 'unlisted',
  madeForKids = false,
  titleNames,
} = {}) {
  if (typeof title !== 'string' || !title.trim()) {
    throw createValidationError('YouTube title is required and must be non-empty', 'METADATA_TITLE_REQUIRED');
  }
  const cleanTitle = title.trim();
  if (cleanTitle.length > MAX_TITLE_LENGTH) {
    throw createValidationError(
      `YouTube title must not exceed ${MAX_TITLE_LENGTH} characters`,
      'METADATA_TITLE_TOO_LONG'
    );
  }

  if (description != null && typeof description !== 'string') {
    throw createValidationError('YouTube description must be a string', 'METADATA_DESCRIPTION_INVALID');
  }
  const cleanDescription = String(description || '').trim();
  if (cleanDescription.length > MAX_DESCRIPTION_LENGTH) {
    throw createValidationError(
      `YouTube description must not exceed ${MAX_DESCRIPTION_LENGTH} characters`,
      'METADATA_DESCRIPTION_TOO_LONG'
    );
  }

  assertNoPiiOrBadBrand(cleanTitle, 'title', { names: titleNames });
  assertNoPiiOrBadBrand(cleanDescription, 'description');

  const cleanTags = normalizeTags(tags);

  if (!ALLOWED_PRIVACY_STATUSES.has(privacyStatus)) {
    throw createValidationError(
      'YouTube privacyStatus must be one of private, unlisted, or public',
      'METADATA_INVALID_PRIVACY'
    );
  }

  const cleanMimeType = String(mimeType || 'video/mp4').trim().toLowerCase();
  if (!cleanMimeType.startsWith('video/')) {
    throw createValidationError('YouTube mimeType must be a video/* MIME type', 'METADATA_INVALID_MIME');
  }

  return {
    mimeType: cleanMimeType,
    metadata: {
      snippet: {
        title: cleanTitle,
        description: cleanDescription,
        tags: cleanTags,
        categoryId: DEFAULT_CATEGORY_ID,
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: Boolean(madeForKids),
      },
    },
  };
}

function tokenCacheKey(clientId, refreshToken) {
  return crypto.createHash('sha256').update(`${clientId}:${refreshToken}`).digest('hex').slice(0, 16);
}

async function getAccessToken({ env = process.env, fetchFn = globalThis.fetch } = {}) {
  const { clientId, clientSecret, refreshToken } = getOAuthConfig(env);
  if (!clientId || !clientSecret || !refreshToken) {
    const err = new Error('YouTube OAuth2 credentials are not configured');
    err.code = 'YOUTUBE_UNCONFIGURED';
    throw err;
  }

  const cacheKey = tokenCacheKey(clientId, refreshToken);
  if (tokenCache.key === cacheKey && tokenCache.accessToken && Date.now() < tokenCache.expiresAt) {
    return tokenCache.accessToken;
  }

  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const rawDetail = data.error_description || data.error || `HTTP ${res.status}`;
    const err = new Error(`YouTube OAuth token refresh failed: ${redactSecrets(rawDetail, { env })}`);
    err.statusCode = res.status;
    err.authRejected = res.status === 401 || res.status === 403
      || data.error === 'invalid_grant' || data.error === 'unauthorized_client';
    throw err;
  }

  const expiresInMs = Math.max(Number(data.expires_in) || 3600, 120) * 1000;
  tokenCache = {
    key: cacheKey,
    accessToken: data.access_token,
    expiresAt: Date.now() + expiresInMs - TOKEN_REFRESH_BUFFER_MS,
  };
  return data.access_token;
}

function toVideoBuffer(videoBuffer) {
  if (Buffer.isBuffer(videoBuffer)) return videoBuffer;
  if (videoBuffer instanceof Uint8Array) return Buffer.from(videoBuffer);
  return null;
}

async function readClipFromS3(storageKey) {
  if (!config.s3?.bucket) {
    throw createValidationError('S3 bucket is not configured for reading field clips', 'S3_NOT_CONFIGURED', 500);
  }
  const res = await getS3Client().send(new GetObjectCommand({
    Bucket: config.s3.bucket,
    Key: storageKey,
  }));
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

async function loadApprovedClipBytes(storageKey, loadClipBuffer) {
  const key = String(storageKey || '').trim();
  if (!key || !key.startsWith(VISUAL_MOMENT_MEDIA_PREFIX) || key.includes('..')) {
    throw createValidationError('Approved clip has invalid media storage key', 'INVALID_STORAGE_KEY', 400);
  }
  const raw = typeof loadClipBuffer === 'function'
    ? await loadClipBuffer(key)
    : await readClipFromS3(key);
  const buffer = toVideoBuffer(raw);
  if (!buffer || buffer.length === 0) {
    throw createValidationError('Approved clip media is empty', 'VIDEO_BUFFER_REQUIRED', 400);
  }
  return buffer;
}

async function claimApprovedClip(momentId, knex) {
  if (momentId == null || String(momentId).trim() === '') {
    throw createValidationError(
      'momentId is required to verify technician youtube_ok_at approval before upload',
      'CLIP_NOT_APPROVED',
      403
    );
  }

  const claimPatch = JSON.stringify({
    youtube_upload_status: 'uploading',
    youtube_upload_claimed_at: new Date().toISOString(),
  });

  const claimed = await knex('visual_service_moments')
    .where({ id: momentId, media_type: 'video' })
    .whereNull('deleted_at')
    .whereNotNull('youtube_ok_at')
    .whereRaw("COALESCE(metadata->>'youtube_upload_status', '') NOT IN ('uploading', 'uploaded')")
    .whereRaw("metadata->>'youtube_video_id' IS NULL")
    .update({
      metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [claimPatch]),
    })
    .returning(['id', 'media_storage_key', 'youtube_ok_at']);

  if (Array.isArray(claimed) && claimed.length > 0) {
    return { status: 'claimed', row: claimed[0] };
  }

  // Re-read to distinguish already-uploaded / in-progress from unapproved/deleted.
  const existing = await knex('visual_service_moments')
    .where({ id: momentId, media_type: 'video' })
    .whereNull('deleted_at')
    .whereNotNull('youtube_ok_at')
    .first('id', 'metadata');

  if (!existing) {
    throw createValidationError(
      'Clip is not eligible for YouTube upload (missing youtube_ok_at, deleted, or not a video)',
      'CLIP_NOT_APPROVED',
      403
    );
  }
  if (existing.metadata?.youtube_video_id) {
    return { status: 'already_uploaded', videoId: existing.metadata.youtube_video_id };
  }
  throw createValidationError(
    `YouTube upload already in progress or pending reconciliation for moment ${momentId}`,
    'UPLOAD_IN_PROGRESS',
    409
  );
}

async function recordUploadSuccess(momentId, videoId, knex) {
  const successPatch = JSON.stringify({
    youtube_upload_status: 'uploaded',
    youtube_video_id: videoId,
    youtube_uploaded_at: new Date().toISOString(),
  });
  await knex('visual_service_moments')
    .where({ id: momentId })
    .update({
      metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [successPatch]),
    });
}

// When each Short went up, newest weeks only. Deleting the clip here later does not undo the post.
async function listUploadTimes({ days, knex = db }) {
  const rows = await knex('visual_service_moments')
    .whereRaw("metadata->>'youtube_video_id' IS NOT NULL")
    .whereRaw("metadata->>'youtube_uploaded_at' >= ?", [new Date(Date.now() - days * 86400000).toISOString()])
    .select(knex.raw("metadata->>'youtube_uploaded_at' AS uploaded_at"));
  return rows.map((row) => row.uploaded_at);
}

async function releaseUploadClaimOnPreUploadFailure(momentId, knex) {
  try {
    await knex('visual_service_moments')
      .where({ id: momentId })
      .whereRaw("metadata->>'youtube_upload_status' = 'uploading'")
      .update({
        metadata: knex.raw("COALESCE(metadata, '{}'::jsonb) - 'youtube_upload_status' - 'youtube_upload_claimed_at'"),
      });
  } catch (err) {
    logger.warn(`[youtube-api] failed to release claim for moment ${momentId}: ${err.message}`);
  }
}

async function initiateResumableUpload({ accessToken, metadata, byteLength, mimeType, fetchFn, env }) {
  const res = await fetchFn(YOUTUBE_UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(byteLength),
      'X-Upload-Content-Type': mimeType,
    },
    body: JSON.stringify(metadata),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`YouTube resumable init failed (${res.status}): ${redactSecrets(bodyText, { env, extraSecrets: [accessToken] })}`);
    err.statusCode = res.status;
    throw err;
  }

  const uploadUrl = res.headers?.get ? res.headers.get('location') : null;
  if (!uploadUrl || !/^https:\/\//i.test(uploadUrl)) {
    throw new Error('YouTube resumable init response missing valid HTTPS Location header');
  }
  return uploadUrl;
}

async function uploadVideoBytes({ uploadUrl, accessToken, buffer, mimeType, fetchFn, env }) {
  const res = await fetchFn(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length),
    },
    body: buffer,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id) {
    const detail = body?.error?.message || `HTTP ${res.status}`;
    const err = new Error(`YouTube video upload failed (${res.status}): ${redactSecrets(detail, { env, extraSecrets: [accessToken] })}`);
    err.statusCode = res.status;
    throw err;
  }

  return body.id;
}

async function recheckApprovedBeforePut(momentId, knex) {
  const stillApproved = await knex('visual_service_moments')
    .where({ id: momentId, media_type: 'video' })
    .whereNull('deleted_at')
    .whereNotNull('youtube_ok_at')
    .whereRaw("metadata->>'youtube_upload_status' = 'uploading'")
    .first('id');

  if (!stillApproved) {
    await releaseUploadClaimOnPreUploadFailure(momentId, knex);
    throw createValidationError(
      `Clip ${momentId} approval was revoked or deleted before video upload`,
      'CLIP_APPROVAL_REVOKED',
      403
    );
  }
}

async function executeResumableUpload({ beforePut, metadata, buffer, mimeType, env, fetchFn }) {
  let accessToken = '';
  let uploadStarted = false;
  try {
    accessToken = await getAccessToken({ env, fetchFn });
    const uploadUrl = await initiateResumableUpload({
      accessToken,
      metadata,
      byteLength: buffer.length,
      mimeType,
      fetchFn,
      env,
    });
    await beforePut?.();
    uploadStarted = true;
    return await uploadVideoBytes({
      uploadUrl,
      accessToken,
      buffer,
      mimeType,
      fetchFn,
      env,
    });
  } catch (err) {
    const safeMsg = redactSecrets(err.message || String(err), { env, extraSecrets: [accessToken] });
    logger.warn(`[youtube-api] uploadShortClip failed: ${safeMsg}`);
    const safeErr = new Error(safeMsg);
    safeErr.statusCode = err.statusCode;
    safeErr.code = err.code;
    safeErr.uploadStarted = uploadStarted;
    throw safeErr;
  }
}

/**
 * Upload a technician-approved field Short clip via YouTube Data API v3
 * resumable upload.
 *
 * - When GATE_YOUTUBE_AUTO_POST is off (default) or credentials are missing,
 *   returns a clean dry-run result with zero network or DB calls.
 * - When live, atomically claims `visual_service_moments` (`media_type = 'video'`,
 *   `deleted_at IS NULL`, `youtube_ok_at IS NOT NULL`, not already uploading or
 *   uploaded), loads bytes exclusively from the approved row's `media_storage_key`,
 *   uploads via 2-step resumable upload, and atomically records `youtube_video_id`.
 */
async function uploadShortClip({
  momentId,
  title,
  description = '',
  tags = [],
  mimeType = 'video/mp4',
  privacyStatus = 'unlisted',
  madeForKids = false,
  knex = db,
  loadClipBuffer = null,
  env = process.env,
  fetchFn = globalThis.fetch,
} = {}) {
  const { mimeType: cleanMimeType, metadata } = validateClipMetadata({
    title,
    description,
    tags,
    mimeType,
    privacyStatus,
    madeForKids,
  });

  if (!isYouTubeAutoPostLive()) {
    return { uploaded: false, skipped: 'gate_off', metadata };
  }

  if (!isYouTubeConfigured(env)) {
    return { uploaded: false, skipped: 'unconfigured', metadata };
  }

  const claim = await claimApprovedClip(momentId, knex);
  if (claim.status === 'already_uploaded') {
    return {
      uploaded: false,
      skipped: 'already_uploaded',
      videoId: claim.videoId,
      url: `https://www.youtube.com/watch?v=${claim.videoId}`,
      metadata,
    };
  }

  let buffer;
  try {
    buffer = await loadApprovedClipBytes(claim.row.media_storage_key, loadClipBuffer);
  } catch (err) {
    await releaseUploadClaimOnPreUploadFailure(momentId, knex);
    throw err;
  }

  let videoId;
  try {
    videoId = await executeResumableUpload({
      // Recheck technician approval & deletion immediately before sending bytes.
      beforePut: () => recheckApprovedBeforePut(momentId, knex),
      metadata,
      buffer,
      mimeType: cleanMimeType,
      env,
      fetchFn,
    });
  } catch (err) {
    // Only release claim if we failed BEFORE sending video bytes to YouTube;
    // once PUT started, retain the uploading claim to prevent blind duplicates.
    if (!err.uploadStarted) {
      await releaseUploadClaimOnPreUploadFailure(momentId, knex);
    }
    throw err;
  }

  await recordUploadSuccess(momentId, videoId, knex);
  return {
    uploaded: true,
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    metadata,
  };
}

/**
 * Upload a finished social video (social-videos/review.js) as a public Short. The caller has claimed it.
 * A thrown error carries `uploadStarted`: false = YouTube has nothing, true = it may have the video.
 */
async function uploadSocialVideo({ title, description, buffer, env = process.env, fetchFn = globalThis.fetch }) {
  let clip;
  try {
    if (!isYouTubeAutoPostLive() || !isYouTubeConfigured(env)) throw createValidationError('YouTube is off', 'YOUTUBE_OFF', 409);
    // The title is the headline, written from words already checked for names (social-videos/check.js). The guess here
    // takes any two capitalized words for a person, such as "Weep Holes". A person can edit the caption, so it is checked.
    clip = validateClipMetadata({ title, description, privacyStatus: 'public', titleNames: false });
  } catch (err) {
    throw Object.assign(err, { uploadStarted: false });
  }
  return executeResumableUpload({ ...clip, buffer, env, fetchFn });
}

/**
 * List unposted technician-approved field video clips eligible for YouTube.
 * Returns only non-PII clip descriptors (no storage keys or original filenames).
 */
async function listEligibleFieldClips({ limit = 20, knex = db } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
  const rows = await knex('visual_service_moments')
    .where({ media_type: 'video' })
    .whereNull('deleted_at')
    .whereNotNull('youtube_ok_at')
    .whereRaw("COALESCE(metadata->>'youtube_upload_status', '') NOT IN ('uploading', 'uploaded')")
    .whereRaw("metadata->>'youtube_video_id' IS NULL")
    .orderBy('captured_at', 'desc')
    .limit(safeLimit)
    .select(SAFE_CLIP_COLUMNS);

  return (rows || []).map((row) => ({
    id: row.id,
    jobId: row.job_id,
    technicianId: row.technician_id || null,
    tagCode: row.tag_code || null,
    tagLabel: row.tag_label || null,
    tagGroup: row.tag_group || null,
    serviceType: row.service_type || null,
    locationArea: row.location_area || null,
    mediaType: row.media_type,
    mediaDurationSeconds: row.media_duration_seconds == null ? null : Number(row.media_duration_seconds),
    uploadStatus: row.upload_status || null,
    processingStatus: row.processing_status || 'none',
    capturedAt: row.captured_at || null,
    youtubeOkAt: row.youtube_ok_at || null,
  }));
}

function shiftCalendarDate(yyyyMmDd, deltaDays) {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function parseAnalyticsReport(payload = {}) {
  const headers = (payload.columnHeaders || []).map((h) => h.name);
  const rows = Array.isArray(payload.rows) ? payload.rows : [];

  const daily = rows.map((row) => {
    const entry = {};
    headers.forEach((name, idx) => {
      entry[name] = row[idx];
    });
    return {
      day: entry.day || null,
      views: Number(entry.views) || 0,
      estimatedMinutesWatched: Number(entry.estimatedMinutesWatched) || 0,
      averageViewDuration: Number(entry.averageViewDuration) || 0,
      likes: Number(entry.likes) || 0,
      subscribersGained: Number(entry.subscribersGained) || 0,
    };
  });

  const totals = daily.reduce(
    (acc, d) => {
      acc.views += d.views;
      acc.estimatedMinutesWatched += d.estimatedMinutesWatched;
      acc.likes += d.likes;
      acc.subscribersGained += d.subscribersGained;
      acc._weightedDuration += d.averageViewDuration * d.views;
      acc._durationSum += d.averageViewDuration;
      return acc;
    },
    { views: 0, estimatedMinutesWatched: 0, likes: 0, subscribersGained: 0, _weightedDuration: 0, _durationSum: 0 }
  );

  const averageViewDuration = totals.views > 0
    ? Math.round((totals._weightedDuration / totals.views) * 100) / 100
    : (daily.length > 0 ? Math.round((totals._durationSum / daily.length) * 100) / 100 : 0);

  return {
    daily,
    totals: {
      views: totals.views,
      estimatedMinutesWatched: Math.round(totals.estimatedMinutesWatched * 100) / 100,
      averageViewDuration,
      likes: totals.likes,
      subscribersGained: totals.subscribersGained,
    },
  };
}

async function fetchJsonWithAuth(url, accessToken, fetchFn) {
  const res = await fetchFn(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function fetchRecentVideoStats({ accessToken, videoIds, maxVideos, fetchFn }) {
  let ids = Array.isArray(videoIds)
    ? [...new Set(videoIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, maxVideos)
    : null;

  if (!ids) {
    const searchUrl = new URL(`${YOUTUBE_DATA_BASE}/search`);
    searchUrl.searchParams.set('part', 'id');
    searchUrl.searchParams.set('forMine', 'true');
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('order', 'date');
    searchUrl.searchParams.set('maxResults', String(maxVideos));

    const searchRes = await fetchJsonWithAuth(searchUrl.toString(), accessToken, fetchFn);
    if (searchRes.status === 401 || searchRes.status === 403) {
      return { authRejected: true, videos: [], videosStatus: 'unauthorized', videosError: `HTTP ${searchRes.status}` };
    }
    if (!searchRes.ok) {
      return { authRejected: false, videos: [], videosStatus: 'unavailable', videosError: `YouTube search HTTP ${searchRes.status}` };
    }
    ids = [...new Set((searchRes.body.items || []).map((item) => item?.id?.videoId).filter(Boolean))].slice(0, maxVideos);
  }

  if (!ids.length) return { authRejected: false, videos: [], videosStatus: 'ok', videosError: null };

  const videosUrl = new URL(`${YOUTUBE_DATA_BASE}/videos`);
  videosUrl.searchParams.set('part', 'statistics,snippet');
  videosUrl.searchParams.set('id', ids.join(','));

  const videosRes = await fetchJsonWithAuth(videosUrl.toString(), accessToken, fetchFn);
  if (videosRes.status === 401 || videosRes.status === 403) {
    return { authRejected: true, videos: [], videosStatus: 'unauthorized', videosError: `HTTP ${videosRes.status}` };
  }
  if (!videosRes.ok) {
    return { authRejected: false, videos: [], videosStatus: 'unavailable', videosError: `YouTube videos HTTP ${videosRes.status}` };
  }

  const videos = (videosRes.body.items || []).map((item) => ({
    videoId: item.id,
    title: item.snippet?.title || '',
    publishedAt: item.snippet?.publishedAt || null,
    url: `https://www.youtube.com/watch?v=${item.id}`,
    thumbnailUrl: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || null,
    views: Number(item.statistics?.viewCount) || 0,
    likes: Number(item.statistics?.likeCount) || 0,
    comments: Number(item.statistics?.commentCount) || 0,
  }));

  return { authRejected: false, videos, videosStatus: 'ok', videosError: null };
}

/**
 * Read-only YouTube Analytics API v2 + YouTube Data API v3 recent video stats.
 * Returns `{ configured: false, days, totals: null, videos: [] }` cleanly when
 * credentials are missing or rejected (401/403).
 */
async function fetchYouTubeChannelStats({
  days = 28,
  videoIds = null,
  maxVideos = 10,
  env = process.env,
  fetchFn = globalThis.fetch,
  now = new Date(),
} = {}) {
  const safeDays = Math.min(Math.max(Math.trunc(Number(days) || 28), 1), 365);
  const safeMaxVideos = Math.min(Math.max(Math.trunc(Number(maxVideos) || 10), 1), 50);

  if (!isYouTubeConfigured(env)) {
    return { configured: false, days: safeDays, totals: null, videos: [] };
  }

  let accessToken = '';
  try {
    accessToken = await getAccessToken({ env, fetchFn });
  } catch (err) {
    logger.warn(`[youtube-api] stats auth failed: ${redactSecrets(err.message, { env })}`);
    return { configured: false, days: safeDays, totals: null, videos: [] };
  }

  const endDate = etDateString(now);
  const startDate = shiftCalendarDate(endDate, -(safeDays - 1));

  const analyticsUrl = new URL(YOUTUBE_ANALYTICS_URL);
  analyticsUrl.searchParams.set('ids', 'channel==MINE');
  analyticsUrl.searchParams.set('startDate', startDate);
  analyticsUrl.searchParams.set('endDate', endDate);
  analyticsUrl.searchParams.set('metrics', 'views,estimatedMinutesWatched,averageViewDuration,likes,subscribersGained');
  analyticsUrl.searchParams.set('dimensions', 'day');
  analyticsUrl.searchParams.set('sort', 'day');

  try {
    const analyticsRes = await fetchJsonWithAuth(analyticsUrl.toString(), accessToken, fetchFn);
    if (analyticsRes.status === 401 || analyticsRes.status === 403) {
      return { configured: false, days: safeDays, totals: null, videos: [] };
    }
    if (!analyticsRes.ok) {
      logger.warn(`[youtube-api] analytics HTTP ${analyticsRes.status}`);
      return { configured: false, days: safeDays, totals: null, videos: [] };
    }

    const { totals, daily } = parseAnalyticsReport(analyticsRes.body);
    let videoResult;
    try {
      videoResult = await fetchRecentVideoStats({
        accessToken,
        videoIds,
        maxVideos: safeMaxVideos,
        fetchFn,
      });
    } catch (videoErr) {
      const safeErrMsg = redactSecrets(videoErr.message || 'Video stats request failed', { env, extraSecrets: [accessToken] });
      logger.warn(`[youtube-api] fetchRecentVideoStats transport error: ${safeErrMsg}`);
      videoResult = {
        authRejected: false,
        videos: [],
        videosStatus: 'unavailable',
        videosError: safeErrMsg,
      };
    }
    if (videoResult.authRejected) {
      return { configured: false, days: safeDays, totals: null, videos: [] };
    }

    return {
      configured: true,
      days: safeDays,
      startDate,
      endDate,
      totals,
      daily,
      videos: videoResult.videos,
      videosStatus: videoResult.videosStatus,
      videosError: videoResult.videosError,
    };
  } catch (err) {
    logger.warn(`[youtube-api] fetchYouTubeChannelStats failed: ${redactSecrets(err.message, { env, extraSecrets: [accessToken] })}`);
    return { configured: false, days: safeDays, totals: null, videos: [] };
  }
}

module.exports = {
  uploadShortClip,
  uploadSocialVideo,
  listUploadTimes,
  listEligibleFieldClips,
  fetchYouTubeChannelStats,
  validateClipMetadata,
  isYouTubeConfigured,
  redactSecrets,
  clearTokenCache,
};
