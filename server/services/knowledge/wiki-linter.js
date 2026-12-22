'use strict';

const db = require('../../models/db');
const logger = require('../logger');
const { questionKey } = require('./knowledge-gaps-weekly');

const RETIRED_MIRROR_SOURCES = ['auto-sync', 'wiki-sync', 'wiki-import'];
const READONLY_REGISTER_SOURCE = 'email-division-fact-register';
const STALE_DAYS = 120;
const THIN_WORD_LIMIT = 50;
const GAPS_WINDOW_DAYS = 30;
const MAX_GAPS = 15;
// The order the screen lists issues in: the most severe first.
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

function wordCountOf(article) {
  if (typeof article.word_count === 'number' && article.word_count > 0) return article.word_count;
  return String(article.content || '').trim().split(/\s+/).filter(Boolean).length;
}

function freshestTimestamp(article) {
  return article.last_verified_at || article.last_verified || article.updated_at || article.created_at || null;
}

function collectArticleIssues(written, nowMs) {
  const issues = [];
  const staleCutoffMs = nowMs - STALE_DAYS * 86400000;

  for (const article of written) {
    // Which article an issue is about, and the collection the screen lists it under.
    const about = {
      id: article.id,
      collection: article.source === 'lawn-archive' ? 'lawn-archive' : 'written',
      article: article.path || article.slug || article.id,
      title: article.title,
    };
    if (article.status === 'flagged') {
      issues.push({ type: 'flagged', ...about, detail: 'Flagged for owner review', severity: 'high' });
    }

    const freshTs = freshestTimestamp(article);
    const freshMs = freshTs ? new Date(freshTs).getTime() : NaN;
    if (!Number.isFinite(freshMs) || freshMs < staleCutoffMs) {
      const days = Number.isFinite(freshMs) ? Math.round((nowMs - freshMs) / 86400000) : null;
      issues.push({
        type: 'stale',
        ...about,
        detail: days != null ? `Last verified ${days} days ago (>${STALE_DAYS}d)` : 'Never verified',
        severity: 'medium',
      });
    }

    const words = wordCountOf(article);
    if (words < THIN_WORD_LIMIT) {
      issues.push({
        type: 'thin',
        ...about,
        detail: words === 0 ? 'Article body is empty' : `Only ${words} words`,
        severity: 'low',
      });
    }
  }

  // The sort is stable: within one severity the articles keep their order.
  return issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

function groupKnowledgeGaps(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = questionKey(row.query);
    if (!key) continue;
    const entry = groups.get(key) || {
      question: String(row.query || '').trim(),
      count: 0,
      noneCount: 0,
      sources: new Set(),
      lastAskedAt: null,
    };
    entry.count += 1;
    if (row.coverage === 'none') entry.noneCount += 1;
    if (row.asked_by) entry.sources.add(row.asked_by);
    const ts = row.created_at ? new Date(row.created_at).toISOString() : null;
    if (ts && (!entry.lastAskedAt || ts > entry.lastAskedAt)) entry.lastAskedAt = ts;
    groups.set(key, entry);
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count || b.noneCount - a.noneCount || String(b.lastAskedAt || '').localeCompare(String(a.lastAskedAt || '')))
    .slice(0, MAX_GAPS)
    .map((g) => ({
      question: g.question,
      count: g.count,
      coverage: g.noneCount === g.count ? 'none' : 'partial',
      sources: [...g.sources],
      lastAskedAt: g.lastAskedAt,
    }));
}

async function loadRecentGaps(nowMs) {
  try {
    const since = new Date(nowMs - GAPS_WINDOW_DAYS * 86400000);
    const rows = await db('knowledge_queries')
      .where('created_at', '>=', since)
      .whereIn('coverage', ['none', 'partial'])
      .select('query', 'asked_by', 'coverage', 'created_at')
      .orderBy('created_at', 'desc')
      .limit(250);
    return groupKnowledgeGaps(rows);
  } catch (err) {
    logger.warn(`[wiki-linter] recent gaps lookup skipped: ${err.message}`);
    return [];
  }
}

async function loadIndexCorpora() {
  try {
    const rows = await db('knowledge_embeddings')
      .select('source')
      .count('id as chunks')
      .countDistinct('source_id as docs')
      .max('updated_at as last_synced_at')
      .groupBy('source')
      .orderBy('source');
    return rows.map((row) => ({
      source: row.source,
      chunks: parseInt(row.chunks || 0, 10),
      docs: parseInt(row.docs || 0, 10),
      lastSyncedAt: row.last_synced_at || null,
    }));
  } catch (err) {
    logger.warn(`[wiki-linter] index corpus lookup skipped: ${err.message}`);
    return [];
  }
}

class WikiLinter {
  async runHealthCheck(now = new Date()) {
    const nowMs = now.getTime();
    logger.info('Running deterministic knowledge health check...');

    const rows = await db('knowledge_base')
      .where((b) => b.whereNull('source').orWhereNotIn('source', RETIRED_MIRROR_SOURCES))
      .whereRaw('active IS NOT FALSE')
      .where((b) => b.whereNull('status').orWhereIn('status', ['active', 'flagged']))
      .whereRaw("LEFT(COALESCE(path, ''), 6) <> 'wiki/_'")
      .select(
        'id', 'path', 'slug', 'title', 'category', 'source', 'status',
        'word_count', 'content', 'visible_to_techs',
        'last_verified', 'last_verified_at', 'updated_at', 'created_at',
      );

    const written = rows.filter((row) => row.source !== READONLY_REGISTER_SOURCE);
    const citedResearchCount = rows.length - written.length;
    const lawnArchiveCount = written.filter((row) => row.source === 'lawn-archive').length;
    const techVisibleCount = written.filter((row) => row.visible_to_techs === true && row.status !== 'flagged').length;

    const issues = collectArticleIssues(written, nowMs);
    const [gaps, corpora] = await Promise.all([loadRecentGaps(nowMs), loadIndexCorpora()]);

    const categories = {};
    for (const article of written) {
      if (article.category) categories[article.category] = (categories[article.category] || 0) + 1;
    }

    const issueCounts = {
      flagged: issues.filter((i) => i.type === 'flagged').length,
      stale: issues.filter((i) => i.type === 'stale').length,
      thin: issues.filter((i) => i.type === 'thin').length,
    };

    const penalty = issueCounts.flagged * 10 + issueCounts.stale * 5 + issueCounts.thin * 2;
    const healthScore = Math.max(0, Math.min(100, 100 - penalty));

    logger.info(`Knowledge health check: ${written.length} written articles, score ${healthScore}/100, ${issues.length} issues, ${gaps.length} gap groups`);
    return {
      totalArticles: written.length,
      writtenArticles: written.length,
      techVisibleCount,
      flaggedCount: issueCounts.flagged,
      staleCount: issueCounts.stale,
      citedResearchCount,
      lawnArchiveCount,
      categoryCounts: categories,
      issues,
      issueCounts,
      gaps,
      corpora,
      healthScore,
    };
  }
}

module.exports = new WikiLinter();
module.exports._internals = { collectArticleIssues, groupKnowledgeGaps, STALE_DAYS, THIN_WORD_LIMIT };
