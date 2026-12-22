/**
 * SEO Advisor — AI analysis of GSC + GBP + organic performance.
 *
 * Runs only from the button on the Google search page (owner 2026-12-21). Analyzes:
 *  - GSC query/page performance (branded vs non-branded)
 *  - City page rankings
 *  - Service page performance
 *  - Mobile vs desktop
 *  - Page 2 opportunities (positions 4–15)
 *  - Declining queries/pages
 *  - Core Web Vitals
 *  - GBP performance by location
 *  - Indexing issues
 */

const db = require('../../models/db');
const logger = require('../logger');
const SearchConsole = require('./search-console-v2');
const MODELS = require('../../config/models');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { publicPortalUrl } = require('../../utils/portal-url');
const { dispatchWithFallback } = require('../llm/call');

// The SDK path ran on its 10-minute default request timeout; keep that as the
// shared two-leg ceiling.
const ADVISOR_TIMEOUT_MS = 10 * 60 * 1000;


// storeReport writes `grade` with no fallback (an undefined value there is
// an undefined DB binding — Knex throws, storeReport's own try/catch
// swallows it, and the weekly report is silently never persisted) and the
// list fields feed `.length` / iteration; the SMS summary reads grade and
// overall_assessment straight off the object. The old validate only checked
// "object, not array" — a reply like `{}` passed it and produced exactly
// that silent no-op. Every recommendation must also carry a non-empty
// `action`, and its other rendered fields must be text: a {} rec was stored,
// counted, and texted as "• undefined" (Codex r14 on #4884), and the advisor
// tab renders action/reasoning as React children, where an object throws.
// Same shape as tax-advisor.js's isUsableTaxReport.
const SEO_REPORT_OBJECT_LISTS = ['recommendations', 'page2_opportunities', 'declining_alerts', 'gbp_insights', 'technical_issues', 'mobile_insights'];
const isRenderable = (v) => v == null || typeof v === 'string' || typeof v === 'number';
const canonicalGrade = (v) => {
  const g = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return /^[ABCDF][+-]?$/.test(g) ? g : null;
};
// The advisor tab groups recommendations by exact lowercase priority, so one
// labelled "High" or unlabelled silently disappeared (Codex r20 on #4884):
// any case is accepted here and lower-cased after acceptance.
const SEO_PRIORITIES = new Set(['high', 'medium', 'low']);
const ORGANIC_LEAD_SOURCES = ['waves_website', 'domain_website', 'google_business', 'organic'];
const canonicalPriority = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

