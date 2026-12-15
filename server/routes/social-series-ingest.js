/**
 * Social series ingest — POST /api/social/series/media and /posts, GET /numbers (machine auth).
 *
 * The weekly "series" job on the owner's other Mac used to push its numbered
 * Facebook, Instagram and Google Business posts through Zernio, a paid posting
 * API (owner decision 2026-11-01). The portal posts to Facebook, Instagram,
 * Google Business and LinkedIn for free, so the job now hands them here: /media
 * hosts the picture or video on the social CDN, /posts stores one scheduled
 * social_media_posts row that the existing scheduler publishes
 * (services/social-series-intake.js). TikTok and X stay on Zernio and are
 * refused here.
 *
 * Built like /api/ops/digest (routes/ops-digest-ingest.js): token-only auth,
 * unobservable while dark, body parsed only after auth.
 *   404  SOCIAL_SERIES_INGEST_TOKEN unset — the kill switch; the generic
 *        unknown-route body, any method, OPTIONS included
 *   401  token mismatch
 *   413  body too large / 400 body not JSON (after auth only)
 *   400  { ok:false, reason, detail } on a refused payload
 *   409  scheduled_posts_disabled / platform_disabled — the scheduler would
 *        never post the row (SOCIAL_FLAGS), so nothing is stored; the caller
 *        keeps its Zernio path for that run (dry runs included)
 *   415  /media content type is not jpeg, png, webp or mp4
 *   503  media_hosting_unavailable (the S3/CDN helper returned null)
 *   201  /media { ok, url, kind }; /posts { ok, id, deduped:false, scheduledFor }
 *   200  /posts deduped row, or a dry run
 *   GET /numbers?days=N (read-only, the same dark/limiter/bearer chain, no body): the
 *        series posts published in the last N days (1-60, default 14; anything else is
 *        400 invalid_days) with the engagement the daily sweep stored, so the Sunday
 *        numbers job reads reach there instead of from Zernio.
 *
 * Logs carry item ids only, never the token, a caption or a media URL.
 */
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const logger = require('../services/logger');
const { safeEqual } = require('../middleware/hermes-auth');
const { notFoundBody } = require('../middleware/errors');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const {
  validateSeriesPost, insertSeriesPost, seriesGuidOf, findSeriesPost,
} = require('../services/social-series-intake');

const router = express.Router();
// Token-route privacy baseline on every outcome: no-store, noindex, no-referrer.
router.use(noStore);

const MEDIA_TYPES = {
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/png': { kind: 'image', ext: 'png' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'video/mp4': { kind: 'video', ext: 'mp4' },
};
const MEDIA_LIMIT = '64mb';
const POSTS_LIMIT = '256kb';

const ingestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { ok: false, reason: 'rate_limited' },
  // The bearer is a shared secret, not a JWT: key by client IP (/64).
  keyGenerator: unauthenticatedAuthLimitKey,
  // Off under jest only — staging / PR environments keep the limiter.
  skip: () => process.env.NODE_ENV === 'test',
});

// The SAME body an unknown route gets, never a retyped string.
function genericNotFound(req, res) {
  return res.status(404).json(notFoundBody(req));
}

// Dark-route check FIRST, ahead of the limiter: while the token is unset the
// endpoint is a plain 404 at any request volume (a 429 would reveal the route).
function darkUnlessConfigured(req, res, next) {
  if (!process.env.SOCIAL_SERIES_INGEST_TOKEN) return genericNotFound(req, res);
  return next();
}

function ingestAuth(req, res, next) {
  const expected = process.env.SOCIAL_SERIES_INGEST_TOKEN;
  if (!expected) return genericNotFound(req, res);
  const rawHeader = req.headers.authorization;
  const header = typeof rawHeader === 'string' ? rawHeader : '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!safeEqual(provided, expected)) return res.status(401).json({ ok: false, reason: 'invalid_token' });
  return next();
}

