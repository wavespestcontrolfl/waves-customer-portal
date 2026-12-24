const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const { etDateString } = require('../../utils/datetime-et');
const RankTracker = require('./rank-tracker');

const { hasPopulatedSerpRow } = RankTracker._private;

async function persistTodayAiOverview(kw, today, items, wavesCited, sources, hasAio) {
  const { parseSerpSnapshot, upsertDailySerpSnapshot } = RankTracker._private || {};
  const parsed = parseSerpSnapshot ? parseSerpSnapshot(items, kw) : null;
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
  return upsertDailySerpSnapshot(kw.id, today, snapshot, kw);
}

function serpItemsFromResponse(data) {
  const { extractSerpResultItems } = RankTracker._private || {};
  if (extractSerpResultItems) return extractSerpResultItems(data);
  const rawItems = data?.tasks?.[0]?.result?.[0]?.items;
  return Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : null;
}

async function runClaimedAiOverviewCheck(kw, today) {
  const rechecked = await db('seo_rank_history').where({ keyword_id: kw.id, check_date: today }).first();
  if (hasPopulatedSerpRow(rechecked, kw)) {
    return { reused: true, wrote: false, cited: Boolean(rechecked.ai_overview_cited) };
  }
  if (dataforseo.isPaymentRequired?.()) {
    return { reused: false, wrote: false, cited: false, skipped: 'payment_required' };
  }
  const { findAiOverview, extractAiOverviewSources } = RankTracker._private || {};
  const location = kw.primary_city ? `${kw.primary_city},Florida,United States` : 'Bradenton,Florida,United States';
  const data = await dataforseo.serpOrganic(kw.keyword, location);
  if (!data && dataforseo.isPaymentRequired?.()) {
    return { reused: false, wrote: false, cited: false, skipped: 'payment_required' };
  }
  const items = serpItemsFromResponse(data);
  if (!items) return { reused: false, wrote: false, cited: false, skipped: 'no_result' };

  const aio = findAiOverview ? findAiOverview(items) : items.find((i) => i.type === 'ai_overview');
  const { sources, wavesCited } = aio
    ? (extractAiOverviewSources ? extractAiOverviewSources(aio) : { sources: [], wavesCited: false })
    : { sources: [], wavesCited: false };
  const persisted = await persistTodayAiOverview(kw, today, items, wavesCited, sources, Boolean(aio));
  if (!persisted.wrote && !persisted.matched) {
    return { reused: false, wrote: false, cited: false, skipped: 'stale_keyword' };
  }
  return { reused: false, wrote: persisted.wrote, cited: persisted.cited };
}

// A stored row that says whether an AI Overview was on the page. The empty row
// a failed check leaves behind says nothing either way.
const AIO_CHECK_SQL = "(jsonb_exists(serp_features, 'ai_overview') OR COALESCE(ai_overview_sources, '[]'::jsonb) <> '[]'::jsonb)";

function parseStored(value, fallback) {
  if (typeof value !== 'string') return value || fallback;
  try { return JSON.parse(value) || fallback; } catch { return fallback; }
}

// What a keyword's latest real check says. The weekly check sees that an AI
// Overview is there but seldom reads its sources, so "not cited" is only
// known when sourcesRead is true.
// With no such check (`checked` false) nothing is known about the keyword,
// so it does not count as a page without an AI Overview either.
// A top-level reference (cited: false) is a page Google may have consulted, not one the answer cites.
function aiOverviewRow(kw, latest) {
  const stored = parseStored(latest?.ai_overview_sources, []);
  const sources = Array.isArray(stored) ? stored : [];
  const sourcesRead = Boolean(latest?.ai_overview_cited) || sources.some((s) => s && s.cited !== false);
  return {
    keyword: kw.keyword,
    city: kw.primary_city,
    checked: Boolean(latest),
    aioPresent: sources.length > 0 || parseStored(latest?.serp_features, {}).ai_overview === true,
    sourcesRead,
    wavesCited: latest?.ai_overview_cited || false,
    sources,
  };
}