function normalizeRecKey(rec) {
  const target = String(rec?.page_or_query || '').trim().toLowerCase()
    .replace(/^(?:https?:)?\/\/(?:www\.)?/, '').replace(/^\//, 'wavespestcontrol.com/').replace(/\/$/, '');
  const action = String(rec?.action || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80);
  const category = String(rec?.category || '').toLowerCase().trim();
  return { targetKey: target ? `${category}|${target}` : null, actionKey: target ? null : action || null };
}

function dedupeSeoRecommendations(recommendations, priorRecs = []) {
  if (!Array.isArray(recommendations)) return [];
  const seen = new Set();
  for (const prev of priorRecs || []) {
    const { targetKey, actionKey } = normalizeRecKey(prev);
    if (targetKey) seen.add(`t:${targetKey}`);
    if (actionKey) seen.add(`a:${actionKey}`);
  }
  return recommendations.filter((rec) => {
    const { targetKey, actionKey } = normalizeRecKey(rec);
    if ((targetKey && seen.has(`t:${targetKey}`)) || (actionKey && seen.has(`a:${actionKey}`))) return false;
    if (targetKey) seen.add(`t:${targetKey}`);
    if (actionKey) seen.add(`a:${actionKey}`);
    return true;
  });
}

async function loadOrganicOutcomes(since, until, conn = db) {
  try {
    const q = conn('ad_service_attribution as asa')
      .leftJoin('leads as l', 'l.id', 'asa.lead_id')
      .leftJoin('customers as c', 'c.id', 'asa.customer_id')
      .where('asa.lead_date', '>=', since)
      .whereNull('asa.campaign_id')
      .whereIn('asa.lead_source', ORGANIC_LEAD_SOURCES)
      .whereRaw('(asa.lead_id IS NULL OR l.deleted_at IS NULL)')
      .whereRaw('(asa.is_paid IS NULL OR asa.is_paid = false)')
      .whereNull('asa.gclid').whereNull('asa.wbraid').whereNull('asa.gbraid')
      .whereNull('asa.fbclid').whereNull('asa.fbc');
    if (until) q.where('asa.lead_date', '<=', until);
    // These are channel records, not conversions attributed to a search or page.
    const rows = await q.select('asa.lead_source', 'asa.funnel_stage', 'asa.estimate_amount',
      'asa.self_booked_appointment_id', 'asa.lead_id', 'asa.lead_date', 'c.created_at as customer_since');
    const bySource = {};
    for (const row of rows) {
      const bucket = bySource[row.lead_source] ||= { leads: 0, estimatesWithAmount: 0, booked: 0 };
      const repeat = row.self_booked_appointment_id && !row.lead_id && row.customer_since
        && etDateString(new Date(row.customer_since)) < dateOnlyString(row.lead_date);
      if (!repeat) bucket.leads++;
      if (Number(row.estimate_amount) > 0) bucket.estimatesWithAmount++;
      if (['booked', 'completed'].includes(row.funnel_stage)) bucket.booked++;
    }
    return rows.length ? bySource : null;
  } catch (err) {
    logger.warn(`Organic outcomes for SEO advisor: ${err.message}`);
    return null;
  }
}

async function loadRecentSeoRecommendations(conn = db, limit = 4) {
  try {
    const rows = await conn('seo_advisor_reports').orderBy('date', 'desc').limit(limit).select('report_data');
    return (rows || []).flatMap((row) => {
      const d = typeof row.report_data === 'string' ? (() => { try { return JSON.parse(row.report_data); } catch { return null; } })() : row.report_data;
      return Array.isArray(d?.recommendations) ? d.recommendations : [];
    });
  } catch (err) {
    logger.warn(`Recent SEO recommendations lookup: ${err.message}`);
    return [];
  }
}

async function loadSeoWindowContext({ period = {} }) {
  const dataWindow = {
    days: period.days || 28,
    since: period.since || etDateString(addETDays(new Date(), -28)),
    until: period.until || etDateString(addETDays(new Date(), -1)),
    prevSince: period.prevSince || null,
    prevUntil: period.prevUntil || null,
    syncedDays: period.syncedDays ?? null,
    previousSyncedDays: period.previousSyncedDays ?? null,
  };
  const gbpQuery = db('gbp_performance_daily').where('date', '>=', dataWindow.since).where('date', '<=', dataWindow.until);
  const [gbp, organicOutcomes, recentRecs] = await Promise.all([
    gbpQuery.orderBy('date', 'desc'),
    loadOrganicOutcomes(dataWindow.since, dataWindow.until),
    loadRecentSeoRecommendations(),
  ]);
  return { dataWindow, gbp, organicOutcomes, recentRecs };
}

function seoFacts(data) {
  return {
    data_window: data.dataWindow || null,
    sitewide: data.sitewide || null,
    swflBuyer: data.segments?.current?.swflBuyer || null,
    organicOutcomes: data.organicOutcomes || null,
  };
}

function observedMetrics(sitewide = {}) {
  return {
    totalClicks: sitewide.clicks ?? null,
    nonbrandClicks: sitewide.nonbrandClicks ?? null,
    clicksChange: sitewide.changes?.clicks != null ? `${sitewide.changes.clicks}%` : null,
    impressionsChange: sitewide.changes?.impressions != null ? `${sitewide.changes.impressions}%` : null,
  };
}

function isUsableRecommendation(rec) {
  return typeof rec.action === 'string' && rec.action.trim() !== ''
    && SEO_PRIORITIES.has(canonicalPriority(rec.priority))
    && ['category', 'page_or_query', 'reasoning', 'estimated_impact'].every((k) => isRenderable(rec[k]));
}
function isUsableSeoReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return false;
  // The documented A/B/C/D/F (a +/- is kept): the pages colour a grade by
  // its first letter, so " A " or "Excellent" showed the wrong status (Codex r21).
  if (!canonicalGrade(report.grade)) return false;
  if (typeof report.overall_assessment !== 'string' || !report.overall_assessment.trim()) return false;
  if (report.wins != null && !Array.isArray(report.wins)) return false;
  const listsOk = SEO_REPORT_OBJECT_LISTS.every((key) => report[key] == null || (Array.isArray(report[key]) && report[key].every((v) => v && typeof v === 'object' && !Array.isArray(v))));
  return listsOk && (report.recommendations == null || report.recommendations.every(isUsableRecommendation));
}