function baseContentType(req) {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return '';
  return raw.split(';')[0].trim().toLowerCase();
}

// Cheap signature check so a mislabeled body is a 400 here, not a vague 503
// from the image converter or ffmpeg.
function matchesSignature(buffer, type) {
  if (!Buffer.isBuffer(buffer) || typeof type !== 'string') return false;
  if (type === 'image/jpeg') return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (type === 'image/png') return buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/webp') return buffer.length > 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP';
  if (type === 'video/mp4') return buffer.length > 12 && buffer.toString('latin1', 4, 8) === 'ftyp';
  return false;
}

router.post('/media', darkUnlessConfigured, ingestAuth, async (req, res) => {
  const type = baseContentType(req);
  const spec = MEDIA_TYPES[type];
  if (!spec) return res.status(415).json({ ok: false, reason: 'unsupported_media_type', detail: 'Content-Type must be image/jpeg, image/png, image/webp or video/mp4' });
  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ ok: false, reason: 'empty_body', detail: 'send the file bytes as the request body' });
  if (!matchesSignature(body, type)) return res.status(400).json({ ok: false, reason: 'content_type_mismatch', detail: `the bytes are not a ${type} file` });

  const filename = `series-${crypto.randomUUID()}.${spec.ext}`;
  let url = null;
  try {
    const social = require('../services/social-media');
    url = spec.kind === 'video'
      ? await social.uploadVideoToS3(body, filename)
      : await social.uploadImageToS3(body.toString('base64'), filename);
  } catch (err) {
    logger.error(`[social-series-ingest] media upload threw: ${err.message}`);
  }
  if (!url) {
    logger.warn(`[social-series-ingest] media not hosted (${filename})`);
    return res.status(503).json({ ok: false, reason: 'media_hosting_unavailable' });
  }
  logger.info(`[social-series-ingest] hosted ${spec.kind} ${filename}`);
  return res.status(201).json({ ok: true, url, kind: spec.kind });
});

// Channel -> its own SOCIAL_FLAGS switch (social-media.js).
const CHANNEL_FLAGS = { facebook: 'facebookEnabled', instagram: 'instagramEnabled', gbp: 'gbpEnabled', linkedin: 'linkedinEnabled' };

// Content scheduler runs every 15 min (+ 5 min LinkedIn refresh skew): require
// token validity through the next eligible publish tick.
const LINKEDIN_PUBLISH_TICK_BUFFER_MS = 20 * 60 * 1000;
const LINKEDIN_PUBLISH_SCOPE = 'w_organization_social';

function hasUsableLinkedinToken(status, checkAtMs = Date.now()) {
  if (!status || !status.connected) return false;
  if (!String(status.scope || '').split(/[\s,]+/).includes(LINKEDIN_PUBLISH_SCOPE)) return false;
  const accessExp = status.tokenExpiresAt ? Date.parse(status.tokenExpiresAt) : NaN;
  if (!Number.isFinite(accessExp) || accessExp > checkAtMs) return true;
  if (!status.hasRefreshToken) return false;
  const refreshExp = status.refreshTokenExpiresAt ? Date.parse(status.refreshTokenExpiresAt) : NaN;
  return !Number.isFinite(refreshExp) || refreshExp > checkAtMs;
}

// Mirrors publishToAll's LinkedIn readiness check (services/social-media.js)
// and rejects grants without w_organization_social or expired, unrefreshable
// OAuth tokens (at max(now, scheduled_for) + 20m tick buffer) so /posts fails
// closed instead of storing a row the scheduler would fail to publish.
async function linkedinPublishReady(scheduledFor) {
  try {
    const linkedinSvc = require('../services/linkedin');
    if (!linkedinSvc.configured) return false;
    const status = await linkedinSvc.getStatus();
    const scheduledMs = scheduledFor ? Date.parse(scheduledFor) : NaN;
    const targetMs = Number.isFinite(scheduledMs) ? Math.max(Date.now(), scheduledMs) : Date.now();
    return !!(hasUsableLinkedinToken(status, targetMs + LINKEDIN_PUBLISH_TICK_BUFFER_MS) && status.companyId && status.orgVerified !== false);
  } catch {
    return false;
  }
}

