/**
 * Link Prospect Indexer (Backlink Manager M1)
 *
 * Answers "link status on Google" for each LIVE prospect:
 *   - indexing_status: is the EXTERNAL page hosting our link in Google's index?
 *     (an unindexed linking page passes ~no equity). Checked via DataForSEO `site:`
 *     SERP — GSC URL Inspection CANNOT see third-party URLs.
 *   - quality_signals.target_indexed: is OUR linked-to money page indexed? Checked via
 *     GSC URL Inspection (works only on our own verified property). Cached per target
 *     page within a run to conserve quota.
 *
 * Credit discipline:
 *   - Group live/indexed rows by normalized live_url so each page is looked up ONCE per run
 *     and the verdict is written to every row sharing that page.
 *   - Dollar budget guard (DAILY_BUDGET_USD = $0.10, compared in whole cents) + hard attempt cap (30).
 *   - A free failure (cost 0, verdict unknown) gets one immediate retry.
 *   - Demoting an already-indexed row requires two consecutive clean `not_indexed` answers
 *     on separate runs (tracked in quality_signals.index_no_streak).
 */
const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const SearchConsole = require('./search-console-v2');

const DAILY_BUDGET_USD = 0.10;
const DEFAULT_MAX_ATTEMPTS = 30;

function oldestCheckMs(rows) {
  let oldest = Infinity;
  for (const r of rows) {
    if (r.last_index_check == null) return -Infinity;
    const ms = new Date(r.last_index_check).getTime();
    if (Number.isNaN(ms)) return -Infinity;
    if (ms < oldest) oldest = ms;
  }
  return oldest;
}

function groupProspectsByPage(prospects) {
  const byKey = new Map();
  for (const p of prospects) {
    const key = dataforseo.normalizeIndexedUrl(p.live_url);
    if (!key) continue;
    let group = byKey.get(key);
    if (!group) {
      group = { key, liveUrl: p.live_url, rows: [] };
      byKey.set(key, group);
    }
    group.rows.push(p);
  }
  return Array.from(byKey.values()).sort((a, b) => oldestCheckMs(a.rows) - oldestCheckMs(b.rows));
}

function buildQualitySignalsPatch(tgt, nextStreak) {
  let expr = "COALESCE(quality_signals, '{}'::jsonb)";
  const bindings = [];
  if (tgt !== null) {
    expr = `jsonb_set(${expr}, '{target_indexed}', to_jsonb(?::boolean), true)`;
    bindings.push(tgt);
  }
  if (nextStreak !== null) {
    expr = `jsonb_set(${expr}, '{index_no_streak}', to_jsonb(?::int), true)`;
    bindings.push(nextStreak);
  }
  if (bindings.length === 0) return null;
  return db.raw(expr, bindings);
}

function buildRowPatch(p, verdict, tgt, now) {
  const patch = {
    last_index_check: now,
    updated_at: now,
  };
  const isIndexedRow = p.status === 'indexed' || p.indexing_status === 'indexed';
  const prevStreak = Number(p.quality_signals?.index_no_streak) || 0;
  let nextStreak = null;

  if (verdict === 'indexed') {
    patch.indexing_status = 'indexed';
    patch.status = 'indexed';
    if (prevStreak > 0) nextStreak = 0;
  } else if (verdict === 'not_indexed') {
    if (!isIndexedRow) {
      patch.indexing_status = 'not_indexed';
      if (prevStreak > 0) nextStreak = 0;
    } else if (prevStreak < 1) {
      // First clean "no" on an indexed row: hold both status fields, record streak=1,
      // and clear last_index_check so this page runs first on the next sweep.
      nextStreak = 1;
      patch.last_index_check = null;
    } else {
      // Second consecutive clean "no": demote and clear streak.
      patch.indexing_status = 'not_indexed';
      patch.status = 'live';
      nextStreak = 0;
    }
  }

  // Patch ONLY changed keys on the live jsonb value — never a wholesale snapshot write —
  // so a concurrent verifier/Omega run can't have its omega_* dedupe keys erased.
  const qsPatch = buildQualitySignalsPatch(tgt, nextStreak);
  if (qsPatch) patch.quality_signals = qsPatch;
  return patch;
}

function budgetReached(spentUsd, budgetCents) {
  if (!Number.isFinite(budgetCents)) return false;
  return Math.round(spentUsd * 100) >= budgetCents;
}

async function lookupPageWithRetry(liveUrl, state, { budgetCents, maxAttempts }) {
  try {
    state.attempts++;
    const first = await dataforseo.checkIndexedDetailed(liveUrl);
    if (first.paymentRequired) {
      state.paymentRequired = true;
      return 'unknown';
    }
    const firstCost = Number(first.cost) || 0;
    state.spentUsd += firstCost;

    // Free failure (cost 0, unknown): one immediate retry within the caps.
    if (
      first.verdict === 'unknown'
      && firstCost === 0
      && state.attempts < maxAttempts
      && !budgetReached(state.spentUsd, budgetCents)
    ) {
      state.attempts++;
      const retry = await dataforseo.checkIndexedDetailed(liveUrl);
      if (retry.paymentRequired) {
        state.paymentRequired = true;
        return 'unknown';
      }
      state.spentUsd += Number(retry.cost) || 0;
      return retry.verdict;
    }
    return first.verdict;
  } catch (err) {
    logger.error(`[link-indexer] lookup failed for ${liveUrl}: ${err.message}`);
    return 'unknown';
  }
}