class SEOAdvisor {
  summarizeLocations(gbp) {
    // GBP by location
    const gbpByLocation = {};
    for (const row of gbp) {
      const loc = row.location_name || row.location_id;
      if (!gbpByLocation[loc]) gbpByLocation[loc] = { calls: 0, websiteClicks: 0, directionRequests: 0, searchViews: 0, mapsViews: 0 };
      gbpByLocation[loc].calls += row.calls || 0;
      gbpByLocation[loc].websiteClicks += row.website_clicks || 0;
      gbpByLocation[loc].directionRequests += row.direction_requests || 0;
      gbpByLocation[loc].searchViews += row.search_views || 0;
      gbpByLocation[loc].mapsViews += row.maps_views || 0;
    }
    return gbpByLocation;
  }

  analysisForWindow(gsc, { dataWindow, gbp, organicOutcomes }, comparable) {
    // Build the analysis prompt data
    return {
      sitewide: {
        clicks: gsc.current.clicks,
        impressions: gsc.current.impressions,
        ctr: (gsc.current.ctr * 100).toFixed(2) + '%',
        brandedClicks: gsc.current.brandedClicks,
        nonbrandClicks: gsc.current.nonbrandClicks,
        changes: comparable ? gsc.change : null,
      },
      segments: gsc.segments || null,
      topNonBrandQueries: gsc.topQueries
        .filter(q => !q.is_branded)
        .slice(0, 20)
        .map(q => ({
          query: q.query, clicks: parseInt(q.clicks), impressions: parseInt(q.impressions),
          position: parseFloat(q.avg_position).toFixed(1), service: q.service_category, city: q.city_target,
        })),
      topBrandedQueries: gsc.topQueries
        .filter(q => q.is_branded)
        .slice(0, 10)
        .map(q => ({ query: q.query, clicks: parseInt(q.clicks), impressions: parseInt(q.impressions) })),
      topPages: gsc.topPages.slice(0, 15).map(p => ({
        url: p.page_url, clicks: parseInt(p.clicks), impressions: parseInt(p.impressions),
        position: parseFloat(p.avg_position).toFixed(1), type: p.page_type,
      })),
      page2Opportunities: gsc.opportunities.map(q => ({
        query: q.query, impressions: parseInt(q.impressions), position: parseFloat(q.avg_position).toFixed(1),
        service: q.service_category, city: q.city_target,
      })),
      decliningQueries: comparable ? gsc.declining : [],
      devices: gsc.devices.map(d => ({
        device: d.device, clicks: parseInt(d.clicks), impressions: parseInt(d.impressions),
      })),
      cwv: gsc.cwv.slice(0, 5).map(c => ({
        page: c.page_url, device: c.device, lcp: c.lcp_p75, inp: c.inp_p75, cls: c.cls_p75, overall: c.overall_status,
      })),
      indexingIssues: gsc.indexIssues.slice(0, 10).map(i => ({
        url: i.page_url, issue: i.issue_type, status: i.status,
      })),
      dataWindow,
      organicOutcomes,
      gbpByLocation: this.summarizeLocations(gbp),
    };
  }

