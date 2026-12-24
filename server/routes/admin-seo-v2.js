const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const SearchConsole = require('../services/seo/search-console-v2');
const SEOAdvisor = require('../services/seo/seo-advisor');
const logger = require('../services/logger');
const { etDateString, addETDays, validCalendarDate } = require('../utils/datetime-et');

const PIN_COORDINATE_RE = /^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?(,\s*\d+(\.\d+)?)?$/;

router.use(adminAuthenticate, requireAdmin);

function normalizeDomain(value) {
  if (!value) return null;
  return String(value)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

function applyDomainFilter(query, domain) {
  const normalized = normalizeDomain(domain);
  return normalized ? query.where('domain', normalized) : query;
}

// =========================================================================
// GSC DASHBOARD — sitewide metrics
// =========================================================================

// GET /api/admin/seo/dashboard?period=28&domain=bradentonflpestcontrol.com
router.get('/dashboard', async (req, res, next) => {
  try {
    const periodDays = parseInt(req.query.period || 28);
    const domain = req.query.domain || null;
    const summary = await SearchConsole.getPerformanceSummary(periodDays, domain);
    res.json(summary);
  } catch (err) { next(err); }
});

// GET /api/admin/seo/weekly-clicks
router.get('/weekly-clicks', async (req, res, next) => {
  try {
    res.json({ weeks: await require('../services/seo/weekly-clicks').weeklyClicks() });
  } catch (err) { next(err); }
});

// =========================================================================
// QUERIES
// =========================================================================

// GET /api/admin/seo/queries?period=28&branded=false&service=pest&city=bradenton
router.get('/queries', async (req, res, next) => {
  try {
    const { period = 28, branded, service, city, domain, sort = 'clicks', limit = 100 } = req.query;
    const since = etDateString(addETDays(new Date(), -parseInt(period)));

    let query = applyDomainFilter(db('gsc_queries')
      .where('date', '>=', since)
      .select('query', 'is_branded', 'service_category', 'city_target', 'intent_type')
      .sum('clicks as clicks')
      .sum('impressions as impressions')
      .avg('position as avg_position')
      .groupBy('query', 'is_branded', 'service_category', 'city_target', 'intent_type'), domain);

    if (branded === 'true') query = query.where('is_branded', true);
    if (branded === 'false') query = query.where('is_branded', false);
    if (service) query = query.where('service_category', service);
    if (city) query = query.where('city_target', city);

    const safeSort = ['clicks', 'impressions', 'position'].includes(sort) ? sort : 'clicks';
    const rows = await query.orderBy(safeSort === 'position' ? 'avg_position' : safeSort, safeSort === 'position' ? 'asc' : 'desc').limit(parseInt(limit));

    res.json({
      queries: rows.map(r => ({
        ...r,
        clicks: parseInt(r.clicks),
        impressions: parseInt(r.impressions),
        avg_position: parseFloat(parseFloat(r.avg_position).toFixed(1)),
        ctr: parseInt(r.impressions) > 0 ? Math.round((parseInt(r.clicks) / parseInt(r.impressions)) * 10000) / 100 : 0,
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// RANKINGS MONITOR — per-page position before/now + change annotations
// =========================================================================

// GET /api/admin/seo/rankings-monitor?period=90&domain=&type=&limit=200
//
// Current window (last `period` ET days) vs the equal prior window, per
// canonical page URL, with META/CONTENT/LINKS/SCHEMA chips joined from the
// content-engine and SEO-action history. Read-only.
router.get('/rankings-monitor', async (req, res, next) => {
  try {
    const RankingsMonitor = require('../services/seo/rankings-monitor');
    const period = Math.min(Math.max(parseInt(req.query.period, 10) || 90, 7), 180);
    const result = await RankingsMonitor.build({
      periodDays: period,
      domain: normalizeDomain(req.query.domain) || null,
      type: req.query.type || null,
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// PAGES
// =========================================================================

// GET /api/admin/seo/pages?period=28&type=city
router.get('/pages', async (req, res, next) => {
  try {
    const { period = 28, type, service, city, domain, sort = 'clicks', limit = 50 } = req.query;
    const since = etDateString(addETDays(new Date(), -parseInt(period)));

    let query = applyDomainFilter(db('gsc_pages')
      .where('date', '>=', since)
      .select('page_url', 'page_type', 'service_category', 'city_target')
      .sum('clicks as clicks')
      .sum('impressions as impressions')
      .avg('position as avg_position')
      .groupBy('page_url', 'page_type', 'service_category', 'city_target'), domain);

    if (type) query = query.where('page_type', type);
    if (service) query = query.where('service_category', service);
    if (city) query = query.where('city_target', city);

    const safeSort = ['clicks', 'impressions', 'position'].includes(sort) ? sort : 'clicks';
    const rows = await query.orderBy(safeSort === 'position' ? 'avg_position' : safeSort, safeSort === 'position' ? 'asc' : 'desc').limit(parseInt(limit));

    res.json({
      pages: rows.map(r => ({
        ...r,
        clicks: parseInt(r.clicks),
        impressions: parseInt(r.impressions),
        avg_position: parseFloat(parseFloat(r.avg_position).toFixed(1)),
        ctr: parseInt(r.impressions) > 0 ? Math.round((parseInt(r.clicks) / parseInt(r.impressions)) * 10000) / 100 : 0,
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// CORE WEB VITALS
// =========================================================================

// GET /api/admin/seo/cwv
router.get('/cwv', async (req, res, next) => {
  try {
    const cwv = await db('gsc_core_web_vitals')
      .orderBy('date', 'desc')
      .limit(20);

    // Summarize by device
    const byDevice = {};
    for (const c of cwv) {
      const d = c.device || 'unknown';
      if (!byDevice[d]) byDevice[d] = [];
      byDevice[d].push(c);
    }

    res.json({ cwv, byDevice });
  } catch (err) { next(err); }
});

// =========================================================================
// INDEXING ISSUES
// =========================================================================

// GET /api/admin/seo/indexing
router.get('/indexing', async (req, res, next) => {
  try {
    const issues = await db('gsc_indexing_issues')
      .orderBy('last_seen', 'desc');

    const active = issues.filter(i => i.status === 'active');
    const resolved = issues.filter(i => i.status === 'resolved');

    res.json({ active, resolved, totalActive: active.length });
  } catch (err) { next(err); }
});

// =========================================================================
// GBP PERFORMANCE
// =========================================================================

// GET /api/admin/seo/gbp?period=28
router.get('/gbp', async (req, res, next) => {
  try {
    const period = parseInt(req.query.period || 28);
    const since = etDateString(addETDays(new Date(), -period));

    const rows = await db('gbp_performance_daily').where('date', '>=', since);

    // By location
    const byLocation = {};
    for (const r of rows) {
      const loc = r.location_name || r.location_id;
      if (!byLocation[loc]) byLocation[loc] = { calls: 0, websiteClicks: 0, directionRequests: 0, bookings: 0, searchViews: 0, mapsViews: 0, photoViews: 0, days: 0 };
      byLocation[loc].calls += r.calls || 0;
      byLocation[loc].websiteClicks += r.website_clicks || 0;
      byLocation[loc].directionRequests += r.direction_requests || 0;
      byLocation[loc].bookings += r.bookings || 0;
      byLocation[loc].searchViews += r.search_views || 0;
      byLocation[loc].mapsViews += r.maps_views || 0;
      byLocation[loc].photoViews += r.photo_views || 0;
      byLocation[loc].days++;
    }

    // Daily trend
    const daily = {};
    for (const r of rows) {
      const d = typeof r.date === 'string' ? r.date.split('T')[0] : new Date(r.date).toISOString().split('T')[0];
      if (!daily[d]) daily[d] = { date: d, calls: 0, websiteClicks: 0, directionRequests: 0 };
      daily[d].calls += r.calls || 0;
      daily[d].websiteClicks += r.website_clicks || 0;
      daily[d].directionRequests += r.direction_requests || 0;
    }

    res.json({
      byLocation,
      daily: Object.values(daily).sort((a, b) => a.date.localeCompare(b.date)),
      totalDays: period,
    });
  } catch (err) { next(err); }
});

// =========================================================================
// SEO ADVISOR
// =========================================================================

// GET /api/admin/seo/sync-health — diagnostics for Advisor/GSC/GBP data.
router.get('/sync-health', async (req, res, next) => {
  try {
    let WAVES_LOCATIONS = [];
    try {
      ({ WAVES_LOCATIONS } = require('../config/locations'));
    } catch (err) {
      logger.warn(`[seo] Could not load locations for sync health: ${err.message}`);
    }

    const probe = async (table, dateCol = 'date') => {
      try {
        const [{ count }] = await db(table).count('* as count');
        const latest = await db(table).max(`${dateCol} as max`).first();
        return { ok: true, count: parseInt(count || 0, 10), lastDate: latest?.max || null };
      } catch (e) {
        return { ok: false, count: 0, lastDate: null, error: e.message };
      }
    };

    const gscDaily = await probe('gsc_performance_daily', 'date');
    const gscQueries = await probe('gsc_queries', 'date');
    const gbpDaily = await probe('gbp_performance_daily', 'date');

    const gbpLocations = await Promise.all(WAVES_LOCATIONS.map(async (loc) => {
      const envVar = loc.googleRefreshTokenEnv;
      const envSuffix = envVar?.replace(/^GBP_REFRESH_TOKEN_/, '');
      const configured = !!(
        envSuffix &&
        process.env[`GBP_CLIENT_ID_${envSuffix}`] &&
        process.env[`GBP_CLIENT_SECRET_${envSuffix}`] &&
        process.env[envVar]
      );
      let lastDate = null;
      let rowCount = 0;
      if (gbpDaily.ok) {
        try {
          const row = await db('gbp_performance_daily')
            .where({ location_id: loc.id })
            .max('date as max')
            .first();
          lastDate = row?.max || null;
          const [{ count }] = await db('gbp_performance_daily')
            .where({ location_id: loc.id })
            .count('* as count');
          rowCount = parseInt(count || 0, 10);
        } catch { /* keep default health values */ }
      }
      return {
        id: loc.id,
        name: loc.name,
        envVar,
        configured,
        rowCount,
        lastDate,
      };
    }));

    const staleDays = (dateStr) => {
      if (!dateStr) return null;
      const d = new Date(dateStr);
      if (Number.isNaN(d.getTime())) return null;
      return Math.floor((Date.now() - d.getTime()) / 86400000);
    };

    res.json({
      gsc: {
        configured: !!process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
        daily: gscDaily,
        queries: gscQueries,
        staleDays: staleDays(gscDaily.lastDate),
      },
      gbp: {
        daily: gbpDaily,
        locations: gbpLocations,
        anyConfigured: gbpLocations.some((l) => l.configured),
      },
      checkedAt: new Date().toISOString(),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/seo/advisor — latest report
router.get('/advisor', async (req, res, next) => {
  try {
    const report = await db('seo_advisor_reports').orderBy('date', 'desc').orderBy('created_at', 'desc').first();
    if (!report) return res.json({ report: null });
    res.json({
      report: {
        ...report,
        report_data: typeof report.report_data === 'string' ? JSON.parse(report.report_data) : report.report_data,
      },
    });
  } catch (err) { next(err); }
});

// GET /api/admin/seo/advisor/history
router.get('/advisor/history', async (req, res, next) => {
  try {
    const reports = await db('seo_advisor_reports')
      .orderBy('date', 'desc')
      .limit(12)
      .select('id', 'date', 'grade', 'recommendation_count', 'opportunity_count', 'alert_count', 'created_at');
    res.json({ reports });
  } catch (err) { next(err); }
});

// POST /api/admin/seo/advisor/generate — manually trigger
router.post('/advisor/generate', requireAdmin, async (req, res, next) => {
  try {
    const report = await SEOAdvisor.generateWeeklyReport();
    res.json({ report });
  } catch (err) { next(err); }
});

// =========================================================================
// SYNC
// =========================================================================

// POST /api/admin/seo/sync — manually trigger GSC data sync
router.post('/sync', requireAdmin, async (req, res, next) => {
  try {
    const domain = req.body.domain || null;
    const result = await SearchConsole.syncDailyData(req.body.daysBack || 7, domain);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/seo/sync-gbp — manually trigger GBP performance sync
router.post('/sync-gbp', requireAdmin, async (req, res, next) => {
  try {
    const GoogleBusiness = require('../services/google-business');
    const result = await GoogleBusiness.syncPerformanceDaily(req.body.daysBack || 30);
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// PAGE 2 OPPORTUNITIES — queries in positions 4–15
// =========================================================================

// GET /api/admin/seo/opportunities?period=28
router.get('/opportunities', async (req, res, next) => {
  try {
    const period = parseInt(req.query.period || 28);
    const domain = req.query.domain || null;
    const since = etDateString(addETDays(new Date(), -period));

    const rows = await applyDomainFilter(db('gsc_queries')
      .where('date', '>=', since)
      .where('is_branded', false), domain)
      .select('query', 'service_category', 'city_target')
      .sum('clicks as clicks')
      .sum('impressions as impressions')
      .avg('position as avg_position')
      .groupBy('query', 'service_category', 'city_target')
      .havingRaw('avg(position) >= 4 AND avg(position) <= 15')
      .orderBy('impressions', 'desc')
      .limit(30);

    res.json({
      opportunities: rows.map(r => ({
        query: r.query,
        clicks: parseInt(r.clicks),
        impressions: parseInt(r.impressions),
        position: parseFloat(parseFloat(r.avg_position).toFixed(1)),
        service: r.service_category,
        city: r.city_target,
        potentialClicks: Math.round(parseInt(r.impressions) * 0.08), // ~8% CTR if on page 1
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// SEO COMMAND CENTER — Rank Tracking, SERP, Backlinks, QA, Decay, Citations
// All gated behind GATE_SEO_INTELLIGENCE
// =========================================================================

const RankTracker = require('../services/seo/rank-tracker');
const SERPAnalyzer = require('../services/seo/serp-analyzer');
const BacklinkMonitor = require('../services/seo/backlink-monitor');
const GscLinksImporter = require('../services/seo/gsc-links-importer');
const AIOverviewTracker = require('../services/seo/ai-overview-tracker');
const ContentQA = require('../services/seo/content-qa');
const CannibalizationDetector = require('../services/seo/cannibalization');
const ContentDecayDetector = require('../services/seo/content-decay');
const RefreshAudit = require('../services/seo/refresh-audit');
const CitationAuditor = require('../services/seo/citation-auditor');
const ConversionFunnel = require('../services/seo/conversion-funnel');
const SiteRollup = require('../services/seo/site-rollup');
const GeoGrid = require('../services/seo/geo-grid-tracker');
const GeoGridNamedSearches = require('../services/seo/geo-grid-named-searches');
const { geoGridToCSV } = require('../services/csv-generators');
const { isEnabled } = require('../config/feature-gates');
const { isEntityQuestion } = require('../services/seo/aeo-entity-facts');
// Benchmark questions are keyed by their exact prompt too (the dashboard's
// fixed cohort and the aeo_question_gap miner both match on it), so their
// text is frozen like the entity cohort's; a new prompt is a new version.
const BENCHMARK_PROMPTS = new Set(require('../data/aeo-benchmark-v1.json').questions.map((q) => q.query));

// Geo-grid map-pack tracker (Pillar 3). Needs BOTH the feature gate AND the SEO
// master gate (DataForSEO calls are blocked by seoIntelligence) — report ungated
// only when both are on, else a "scan" would silently record nothing.
function geoGridGated() {
  return !isEnabled('geoGridTracking') || !isEnabled('seoIntelligence');
}

router.get('/geo-grid', async (req, res, next) => {
  try {
    const cfg = await GeoGrid.config();
    const available = await db('geo_grid_ranks')
      .select('office_id', 'keyword')
      .max('scan_date as scan_date')
      .groupBy('office_id', 'keyword');
    res.json({ ...cfg, gated: geoGridGated(), scanning: await GeoGrid.isScanRunning(), available });
  } catch (err) { next(err); }
});

router.get('/geo-grid/heatmap', async (req, res, next) => {
  try {
    const { office, keyword } = req.query;
    if (!office || !keyword) return res.status(400).json({ error: 'office and keyword are required' });
    res.json(await GeoGrid.getHeatmap(office, keyword));
  } catch (err) { next(err); }
});

// The eight-search scoreboard: four priority cities × pest and lawn, read from
// stored scans (no DataForSEO call).
router.get('/geo-grid/named-searches', async (req, res, next) => {
  try {
    res.json(await GeoGridNamedSearches.getNamedSearches());
  } catch (err) { next(err); }
});

router.post('/geo-grid/run', requireAdmin, async (req, res, next) => {
  try {
    if (geoGridGated()) return res.status(403).json({ error: 'geo-grid tracking is gated off (needs GATE_GEO_GRID=true and GATE_SEO_INTELLIGENCE=true)' });
    if (await GeoGrid.isScanRunning()) return res.json({ started: false, reason: 'in_progress' });
    const { officeId = null, keyword = null, gridSize = null } = req.body || {};
    // Fire-and-forget — a sweep is many slow live calls; the client polls the heatmap.
    // runScan() self-serializes cross-instance via runExclusive and clamps gridSize.
    void GeoGrid.runScan({ officeId, keyword, gridSize: gridSize || undefined })
      .then((r) => logger.info(`[geo-grid] manual run: ${JSON.stringify(r)}`))
      .catch((e) => logger.error(`[geo-grid] manual run failed: ${e.message}`));
    res.json({ started: true, officeId, keyword });
  } catch (err) { next(err); }
});

// Replace the operator keyword list (system_settings). 400 on empty/invalid.
router.post('/geo-grid/keywords', requireAdmin, async (req, res, next) => {
  try {
    const { keywords } = req.body || {};
    const saved = await GeoGrid.setKeywords(keywords);
    res.json({ keywords: saved });
  } catch (err) {
    if (/array|required/.test(err.message)) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// CSV export of the latest complete heat map for one office + keyword.
router.get('/geo-grid/export', requireAdmin, async (req, res, next) => {
  try {
    const { office, keyword } = req.query;
    if (!office || !keyword) return res.status(400).json({ error: 'office and keyword are required' });
    const { pins, scanDate } = await GeoGrid.getHeatmap(office, keyword);
    const csv = geoGridToCSV(pins, { office, keyword, scanDate });
    const safe = String(keyword).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="geo-grid-${office}-${safe}.csv"`);
    res.send(csv);
  } catch (err) { next(err); }
});

// Auto-seed SEO keywords if table is empty
const CITIES = ['Bradenton', 'Sarasota', 'Lakewood Ranch', 'Venice', 'Parrish', 'North Port', 'Port Charlotte'];
const SERVICES_LIST = ['pest control', 'lawn care', 'mosquito control', 'termite inspection', 'termite treatment', 'fire ant treatment', 'rodent control', 'tree and shrub care', 'lawn fertilization', 'mosquito spraying', 'exterminator', 'weed control'];
const PRIORITY_1 = [
  'pest control bradenton', 'pest control sarasota', 'pest control lakewood ranch',
  'lawn care bradenton', 'lawn care sarasota', 'mosquito control bradenton',
  'mosquito control sarasota', 'termite inspection bradenton', 'termite treatment sarasota',
  'lawn care lakewood ranch', 'pest control near me', 'exterminator bradenton',
  'fire ant treatment bradenton', 'rat control sarasota', 'tree spraying sarasota',
  'mosquito spraying lakewood ranch', 'pest control parrish fl', 'lawn fertilization bradenton',
  'pest control north port', 'termite inspection venice fl',
];

let _seoSeeded = false;
async function ensureSeoKeywords() {
  if (_seoSeeded) return;
  _seoSeeded = true;
  try {
    if (!(await db.schema.hasTable('seo_target_keywords'))) return;
    const { count } = await db('seo_target_keywords').count('* as count').first();
    if (parseInt(count) > 0) return;

    console.log('[seo] Auto-seeding target keywords...');
    let seeded = 0;
    for (const city of CITIES) {
      for (const service of SERVICES_LIST) {
        const keyword = `${service} ${city.toLowerCase()}`;
        const isPriority1 = PRIORITY_1.some(p => keyword.includes(p.replace(/ fl$/, '')));
        const target_url = RankTracker._private?.resolveTargetUrlForKeyword?.({ keyword, primary_city: city }) || null;
        await db('seo_target_keywords').insert({
          keyword, primary_city: city, service_category: service.replace(/\s+/g, '_'),
          target_url,
          priority: isPriority1 ? 1 : 2,
        }).catch(() => {});
        seeded++;
      }
    }
    const nearMe = ['pest control near me', 'exterminator near me', 'lawn care near me', 'mosquito control near me', 'termite inspection near me'];
    for (const kw of nearMe) {
      const target_url = RankTracker._private?.resolveTargetUrlForKeyword?.({ keyword: kw, primary_city: null }) || null;
      await db('seo_target_keywords').insert({
        keyword: kw, service_category: kw.split(' near')[0].replace(/\s+/g, '_'),
        target_url,
        priority: kw === 'pest control near me' ? 1 : 2,
      }).catch(() => {});
      seeded++;
    }

    // Seed competitors
    const COMPETITORS = [
      { name: 'Turner Pest Control', domain: 'turnerpest.com', market_area: 'SWFL' },
      { name: 'Hoskins Pest Control', domain: 'hoskinspest.com', market_area: 'SWFL' },
      { name: 'HomeTeam Pest Defense', domain: 'hometeampestdefense.com', market_area: 'National' },
      { name: 'Orkin', domain: 'orkin.com', market_area: 'National' },
      { name: 'Terminix', domain: 'terminix.com', market_area: 'National' },
      { name: 'Truly Nolen', domain: 'trulynolen.com', market_area: 'Regional' },
      { name: 'Nozzle Nolen', domain: 'nozzlenolen.com', market_area: 'Regional' },
      { name: 'ABC Home & Commercial', domain: 'abchomeandcommercial.com', market_area: 'Regional' },
    ];
    if (await db.schema.hasTable('seo_competitors')) {
      for (const comp of COMPETITORS) {
        await db('seo_competitors').insert(comp).catch(() => {});
      }
    }

    console.log(`[seo] Auto-seeded ${seeded} keywords + 8 competitors`);
  } catch (e) { console.error('[seo] Auto-seed error:', e.message); }
}

// Rankings
router.get('/rankings', async (req, res, next) => {
  try {
    await ensureSeoKeywords();
    const data = await RankTracker.getDashboard(parseInt(req.query.days || 7));
    res.json(data);
  } catch (err) { next(err); }
});

router.post('/rankings/track', requireAdmin, async (req, res, next) => {
  try {
    const result = await RankTracker.trackRanks(req.body.priority || null);
    res.json(result);
  } catch (err) { next(err); }
});

// SERP Analysis
router.get('/serp/:keywordId', async (req, res, next) => {
  try {
    const analysis = await db('seo_serp_analyses').where('keyword_id', req.params.keywordId).orderBy('analysis_date', 'desc').first();
    res.json({ analysis });
  } catch (err) { next(err); }
});

router.post('/serp/analyze', requireAdmin, async (req, res, next) => {
  try {
    const result = await SERPAnalyzer.analyzeKeyword(req.body.keywordId);
    res.json(result);
  } catch (err) { next(err); }
});

// Backlinks
router.get('/backlinks', async (req, res, next) => {
  try {
    const data = await BacklinkMonitor.getFullDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

router.post('/backlinks/scan', requireAdmin, async (req, res, next) => {
  try {
    // Snapshot rides inside the scan's exclusive section and only after a
    // complete scan (a lock-skipped or partial scan must not stamp the day).
    const result = await BacklinkMonitor.scan({ snapshot: true });
    // Honest status: 409 when another scan holds the lock, 502 when DataForSEO
    // returned nothing / an incomplete set (loss detection skipped), 500 when
    // the snapshot failed. Only a complete scan + snapshot is a 200.
    const status = !result || result.skipped ? 409
      : !result.scanComplete ? 502
      : result.snapshotOk === false ? 500
      : 200;
    res.status(status).json(result);
  } catch (err) { next(err); }
});

router.post('/backlinks/import-gsc-links', requireAdmin, async (req, res, next) => {
  try {
    const csv = req.body?.csv || req.body?.csvData || req.body?.data;
    if (!csv || typeof csv !== 'string') {
      return res.status(400).json({ error: 'csv body field is required' });
    }
    const apply = req.body.apply === false || req.body.apply === 'false' ? false : true;

    const result = await GscLinksImporter.importCsv(csv, {
      apply,
      defaultTargetUrl: req.body.defaultTargetUrl || null,
      sourceLabel: req.body.sourceLabel || 'gsc_links_export',
    });
    res.json(result);
  } catch (err) { next(err); }
});

router.post('/backlinks/disavow', requireAdmin, async (req, res, next) => {
  try {
    const result = await BacklinkMonitor.generateDisavow();
    res.json(result);
  } catch (err) { next(err); }
});

router.post('/backlinks/competitor-gaps', requireAdmin, async (req, res, next) => {
  try {
    const { domain } = req.body;
    if (!domain) return res.status(400).json({ error: 'Competitor domain required' });
    const result = await BacklinkMonitor.scanCompetitorGaps(domain);
    res.json(result);
  } catch (err) { next(err); }
});

router.post('/backlinks/llm-mentions', requireAdmin, async (req, res, next) => {
  try {
    const result = await BacklinkMonitor.checkLLMMentions();
    const mentions = await db('seo_llm_mentions').orderBy('check_date', 'desc').limit(20);
    res.json({ result, mentions });
  } catch (err) { next(err); }
});

// =========================================================================
// LLM MENTIONS — answer-engine visibility (AEO)
// =========================================================================

// GET /api/admin/seo/llm-mentions — share-of-voice dashboard
router.get('/llm-mentions', async (req, res, next) => {
  try {
    const prober = require('../services/seo/llm-mention-prober');
    const dashboard = await prober.getDashboard();
    // Owned cited-URL health is a separate signal (are the pages engines
    // cite still there?) — additive, never blocks the rest of the payload.
    try {
      const { getCitedUrlHealthDashboard } = require('../services/seo/owned-url-health');
      dashboard.citedUrlHealth = await getCitedUrlHealthDashboard();
    } catch (err) {
      logger.warn(`[llm-mentions] cited-URL health block failed: ${err.message}`);
      dashboard.citedUrlHealth = null;
    }
    // Third-party pages the engines cite, ranked page by page (cited-pages.js)
    // — additive like the health block above.
    try {
      const { loadCitedPages, loadPlacementRechecks } = require('../services/seo/cited-pages');
      const [{ since, scanned, pages }, placements] = await Promise.all([loadCitedPages(db, { limit: 25 }), loadPlacementRechecks(db)]);
      dashboard.citedPageRanking = { since, scanned, pages, placements };
    } catch (err) {
      logger.warn(`[llm-mentions] cited-pages block failed: ${err.message}`);
      dashboard.citedPageRanking = null;
    }
    res.json(dashboard);
  } catch (err) { next(err); }
});

// POST /api/admin/seo/llm-mentions/scan — manually trigger a probe pass
router.post('/llm-mentions/scan', requireAdmin, async (req, res, next) => {
  try {
    const prober = require('../services/seo/llm-mention-prober');
    const result = await prober.runDaily();
    res.json({ success: true, result });
  } catch (err) { next(err); }
});

// GET /api/admin/seo/llm-mentions/queries — managed query list
router.get('/llm-mentions/queries', async (req, res, next) => {
  try {
    const queries = await db('seo_llm_mention_queries').orderBy('created_at', 'asc');
    res.json({ queries });
  } catch (err) { next(err); }
});

// POST /api/admin/seo/llm-mentions/queries — add a query to probe
router.post('/llm-mentions/queries', requireAdmin, async (req, res, next) => {
  try {
    const { query, city, service } = req.body || {};
    if (!query || !String(query).trim()) {
      return res.status(400).json({ error: 'query is required' });
    }
    const [row] = await db('seo_llm_mention_queries')
      .insert({ query: String(query).trim(), city: city || null, service: service || null, active: true })
      .onConflict('query').merge({ active: true, city: city || null, service: service || null })
      .returning('*');
    res.json({ query: row });
  } catch (err) { next(err); }
});

// PATCH /api/admin/seo/llm-mentions/queries/:id — toggle active / edit
router.patch('/llm-mentions/queries/:id', requireAdmin, async (req, res, next) => {
  try {
    const patch = {};
    if (typeof req.body?.active === 'boolean') patch.active = req.body.active;
    if (typeof req.body?.query === 'string' && req.body.query.trim()) patch.query = req.body.query.trim();
    if ('city' in (req.body || {})) patch.city = req.body.city || null;
    if ('service' in (req.body || {})) patch.service = req.body.service || null;
    // AI Overview pinned captures (aio-pinned-capture.js): twice-daily full capture.
    const body = req.body || {};
    if ('pin_daily' in body) {
      if (typeof body.pin_daily !== 'boolean') return res.status(400).json({ error: 'pin_daily must be true or false' });
      patch.pin_daily = body.pin_daily;
    }
    if ('pin_until' in body) {
      if (body.pin_until == null || body.pin_until === '') patch.pin_until = null;
      else if (validCalendarDate(body.pin_until)) patch.pin_until = body.pin_until;
      else return res.status(400).json({ error: 'pin_until must be a YYYY-MM-DD date or null' });
    }
    if ('pin_location' in body) {
      const loc = typeof body.pin_location === 'string' ? body.pin_location.trim() : body.pin_location;
      if (loc == null || loc === '') patch.pin_location = null;
      // A place name, or "lat,lng[,radius_km]" (see serpLocation in dataforseo.js).
      else if (typeof loc === 'string' && loc.length <= 120 && (PIN_COORDINATE_RE.test(loc) || /[A-Za-z]/.test(loc))) patch.pin_location = loc;
      else return res.status(400).json({ error: 'pin_location must be a place name or "lat,lng[,radius_km]"' });
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing to update' });
    // Entity-cohort and benchmark rows are keyed by their exact prompt: the
    // text is frozen (toggle `active` instead; a new prompt is a new cohort
    // version).
    if (patch.query) {
      const current = await db('seo_llm_mention_queries').where('id', req.params.id).first('query');
      if (!current) return res.status(404).json({ error: 'not found' });
      if (patch.query !== current.query && (isEntityQuestion(current.query) || BENCHMARK_PROMPTS.has(current.query))) {
        return res.status(409).json({ error: 'entity cohort and benchmark question text is frozen; toggle active instead' });
      }
    }
    patch.updated_at = db.fn.now();
    const [row] = await db('seo_llm_mention_queries').where('id', req.params.id).update(patch).returning('*');
    if (!row) return res.status(404).json({ error: 'not found' });
    res.json({ query: row });
  } catch (err) { next(err); }
});

// GET /api/admin/seo/llm-mentions/captures?query_id=&days=&raw=1 — pinned AI
// Overview captures, newest first. raw_item (the full overview) only with raw=1.
const AIO_CAPTURE_COLUMNS = ['id', 'query_id', 'query', 'captured_at', 'pass', 'device', 'location', 'status',
  'answer_markdown', 'elements', 'aio_references', 'organic_top', 'paa', 'local_pack', 'check_url', 'se_datetime',
  'cost_usd', 'waves_cited'];
router.get('/llm-mentions/captures', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 90);
    let q = db('seo_aio_captures')
      .select(req.query.raw === '1' ? [...AIO_CAPTURE_COLUMNS, 'raw_item'] : AIO_CAPTURE_COLUMNS)
      .where('captured_at', '>=', db.raw("now() - (? * interval '1 day')", [days]));
    if (req.query.query_id) {
      const queryId = String(req.query.query_id);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(queryId)) return res.status(400).json({ error: 'query_id must be a uuid' });
      q = q.where('query_id', queryId);
    }
    res.json({ captures: await q.orderBy('captured_at', 'desc').limit(500) });
  } catch (err) { next(err); }
});

// AI Overview gap sweep (services/seo/aio-gap-sweep.js): one mobile SERP check
// per candidate search; the 10-minute scheduler job works the open run.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AIO_SWEEP_MAX_COST_USD = 25;
const AIO_SWEEP_MAX_CANDIDATES = 5000;

// POST /api/admin/seo/aio-sweep { maxCostUsd (<=25, default 10), minImpressions (default 20), max (<=5000, default 2500) }
// Each body field: the text it must match and its range. maxCostUsd is whole
// cents (max_cost_usd is stored to the cent); minImpressions has a floor of 10
// because one-off searches are the ones most likely to hold a name.
const AIO_SWEEP_FIELDS = [
  { key: 'maxCostUsd', re: /^\d+(\.\d{1,2})?$/, min: 1, max: AIO_SWEEP_MAX_COST_USD, error: `maxCostUsd must be whole cents from 1 to ${AIO_SWEEP_MAX_COST_USD}` },
  { key: 'minImpressions', re: /^\d+$/, min: 10, max: 1000000, error: 'minImpressions must be a whole number, 10 or more' },
  { key: 'max', re: /^\d+$/, min: 1, max: AIO_SWEEP_MAX_CANDIDATES, error: `max must be a whole number from 1 to ${AIO_SWEEP_MAX_CANDIDATES}` },
];
router.post('/aio-sweep', requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const opts = {};
    for (const f of AIO_SWEEP_FIELDS) {
      if (body[f.key] === undefined) continue;
      const raw = typeof body[f.key] === 'boolean' ? '' : String(body[f.key]).trim();
      const n = Number(raw);
      if (!f.re.test(raw) || n < f.min || n > f.max) return res.status(400).json({ error: f.error });
      opts[f.key] = n;
    }
    // The 10-minute processor runs only with both gates on; a run started
    // without it would sit open and block every later start.
    if (!isEnabled('seoIntelligence') || !isEnabled('cronJobs')) return res.status(409).json({ error: 'The sweep processor is off (seoIntelligence and cronJobs must both be on).' });
    const { startSweep } = require('../services/seo/aio-gap-sweep');
    try {
      res.status(201).json(await startSweep({ ...opts, trigger: 'manual' }));
    } catch (err) {
      if (err.code === 'AIO_SWEEP_OPEN') return res.status(409).json({ error: err.message });
      throw err;
    }
  } catch (err) { next(err); }
});

// GET /api/admin/seo/aio-sweep/runs — last 20 runs with row counts by status.
router.get('/aio-sweep/runs', async (req, res, next) => {
  try {
    const { listRuns } = require('../services/seo/aio-gap-sweep');
    res.json({ runs: await listRuns({ limit: 20 }) });
  } catch (err) { next(err); }
});

// GET /api/admin/seo/aio-sweep/:runId/gaps?limit= — shown overviews that do not cite Waves.
router.get('/aio-sweep/:runId/gaps', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.runId)) return res.status(400).json({ error: 'runId must be a uuid' });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
    const { rankGaps } = require('../services/seo/aio-gap-sweep');
    res.json(await rankGaps(req.params.runId, { limit }));
  } catch (err) { next(err); }
});

// POST /api/admin/seo/aio-sweep/:runId/cancel — stops an open run; rows already checked stay.
router.post('/aio-sweep/:runId/cancel', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.runId)) return res.status(400).json({ error: 'runId must be a uuid' });
    const { cancelSweep } = require('../services/seo/aio-gap-sweep');
    const run = await cancelSweep(req.params.runId);
    if (!run) return res.status(404).json({ error: 'No open run with that id' });
    res.json({ run });
  } catch (err) { next(err); }
});

// AI Overview
router.get('/ai-overview', async (req, res, next) => {
  try {
    await ensureSeoKeywords();
    const data = await AIOverviewTracker.getDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

// POST /api/admin/seo/ai-overview/scan — manually trigger AI Overview scan
router.post('/ai-overview/scan', requireAdmin, async (req, res, next) => {
  try {
    await ensureSeoKeywords();
    const result = await AIOverviewTracker.trackDaily();
    res.json({ success: true, message: 'AI Overview scan completed', result });
  } catch (err) { next(err); }
});

// Content QA
router.get('/qa', async (req, res, next) => {
  try {
    const data = await ContentQA.getDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

router.post('/qa/:blogPostId/score', requireAdmin, async (req, res, next) => {
  try {
    const result = await ContentQA.scoreContent(req.params.blogPostId);
    res.json(result);
  } catch (err) { next(err); }
});

router.post('/qa/batch', requireAdmin, async (req, res, next) => {
  try {
    const results = await ContentQA.batchScore(parseInt(req.body.limit || 50), { publishedOnly: !!(req.body && req.body.publishedOnly) });
    res.json({ results });
  } catch (err) { next(err); }
});

// Cannibalization
router.get('/cannibalization', async (req, res, next) => {
  try {
    const data = await CannibalizationDetector.getDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

// Content Decay
router.get('/decay', async (req, res, next) => {
  try {
    const data = await ContentDecayDetector.getDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

// Refresh Audit (Pillar 4) — ranks published pages by refresh priority (age +
// QA gap + decay) and hands a chosen page to the existing autonomous engine.
router.get('/refresh-audit', async (req, res, next) => {
  try {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    res.json(await RefreshAudit.getAudit({ limit }));
  } catch (err) { next(err); }
});

router.post('/refresh-audit/enqueue', requireAdmin, async (req, res, next) => {
  try {
    const { blogPostId = null } = req.body || {};
    if (!blogPostId) return res.status(400).json({ error: 'blogPostId is required' });
    const result = await RefreshAudit.enqueueRefresh({ blogPostId });
    res.json(result);
  } catch (err) {
    if (err.code === 'BAD_REQUEST') return res.status(400).json({ error: err.message });
    if (err.code === 'NOT_FOUND') return res.status(404).json({ error: err.message });
    if (['NOT_PUBLISHED', 'NO_URL', 'NO_GSC_SIGNAL', 'NO_SERVICE'].includes(err.code)) {
      return res.status(422).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// Citations
router.get('/citations', async (req, res, next) => {
  try {
    const data = await CitationAuditor.getDashboard();
    res.json(data);
  } catch (err) { next(err); }
});

router.put('/citations/:id', requireAdmin, async (req, res, next) => {
  try {
    await CitationAuditor.updateCitation(req.params.id, req.body);
    res.json({ success: true });
  } catch (err) {
    if (err.code === 'INVALID_CITATION_UPDATE') return res.status(400).json({ error: err.message });
    next(err);
  }
});

// Conversion Funnel
router.get('/funnel', async (req, res, next) => {
  try {
    const data = await ConversionFunnel.getDashboard(parseInt(req.query.days || 30));
    res.json(data);
  } catch (err) { next(err); }
});

// Per-site rollup — inbound calls + leads by fleet domain
router.get('/site-rollup', async (req, res, next) => {
  try {
    res.json(await SiteRollup.getRollup(req.query.days));
  } catch (err) { next(err); }
});

// Competitors
router.get('/competitors', async (req, res, next) => {
  try {
    const competitors = await db('seo_competitors').where('active', true);
    res.json({ competitors });
  } catch (err) { next(err); }
});

// Keywords list
router.get('/keywords', async (req, res, next) => {
  try {
    const { priority, city, service } = req.query;
    let query = db('seo_target_keywords');
    if (priority) query = query.where('priority', parseInt(priority));
    if (city) query = query.where('primary_city', city);
    if (service) query = query.where('service_category', service);
    const keywords = await query.orderBy('priority').orderBy('keyword');
    res.json({ keywords, total: keywords.length });
  } catch (err) { next(err); }
});

// =========================================================================
// SITE AUDIT
// =========================================================================
const SiteAuditor = require('../services/seo/site-auditor');

router.get('/audit', async (req, res, next) => {
  try { res.json(await SiteAuditor.getDashboard(req.query.domain)); } catch (err) { next(err); }
});

router.get('/audit/history', async (req, res, next) => {
  try {
    const domain = normalizeDomain(req.query.domain) || 'wavespestcontrol.com';
    const runs = await db('seo_site_audit_runs').where('status', 'completed').where('domain', domain).orderBy('run_date', 'desc').limit(20);
    res.json({ runs });
  } catch (err) { next(err); }
});

router.get('/audit/pages', async (req, res, next) => {
  try {
    const domain = normalizeDomain(req.query.domain) || 'wavespestcontrol.com';
    const latest = await db('seo_site_audit_runs').where('status', 'completed').where('domain', domain).orderBy('run_date', 'desc').first();
    if (!latest) return res.json({ pages: [] });
    const date = etDateString(latest.run_date);
    const pages = await db('seo_page_audits').where('audit_date', date).where('domain', domain).orderBy('technical_health_score', 'asc');
    res.json({ pages, auditDate: date });
  } catch (err) { next(err); }
});

router.get('/audit/page-detail', async (req, res, next) => {
  try {
    const data = await SiteAuditor.getPageDetail(req.query.url, req.query.domain);
    res.json(data);
  } catch (err) { next(err); }
});

router.post('/audit/run', requireAdmin, async (req, res, next) => {
  try {
    const result = await SiteAuditor.runSiteAudit({ domain: req.body?.domain || req.query.domain });
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// CONTENT QA DETAIL — deep analysis for a single blog post
// =========================================================================

// GET /api/admin/seo/qa/:blogPostId
router.get('/qa/:blogPostId', async (req, res, next) => {
  try {
    const post = await db('blog_posts').where('id', req.params.blogPostId).first();
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const content = post.content || '';
    const html = post.content_html || content;
    const wordCount = post.word_count || content.split(/\s+/).filter(Boolean).length;
    const issues = [];

    // Word count checks
    if (wordCount < 300) {
      issues.push({ type: 'word_count', severity: 'critical', message: `Content is only ${wordCount} words (minimum 300)`, fix: 'Expand the article to at least 800 words with additional sections, examples, and local context' });
    } else if (wordCount < 500) {
      issues.push({ type: 'word_count', severity: 'warning', message: `Content is ${wordCount} words — thin content risk`, fix: 'Add 300+ more words: consider FAQ section, local tips, or seasonal notes' });
    }

    // Meta description
    const metaLen = (post.meta_description || '').length;
    if (!post.meta_description) {
      issues.push({ type: 'meta_description', severity: 'critical', message: 'No meta description set', fix: 'Write a 130-160 character meta description with the target keyword and a CTA' });
    } else if (metaLen < 130) {
      issues.push({ type: 'meta_description', severity: 'warning', message: `Meta description too short (${metaLen} chars, ideal 130-160)`, fix: 'Expand meta description to 130-160 characters' });
    } else if (metaLen > 160) {
      issues.push({ type: 'meta_description', severity: 'warning', message: `Meta description too long (${metaLen} chars, ideal 130-160)`, fix: 'Trim meta description to 160 characters to avoid truncation in SERPs' });
    }

    // Keyword
    if (!post.keyword) {
      issues.push({ type: 'keyword', severity: 'critical', message: 'No target keyword set', fix: 'Set a primary keyword for this post' });
    }

    // Heading structure
    const h2Count = (html.match(/<h2[\s>]/gi) || []).length;
    const h3Count = (html.match(/<h3[\s>]/gi) || []).length;
    if (h2Count === 0) {
      issues.push({ type: 'headings', severity: 'warning', message: 'No H2 headings found', fix: 'Add at least 2-3 H2 subheadings to structure the content' });
    }

    // Internal links
    const internalLinks = (html.match(/href=["']https?:\/\/(www\.)?wavespestcontrol\.com[^"']*/gi) || []);
    if (internalLinks.length === 0) {
      issues.push({ type: 'internal_links', severity: 'warning', message: 'No internal links to wavespestcontrol.com', fix: 'Add 2-3 internal links to relevant service or city pages' });
    }

    // External links
    const allLinks = (html.match(/href=["']https?:\/\/[^"']*/gi) || []);
    const externalLinks = allLinks.filter(l => !/wavespestcontrol\.com/i.test(l));

    // FAQ section
    const hasFAQ = /faq|frequently asked|common question/i.test(content);
    if (!hasFAQ) {
      issues.push({ type: 'faq', severity: 'warning', message: 'No FAQ section detected', fix: 'Add a FAQ section with 3-5 questions — helps win People Also Ask boxes' });
    }

    // Image alt text
    const images = html.match(/<img[^>]*>/gi) || [];
    const imagesWithoutAlt = images.filter(img => !(/alt=["'][^"']+["']/i.test(img)));
    if (imagesWithoutAlt.length > 0) {
      issues.push({ type: 'image_alt', severity: 'warning', message: `${imagesWithoutAlt.length} image(s) missing alt text`, fix: 'Add descriptive alt text to all images including the target keyword where natural' });
    }

    // Calculate score
    const maxIssues = 7; // total check categories
    const criticalCount = issues.filter(i => i.severity === 'critical').length;
    const warningCount = issues.filter(i => i.severity === 'warning').length;
    const deduction = (criticalCount * 20) + (warningCount * 8);
    const score = Math.max(0, Math.min(100, 100 - deduction));

    res.json({
      score,
      issues,
      post: {
        id: post.id,
        title: post.title,
        slug: post.slug,
        keyword: post.keyword,
        city: post.city,
        status: post.status,
        wordCount,
        metaDescriptionLength: metaLen,
        h2Count,
        h3Count,
        internalLinkCount: internalLinks.length,
        externalLinkCount: externalLinks.length,
        hasFAQ,
        imageCount: images.length,
        imagesWithoutAlt: imagesWithoutAlt.length,
      },
    });
  } catch (err) { next(err); }
});

// =========================================================================
// CORE WEB VITALS DETAIL — PageSpeed Insights for homepage + top pages
// =========================================================================

// GET /api/admin/seo/cwv/detail
router.get('/cwv/detail', async (req, res, next) => {
  try {
    const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
    if (!GOOGLE_API_KEY) {
      return res.status(500).json({ error: 'GOOGLE_API_KEY not configured' });
    }

    const homepage = 'https://www.wavespestcontrol.com';
    const topPages = [];

    // Get top 5 blog posts by SEO score or most recent published
    try {
      const blogs = await db('blog_posts')
        .where('status', 'published')
        .whereNotNull('slug')
        .orderByRaw('seo_score DESC NULLS LAST')
        .limit(5);
      for (const b of blogs) {
        topPages.push(`${homepage}/${b.slug}/`);
      }
    } catch (e) {
      logger.warn('Could not fetch blog pages for CWV detail:', e.message);
    }

    const urls = [homepage, ...topPages];
    const pages = [];

    for (const url of urls) {
      try {
        const apiUrl = `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(url)}&key=${GOOGLE_API_KEY}&category=PERFORMANCE`;
        const response = await fetch(apiUrl);
        const data = await response.json();

        if (data.error) {
          pages.push({ url, error: data.error.message });
          continue;
        }

        const metrics = data.lighthouseResult?.audits || {};
        const categories = data.lighthouseResult?.categories || {};

        const lcp = metrics['largest-contentful-paint']?.numericValue || null;
        const fid = metrics['max-potential-fid']?.numericValue || null;
        const cls = metrics['cumulative-layout-shift']?.numericValue || null;
        const perfScore = categories.performance?.score != null ? Math.round(categories.performance.score * 100) : null;

        // Extract top opportunities
        const opportunities = [];
        const audits = data.lighthouseResult?.audits || {};
        for (const [key, audit] of Object.entries(audits)) {
          if (audit.details?.type === 'opportunity' && audit.details?.overallSavingsMs > 100) {
            opportunities.push({
              id: key,
              title: audit.title,
              savingsMs: Math.round(audit.details.overallSavingsMs),
              score: audit.score,
            });
          }
        }
        opportunities.sort((a, b) => b.savingsMs - a.savingsMs);

        pages.push({
          url,
          lcp: lcp != null ? Math.round(lcp) : null,
          fid: fid != null ? Math.round(fid) : null,
          cls: cls != null ? parseFloat(cls.toFixed(3)) : null,
          score: perfScore,
          opportunities: opportunities.slice(0, 5),
        });
      } catch (fetchErr) {
        pages.push({ url, error: fetchErr.message });
      }
    }

    res.json({ pages });
  } catch (err) { next(err); }
});

// =========================================================================
// OPPORTUNITIES — low-hanging fruit keywords + underperforming content
// =========================================================================

// Note: the basic /opportunities route already exists above (positions 4-15 from GSC).
// This enhanced version at /opportunities/detail also checks blog_posts with low seo_score.

router.get('/opportunities/detail', async (req, res, next) => {
  try {
    const opportunities = [];

    // 1) Try seo_rank_history for keywords in positions 4-20
    try {
      const rankData = await db('seo_rank_history as rh')
        .join('seo_target_keywords as kw', 'rh.keyword_id', 'kw.id')
        .whereRaw(RankTracker._private.snapshotMatchesKeywordSql('rh', 'kw'))
        .whereBetween('rh.organic_position', [4, 20])
        .whereNotNull('rh.organic_position')
        .select(
          'kw.keyword', 'kw.target_url', 'kw.monthly_volume', 'kw.primary_city', 'kw.service_category',
          'rh.organic_position as position'
        )
        .orderBy('rh.organic_position', 'asc')
        .limit(30);

      for (const r of rankData) {
        let suggestedAction = 'Optimize content and build internal links';
        if (r.position <= 6) suggestedAction = 'Add FAQ schema + internal links — very close to top 3';
        else if (r.position <= 10) suggestedAction = 'Improve content depth and add supporting pages';
        else suggestedAction = 'Build topic cluster + get backlinks to push onto page 1';

        opportunities.push({
          keyword: r.keyword,
          position: r.position,
          url: r.target_url,
          searchVolume: r.monthly_volume,
          city: r.primary_city,
          service: r.service_category,
          difficulty: null,
          suggestedAction,
          source: 'rank_tracking',
        });
      }
    } catch (e) {
      logger.warn('Rank history query failed (table may not exist):', e.message);
    }

    // 2) Blog posts with keyword set but low seo_score
    try {
      const lowScorePosts = await db('blog_posts')
        .whereNotNull('keyword')
        .where(function () {
          this.where('seo_score', '<', 60).orWhereNull('seo_score');
        })
        .whereIn('status', ['published', 'draft'])
        .orderByRaw('seo_score ASC NULLS FIRST')
        .limit(20);

      for (const p of lowScorePosts) {
        opportunities.push({
          keyword: p.keyword,
          position: null,
          url: p.slug ? `https://wavespestcontrol.com/${p.slug}/` : null,
          searchVolume: null,
          difficulty: null,
          seoScore: p.seo_score,
          suggestedAction: !p.seo_score
            ? 'Run Content QA scoring — no SEO score yet'
            : p.seo_score < 30
              ? 'Major rewrite needed — thin content or missing key elements'
              : 'Improve: add FAQ, internal links, and local context',
          source: 'content_qa',
        });
      }
    } catch (e) {
      logger.warn('Blog posts opportunity query failed:', e.message);
    }

    res.json({ opportunities });
  } catch (err) { next(err); }
});

// =========================================================================
// KEYWORD MANAGEMENT — full CRUD for seo_target_keywords
// =========================================================================

// GET /api/admin/seo/keywords/manage — list all with status
router.get('/keywords/manage', async (req, res, next) => {
  try {
    const { status, priority, city, service } = req.query;
    let query = db('seo_target_keywords');
    if (status) query = query.where('status', status);
    if (priority) query = query.where('priority', parseInt(priority));
    if (city) query = query.where('primary_city', city);
    if (service) query = query.where('service_category', service);
    const keywords = await query.orderBy('priority').orderBy('keyword');

    // Enrich with latest rank data
    const enriched = [];
    for (const kw of keywords) {
      let latestRank = null;
      try {
        latestRank = await db('seo_rank_history')
          .where('keyword_id', kw.id)
          .whereRaw("(COALESCE(serp_features->>'query_key', '') = '' OR serp_features->>'query_key' = ?)", [RankTracker._private.serpQueryKey(kw)])
          .orderBy('check_date', 'desc')
          .first();
      } catch (_) { /* rank table may not have data */ }

      enriched.push({
        ...kw,
        latestPosition: latestRank?.organic_position || kw.current_position || null,
        mapPackPosition: latestRank?.map_pack_position || null,
        lastChecked: latestRank?.check_date || null,
      });
    }

    res.json({ keywords: enriched, total: enriched.length });
  } catch (err) { next(err); }
});

// POST /api/admin/seo/keywords/manage — add new keyword
router.post('/keywords/manage', requireAdmin, async (req, res, next) => {
  try {
    const { keyword, city, service, priority = 2, search_volume, difficulty, notes } = req.body;
    if (!keyword) return res.status(400).json({ error: 'keyword is required' });

    const [created] = await db('seo_target_keywords').insert({
      keyword: keyword.trim(),
      primary_city: city || null,
      service_category: service || null,
      priority: Math.max(1, Math.min(3, parseInt(priority))),
      monthly_volume: search_volume || null,
      search_volume: search_volume || null,
      difficulty: difficulty != null ? Math.max(0, Math.min(100, parseInt(difficulty))) : null,
      status: 'new',
      has_content: false,
      notes: notes || null,
    }).returning('*');

    res.json({ keyword: created });
  } catch (err) { next(err); }
});

const KEYWORD_DIRECT_FIELDS = [
  ['city', 'primary_city'], ['service', 'service_category'], ['status', 'status'],
  ['notes', 'notes'], ['content_url', 'content_url'], ['has_content', 'has_content'],
  ['current_position', 'current_position'], ['best_position', 'best_position'], ['target_url', 'target_url'],
];

function buildKeywordUpdates(body) {
  const updates = { updated_at: db.fn.now() };
  if (body.keyword !== undefined) updates.keyword = body.keyword.trim();
  if (body.priority !== undefined) updates.priority = Math.max(1, Math.min(3, parseInt(body.priority)));
  if (body.search_volume !== undefined) { updates.monthly_volume = body.search_volume; updates.search_volume = body.search_volume; }
  if (body.difficulty !== undefined) updates.difficulty = Math.max(0, Math.min(100, parseInt(body.difficulty)));
  for (const [src, dest] of KEYWORD_DIRECT_FIELDS) {
    if (body[src] !== undefined) updates[dest] = body[src];
  }
  return updates;
}

// PUT /api/admin/seo/keywords/manage/:id — update keyword
router.put('/keywords/manage/:id', requireAdmin, async (req, res, next) => {
  try {
    const updates = buildKeywordUpdates(req.body);
    const updated = await db.transaction(async (trx) => {
      const before = await trx('seo_target_keywords').where('id', req.params.id).forUpdate().first();
      if (!before) return null;
      const beforeKey = RankTracker._private.serpQueryKey(before);
      const queryChanged = beforeKey !== RankTracker._private.serpQueryKey({ ...before, ...updates });
      if (queryChanged) {
        if (req.body.current_position === undefined) updates.current_position = null;
        if (req.body.best_position === undefined) updates.best_position = null;
      }
      const [row] = await trx('seo_target_keywords').where('id', req.params.id).update(updates).returning('*');
      if (queryChanged) {
        await trx('seo_rank_history')
          .where('keyword_id', row.id)
          .whereRaw("COALESCE(serp_features->>'query_key', '') = ''")
          .update({
            serp_features: trx.raw("COALESCE(serp_features, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ query_key: beforeKey })]),
          });
      }
      return row;
    });
    if (!updated) return res.status(404).json({ error: 'Keyword not found' });

    res.json({ keyword: updated });
  } catch (err) { next(err); }
});

// DELETE /api/admin/seo/keywords/manage/:id — delete keyword
router.delete('/keywords/manage/:id', requireAdmin, async (req, res, next) => {
  try {
    const deleted = await db('seo_target_keywords').where('id', req.params.id).del();
    if (!deleted) return res.status(404).json({ error: 'Keyword not found' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

module.exports = router;