// Fail closed: a row the scheduler would never post must not be stored (it
// would sit 'scheduled' and look handled). Read at call time. A temporary
// admin pause (isPausedByAdmin) is deliberately NOT checked: the scheduler
// waits a pause out and posts the row afterwards.
async function disabledRefusal(channels, scheduledFor) {
  const { SOCIAL_FLAGS } = require('../services/social-media');
  if (!SOCIAL_FLAGS.automationEnabled || !SOCIAL_FLAGS.scheduledPosts) return { reason: 'scheduled_posts_disabled' };
  const off = channels.find((channel) => !SOCIAL_FLAGS[CHANNEL_FLAGS[channel]]);
  if (off) return { reason: 'platform_disabled', detail: off };
  if (channels.includes('linkedin') && !(await linkedinPublishReady(scheduledFor))) {
    return { reason: 'platform_disabled', detail: 'linkedin' };
  }
  return null;
}

// An id that is already stored answers deduped FIRST, before the time window,
// the copy checks and the SOCIAL_FLAGS refusals: a retry of an accepted post
// (its time now past, or a channel switched off since) must read as done, or
// the caller would treat a stored post as failed and send it again elsewhere.
async function storedAlready(body) {
  const guid = seriesGuidOf(body);
  return guid ? findSeriesPost(guid) : null;
}

router.post('/posts', darkUnlessConfigured, ingestAuth, async (req, res) => {
  let existing = null;
  try {
    existing = await storedAlready(req.body);
  } catch (err) {
    logger.error(`[social-series-ingest] dedupe lookup failed: ${err.message}`);
    return res.status(503).json({ ok: false, reason: 'store_failed' });
  }
  if (existing) return res.status(200).json({ ok: true, ...existing, deduped: true });
  const { error, value } = validateSeriesPost(req.body);
  if (error) return res.status(400).json({ ok: false, reason: error.reason, detail: error.detail });
  const disabled = await disabledRefusal(value.row.platforms_posted, value.row.scheduled_for);
  if (disabled) return res.status(409).json({ ok: false, ...disabled });
  const itemId = value.row.source_guid;
  if (value.dryRun) {
    logger.info(`[social-series-ingest] ${itemId}: dry run ok`);
    return res.status(200).json({ ok: true, dryRun: true, row: value.row });
  }
  try {
    const stored = await insertSeriesPost(value.row);
    logger.info(`[social-series-ingest] ${itemId}: ${stored.deduped ? 'already stored' : 'stored'} ${stored.id}`);
    return res.status(stored.deduped ? 200 : 201).json({ ok: true, ...stored });
  } catch (err) {
    logger.error(`[social-series-ingest] ${itemId}: insert failed: ${err.message}`);
    return res.status(503).json({ ok: false, reason: 'store_failed' });
  }
});

const NUMBERS_DEFAULT_DAYS = 14;
const NUMBERS_MAX_DAYS = 60;
const NUMBERS_MAX_POSTS = 200;

// days: absent = 14; otherwise a plain integer 1-60 (a repeated or non-numeric
// value is refused, never coerced).
function parseNumbersDays(raw) {
  if (raw === undefined) return NUMBERS_DEFAULT_DAYS;
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 1 && days <= NUMBERS_MAX_DAYS ? days : null;
}

function numberOrNull(value) {
  return value == null ? null : Number(value);
}

function numbersPlatform(row) {
  return {
    platform: row.platform,
    likes: numberOrNull(row.likes_count),
    comments: numberOrNull(row.comments_count),
    shares: numberOrNull(row.shares_count),
    reach: numberOrNull(row.reach),
    views: numberOrNull(row.views),
    syncedAt: row.last_success_at ? new Date(row.last_success_at).toISOString() : null,
  };
}

