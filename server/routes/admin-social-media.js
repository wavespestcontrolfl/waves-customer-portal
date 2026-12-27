const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const SocialMediaService = require('../services/social-media');
const { SOCIAL_FLAGS, RSS_FEED_URL, isPausedByAdmin, normalizeUrl, platformEntryOutcome } = require('../services/social-media');
const linkedin = require('../services/linkedin');
const SocialContentStudio = require('../services/social-content-studio');
const postQueue = require('../services/social-post-queue');
const youtubeApi = require('../services/youtube-api');
const { weeklyPosts, WEEKS } = require('../services/social-weekly-posts');
const { isYouTubeAutoPostLive } = require('../config/feature-gates');
const logger = require('../services/logger');

router.use(adminAuthenticate, requireAdmin);

// The Social Content Studio kill switch (SOCIAL_AUTONOMOUS_STUDIO_ENABLED) must
// disable the WHOLE feature, not just the autonomous cron. Guard every studio
// endpoint that writes to the DB or spends image credits so flipping the switch
// off is a true single-point kill — manual admin writes included. Read-only
// preview/context/list endpoints stay open (no DB write, no image render).
function requireStudioEnabled(req, res, next) {
  if (!SocialContentStudio.AUTONOMOUS_FLAGS.enabled) {
    return res.status(503).json({
      error: 'Social Content Studio is disabled',
      detail: 'Set SOCIAL_AUTONOMOUS_STUDIO_ENABLED=true to enable studio writes.',
    });
  }
  next();
}

// GET /status — platform connection status + feature flags
router.get('/status', async (req, res, next) => {
  try {
    const paused = await isPausedByAdmin();
    const linkedinStatus = await linkedin.getStatus();
    res.json({
      platforms: {
        facebook: { configured: !!process.env.FACEBOOK_ACCESS_TOKEN, enabled: SOCIAL_FLAGS.facebookEnabled, pageId: process.env.FACEBOOK_PAGE_ID || '' },
        instagram: { configured: !!process.env.FACEBOOK_ACCESS_TOKEN, enabled: SOCIAL_FLAGS.instagramEnabled, accountId: process.env.INSTAGRAM_ACCOUNT_ID || '' },
        linkedin: { configured: linkedinStatus.configured, connected: linkedinStatus.connected, enabled: SOCIAL_FLAGS.linkedinEnabled, companyId: linkedinStatus.companyId || '' },
        gbp: { configured: true, enabled: SOCIAL_FLAGS.gbpEnabled, locations: 4 },
        gemini: { configured: !!process.env.GEMINI_API_KEY },
        ai: { configured: !!process.env.ANTHROPIC_API_KEY },
      },
      automation: {
        enabled: SOCIAL_FLAGS.automationEnabled,
        paused,
        dryRun: SOCIAL_FLAGS.dryRun,
        rssAutopublish: SOCIAL_FLAGS.rssAutopublish,
        scheduledPosts: SOCIAL_FLAGS.scheduledPosts,
        newsletterAutoshare: SOCIAL_FLAGS.newsletterAutoshare,
      },
      rssFeed: RSS_FEED_URL,
    });
  } catch (err) { next(err); }
});

// POST /pause — toggle admin pause
router.post('/pause', async (req, res, next) => {
  try {
    const { paused } = req.body;
    const value = paused ? 'true' : 'false';
    const existing = await db('system_settings').where('key', 'social_automation_paused').first();
    if (existing) {
      await db('system_settings').where('key', 'social_automation_paused').update({ value, updated_at: new Date() });
    } else {
      await db('system_settings').insert({ key: 'social_automation_paused', value, updated_at: new Date() });
    }
    logger.info(`[social] Automation ${paused ? 'paused' : 'resumed'} by admin`);
    res.json({ paused: !!paused });
  } catch (err) { next(err); }
});

// GET /rss — fetch latest RSS items
router.get('/rss', async (req, res, next) => {
  try {
    // Always the fixed blog feed: a caller-supplied ?url= is ignored so this
    // endpoint can never fetch an arbitrary destination.
    const items = await SocialMediaService.getRSSItems(RSS_FEED_URL);
    // Mark which have been posted
    for (const item of items) {
      const posted = await db('social_media_posts').where({ source_url: normalizeUrl(item.link) || item.link }).first();
      item.posted = !!posted;
      item.postId = posted?.id;
    }
    res.json({ items, feedUrl: RSS_FEED_URL });
  } catch (err) { next(err); }
});