  async generateWeeklyReport() {
    logger.info('Running SEO Advisor...');

    // Pull complete dated 28d vs 28d window ending on the last complete synced day
    const gsc = await SearchConsole.getPerformanceSummary(28, null, { completeWindow: true });
    const context = await loadSeoWindowContext(gsc);
    const { dataWindow, gbp, recentRecs } = context;

    const comparable = dataWindow.syncedDays === 28 && dataWindow.previousSyncedDays === 28;
    const hasData = gsc.current.clicks > 0 || gsc.topQueries.length > 0 || gbp.length > 0;

    if (!hasData) {
      const emptyReport = {
        date: etDateString(),
        grade: 'N/A',
        overall_assessment: 'No GSC or GBP data available yet. Connect Google Search Console and sync data to enable SEO analysis.',
        recommendations: [],
        opportunities: [],
        alerts: [],
      };
      await this.storeReport(emptyReport);
      return emptyReport;
    }

    const analysisData = this.analysisForWindow(gsc, context, comparable);
    // A missing day in either window can look like a sharp traffic drop.
    if (!comparable || (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY)) {
      const fallback = this.generateFallbackReport(analysisData);
      if (!comparable) {
        fallback.grade = 'N/A';
        fallback.overall_assessment = 'Incomplete Search Console coverage. Weekly comparisons are unavailable.';
        fallback.partial = true;
      }
      await this.storeReport(fallback);
      return fallback;
    }

    try {
      // FLAGSHIP first, Sol on a miss. timeoutMs keeps the SDK's old 10-minute
      // ceiling as the shared budget across both legs — an 8000-token weekly
      // report needs more than the dispatcher's 2-minute-per-leg default.
      const res = await dispatchWithFallback(MODELS.TEXT_POLICIES.highStakes, {
        // 8000: the weekly schema has 8 array sections and a verbose week can
        // exceed 4000, truncating the JSON mid-structure (the "Grade: ?" alerts).
        laneId: 'seo_advisor',
        maxTokens: 8000,
        jsonMode: true,
        timeoutMs: ADVISOR_TIMEOUT_MS,
        cacheTtl: 'none',
        system: `You are an SEO analyst specializing in local service businesses (pest control, lawn care) in Southwest Florida. You review Google Search Console, Google Business Profile, and web performance data weekly and provide specific, actionable SEO recommendations.

BUSINESS CONTEXT:
- Waves Pest Control: 4 locations in SWFL — Lakewood Ranch, Parrish, Sarasota, Venice
- Main site: wavespestcontrol.com
- 9 domain-specific microsites (bradentonflexterminator.com, sarasotaflpestcontrol.com, etc.)
- Services: pest control, termite, rodent exclusion, mosquito program, lawn care, tree & shrub
- Competes with Turner, Nozzle Nolen, HomeTeam in SWFL market
- Key revenue services: quarterly pest (volume), rodent exclusion ($750 ticket), mosquito program (recurring)

ANALYSIS PRIORITIES:
1. Local SWFL buyer/service pages and local quote/booked outcomes — prioritize commercial city/service pages over general or national blog traffic
2. City + service queries ("pest control bradenton", "termite treatment sarasota") — these are money queries
3. Page 2 opportunities (positions 4–15) — easiest wins to push onto page 1
4. Declining queries — catch drops before they become costly
5. Mobile performance — critical for local service searches
6. GBP performance by location — calls, clicks, directions per location
7. Core Web Vitals — especially mobile on city/service pages
8. Indexing issues — important pages must be indexed

RULES:
- Be specific. Don't say "improve content" — say "add 300 words of unique FAQ content to the Bradenton pest control page targeting 'pest control bradenton fl' (position 6.2, 180 impressions)"
- Prioritize local SWFL buyer pages and quote conversion over national informational blog traffic
- Never invent SEO booking attribution or unverifiable lift percentages; report website and local channel counts separately from search traffic
- Distinguish between branded demand growth (good, but not SEO improvement) and non-branded local capture (real SEO wins)
- For mobile issues, specify exactly which pages and what the problem likely is
- For GBP, recommend specific actions per location

Return JSON: {
  "date": "YYYY-MM-DD",
  "period": "Last 28 days",
  "grade": "A/B/C/D/F",
  "overall_assessment": "2-3 sentence summary",
  "key_metrics": { "totalClicks": 0, "nonbrandClicks": 0, "clicksChange": "+X%", "impressionsChange": "+X%", "avgPosition": 0 },
  "wins": ["win1", "win2"],
  "recommendations": [{"priority": "high/medium/low", "category": "content/technical/gbp/links/local", "action": "specific action", "page_or_query": "target", "reasoning": "why", "estimated_impact": "potential click/traffic gain"}],
  "page2_opportunities": [{"query": "", "position": 0, "impressions": 0, "action": "what to do to push to page 1"}],
  "declining_alerts": [{"query": "", "drop_pct": 0, "action": "what to investigate/fix"}],
  "gbp_insights": [{"location": "", "metric": "", "recommendation": ""}],
  "technical_issues": [{"issue": "", "severity": "high/medium/low", "fix": ""}],
  "mobile_insights": [{"finding": "", "action": ""}]
}`,

        text: `Weekly SEO review for ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })}:

COMPLETE DATA WINDOW (28d vs prior 28d):
${JSON.stringify(analysisData.dataWindow)}

SITEWIDE PERFORMANCE (${analysisData.dataWindow.since} to ${analysisData.dataWindow.until}):
${JSON.stringify(analysisData.sitewide)}

WEBSITE AND LOCAL CHANNELS (no known paid signal, source only, not proof of search attribution):
${JSON.stringify(analysisData.organicOutcomes)}

LOCAL BUYER PAGES (SWFL):
${JSON.stringify(analysisData.segments?.current?.swflBuyer)}

TOP NON-BRAND QUERIES:
${JSON.stringify(analysisData.topNonBrandQueries)}

TOP BRANDED QUERIES:
${JSON.stringify(analysisData.topBrandedQueries)}

TOP PAGES:
${JSON.stringify(analysisData.topPages)}

PAGE 2 OPPORTUNITIES (positions 4-15, non-branded):
${JSON.stringify(analysisData.page2Opportunities)}

DECLINING QUERIES (vs previous 28 days):
${JSON.stringify(analysisData.decliningQueries)}

DEVICE BREAKDOWN:
${JSON.stringify(analysisData.devices)}

CORE WEB VITALS:
${JSON.stringify(analysisData.cwv)}

INDEXING ISSUES:
${JSON.stringify(analysisData.indexingIssues)}

GBP PERFORMANCE BY LOCATION (last 28 days):
${JSON.stringify(analysisData.gbpByLocation)}

Analyze and provide specific, prioritized recommendations.`,
      }, {
        // The dispatcher's loose parse accepts any JSON value; the old
        // utils/llm-json parser accepted only a non-array object. Keep that
        // contract: a wrongly shaped answer is a rejected leg, not a stored
        // row. Beyond shape, every field storeReport/sendSummary actually
        // read must be present and usable (isUsableSeoReport) — see its
        // comment.
        validate: (result) => {
          if (!result.json || typeof result.json !== 'object' || Array.isArray(result.json)) return 'not_an_object';
          return isUsableSeoReport(result.json) ? null : 'schema_invalid';
        },
      });

      // An unparseable or wrongly shaped answer is a rejected leg inside the
      // dispatcher (the next provider gets a turn); a two-leg miss lands in
      // the catch below and stores the deterministic fallback report.
      if (!res.ok) throw new Error(`report dispatch failed: ${res.reason}`);
      const report = res.json;
      report.grade = canonicalGrade(report.grade) || report.grade;
      if (Array.isArray(report.recommendations)) {
        for (const rec of report.recommendations) rec.priority = canonicalPriority(rec.priority);
        report.recommendations = dedupeSeoRecommendations(report.recommendations, recentRecs);
      }

      report.date = etDateString();
      report.period = `${dataWindow.since} to ${dataWindow.until}`;
      report.data_window = dataWindow;
      report.facts = seoFacts(analysisData);
      report.key_metrics = { ...report.key_metrics, ...observedMetrics(analysisData.sitewide) };
      await this.storeReport(report);
      await this.sendSummary(report);

      return report;
    } catch (err) {
      logger.error(`SEO Advisor failed: ${err.message}`);
      const fallback = this.generateFallbackReport(analysisData);
      await this.storeReport(fallback);
      return fallback;
    }
  }

