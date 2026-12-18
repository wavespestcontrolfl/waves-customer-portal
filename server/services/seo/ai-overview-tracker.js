const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const { etDateString } = require('../../utils/datetime-et');
const RankTracker = require('./rank-tracker');

function hasPopulatedSerpRow(row) {
  if (!row) return false;
  if (row.ai_overview_cited === true) return true;
  if (typeof row.serp_features === 'string') return row.serp_features !== '{}' && row.serp_features.length > 2;
  return Boolean(row.serp_features && typeof row.serp_features === 'object' && Object.keys(row.serp_features).length > 0);
}

const UNPOPULATED_ROW_SQL = "(seo_rank_history.serp_features IS NULL OR seo_rank_history.serp_features = '{}'::jsonb) AND COALESCE(seo_rank_history.ai_overview_cited, false) = false";

async function persistTodayAiOverview(keywordId, today, items, wavesCited, sources, hasAio) {
  const { parseSerpSnapshot } = RankTracker._private || {};
  const snapshot = parseSerpSnapshot ? parseSerpSnapshot(items) : null;
  const serpFeaturesJson = JSON.stringify(snapshot ? snapshot.serpFeatures : { ai_overview: hasAio });
  const sourcesJson = JSON.stringify(sources);
  const competitorsJson = JSON.stringify(snapshot ? snapshot.competitorPositions : []);

  const rows = await db('seo_rank_history').insert({
    keyword_id: keywordId,
    check_date: today,
    organic_position: snapshot ? snapshot.organicPosition : null,
    map_pack_position: snapshot ? snapshot.mapPackPosition : null,
    serp_features: serpFeaturesJson,
    ai_overview_cited: wavesCited,
    ai_overview_sources: sourcesJson,
    competitor_positions: competitorsJson,
  }).onConflict(['keyword_id', 'check_date']).merge({
    // Preserve any concurrent populated RankTracker snapshot on conflict; only fill
    // unpopulated shell rows so overlapping manual/scheduled scans cannot clobber ranks.
    organic_position: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN COALESCE(seo_rank_history.organic_position, EXCLUDED.organic_position) ELSE seo_rank_history.organic_position END`),
    map_pack_position: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN COALESCE(seo_rank_history.map_pack_position, EXCLUDED.map_pack_position) ELSE seo_rank_history.map_pack_position END`),
    serp_features: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN EXCLUDED.serp_features ELSE seo_rank_history.serp_features END`),
    ai_overview_cited: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN EXCLUDED.ai_overview_cited ELSE seo_rank_history.ai_overview_cited END`),
    ai_overview_sources: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN EXCLUDED.ai_overview_sources ELSE seo_rank_history.ai_overview_sources END`),
    competitor_positions: db.raw(`CASE WHEN ${UNPOPULATED_ROW_SQL} THEN COALESCE(NULLIF(seo_rank_history.competitor_positions, '[]'::jsonb), EXCLUDED.competitor_positions) ELSE seo_rank_history.competitor_positions END`),
  }).returning(['ai_overview_cited', 'organic_position']);
  const persisted = Array.isArray(rows) ? rows[0] : rows;
  return {
    cited: persisted && typeof persisted.ai_overview_cited === 'boolean' ? persisted.ai_overview_cited : wavesCited,
    organicPosition: persisted && 'organic_position' in persisted
      ? persisted.organic_position
      : (snapshot ? snapshot.organicPosition : null),
  };
}

function serpItemsFromResponse(data) {
  const { extractSerpResultItems } = RankTracker._private || {};
  if (extractSerpResultItems) return extractSerpResultItems(data);
  const rawItems = data?.tasks?.[0]?.result?.[0]?.items;
  return Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : null;
}

async function detectPriorityDrop(kw, today, organicPosition) {
  const { priorityRankDrop } = RankTracker._private || {};
  if (!priorityRankDrop || kw.priority !== 1 || !organicPosition) return null;
  const prev = await db('seo_rank_history')
    .where('keyword_id', kw.id)
    .where('check_date', '<', today)
    .orderBy('check_date', 'desc')
    .first();
  return priorityRankDrop(kw, { previousPosition: prev?.organic_position, organicPosition });
}

class AIOverviewTracker {
  async checkKeyword(kw, today) {
    // RankTracker runs at 5:05 AM ET Sunday and already parses AI Overviews from the same
    // DataForSEO organic SERP response. Reuse today's row instead of paying twice.
    const todayRow = await db('seo_rank_history').where({ keyword_id: kw.id, check_date: today }).first();
    if (hasPopulatedSerpRow(todayRow)) {
      return { reused: true, cited: Boolean(todayRow.ai_overview_cited), dropAlert: null };
    }
    if (dataforseo.configured === false) {
      return { reused: false, cited: false, dropAlert: null };
    }

    const { findAiOverview, extractAiOverviewSources } = RankTracker._private || {};
    const location = kw.primary_city ? `${kw.primary_city},Florida,United States` : 'Bradenton,Florida,United States';
    const data = await dataforseo.serpOrganic(kw.keyword, location);
    const items = serpItemsFromResponse(data);
    if (!items) return { reused: false, cited: false, dropAlert: null };

    const aio = findAiOverview ? findAiOverview(items) : items.find((i) => i.type === 'ai_overview');
    const { sources, wavesCited } = aio
      ? (extractAiOverviewSources ? extractAiOverviewSources(aio) : { sources: [], wavesCited: false })
      : { sources: [], wavesCited: false };
    const persisted = await persistTodayAiOverview(kw.id, today, items, wavesCited, sources, Boolean(aio));
    const dropAlert = await detectPriorityDrop(kw, today, persisted.organicPosition);
    return { reused: false, cited: persisted.cited, dropAlert };
  }

  async trackDaily() {
    const today = etDateString();
    const keywords = await db('seo_target_keywords').where('priority', 1).limit(20);
    logger.info(`AI Overview tracker: checking ${keywords.length} keywords`);

    let checked = 0, cited = 0, reused = 0;
    const alerts = [];

    for (const kw of keywords) {
      try {
        const res = await this.checkKeyword(kw, today);
        if (res.reused) reused++;
        if (res.cited) cited++;
        if (res.dropAlert) alerts.push(res.dropAlert);
        checked++;
      } catch (err) {
        logger.error(`AIO check failed for "${kw.keyword}": ${err.message}`);
      }
    }

    if (alerts.length > 0 && RankTracker._private?.recordRankDropAlerts) {
      await RankTracker._private.recordRankDropAlerts(alerts, today, { source: 'aio' });
    }

    logger.info(`AI Overview: ${checked} checked (${reused} reused from rank tracker), ${cited} citing Waves`);
    return { checked, cited, reused };
  }

  async getDashboard() {
    const hasTable = await db.schema.hasTable('seo_target_keywords');
    if (!hasTable) return { total: 0, withAIO: 0, wavesCited: 0, geoScore: 0, results: [], citationCounts: {}, quickWins: [] };

    const keywords = await db('seo_target_keywords').where('priority', 1);
    const results = [];

    for (const kw of keywords) {
      const latest = await db('seo_rank_history')
        .where('keyword_id', kw.id)
        .orderBy('check_date', 'desc')
        .first();

      let sources = [];
      try { sources = typeof latest?.ai_overview_sources === 'string' ? JSON.parse(latest.ai_overview_sources) : (latest?.ai_overview_sources || []); } catch { /* corrupt json */ }

      results.push({
        keyword: kw.keyword,
        city: kw.primary_city,
        aioPresent: sources.length > 0,
        wavesCited: latest?.ai_overview_cited || false,
        sources,
      });
    }

    const total = results.length;
    const withAIO = results.filter(r => r.aioPresent).length;
    const wavesCited = results.filter(r => r.wavesCited).length;

    // Competitor citation counts (exclude explicitly uncited top-level aio.references metadata)
    const citationCounts = {};
    results.forEach(r => {
      r.sources
        .filter(s => s && s.cited !== false)
        .forEach(s => {
          const d = s.domain || 'unknown';
          citationCounts[d] = (citationCounts[d] || 0) + 1;
        });
    });

    const quickWins = results.filter(r => r.aioPresent && !r.wavesCited);

    return { total, withAIO, wavesCited, geoScore: total > 0 ? Math.round(wavesCited / total * 100) : 0, results, citationCounts, quickWins };
  }
}

module.exports = new AIOverviewTracker();
