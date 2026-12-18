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

async function persistTodayAiOverview(keywordId, today, items, wavesCited, sources, hasAio) {
  const { parseSerpSnapshot, upsertDailySerpSnapshot } = RankTracker._private || {};
  const parsed = parseSerpSnapshot ? parseSerpSnapshot(items) : null;
  const snapshot = parsed
    ? { ...parsed, aiOverviewCited: wavesCited, aiOverviewSources: sources }
    : {
      organicPosition: null,
      mapPackPosition: null,
      serpFeatures: { ai_overview: hasAio },
      aiOverviewCited: wavesCited,
      aiOverviewSources: sources,
      competitorPositions: [],
    };
  return upsertDailySerpSnapshot(keywordId, today, snapshot);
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
    const dropAlert = persisted.wrote ? await detectPriorityDrop(kw, today, persisted.organicPosition) : null;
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