  generateFallbackReport(data) {
    const recommendations = [];
    const opportunities = [];

    // Auto-detect page 2 opportunities
    for (const q of (data.page2Opportunities || [])) {
      opportunities.push({
        query: q.query, position: q.position, impressions: q.impressions,
        action: `Optimize page content for "${q.query}" — currently at position ${q.position} with ${q.impressions} impressions`,
      });
    }

    // Auto-detect declining queries
    for (const q of (data.decliningQueries || [])) {
      recommendations.push({
        priority: 'high', category: 'content',
        action: `Investigate decline for "${q.query}": ${q.changePct}% drop (${q.previousClicks} → ${q.currentClicks} clicks)`,
        reasoning: 'Traffic declining — check for ranking loss or SERP changes',
      });
    }

    // Check for indexing issues
    if (data.indexingIssues?.length > 0) {
      recommendations.push({
        priority: 'high', category: 'technical',
        action: `Fix ${data.indexingIssues.length} indexing issues — important pages may not appear in search`,
        reasoning: 'Pages with indexing errors cannot rank',
      });
    }

    return {
      date: etDateString(),
      period: data.dataWindow ? `${data.dataWindow.since} to ${data.dataWindow.until}` : 'Last 28 days',
      data_window: data.dataWindow || null,
      facts: seoFacts(data),
      fallback: true,
      grade: recommendations.length === 0 ? 'B' : 'C',
      overall_assessment: `Auto-generated SEO report. ${data.sitewide?.clicks || 0} total clicks, ${(data.page2Opportunities || []).length} page-2 opportunities found, ${(data.decliningQueries || []).length} declining queries detected.`,
      recommendations,
      page2_opportunities: opportunities,
      declining_alerts: (data.decliningQueries || []).map(q => ({ query: q.query, drop_pct: q.changePct })),
      wins: [],
      gbp_insights: [],
      technical_issues: [],
      mobile_insights: [],
      key_metrics: observedMetrics(data.sitewide),
    };
  }