async function persistGroupRows(rows, verdict, now, targetIndexed) {
  let checked = 0;
  for (const p of rows) {
    try {
      const tgt = await targetIndexed(p.target_page);
      const patch = buildRowPatch(p, verdict, tgt, now);
      await db('seo_link_prospects').where({ id: p.id }).update(patch);
      checked++;
    } catch (err) {
      logger.error(`[link-indexer] ${p.id} (${p.target_domain}) failed: ${err.message}`);
    }
  }
  return checked;
}

async function indexProspects(
  prospects,
  targetCache = new Map(),
  { budgetUsd = DAILY_BUDGET_USD, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {},
) {
  const empty = {
    pages: 0, answered: 0, indexed: 0, notIndexed: 0, unknown: 0,
    checked: 0, attempts: 0, spentUsd: 0,
  };
  const groups = prospects.length ? groupProspectsByPage(prospects) : [];
  if (groups.length === 0) return empty;

  // GSC target-page indexation — inspect each unique target page once per run.
  async function targetIndexed(targetPage) {
    if (!targetPage) return null;
    if (targetCache.has(targetPage)) return targetCache.get(targetPage);
    const r = await SearchConsole.inspectUrl(targetPage);
    const val = r.ok ? r.indexed : null;
    targetCache.set(targetPage, val);
    return val;
  }

  const budgetCents = Number.isFinite(budgetUsd) ? Math.round(budgetUsd * 100) : Infinity;
  const state = { attempts: 0, spentUsd: 0, paymentRequired: false };
  const tally = { pages: 0, answered: 0, indexed: 0, notIndexed: 0, unknown: 0, checked: 0 };
  const now = new Date();

  for (const group of groups) {
    if (state.paymentRequired || budgetReached(state.spentUsd, budgetCents) || state.attempts >= maxAttempts) break;

    const verdict = await lookupPageWithRetry(group.liveUrl, state, { budgetCents, maxAttempts });
    if (state.paymentRequired) {
      logger.warn('[link-indexer] stopping run: DataForSEO returned 402 Payment Required');
      break;
    }
    tally.pages++;
    if (verdict === 'indexed') { tally.indexed++; tally.answered++; }
    else if (verdict === 'not_indexed') { tally.notIndexed++; tally.answered++; }
    else tally.unknown++;

    tally.checked += await persistGroupRows(group.rows, verdict, now, targetIndexed);
  }

  return { ...tally, attempts: state.attempts, spentUsd: state.spentUsd };
}

async function run({ budgetUsd = DAILY_BUDGET_USD, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
  // Fetch all live/indexed rows so every row of a checked page is updated together.
  const prospects = await db('seo_link_prospects')
    .whereIn('status', ['live', 'indexed'])
    .whereNotNull('live_url')
    .orderByRaw('last_index_check NULLS FIRST');

  if (prospects.length === 0) {
    logger.info('[link-indexer] no live prospects to check');
    return { pages: 0, answered: 0, indexed: 0, notIndexed: 0, unknown: 0, checked: 0, attempts: 0, spentUsd: 0 };
  }

  const res = await indexProspects(prospects, new Map(), { budgetUsd, maxAttempts });
  logger.info(
    `[link-indexer] pages ${res.pages}, answered ${res.answered}, indexed ${res.indexed}, not_indexed ${res.notIndexed}, unknown ${res.unknown}, spent $${res.spentUsd.toFixed(2)}`,
  );
  return res;
}

async function runOne(prospectOrId) {
  const prospect = typeof prospectOrId === 'object'
    ? prospectOrId
    : await db('seo_link_prospects').where({ id: prospectOrId }).first();
  if (!prospect || !prospect.live_url || !['live', 'indexed'].includes(prospect.status)) {
    return { pages: 0, answered: 0, indexed: 0, notIndexed: 0, unknown: 0, checked: 0, attempts: 0, spentUsd: 0 };
  }

  const targetKey = dataforseo.normalizeIndexedUrl(prospect.live_url);
  const allLive = await db('seo_link_prospects')
    .whereIn('status', ['live', 'indexed'])
    .whereNotNull('live_url');
  const pageRows = (Array.isArray(allLive) ? allLive : []).filter(
    (r) => dataforseo.normalizeIndexedUrl(r.live_url) === targetKey,
  );
  if (!pageRows.some((r) => r.id === prospect.id)) {
    pageRows.unshift(prospect);
  }

  // One page lookup per admin button press (2 attempts allows 1 free-failure retry).
  const res = await indexProspects(pageRows, new Map(), { budgetUsd: Infinity, maxAttempts: 2 });
  logger.info(
    `[link-indexer] checked selected prospect ${prospect.id} (${pageRows.length} rows): indexed ${res.indexed}, not_indexed ${res.notIndexed}, unknown ${res.unknown}, spent $${res.spentUsd.toFixed(2)}`,
  );
  return res;
}

module.exports = { run, runOne, DAILY_BUDGET_USD, DEFAULT_MAX_ATTEMPTS, _test: { groupProspectsByPage, buildRowPatch } };