// Newest first, at most 200 series rows. Rows the sweep never fetched
// successfully carry default-zero counts that are not data, so only rows with
// last_success_at are listed; reach / views stay null where Meta gave none.
router.get('/numbers', darkUnlessConfigured, ingestAuth, async (req, res) => {
  const days = parseNumbersDays(req.query.days);
  if (days === null) return res.status(400).json({ ok: false, reason: 'invalid_days', detail: `days must be a whole number from 1 to ${NUMBERS_MAX_DAYS}` });
  try {
    const since = new Date(Date.now() - days * 86400000);
    const posts = await db('social_media_posts')
      .where({ source_type: 'series' })
      .where('published_at', '>=', since)
      .orderBy('published_at', 'desc')
      .limit(NUMBERS_MAX_POSTS)
      .select('id', 'source_guid', 'title', 'published_at', 'video_url');
    const engagement = posts.length
      ? await db('social_post_engagement')
        .whereIn('post_id', posts.map((p) => p.id))
        .whereNotNull('last_success_at')
        .orderBy('platform')
        .select('post_id', 'platform', 'likes_count', 'comments_count', 'shares_count', 'reach', 'views', 'last_success_at')
      : [];
    const byPost = new Map();
    for (const row of engagement) {
      if (!byPost.has(row.post_id)) byPost.set(row.post_id, []);
      byPost.get(row.post_id).push(numbersPlatform(row));
    }
    const out = posts.map((p) => ({
      id: String(p.source_guid || '').replace(/^series:/, ''),
      title: p.title,
      publishedAt: new Date(p.published_at).toISOString(),
      isVideo: p.video_url != null,
      platforms: byPost.get(p.id) || [],
    }));
    return res.status(200).json({ ok: true, days, count: out.length, posts: out });
  } catch (err) {
    logger.error(`[social-series-ingest] numbers read failed: ${err.message}`);
    return res.status(503).json({ ok: false, reason: 'read_failed' });
  }
});

// Parser failures after auth: plain JSON, never the HTML default. Only
// reachable once ingestAuth passed (the chain below).
function ingestBodyErrorHandler(err, req, res, next) {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, reason: 'payload_too_large' });
  if (err && err.status === 400) return res.status(400).json({ ok: false, reason: 'invalid_json' });
  return next(err);
}

const mediaParser = express.raw({ type: Object.keys(MEDIA_TYPES), limit: MEDIA_LIMIT });
const postsParser = express.json({ limit: POSTS_LIMIT });
// The chain is mounted on the whole prefix, so each parser runs only on its
// path. Case-insensitive like Express routing, so /MEDIA cannot reach the
// handler without its capped parser.
function pathIs(req, path) {
  return req.path.replace(/\/+$/, '').toLowerCase() === path;
}
function mediaPreParser(req, res, next) {
  return pathIs(req, '/media') ? mediaParser(req, res, next) : next();
}
function postsPreParser(req, res, next) {
  return pathIs(req, '/posts') ? postsParser(req, res, next) : next();
}

// Mounted by server/index.js on /api/social/series AHEAD of the global body
// parsers (the /api/ops/digest pattern): privacy headers → dark 404 → own
// limiter → bearer auth → the path's capped parse → body errors. While the
// token is unset nothing but the generic 404 is observable, and an
// unauthenticated caller gets 401 before any body is parsed. The router
// repeats the dark check + auth as its own first layers; the limiter lives
// ONLY here so a request is counted once.
const ingestPreParsers = [
  noStore, darkUnlessConfigured, ingestLimiter, ingestAuth,
  mediaPreParser, postsPreParser, ingestBodyErrorHandler,
];

module.exports = router;
module.exports.ingestPreParsers = ingestPreParsers;
module.exports._private = {
  ingestAuth, darkUnlessConfigured, ingestBodyErrorHandler, genericNotFound, matchesSignature, MEDIA_TYPES, parseNumbersDays,
};
