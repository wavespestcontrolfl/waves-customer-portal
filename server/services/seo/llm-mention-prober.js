/**
 * LLM Mention Prober — answer-engine visibility tracking (AEO).
 *
 * For each managed query, asks the major answer engines a real prospect-style
 * question and records whether Waves Pest Control shows up, where it ranks
 * among competitors, which of our pages get cited, and the sentiment.
 *
 * Coverage (hybrid, per owner decision 2026-05-30):
 *   - ChatGPT  → the ChatGPT app via DataForSEO's LLM scraper   [DATAFORSEO_*]
 *                (owner decision 2026-10-01; falls back to the OpenAI
 *                search-grounded API when LLM_MENTIONS_APP_SCRAPER=false
 *                or DataForSEO is not configured)               [OPENAI_API_KEY]
 *   - Gemini   → the Gemini app via DataForSEO's LLM scraper    [DATAFORSEO_*]
 *                (same switch; API fallback: Google google_search
 *                grounding tool)                                [GEMINI_API_KEY]
 *   - Claude   → Anthropic web_search tool (live web)           [ANTHROPIC_API_KEY]
 *   - Google AI Overview → DataForSEO SERP AI overview          [DATAFORSEO_*]
 *   - Perplexity → Sonar search-grounded model (live web)       [PERPLEXITY_API_KEY]
 *
 * A platform whose key/gate is missing is skipped silently — the run degrades
 * to whatever providers are configured rather than failing.
 */

const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const dataforseo = require('./dataforseo');
const { ledgerFetchJson } = require('../llm/ledger-fetch');
const appScraper = require('./llm-app-scraper');
const {
  RANK_METHOD_KNOWN_LIST, WAVES_RE, URL_RE, COMPETITORS, knownCompetitorHits, rankFor, rivalsOf,
} = require('./llm-mention-companies');
const MODELS = require('../../config/models');
const { anthropicMaxTokens } = require('../llm/anthropic-wire');
const { stripThinkingBlocks } = require('../llm/deep');
const benchmark = require('../../data/aeo-benchmark-v1.json');
const {
  MEASUREMENT_VERSION, observationDate, asJsonArray, cleanUrls, isOwnedUrl,
  isMeasuredAnswer, ownedCitations, citationMatchesPage, summarizeObservations,
} = require('./aeo-measurement');
const { scoreEntityAnswer, isEntityQuestion, buildEntityDashboard } = require('./aeo-entity-facts');
const { etDateString, addETDays } = require('../../utils/datetime-et');

// Trend/share-of-voice window. Fetch by date range rather than a fixed row cap
// so a busy query set (≈queries × platforms rows/day) can't truncate history.
const TREND_DAYS = 30;
const { isEnabled } = require('../../config/feature-gates');
const { ledgerCall, ledgerCallRejected } = require('../llm-dispatch-metrics');

let Anthropic = null;
try { Anthropic = require('@anthropic-ai/sdk'); } catch { /* SDK absent in some envs */ }

// ── Detection constants ──────────────────────────────────────────────────────
// WAVES_RE, COMPETITORS and the all-companies ranking live in
// llm-mention-companies.js.
// Cost guard — hard ceiling on probes per run regardless of query × platform math.
// 300 = six platforms × the 40 benchmark questions (240, observed daily) plus
// the ancillary reserve below (60, rotating).
const configuredProbeCap = Number(process.env.LLM_MENTIONS_MAX_PROBES || 300);
const MAX_PROBES_PER_RUN = Number.isSafeInteger(configuredProbeCap) && configuredProbeCap >= 0 ? configuredProbeCap : 300;
// A fifth of the ceiling is held for ancillary queries (custom, entity cohort)
// so a benchmark that fills the ceiling can never starve them outright.
const ANCILLARY_RESERVE_SHARE = 0.2;

// The sentiment reply must be ONE allowlisted label, unambiguously: its first
// word is a label and no other label appears anywhere in it. A substring
// search used to take whichever label it checked first — "not negative;
// neutral" read as negative — and record that as a successful call
// (Codex r13 on #4884). Anything else is null (caller: unclassified + failed row).
const SENTIMENT_LABELS = new Set(['positive', 'neutral', 'negative']);
function parseSentimentLabel(text) {
  const words = String(text || '').toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length || !SENTIMENT_LABELS.has(words[0])) return null;
  const labels = new Set(words.filter((w) => SENTIMENT_LABELS.has(w)));
  return labels.size === 1 ? words[0] : null;
}