// POST /preview — generate AI content preview for all platforms
router.post('/preview', async (req, res, next) => {
  try {
    const { title, description, link } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });
    const content = await SocialMediaService.previewContent({ title, description, link });
    res.json(content);
  } catch (err) { next(err); }
});

// GET /campaign-builder/context — source facts for local GBP/social campaigns
router.get('/campaign-builder/context', async (req, res, next) => {
  try {
    const context = await SocialContentStudio.getCampaignContext({
      topic: req.query.topic,
      city: req.query.city,
      service: req.query.service,
    });
    res.json(context);
  } catch (err) { next(err); }
});

// POST /campaign-builder/preview — template-grade campaign drafts
router.post('/campaign-builder/preview', async (req, res, next) => {
  try {
    const result = await SocialContentStudio.previewCampaign(req.body || {});
    res.json(result);
  } catch (err) { next(err); }
});

// POST /campaign-builder/save — save generated campaign as a social draft
router.post('/campaign-builder/save', requireStudioEnabled, async (req, res, next) => {
  try {
    const result = await SocialContentStudio.saveCampaignDraft(req.body || {});
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
});

// GET /autonomous/status — social content studio autonomous mode state
router.get('/autonomous/status', async (req, res, next) => {
  try {
    const status = await SocialContentStudio.autonomousStatus();
    res.json(status);
  } catch (err) { next(err); }
});

// GET /autonomous/runs — audit trail for autonomous social studio attempts
router.get('/autonomous/runs', async (req, res, next) => {
  try {
    const result = await SocialContentStudio.listAutonomousRuns({
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /autonomous/run — force or test an autonomous social run
router.post('/autonomous/run', requireStudioEnabled, async (req, res, next) => {
  try {
    const result = await SocialContentStudio.runAutonomous({
      force: req.body?.force === true,
      mode: req.body?.mode,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /autonomous/runs/:id/approve — publish a pending draft run from the
// approval queue with the admin's chosen creative variant
router.post('/autonomous/runs/:id/approve', requireStudioEnabled, async (req, res, next) => {
  try {
    const result = await SocialContentStudio.approveAutonomousRun(req.params.id, {
      variantIndex: req.body?.variantIndex,
    });
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ success: true, published: result.published, dryRun: result.dryRun, publishResult: result.publishResult, run: result.run });
  } catch (err) { next(err); }
});

// POST /autonomous/runs/:id/reject — retire a pending draft run without
// publishing (feeds the creative engine's quality signal)
router.post('/autonomous/runs/:id/reject', requireStudioEnabled, async (req, res, next) => {
  try {
    const result = await SocialContentStudio.rejectAutonomousRun(req.params.id, {
      reason: req.body?.reason,
    });
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ success: true, run: result.run });
  } catch (err) { next(err); }
});

// GET /review-graphics — privacy-safe Google review graphic queue
router.get('/review-graphics', async (req, res, next) => {
  try {
    const result = await SocialContentStudio.listReviewGraphicCandidates({
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /review-graphics — create or update a review graphic draft
router.post('/review-graphics', requireStudioEnabled, async (req, res, next) => {
  try {
    const graphic = await SocialContentStudio.createReviewGraphic(req.body || {});
    res.json({ success: true, graphic });
  } catch (err) { next(err); }
});

// POST /review-graphics/:id/approve — post the graphic through the testimonial
// publish path; it is marked approved only after a real post
router.post('/review-graphics/:id/approve', requireStudioEnabled, async (req, res, next) => {
  try {
    const result = await SocialContentStudio.approveReviewGraphic(req.params.id);
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ success: true, published: result.published, dryRun: result.dryRun, publishResult: result.publishResult, graphic: result.graphic });
  } catch (err) { next(err); }
});

// GET /competitor-swipe — fastest-riser profiles and manual engagement captures
router.get('/competitor-swipe', async (req, res, next) => {
  try {
    const result = await SocialContentStudio.listCompetitorSwipeFile();
    res.json(result);
  } catch (err) { next(err); }
});

// POST /competitor-swipe/posts — manual competitor post engagement capture
router.post('/competitor-swipe/posts', requireStudioEnabled, async (req, res, next) => {
  try {
    const post = await SocialContentStudio.createCompetitorPost(req.body || {});
    res.json({ success: true, post });
  } catch (err) { next(err); }
});

// POST /publish — publish to all platforms
router.post('/publish', async (req, res, next) => {
  try {
    const { title, description, link, guid, imageUrl, customContent, channels, gbpLocationIds } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });
    const result = await SocialMediaService.publishToAll({
      title, description, link, guid, source: 'manual', imageUrl, customContent, channels, gbpLocationIds,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /publish-single — post to one platform
router.post('/publish-single', async (req, res, next) => {
  try {
    const { platform, title, description, link, content, imageUrl, locationId } = req.body;
    if (!platform) return res.status(400).json({ error: 'platform required' });
    const result = await SocialMediaService.postToSingle(platform, {
      title, description, link, content, imageUrl, locationId,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /check-rss — check RSS feed and auto-publish new items
router.post('/check-rss', async (req, res, next) => {
  try {
    // Fixed blog feed only; a body feedUrl is ignored (see GET /rss).
    const result = await SocialMediaService.checkAndPublish(RSS_FEED_URL, { manual: true });
    res.json(result);
  } catch (err) { next(err); }
});

const POST_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function requirePostId(req, res, next) {
  return POST_ID_RE.test(req.params.id) ? next() : res.status(404).json({ error: 'Post not found' });
}

// GET /posts — not posted, next and posted, for the Social page
router.get('/posts', async (req, res, next) => {
  try {
    res.json(await postQueue.listPosts({ offset: clampInt(req.query.offset, { min: 0, max: 100000, fallback: 0 }) }));
  } catch (err) { next(err); }
});

// POST /posts/:id/fix — { captions: { site: text }, scheduledFor? } on a post that did not go out
router.post('/posts/:id/fix', requirePostId, async (req, res, next) => {
  try {
    await postQueue.fixPost(req.params.id, req.body || {});
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /posts/:id/dismiss — leave a post that did not go out unposted
router.post('/posts/:id/dismiss', requirePostId, async (req, res, next) => {
  try {
    await postQueue.dismissPost(req.params.id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /history — post history
router.get('/history', async (req, res, next) => {
  try {
    const { limit = 50, page = 1, status } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const posts = await SocialMediaService.getHistory({ limit: parseInt(limit), offset, status });
    const [{ count: total }] = await db('social_media_posts').count('* as count');
    res.json({ posts, total: parseInt(total), page: parseInt(page) });
  } catch (err) { next(err); }
});

// GET /stats — dashboard stats
router.get('/stats', async (req, res, next) => {
  try {
    const [totals] = await db('social_media_posts').select(
      db.raw("COUNT(*) as total"),
      db.raw("COUNT(*) FILTER (WHERE status = 'published') as published"),
      db.raw("COUNT(*) FILTER (WHERE status = 'failed') as failed"),
      db.raw("COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') as last_7d"),
      db.raw("COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') as last_30d")
    );
    res.json({
      total: parseInt(totals.total),
      published: parseInt(totals.published),
      failed: parseInt(totals.failed),
      last7d: parseInt(totals.last_7d),
      last30d: parseInt(totals.last_30d),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/social-media/analytics — aggregated analytics
// On-demand engagement sweep (same code + same lock as the 5:15 AM ET cron)
// — lets the owner backfill/verify without waiting for the tick. Answers as
// soon as the lease decision is known and lets the sweep finish in the
// background: a provider outage can hold a sweep for minutes (posts × 10s
// calls), past any proxy timeout, and a retried request must never start a
// second concurrent sweep. 202 = started, 409 = a sweep already holds the lease.
router.post('/engagement/sync', async (req, res, next) => {
  try {
    const { runExclusive } = require('../utils/cron-lock');
    const { syncRecentEngagement } = require('../services/social-engagement');
    const days = Number(req.body?.days);
    const lookbackDays = Number.isFinite(days) && days > 0 ? days : 30;

    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    // Readiness is signalled by the sweep itself AFTER its preflight (table
    // check + post query) — a sweep that dies before its first fetch
    // reaches the rejection handler below and answers 503, not 202.
    runExclusive('social-engagement-ingest', () => syncRecentEngagement({
      lookbackDays,
      onStart: () => markStarted({ ok: true }),
    }))
      .then((result) => {
        if (result?.skipped) markStarted({ ok: false, reason: result.reason });
        else logger.info(`[social-engagement] manual sweep done: ${JSON.stringify(result)}`);
      })
      .catch((err) => {
        markStarted({ ok: false, reason: 'error', message: err.message });
        logger.error(`[social-engagement] manual sweep failed: ${err.message}`);
      });

    const outcome = await started;
    if (outcome.ok) return res.status(202).json({ started: true, lookbackDays });
    // Contention is the only "try again" case; a lost DB connection or a
    // sweep that died before its first fetch is an operational failure.
    if (outcome.reason === 'lease_held') {
      return res.status(409).json({ started: false, error: 'an engagement sweep is already running — try again in a few minutes' });
    }
    return res.status(503).json({ started: false, error: `engagement sweep could not start (${outcome.reason})` });
  } catch (err) {
    next(err);
  }
});

// Per-platform tally for one post. Each entry is classified from its own
// outcome when it is a result object ({platform, success|error|skipped}); a
// plain channel string (draft/scheduled rows) or an outcome-less marker falls
// back to the parent post status. No platform info uses a generic bucket.
function tallyPlatforms(byPlatform, post, platformList) {
  const entries = platformList.length > 0
    ? platformList.map(p => (typeof p === 'string'
      ? { name: p, outcome: null }
      : { name: p?.platform || 'unknown', outcome: platformEntryOutcome(p) }))
    : [{ name: 'unknown', outcome: null }];
  for (const { name, outcome } of entries) {
    if (!byPlatform[name]) {
      byPlatform[name] = { total: 0, success: 0, failed: 0, skipped: 0, draft: 0, scheduled: 0 };
    }
    const bucket = byPlatform[name];
    bucket.total++;
    const key = outcome || { published: 'success', failed: 'failed', draft: 'draft', scheduled: 'scheduled' }[post.status];
    if (key) bucket[key]++;
  }
}

router.get('/analytics', async (req, res, next) => {
  try {
    // Posts grouped by platform (cap at 2000 most-recent to avoid unbounded scans)
    const posts = await db('social_media_posts').orderBy('created_at', 'desc').limit(2000);

    const byPlatform = {};
    const weeklyBuckets = {};

    for (const post of posts) {
      const platforms = post.platforms_posted || [];
      const platformList = Array.isArray(platforms) ? platforms : (typeof platforms === 'string' ? JSON.parse(platforms) : []);

      tallyPlatforms(byPlatform, post, platformList);

      // Weekly trend — bucket by ISO week
      const created = new Date(post.created_at);
      const weekStart = new Date(created);
      weekStart.setDate(weekStart.getDate() - weekStart.getDay());
      const weekKey = weekStart.toISOString().split('T')[0];
      if (!weeklyBuckets[weekKey]) weeklyBuckets[weekKey] = { week: weekKey, total: 0, published: 0, failed: 0 };
      weeklyBuckets[weekKey].total++;
      if (post.status === 'published') weeklyBuckets[weekKey].published++;
      if (post.status === 'failed') weeklyBuckets[weekKey].failed++;
    }

    // Calculate overall stats
    const totalPosts = posts.length;
    const published = posts.filter(p => p.status === 'published').length;
    const successRate = totalPosts > 0 ? Math.round((published / totalPosts) * 100) : 0;

    // Posts per week (last 12 weeks)
    const twelveWeeksAgo = Date.now() - 12 * 7 * 86400000;
    const recentPosts = posts.filter(p => new Date(p.created_at).getTime() > twelveWeeksAgo);
    const postsPerWeek = recentPosts.length > 0 ? parseFloat((recentPosts.length / 12).toFixed(1)) : 0;

    // Most active platform
    let mostActivePlatform = null;
    let maxCount = 0;
    for (const [platform, stats] of Object.entries(byPlatform)) {
      if (stats.total > maxCount) { maxCount = stats.total; mostActivePlatform = platform; }
    }

    // Top posts: ranked by ingested engagement when the sync has data
    // (social-engagement.js), else the most recent published (the pre-ingest
    // behaviour — keeps the tab populated before the flag is on).
    const publishedPosts = posts.filter(p => p.status === 'published');
    // engagementByPost already returns {} for a missing table; any other
    // failure (schema drift, DB outage) propagates to the error handler
    // rather than masquerading as "no engagement data".
    const engagement = await require('../services/social-engagement')
      .engagementByPost(publishedPosts.map(p => p.id));
    const withEngagement = Object.keys(engagement).length;
    // Measured posts first (by score), then the unmeasured published posts
    // (newer than the last sweep, failed fetches, GBP/LinkedIn-only) in
    // recency order — the list never shrinks below ten just because the
    // ingest hasn't reached a post.
    const ranked = withEngagement
      ? [
        ...publishedPosts.filter(p => engagement[p.id]).sort((a, b) => engagement[b.id].score - engagement[a.id].score),
        ...publishedPosts.filter(p => !engagement[p.id]),
      ]
      : publishedPosts;
    const topPosts = ranked
      .slice(0, 10)
      .map(p => ({
        id: p.id,
        title: postQueue.headlineOf(p),
        platforms: p.platforms_posted,
        // Same fallback the ingest sweep uses: tech-authored audit rows
        // publish without a published_at stamp.
        publishedAt: p.published_at || p.created_at,
        sourceUrl: p.source_url,
        engagement: engagement[p.id] || null,
      }));

    const weeklyTrend = Object.values(weeklyBuckets)
      .sort((a, b) => a.week.localeCompare(b.week))
      .slice(-12);

    const youtubeUploads = await youtubeApi.listUploadTimes({ days: (WEEKS + 1) * 7 });

    res.json({
      byPlatform,
      weeklyTrend,
      weeklyPosts: weeklyPosts(posts, youtubeUploads),
      topPosts,
      summary: {
        totalPosts,
        published,
        successRate,
        postsPerWeek,
        mostActivePlatform,
        engagementRanked: withEngagement > 0,
        engagementSyncedPosts: withEngagement,
      },
    });
  } catch (err) { next(err); }
});

// GET /health — credential health for social media platforms (cached 5 min)
let healthCache = null;
let healthCacheAt = 0;
const HEALTH_CACHE_TTL = 5 * 60 * 1000;

router.get('/health', async (req, res, next) => {
  try {
    const now = Date.now();
    if (healthCache && (now - healthCacheAt) < HEALTH_CACHE_TTL && !req.query.force) {
      return res.json(healthCache);
    }

    const tokenHealth = require('../services/token-health');
    // 'gemini' matches the /status gemini card directly (checkGemini → platform 'gemini').
    const platforms = ['facebook', 'instagram', 'linkedin', 'gemini', 'gbp_lwr', 'gbp_parrish', 'gbp_sarasota', 'gbp_venice'];
    const results = [];
    for (const p of platforms) {
      const r = await tokenHealth.checkSingle(p);
      results.push({ ...r, lastCheckedAt: new Date().toISOString() });
    }
    // The Social Media page's 'ai' card maps to Anthropic; checkAnthropic reports
    // platform 'anthropic', so relabel it to 'ai' to match the card key (otherwise
    // the card stays "Unknown" with no matching credential).
    const aiRes = await tokenHealth.checkSingle('anthropic');
    if (aiRes) results.push({ ...aiRes, platform: 'ai', lastCheckedAt: new Date().toISOString() });

    healthCache = { credentials: results, checkedAt: new Date().toISOString() };
    healthCacheAt = now;

    res.json(healthCache);
  } catch (err) { next(err); }
});

// GET /alerts — active social media alerts
router.get('/alerts', async (req, res, next) => {
  try {
    const row = await db('system_settings')
      .where('key', 'social_consecutive_failures_alert')
      .first();
    if (row) {
      const alert = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      res.json({ alert, active: true });
    } else {
      res.json({ alert: null, active: false });
    }
  } catch (err) { next(err); }
});

// DELETE /alerts — dismiss social media alert
router.delete('/alerts', async (req, res, next) => {
  try {
    await db('system_settings')
      .where('key', 'social_consecutive_failures_alert')
      .del();
    res.json({ dismissed: true });
  } catch (err) { next(err); }
});

function clampInt(raw, { min, max, fallback }) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Math.trunc(Number(raw));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

const YOUTUBE_PASSTHROUGH_STATUSES = new Set([400, 403, 404, 409, 502]);

// GET /youtube/overview — OAuth/gate status, eligible field clips, and optional channel stats
router.get('/youtube/overview', async (req, res) => {
  const limit = clampInt(req.query.limit, { min: 1, max: 50, fallback: 20 });
  const days = clampInt(req.query.days, { min: 1, max: 90, fallback: 28 });

  const configured = youtubeApi.isYouTubeConfigured();
  const uploadGateLive = isYouTubeAutoPostLive();

  let eligibleClips = [];
  try {
    eligibleClips = await youtubeApi.listEligibleFieldClips({ limit });
  } catch (err) {
    logger.warn(`[social-youtube] eligible clips query failed: ${youtubeApi.redactSecrets(err?.message || String(err))}`);
    eligibleClips = [];
  }

  let stats = null;
  let statsError = null;
  if (configured) {
    try {
      stats = await youtubeApi.fetchYouTubeChannelStats({ days });
    } catch (err) {
      const safeErr = youtubeApi.redactSecrets(err?.message || 'Failed to load YouTube channel stats');
      logger.warn(`[social-youtube] channel stats fetch failed: ${safeErr}`);
      statsError = safeErr;
    }
  }

  return res.json({
    configured,
    uploadGateLive,
    stats,
    statsError,
    eligibleClips,
  });
});

// POST /youtube/upload/:momentId — upload an approved field clip when GATE_YOUTUBE_AUTO_POST is live
router.post('/youtube/upload/:momentId', async (req, res) => {
  if (!isYouTubeAutoPostLive()) {
    return res.status(200).json({ uploaded: false, skipped: 'gate_off' });
  }

  const momentId = String(req.params.momentId || '').trim();
  if (!momentId) {
    return res.status(400).json({ error: 'momentId is required', code: 'MOMENT_ID_REQUIRED' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { title, description, tags, privacyStatus } = body;

  const complianceFields = [
    ...(typeof title === 'string' && title.trim() ? [{ field: 'title', text: title }] : []),
    ...(typeof description === 'string' && description.trim() ? [{ field: 'description', text: description }] : []),
    ...(Array.isArray(tags)
      ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => ({ field: 'tags', text: t }))
      : []),
  ];
  const complianceViolations = [];
  for (const { field, text } of complianceFields) {
    const check = SocialMediaService.validateContent(text, 'youtube');
    if (check && !check.valid) {
      for (const issue of check.issues || []) {
        complianceViolations.push(`${field}: ${issue}`);
      }
    }
  }
  if (complianceViolations.length > 0) {
    return res.status(400).json({
      error: youtubeApi.redactSecrets(`YouTube metadata failed compliance check: ${complianceViolations.join('; ')}`),
      code: 'METADATA_COMPLIANCE_REJECTED',
      issues: complianceViolations,
    });
  }

  try {
    const result = await youtubeApi.uploadShortClip({
      momentId,
      title,
      description,
      tags,
      privacyStatus,
    });
    return res.json(result);
  } catch (err) {
    const safeError = youtubeApi.redactSecrets(err?.message || 'YouTube upload failed');
    let statusCode = 500;
    if (YOUTUBE_PASSTHROUGH_STATUSES.has(err?.statusCode)) {
      statusCode = err.statusCode;
    } else if (err?.code && String(err.code).startsWith('METADATA_')) {
      statusCode = 400;
    } else if (err?.authRejected || Number(err?.statusCode) >= 500) {
      statusCode = 502;
    }
    return res.status(statusCode).json({
      error: safeError,
      ...(err?.code ? { code: err.code } : {}),
    });
  }
});

module.exports = router;