  async storeReport(report) {
    try {
      await db('seo_advisor_reports').insert({
        date: report.date || etDateString(),
        period_type: 'weekly',
        report_data: JSON.stringify(report),
        grade: report.grade,
        recommendation_count: report.recommendations?.length || 0,
        opportunity_count: report.page2_opportunities?.length || 0,
        alert_count: report.declining_alerts?.length || 0,
      });
    } catch (err) {
      logger.error(`Store SEO report failed: ${err.message}`);
    }
  }

  // Was an internal text to the owner's phone, silenced since 2026-09
  // (services/owner-alerts.js). One row per report day.
  async sendSummary(report) {
    try {
      const topRecs = (report.recommendations || []).slice(0, 3).map(r => `• ${r.action}`).join('\n');
      const opps = (report.page2_opportunities || []).length;
      const { recordOwnerAlert, whyFromFreeText } = require('../owner-alerts');
      await recordOwnerAlert('seo-weekly-report', {
        action: `read the SEO report, grade ${String(report.grade || 'none').slice(0, 3)}`,
        why: whyFromFreeText(report.overall_assessment),
        subject: { type: 'check', id: 'seo-weekly-report' },
        text: `SEO Report — Grade: ${report.grade || '?'}\n${report.overall_assessment || ''}\n\n${opps} page-2 opportunities\n\nTop actions:\n${topRecs}\n\nFull report: ${publicPortalUrl()}/admin/seo?workspace=command&view=advisor`,
        link: '/admin/seo?workspace=command&view=advisor',
        dedupeKey: `owner-alert:seo-weekly-report:${report.date || etDateString()}`,
      });
    } catch (err) {
      logger.error(`SEO Advisor owner alert failed: ${err.message}`);
    }
  }
}

module.exports = new SEOAdvisor();
module.exports.isUsableSeoReport = isUsableSeoReport;
module.exports.dedupeSeoRecommendations = dedupeSeoRecommendations;
module.exports.loadOrganicOutcomes = loadOrganicOutcomes;