class AIOverviewTracker {
  async checkKeyword(kw, today) {
    // RankTracker runs at 5:05 AM ET Sunday and already parses AI Overviews from the same
    // DataForSEO organic SERP response. Reuse today's row instead of paying twice.
    const todayRow = await db('seo_rank_history').where({ keyword_id: kw.id, check_date: today }).first();
    if (hasPopulatedSerpRow(todayRow, kw)) {
      return { reused: true, wrote: false, cited: Boolean(todayRow.ai_overview_cited) };
    }
    if (dataforseo.configured === false) {
      return { reused: false, wrote: false, cited: false, skipped: 'unconfigured' };
    }

    const { withKeywordSerpClaim, serpQueryKey } = RankTracker._private;
    const claim = await withKeywordSerpClaim(kw.id, today, () => runClaimedAiOverviewCheck(kw, today), serpQueryKey(kw));
    if (claim.claimed) return claim.value;
    if (claim.reason && claim.reason !== 'lease_held' && claim.reason !== 'in_flight') {
      throw new Error(`SERP claim unavailable (${claim.reason})`);
    }

    const afterWait = await db('seo_rank_history').where({ keyword_id: kw.id, check_date: today }).first();
    if (hasPopulatedSerpRow(afterWait, kw)) {
      return { reused: true, wrote: false, cited: Boolean(afterWait.ai_overview_cited) };
    }
    return { reused: false, wrote: false, cited: false, skipped: 'in_progress' };
  }

  async trackDaily() {
    const today = etDateString();
    const keywords = await db('seo_target_keywords').where('priority', 1).limit(20);
    logger.info(`AI Overview tracker: checking ${keywords.length} keywords`);

    let checked = 0, cited = 0, reused = 0;

    for (const kw of keywords) {
      try {
        const res = await this.checkKeyword(kw, today);
        if (res.skipped === 'payment_required') {
          logger.warn('AI Overview tracker: stopping run — DataForSEO returned 402 Payment Required');
          break;
        }
        if (res.skipped) continue;
        if (res.reused) reused++;
        if (res.cited) cited++;
        checked++;
      } catch (err) {
        logger.error(`AIO check failed for "${kw.keyword}": ${err.message}`);
      }
    }

    if (keywords.length > 0 && RankTracker._private?.refreshDailyRankDropAlert) {
      await RankTracker._private.refreshDailyRankDropAlert(today);
    }

    logger.info(`AI Overview: ${checked} checked (${reused} reused from rank tracker), ${cited} citing Waves`);
    return { checked, cited, reused };
  }

  async getDashboard() {
    const hasTable = await db.schema.hasTable('seo_target_keywords');
    if (!hasTable) return { total: 0, checked: 0, withAIO: 0, withSources: 0, wavesCited: 0, geoScore: 0, results: [], citationCounts: {}, quickWins: [] };

    const keywords = await db('seo_target_keywords').where('priority', 1);
    const results = [];

    const { snapshotMatchesKeyword, serpQueryKey } = RankTracker._private;
    for (const kw of keywords) {
      const rawLatest = await db('seo_rank_history')
        .where('keyword_id', kw.id)
        .whereRaw(`(COALESCE(serp_features->>'query_key', '') = '' OR serp_features->>'query_key' = ?) AND ${AIO_CHECK_SQL}`, [serpQueryKey(kw)])
        .orderBy('check_date', 'desc')
        .first();
      results.push(aiOverviewRow(kw, rawLatest && snapshotMatchesKeyword(rawLatest, kw) ? rawLatest : null));
    }

    const total = results.length;
    const checked = results.filter(r => r.checked).length;
    const withAIO = results.filter(r => r.aioPresent).length;
    const withSources = results.filter(r => r.sourcesRead).length;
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

    // Only a page whose sources were read can show that Waves is missing from them.
    const quickWins = results.filter(r => r.sourcesRead && !r.wavesCited);

    return { total, checked, withAIO, withSources, wavesCited, geoScore: total > 0 ? Math.round(wavesCited / total * 100) : 0, results, citationCounts, quickWins };
  }
}

module.exports = new AIOverviewTracker();