// A row written before rank_method existed ranked Waves only against the
// hard-coded COMPETITORS list.
const rankMethodOf = row => row.rank_method || RANK_METHOD_KNOWN_LIST;

// rankMethods labels which rank semantics a group's `recommended` (top-3) rate
// mixes; the rates themselves are unchanged (no backfill of old rows).
function rankMethodsOf(rows) {
  return [...new Set(rows.map(rankMethodOf))].sort();
}

function observationGroups(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([key, observations]) => ({
    key, ...summarizeObservations(observations), rankMethods: rankMethodsOf(observations),
  }));
}

// Headline rows: for a platform that has a current surface (ChatGPT and Gemini
// have two, the API probe and the consumer app), only that surface's newest
// row per question counts, so the 30-day overlap after a switch never counts a
// question twice or mixes surfaces in one rate. Other platforms keep every
// model cohort, as before. `grid` is newest first, so the first row seen for a
// (question, platform) is its newest.
function headlineRows(grid, currentSurfaces) {
  if (!currentSurfaces) return grid;
  const seen = new Set();
  return grid.filter(row => {
    if (!currentSurfaces[row.llm_platform]) return true;
    if (!appScraper.onCurrentSurface(row, currentSurfaces)) return false;
    const key = `${row.query}::${row.llm_platform}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildDashboard(rows, queries, { configuredPlatforms = null, currentSurfaces = null } = {}) {
  const questionMap = new Map(benchmark.questions.map(q => [q.query, q]));
  const managed = new Map(queries.map(q => [q.query, q]));
  const latest = new Map();
  // Input is newest first. Keep different provider model versions separate so
  // an env swap cannot silently become a before/after content improvement.
  for (const row of rows) {
    const key = `${row.query}::${row.llm_platform}::${row.model_version}`;
    if (!latest.has(key)) latest.set(key, row);
  }
  const grid = [...latest.values()].map(row => ({
    ...row,
    rank_method: rankMethodOf(row),
    waves_cited_urls: ownedCitations(row),
    measured: isMeasuredAnswer(row),
    benchmark_id: questionMap.get(row.query)?.id || null,
    target_cited: ownedCitations(row).some(url => citationMatchesPage(url, questionMap.get(row.query)?.target_path)),
    city: managed.get(row.query)?.city || questionMap.get(row.query)?.city || 'SWFL',
    intent: questionMap.get(row.query)?.intent || (isEntityQuestion(row.query) ? 'entity' : 'custom'),
  }));
  // `grid` keeps every model cohort (per-model breakdowns); `headline` is what
  // the summary, benchmark and entity rates and the competitor counts read.
  const headline = headlineRows(grid, currentSurfaces);
  const fixed = headline.filter(row => row.benchmark_id);
  const fixedAll = grid.filter(row => row.benchmark_id);
  const pageCites = new Map();
  const competitors = new Map();
  for (const row of rows) {
    for (const url of ownedCitations(row)) pageCites.set(url, (pageCites.get(url) || 0) + 1);
  }
  for (const row of headline.filter(isMeasuredAnswer)) {
    for (const name of rivalsOf(row)) competitors.set(name, (competitors.get(name) || 0) + 1);
  }
  const byPlatform = observationGroups(grid, row => `${row.llm_platform} · ${row.model_version || 'legacy'}`);
  // Coverage: the expected active-question x configured-engine pairs, each
  // classified by its NEWEST observation in this window (any model cohort)
  // as measured, no answer, legacy or unresolved — or missing when it has
  // none. These partition the expected pairs. The rates above stay per model
  // cohort (a pair holds one row per model), so their counts are NOT a
  // partition of the pairs (Codex r4 on #5123). The engine denominator is the CONFIGURED provider set (getDashboard
  // passes the prober's own `providers`), never the engines that happened to
  // succeed: runDaily skips null probes, so a newly enabled provider or one
  // failing for the whole window has no rows, and deriving engines from rows
  // would turn a total outage into apparent full coverage. Callers that pass
  // no config fall back to the observed engines.
  const activeQuestionCount = benchmark.questions.filter(q => managed.has(q.query)).length;
  const observedEngines = [...new Set(grid.map(row => row.llm_platform))];
  // Only an OMITTED option falls back to the observed set — an explicitly
  // passed EMPTY array (every provider disabled) must stay empty, not read
  // as "not configured" and silently repopulate from history (codex P1).
  const configuredEngines = Array.isArray(configuredPlatforms)
    ? [...new Set(configuredPlatforms)]
    : observedEngines;
  const configuredSet = new Set(configuredEngines);
  // Restricted to currently-active questions: a deactivated benchmark
  // question's historical observations must not subtract from the active
  // cohort's gap — deactivating a question should never silently shrink
  // `missing` toward zero. Restricted to configured engines for the same
  // reason: a removed provider's old rows must not offset a live one's gap.
  // `fixed` keeps the input's newest-first order, so the first row seen for a
  // pair is its newest observation across model cohorts.
  const newestByPair = new Map();
  for (const row of fixed) {
    if (!managed.has(row.query) || !configuredSet.has(row.llm_platform)) continue;
    const pair = `${row.query}::${row.llm_platform}`;
    if (!newestByPair.has(pair)) newestByPair.set(pair, row);
  }
  const expectedObservations = activeQuestionCount * configuredEngines.length;
  const missing = Math.max(0, expectedObservations - newestByPair.size);
  const pairs = summarizeObservations([...newestByPair.values()]);
  return {
    summary: {
      ...summarizeObservations(headline),
      queriesTracked: new Set(headline.map(row => row.query)).size,
      platforms: observedEngines,
      configuredPlatforms: configuredEngines,
      rankMethods: rankMethodsOf(headline),
    },
    benchmark: {
      version: benchmark.version,
      questions: benchmark.questions.length,
      activeQuestions: activeQuestionCount,
      observedQuestions: new Set(fixed.filter(isMeasuredAnswer).map(row => row.query)).size,
      ...summarizeObservations(fixed),
      rankMethods: rankMethodsOf(fixed),
      expectedObservations,
      missing,
      coverage: {
        expected: expectedObservations,
        measured: pairs.measured,
        noAnswer: pairs.noAnswer,
        legacy: pairs.legacy,
        unresolved: pairs.unresolved,
        missing,
      },
      byPlatform: observationGroups(fixedAll, row => `${row.llm_platform} · ${row.model_version || 'legacy'}`),
      byCity: observationGroups(fixed, row => row.city),
      byIntent: observationGroups(fixed, row => row.intent),
    },
    // What the engines say ABOUT Waves (owner-approved facts vs forbidden
    // claims). Separate cohort; never blended into the citation benchmark.
    entity: buildEntityDashboard(headline, queries),
    byPlatform,
    trend: observationGroups(rows.filter(row => questionMap.has(row.query)), row => `${observationDate(row.check_date)} · ${row.llm_platform} · ${row.model_version || 'legacy'}`),
    grid,
    citedPages: [...pageCites].map(([url, count]) => ({ url, count })).sort((a, b) => b.count - a.count).slice(0, 20),
    competitors: [...competitors].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
  };
}

class LLMMentionProber {
  /** The managed list is authoritative, including an intentionally empty list. */
  async getQueries() {
    return db('seo_llm_mention_queries').where('active', true).orderBy('created_at', 'asc');
  }

  // ── Per-provider probes. Each returns { text, citedUrls, model, grounded } or null. ──

  async probeOpenAI(query) {
    if (!process.env.OPENAI_API_KEY) return null;
    // The retired 4o search preview returns 404. Keep the dedicated Chat
    // Completions search workload and record its reported model separately.
    const model = process.env.OPENAI_MENTIONS_MODEL || 'gpt-5-search-api';
    try {
      const data = await ledgerFetchJson('openai', model, () => fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: {
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          web_search_options: {},
          messages: [{ role: 'user', content: query }],
        }),
      }), { laneId: 'mentions_prober' });
      const msg = data?.choices?.[0]?.message || {};
      const text = msg.content || '';
      if (!text.trim()) ledgerCallRejected(data, 'empty_text');
      const annotations = Array.isArray(msg.annotations) ? msg.annotations : [];
      const citedUrls = annotations
        .filter(a => a?.type === 'url_citation')
        .map(a => a?.url_citation?.url || a?.url)
        .filter(Boolean);
      return { text, citedUrls, model: data.model || model, grounded: true, answerAvailable: !msg.refusal && !!text.trim() };
    } catch (err) {
      logger.warn(`[llm-mentions] OpenAI probe failed: ${err.message}`);
      return null;
    }
  }

  async probeGemini(query) {
    if (!process.env.GEMINI_API_KEY) return null;
    // Preserve the configured benchmark model across comparable runs.
    const model = process.env.GEMINI_MENTIONS_MODEL || 'gemini-3.5-flash-lite';
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const data = await ledgerFetchJson('gemini', model, () => fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: query }] }],
          tools: [{ google_search: {} }], // live grounding
        }),
      }), { laneId: 'mentions_prober' });
      const cand = data?.candidates?.[0] || {};
      const text = (cand.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('\n');
      if (!text.trim()) ledgerCallRejected(data, 'empty_text');
      const chunks = cand.groundingMetadata?.groundingChunks || [];
      // A grounding chunk is a search source. Only a support tying it to an
      // answer segment makes it a citation (generateContent response contract).
      const supports = cand.groundingMetadata?.groundingSupports || [];
      const indexes = supports.flatMap(s => s.segment?.text || s.segment?.endIndex > s.segment?.startIndex
        ? (s.groundingChunkIndices || []) : []);
      const attributed = indexes.filter(Number.isInteger).map(i => chunks[i]?.web?.uri).filter(Boolean);
      const sourceUrls = cleanUrls(chunks.map(c => c?.web?.uri));
      const { citedUrls, complete } = await this.resolveGoogleCitations(attributed);
      return { text, citedUrls, sourceUrls, citationsComplete: complete, model: data.modelVersion || model, grounded: true };
    } catch (err) {
      logger.warn(`[llm-mentions] Gemini probe failed: ${err.message}`);
      return null;
    }
  }

  /**
   * ChatGPT as the app shows it (DataForSEO LLM scraper, US-level location).
   * null = nothing measured (gate off / unconfigured / request or task error):
   * no row, retried next run. No per-request API fallback: a silent switch
   * would mix two models under one platform row; flip the env to change engine.
   */
  async probeChatGPTApp(query) {
    return this.probeAppScraper('chatgpt', appScraper.CHATGPT_PATH, appScraper.chatGPTRequestBody(query),
      appScraper.parseChatGPTScraper, query);
  }

  async probeGeminiApp(query, queryRow = null) {
    return this.probeAppScraper('gemini', appScraper.GEMINI_PATH, appScraper.geminiRequestBody(query, queryRow?.city),
      appScraper.parseGeminiScraper, query);
  }

  async probeAppScraper(platform, path, body, parseResponse, query) {
    try {
      const data = await dataforseo.request(path, body);
      if (data == null) return null;
      const probe = parseResponse(data);
      if (!probe) {
        const task = data?.tasks?.[0];
        logger.warn(`[llm-mentions] ${platform} app scraper task error ${task?.status_code} (${task?.status_message}) for "${query}"`);
        return null;
      }
      if (probe.costUsd > 0) logger.info(`[llm-mentions] ${platform} app scraper cost $${probe.costUsd} (${probe.model})`);
      return probe;
    } catch (err) {
      logger.warn(`[llm-mentions] ${platform} app scraper failed: ${err.message}`);
      return null;
    }
  }

  async probeClaude(query) {
    if (!process.env.ANTHROPIC_API_KEY || !Anthropic) return null;
    const model = process.env.MODEL_MENTIONS || MODELS.WORKHORSE;
    try {
      // maxRetries: 0 — same rule as the #1408 lookup clients: an SDK retry
      // re-runs the whole web_search budget (max_uses), so the default of 2
      // could fan one probe out to 3x the searches on a transient 429/5xx.
      // The probe already degrades to null on error.
      const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: 60000 });
      const resp = await ledgerCall('anthropic', model, () => client.messages.create({
        model,
        max_tokens: 1024,
        messages: [{ role: 'user', content: query }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
      }), { laneId: 'mentions_prober' });
      const blocks = resp.content || [];
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const citedUrls = [];
      for (const b of blocks.filter(block => block.type === 'text')) {
        for (const c of (b.citations || [])) {
          if (c.url) citedUrls.push(c.url);
        }
      }
      return { text, citedUrls, model: resp.model || model, grounded: true, answerAvailable: resp.stop_reason !== 'refusal' && !!text.trim() };
    } catch (err) {
      logger.warn(`[llm-mentions] Claude probe failed: ${err.message}`);
      return null;
    }
  }

  async probeGoogleAIOverview(query) {
    try {
      // AI Overviews arrive as an `ai_overview` item inside the ORGANIC SERP
      // response — there is no /serp/google/ai_overview/ endpoint. The old
      // path 404'd at the task level ("Invalid Path", status 40402) on every
      // probe since 2026-05-30, and those errors were recorded as legitimate
      // "no overview" observations (the 0/1092 finding, purged by migration
      // 20260729020000). load_async_ai_overview makes DataForSEO wait for the
      // async-loaded overview content instead of returning a stub.
      const data = await dataforseo.request('/serp/google/organic/live/advanced', [{
        keyword: query,
        location_name: 'Bradenton,Florida,United States',
        language_name: 'English',
        load_async_ai_overview: true,
      }]);
      // null = not attempted (unconfigured / gate off / request error) → caller
      // skips, no cost, retries next run.
      if (data == null) return null;
      const task = data?.tasks?.[0];
      // Task-level error (bad path/params/quota) is NOT an observation — the
      // lookup didn't measure the SERP, so recording it would poison the
      // share-of-voice series exactly like the Invalid Path incident did.
      if (task?.status_code !== 20000) {
        logger.warn(`[llm-mentions] AI Overview task error ${task?.status_code} (${task?.status_message}) for "${query}"`);
        return null;
      }
      // A successful SERP with no ai_overview item is a real paid observation:
      // Google showed no overview for this query. It must be recorded so
      // idempotency fires — otherwise the same paid miss re-runs every day,
      // blowing past MAX_PROBES_PER_RUN.
      const items = task?.result?.[0]?.items || [];
      return this.googleAnswerProbe(items.find(i => i.type === 'ai_overview'), 'dataforseo:ai_overview');
    } catch (err) {
      logger.warn(`[llm-mentions] AI Overview probe failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Google AI Mode (a different Google surface from the AI Overview, kept as
   * its own platform). The scraper answers with the same `ai_overview` item
   * shape, so it reads through the same parser. No answer item is recorded as
   * an empty observation (idempotency); a request or task error is not.
   */
  async probeGoogleAIMode(query, queryRow = null) {
    try {
      const data = await dataforseo.request(appScraper.AI_MODE_PATH, appScraper.aiModeRequestBody(query, queryRow?.city));
      if (data == null) return null;
      const task = data?.tasks?.[0];
      if (task?.status_code !== 20000) {
        logger.warn(`[llm-mentions] AI Mode task error ${task?.status_code} (${task?.status_message}) for "${query}"`);
        return null;
      }
      const probe = this.googleAnswerProbe(task?.result?.[0]?.items?.find(i => i.type === 'ai_overview'), 'dataforseo:google_ai_mode');
      probe.costUsd = Number(task.cost) || 0;
      if (probe.costUsd > 0) logger.info(`[llm-mentions] AI Mode cost $${probe.costUsd}`);
      return probe;
    } catch (err) {
      logger.warn(`[llm-mentions] AI Mode probe failed: ${err.message}`);
      return null;
    }
  }

  // The ai_overview item of a Google SERP / AI Mode response → probe shape.
  googleAnswerProbe(aio, model) {
    if (!aio) return { text: '', citedUrls: [], model, grounded: true };
    // Never scan a serialized result object as prose: source titles/URLs can
    // name Waves even when the actual overview does not.
    const text = aio.markdown || (aio.items || []).map(item => item.text || '').join('\n');
    // Top-level references are pages that MAY have been used. Only links
    // and references attached to a textual answer element prove usage.
    const elements = asJsonArray(aio.items).filter(item => item.type === 'ai_overview_element' && (item.text || item.markdown));
    const citedUrls = elements.flatMap(item => [...asJsonArray(item.references), ...asJsonArray(item.links)]).map(r => r?.url).filter(Boolean);
    const sourceUrls = asJsonArray(aio.references).map(r => r?.url).filter(Boolean);
    return { text, citedUrls, sourceUrls, citationsComplete: citedUrls.length > 0 || sourceUrls.length === 0,
      model, grounded: true };
  }

  async probePerplexity(query) {
    if (!process.env.PERPLEXITY_API_KEY) return null;
    // Keep Sonar API observations separate from the consumer interface.
    const model = process.env.PERPLEXITY_MENTIONS_MODEL || 'sonar';
    try {
      const data = await ledgerFetchJson('perplexity', model, () => fetch('https://api.perplexity.ai/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: {
          'Authorization': `Bearer ${process.env.PERPLEXITY_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: query }],
        }),
      }), { laneId: 'mentions_prober' });
      const text = data?.choices?.[0]?.message?.content || '';
      if (!text.trim()) ledgerCallRejected(data, 'empty_text');
      // Sonar's [n] markers address the citation array. Unused search results
      // and unused entries in that array are not attached to the answer.
      const citations = asJsonArray(data.citations);
      const used = [...text.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1]) - 1);
      const citedUrls = used.map(index => citations[index]).filter(Boolean);
      const sourceUrls = [...citations, ...asJsonArray(data.search_results).map(r => r?.url)];
      return { text, citedUrls, sourceUrls, model: data.model || model, grounded: true };
    } catch (err) {
      logger.warn(`[llm-mentions] Perplexity probe failed: ${err.message}`);
      return null;
    }
  }

  async resolveGoogleCitations(urls) {
    const citedUrls = [];
    let complete = true;
    for (const value of cleanUrls(urls)) {
      const url = new URL(value);
      if (url.hostname !== 'vertexaisearch.cloud.google.com') {
        citedUrls.push(value);
        continue;
      }
      // Follow only the provider's known redirect endpoint, with no forwarded
      // credentials and no request to the destination. Unresolved attribution
      // is excluded from citation rates rather than recorded as a Waves miss.
      if (url.protocol !== 'https:' || !url.pathname.startsWith('/grounding-api-redirect/')) {
        complete = false;
        continue;
      }
      try {
        const res = await fetch(value, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
        const [destination] = cleanUrls([res.headers.get('location')]);
        if (res.body) await res.body.cancel();
        if (res.status >= 300 && res.status < 400 && destination
          && new URL(destination).hostname !== url.hostname) citedUrls.push(destination);
        else complete = false;
      } catch { complete = false; }
    }
    return { citedUrls, complete };
  }

  /**
   * Which surface each two-surface platform is measured on right now (read
   * with `providers`, from the same switch): the dashboard's headline rates
   * count only that surface's rows.
   */
  get currentSurfaces() {
    return appScraper.currentSurfaces(process.env.LLM_MENTIONS_APP_SCRAPER, dataforseo.configured);
  }

  /** Map platform key → probe fn. */
  get providers() {
    const providers = {};
    // ChatGPT and Gemini measure the consumer apps through DataForSEO by
    // default (owner decision 2026-10-01); each keeps ONE row per question per
    // day, so the scraper replaces the API probe rather than running beside it.
    // The stored model_version tells the two kinds of row apart.
    if (appScraper.appScraperEnabled(process.env.LLM_MENTIONS_APP_SCRAPER, dataforseo.configured)) {
      providers.chatgpt = q => this.probeChatGPTApp(q);
      providers.gemini = (q, queryRow) => this.probeGeminiApp(q, queryRow);
      // AI Mode has no API-probe equivalent, so it rides the same switch and
      // simply disappears when the switch is off.
      providers.google_ai_mode = (q, queryRow) => this.probeGoogleAIMode(q, queryRow);
    } else {
      if (process.env.OPENAI_API_KEY) providers.chatgpt = q => this.probeOpenAI(q);
      if (process.env.GEMINI_API_KEY) providers.gemini = q => this.probeGemini(q);
    }
    if (process.env.ANTHROPIC_API_KEY && Anthropic) providers.claude = q => this.probeClaude(q);
    if (dataforseo.configured) providers.google_ai_overview = q => this.probeGoogleAIOverview(q);
    if (process.env.PERPLEXITY_API_KEY) providers.perplexity = q => this.probePerplexity(q);
    return providers;
  }

  /** Deterministic parse of a probe result into a mention row payload. */
  parse(probe) {
    const text = probe.text || '';
    const prose = text.replace(URL_RE, url => ' '.repeat(url.length));
    const lower = prose.toLowerCase();

    // Only provider-attributed citations count. Bare URLs in generated prose
    // and the broader source pool remain evidence, not citation successes.
    const citedUrls = cleanUrls(probe.citedUrls);
    const wavesCitedUrls = citedUrls.filter(isOwnedUrl);

    const brandInText = WAVES_RE.test(prose);
    const wavesMentioned = brandInText;
    const wavesIdx = lower.search(WAVES_RE);

    // Every company the answer names, in order of first mention, with Waves at
    // its position: rank_position is Waves' place in THAT list, not among the
    // hard-coded rivals only. Provider brand entities lead when the scraper
    // supplies them; known rivals are always added by text position.
    const { companies: companiesNamed, rankMethod, rankPosition: allNamedRank } = rankFor(text, { entities: probe.entities });
    const competitors = knownCompetitorHits(lower)
      .map(({ key, idx }) => ({ name: key, context: text.substring(idx, idx + 120) }));
    const rankPosition = brandInText ? allNamedRank : null;

    return {
      wavesMentioned,
      mentionContext: brandInText ? text.substring(Math.max(0, wavesIdx - 60), wavesIdx + 240) : null,
      competitors,
      companiesNamed,
      rankMethod,
      rankPosition,
      citedUrls,
      wavesCitedUrls,
      sourceUrls: cleanUrls(probe.sourceUrls),
      answerAvailable: probe.answerAvailable ?? !!text.trim(),
      citationsComplete: probe.citationsComplete !== false,
    };
  }

  /**
   * Light LLM sentiment pass, only when Waves is actually mentioned. Returns
   * null — unclassified, stored as NULL — when no label was obtained (no
   * key/SDK, a provider error, an off-contract reply): the recommended rate
   * reads this label, so a fallback 'neutral' would turn an outage into
   * "not recommended" (Codex r4 on #5123).
   */
  async classifySentiment(context) {
    if (!context || !process.env.ANTHROPIC_API_KEY || !Anthropic) return null;
    try {
      const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
      const resp = await ledgerCall('anthropic', MODELS.FAST, () => client.messages.create({
        model: MODELS.FAST,
        max_tokens: anthropicMaxTokens(MODELS.FAST, 8),
        messages: [{
          role: 'user',
          content: `An AI answer mentioned "Waves Pest Control" like this:\n"""${context}"""\nReply with ONE word — positive, neutral, or negative — for how it portrays Waves.`,
        }],
      }), { laneId: 'mentions_sentiment' });
  // Thinking-block guard: WORKHORSE/FAST resolve to a model that can lead
  // with a thinking block (no .text) on larger inputs, which made a blind
  // content[0] read return '' — see event-ingestion.js for the incident.
      const label = parseSentimentLabel(stripThinkingBlocks(resp).content?.[0]?.text);
      if (!label) ledgerCallRejected(resp, 'invalid_output');
      return label;
    } catch {
      return null;
    }
  }

  /**
   * Run one probe pass across all managed queries × configured platforms.
   * Idempotent: skips any (query, platform) already recorded for today.
   */
  async runDaily() {
    if (!isEnabled('seoIntelligence')) {
      logger.info('[llm-mentions] seoIntelligence gate off — skipping');
      return { skipped: true };
    }

    const batchId = crypto.randomUUID();
    const checkDate = etDateString();
    const queries = await this.getQueries();
    const providers = this.providers;
    const platforms = Object.keys(providers);

    // Advance one attempt window each ET calendar day, including failed pairs.
    // Successful-observation timestamps cannot rotate failures: enough broken
    // pairs would remain perpetually oldest and monopolize the run ceiling.
    // The fixed benchmark's pairs run first, every day, within the ceiling
    // minus the ancillary reserve; ancillary queries (custom, entity cohort)
    // rotate through the reserve plus anything the benchmark left unused, so
    // neither cohort can push the other out of the ceiling.
    const benchmarkQueries = new Set(benchmark.questions.map(q => q.query));
    const pairs = queries.flatMap(qrow => platforms.map(platform => ({ qrow, platform, key: `${qrow.query}::${platform}` })))
      .sort((a, b) => a.key.localeCompare(b.key));
    const dayOrdinal = Math.floor(Date.parse(`${checkDate}T00:00:00Z`) / 86400000);
    const rotate = (list, window) => {
      const offset = list.length ? (dayOrdinal * window) % list.length : 0;
      return [...list.slice(offset), ...list.slice(0, offset)];
    };
    const benchmarkPairs = pairs.filter(pair => benchmarkQueries.has(pair.qrow.query));
    const ancillaryPairs = pairs.filter(pair => !benchmarkQueries.has(pair.qrow.query));
    const ancillaryReserve = Math.min(ancillaryPairs.length, Math.floor(MAX_PROBES_PER_RUN * ANCILLARY_RESERVE_SHARE));
    const benchmarkBudget = MAX_PROBES_PER_RUN - ancillaryReserve;
    const pending = [
      ...rotate(benchmarkPairs, benchmarkBudget).map(pair => ({ ...pair, benchmark: true })),
      ...rotate(ancillaryPairs, MAX_PROBES_PER_RUN - Math.min(benchmarkPairs.length, benchmarkBudget)),
    ];

    // Today's already-recorded (query, platform) pairs → idempotency set.
    const existing = await db('seo_llm_mentions')
      .where('check_date', checkDate)
      .select('query', 'llm_platform');
    const done = new Set(existing.map(r => `${r.query}::${r.llm_platform}`));

    let attempted = 0, benchmarkAttempted = 0, probed = 0, inserted = 0, wavesHits = 0, scraperCostUsd = 0;
    for (const { qrow, platform, benchmark: isBenchmark } of pending) {
      if (attempted >= MAX_PROBES_PER_RUN) {
        logger.warn(`[llm-mentions] Hit MAX_PROBES_PER_RUN (${MAX_PROBES_PER_RUN}); stopping early`);
        break;
      }
      if (done.has(`${qrow.query}::${platform}`)) continue;
      // Benchmark pairs stop at their budget; the reserve is ancillary-only.
      if (isBenchmark && benchmarkAttempted >= benchmarkBudget) continue;

      attempted++; // a failed request may still have incurred provider cost
      if (isBenchmark) benchmarkAttempted++;
      const probe = await providers[platform](qrow.query, qrow);
      if (!probe) continue;
      probed++;
      scraperCostUsd += probe.costUsd || 0;

      const parsed = this.parse(probe);
      const sentiment = parsed.wavesMentioned
        ? await this.classifySentiment(parsed.mentionContext)
        : 'neutral';
      // Deterministic fact score for entity-cohort questions; null elsewhere.
      // The scored text is persisted whole so the stored answer reproduces
      // the score; other answers keep the storage cap.
      const entityFacts = parsed.answerAvailable ? scoreEntityAnswer(qrow.query, probe.text) : null;
      const responseRaw = entityFacts ? (probe.text || '') : (probe.text || '').substring(0, 8000);
      if (parsed.wavesMentioned) wavesHits++;

      // onConflict ignore is the race backstop: two overlapping runs (e.g.
      // scheduler on multiple pods + an admin scan) both build `done` before
      // either insert, so the unique (query, llm_platform, check_date) index
      // is what actually prevents duplicate same-day observations.
      const ins = await db('seo_llm_mentions').insert({
        query_id: qrow.id || null,
        batch_id: batchId,
        llm_platform: platform,
        query: qrow.query,
        response_raw: responseRaw,
        mention_context: parsed.mentionContext,
        waves_mentioned: parsed.wavesMentioned,
        competitors_mentioned: JSON.stringify(parsed.competitors),
        companies_named: JSON.stringify(parsed.companiesNamed),
        rank_method: parsed.rankMethod,
        cited_urls: JSON.stringify(parsed.citedUrls),
        waves_cited_urls: JSON.stringify(parsed.wavesCitedUrls),
        source_urls: JSON.stringify(parsed.sourceUrls),
        measurement_version: MEASUREMENT_VERSION,
        answer_available: parsed.answerAvailable,
        citations_complete: parsed.citationsComplete,
        rank_position: parsed.rankPosition,
        entity_facts: entityFacts ? JSON.stringify(entityFacts) : null,
        sentiment,
        sentiment_status: parsed.wavesMentioned ? (sentiment ? 'classified' : 'unclassified') : null,
        model_version: probe.model,
        grounded: !!probe.grounded,
        check_date: checkDate,
      }).onConflict(['query', 'llm_platform', 'check_date']).ignore();
      if (ins.rowCount !== 0) inserted++;
    }

    logger.info(`[llm-mentions] batch ${batchId}: ${probed} probed, ${inserted} recorded, ${wavesHits} Waves hits`
      + (scraperCostUsd > 0 ? `, app scraper cost $${scraperCostUsd.toFixed(3)}` : ''));
    return { batchId, attempted, probed, inserted, wavesHits };
  }

  /**
   * Mention and linked-citation rates use answered, attributable V2 probes.
   * Legacy, no-answer and unresolved-source observations remain visible but
   * never become citation misses. API probes are not consumer UI measurements.
   */
  async getDashboard() {
    const since = etDateString(addETDays(new Date(), -(TREND_DAYS - 1)));
    const rows = await db('seo_llm_mentions')
      .where('check_date', '>=', since)
      .orderBy('check_date', 'desc');
    const queries = await this.getQueries();
    return buildDashboard(rows.filter(row => queries.some(q => q.query === row.query)), queries, {
      configuredPlatforms: Object.keys(this.providers),
      currentSurfaces: this.currentSurfaces,
    });
  }
}

module.exports = new LLMMentionProber();
module.exports.LLMMentionProber = LLMMentionProber;
module.exports.buildDashboard = buildDashboard;
module.exports.parseSentimentLabel = parseSentimentLabel;
module.exports.COMPETITORS = COMPETITORS;
