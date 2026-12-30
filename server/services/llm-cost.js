'use strict';

/**
 * Estimated LLM spend (GATE_LLM_COST_TRACKING, dark).
 *
 *   pullPrices()          copy OpenRouter's public per-token prices into
 *                         llm_model_prices (weekly; never hand-typed — owner
 *                         ruling 2026-09-03 in config/models.js)
 *   laneCosts(from, to)   estimated USD per switchboard lane over [from, to),
 *                         from the call ledger's token columns
 *   runLlmCostCheck()     daily: refresh prices when a week old, then raise
 *                         ONE admin item listing lanes whose spend yesterday
 *                         jumped well above their own recent average
 *
 * Every number is an ESTIMATE: tokens from the ledger (llm_dispatch_log,
 * GATE_LLM_CALL_LEDGER) times today's list price, at the long-prompt tier
 * the feed lists for a call whose prompt reaches it. Where the ledger cannot
 * tell which of two listed rates applied (cache lifetime; a missing
 * cache-read or reasoning rate), the higher one is used: an estimate may run
 * high, never low. Where no safe rate exists (a session turn reaching a
 * tier, cache writes with no listed write rate), the call is unpriced. Each
 * weekly pull replaces the table, so a model the feed dropped is unpriced. Per-request fees that are not tokens (web search, image
 * inputs) are not recorded in the ledger and are not included. Rows the ledger has no
 * usage for, and models the feed does not list, are counted as unpriced —
 * never guessed. Video calls and live dictation (a socket) write no ledger
 * row, so they are not in these totals. Picture output is counted, unpriced.
 * The ledger does not say which of a call's tokens were audio: a lane or model
 * that hears audio (sendsAudio) has every input token priced at the dearer of
 * the model's text and audio input rate; any other call prices input at the
 * text rate. Nothing here is customer-facing.
 */

const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const { llmCostTrackingLive, gateEnvValue } = require('../config/feature-gates');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const PRICES = 'llm_model_prices';
const LEDGER = 'llm_dispatch_log';
// Plain /models lists text models only. Transcription is left out on purpose: some of those are listed per second of sound, not per token.
const FEED_URL = 'https://openrouter.ai/api/v1/models?output_modalities=text,embeddings,decisions';
const FEED_TIMEOUT_MS = 20000;
// A real feed lists hundreds of models; far fewer usable rows means the
// response changed shape, and writing it would blank good prices.
const MIN_FEED_ROWS = 20;
const PRICE_MAX_AGE_DAYS = 7;
// OpenRouter id prefix → the ledger's provider column.
const FEED_PROVIDERS = Object.freeze({ anthropic: 'anthropic', openai: 'openai', google: 'gemini', typesafe: 'typesafe', cloudflare: 'cloudflare' });
const LIVE_WORKLOAD = "(workload IS NULL OR workload = 'live')";
// Same rows the hub sums: per-call rows and per-turn session deltas.
const ROW_KINDS = ['call', 'session_turn'];
// A call whose usage was never captured is unknown spend, except a single call the provider REFUSED
// with a status the SDKs never retry (error_code '<provider>_<status>': a bad, unauthorized, unpaid,
// forbidden, missing, too-large or invalid request, e.g. anthropic_400, openai_401, gemini_402). Such a
// status ends the first and only attempt before any processing, so the call billed nothing. A retryable
// status (408, 409, 429, 5xx incl. 503/529) can be the last of several SDK attempts, an earlier one of
// which may have billed, so it stays unknown, like a timeout, a body read failure or an unclassified
// 'error' (pre-push review rounds on #6669). Single calls only: a Managed Agent session_turn can carry a
// refused status from its event stream after the agent already did billable work (the message is posted
// before the stream opens), so a session turn with no usage stays unknown (Codex P2 on #6669).
const REFUSED_STATUSES = ['400', '401', '402', '403', '404', '413', '422'];
const USAGE_UNKNOWN_SQL = `input_tokens IS NULL AND NOT (row_kind = 'call' AND ok IS FALSE AND COALESCE(error_code, '') ~ '^[a-z0-9]+_(${REFUSED_STATUSES.join('|')})$')`;

// Spend-spike rule: yesterday's estimated spend on a lane is at least
// MIN_USD AND at least MULTIPLIER × its average day over the 7 days before.
const ALERT_CATEGORY = 'llm_cost';
const KEY_PREFIX = 'llm-cost-spike:';
const INTRADAY_KEY_PREFIX = 'llm-cost-intraday:';
const LINK = '/admin/agents';
const BASELINE_DAYS = 7;
const MAX_LISTED = 8;
function positiveEnv(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
const alertMinUsd = () => positiveEnv('LLM_COST_ALERT_MIN_USD', 5);
const alertMultiplier = () => positiveEnv('LLM_COST_ALERT_MULTIPLIER', 3);
const intradayMinUsd = () => positiveEnv('LLM_COST_INTRADAY_MIN_USD', 3);
const intradayMultiplier = () => positiveEnv('LLM_COST_INTRADAY_MULTIPLIER', 4);
const intradayMinCalls = () => positiveEnv('LLM_COST_INTRADAY_MIN_CALLS', 25);

// ── Model ids ────────────────────────────────────────────────────────

/**
 * One key per model id, feed or ledger: lowercase, no provider prefix,
 * ":variant" or "-latest", dots as dashes. A trailing date stamp is KEPT:
 * a dated snapshot can be priced apart from its alias.
 *   "<vendor>/<family>-4.5"     → "<family>-4-5"
 *   "<family>-4-5-<yyyymmdd>"   → "<family>-4-5-<yyyymmdd>"
 */
function normalizeModelId(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  let s = id.trim().toLowerCase();
  s = s.slice(s.lastIndexOf('/') + 1);
  s = s.split(':')[0];
  s = s.replace(/\./g, '-');
  s = s.replace(/-latest$/, '');
  return s || null;
}

// The undated alias a dated key belongs to ("x-20251001" / "x-2025-10-01" → "x").
function aliasKeyOf(key) {
  // Jev runs pinned to a patch ("jev-1-13-0"); the feed lists and prices the release ("jev-1-13").
  return key.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '').replace(/^(jev-\d+-\d+)-\d+$/, '$1');
}

const RATE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'audioInput'];
const sameRates = (a, b) => RATE_KEYS.every((k) => a[k] === b[k]);
const samePrice = (a, b) => sameRates(a, b)
  && (a.tiers || []).length === (b.tiers || []).length
  && (a.tiers || []).every((t, i) => t.minPromptTokens === b.tiers[i].minPromptTokens && sameRates(t, b.tiers[i]));

// A call served at fast speed is ledgered as "<model>-fast"
// (llm-dispatch-metrics anthropicServedModel). Anthropic's fast mode list rate
// is a multiple of the model's standard rate; only a model on the registry's
// exact map is priced. Any other "-fast" key is unpriced (fail closed), never
// billed at the standard rate.
const FAST_SUFFIX = '-fast';
const FAST_MODE_MULTIPLIER = MODELS.ANTHROPIC_FAST_MODE_PRICE_MULTIPLIER || {};

const scaleRates = (r, m) => Object.fromEntries(RATE_KEYS.map((k) => [k, r[k] == null ? r[k] : r[k] * m]));

function fastPriceFor(prices, baseKey) {
  const multiplier = FAST_MODE_MULTIPLIER[baseKey];
  const base = multiplier ? priceFor(prices, baseKey) : null;
  if (!base) return null;
  return {
    ...scaleRates(base, multiplier),
    tiers: (base.tiers || []).map((t) => ({ minPromptTokens: t.minPromptTokens, ...scaleRates(t, multiplier) })),
  };
}

/**
 * The price for a ledger model, or null (unpriced). Its own key first. A
 * dated model the feed does not list takes its undated alias's price only
 * while every snapshot the feed lists for that alias costs the same as the
 * alias: if any differs, which one this model bills as is unknown, so it is
 * unpriced. Anything else (a preview build, a renamed model) is unpriced —
 * never priced as a lookalike.
 */
function priceFor(prices, model) {
  const key = normalizeModelId(model);
  if (!key) return null;
  if (prices.has(key)) return prices.get(key);
  if (key.endsWith(FAST_SUFFIX)) return fastPriceFor(prices, key.slice(0, -FAST_SUFFIX.length));
  const alias = aliasKeyOf(key);
  if (alias === key || !prices.has(alias)) return null;
  const aliasPrice = prices.get(alias);
  for (const [k, p] of prices) {
    if (k !== alias && aliasKeyOf(k) === alias && !samePrice(p, aliasPrice)) return null;
  }
  return aliasPrice;
}

// ── Price feed ───────────────────────────────────────────────────────

// Long-prompt tiers ("overrides": higher rates once a call's prompt reaches
// min_prompt_tokens) → stored rows, or null when a tier is unreadable (the
// model is then left out of the pull: which calls a tier covers is unknown).
// A tier with no usable input or output rate is kept with nulls, so the calls
// it covers count as unpriced.
function parseTiers(overrides) {
  if (overrides == null) return [];
  if (!Array.isArray(overrides)) return null;
  const tiers = [];
  for (const o of overrides) {
    const min = Number(o?.min_prompt_tokens);
    if (!Number.isInteger(min) || min <= 0) return null;
    tiers.push({
      min_prompt_tokens: min,
      input_per_mtok: perMillion(o.prompt),
      output_per_mtok: perMillion(o.completion),
      cache_read_per_mtok: perMillion(o.input_cache_read),
      cache_write_per_mtok: cacheWriteRate(o),
      reasoning_per_mtok: perMillion(o.internal_reasoning),
      audio_input_per_mtok: perMillion(o.audio),
    });
  }
  return tiers.sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
}

// Feed prices are strings of USD per token; stored per million tokens.
function perMillion(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n * 1e6).toFixed(6));
}

// The ledger's cache_write_tokens does not say which cache lifetime a write
// bought, and a one-hour write costs more than a five-minute one: the higher
// listed rate (overestimate, never under).
function cacheWriteRate(pricing) {
  const rates = [perMillion(pricing?.input_cache_write), perMillion(pricing?.input_cache_write_1h)].filter((v) => v != null);
  return rates.length ? Math.max(...rates) : null;
}

/** Feed JSON → price rows (pure). Unknown providers, variants and unpriced models are dropped. */
function parseFeed(body, fetchedAt) {
  const rows = new Map();
  for (const m of Array.isArray(body?.data) ? body.data : []) {
    const id = typeof m?.id === 'string' ? m.id : '';
    const provider = FEED_PROVIDERS[id.split('/')[0]];
    // ":free" / ":thinking" variants are not what the APIs bill
    if (!provider || id.includes(':')) continue;
    const key = normalizeModelId(id);
    const pricing = m.pricing || {};
    const input = perMillion(pricing.prompt);
    const output = perMillion(pricing.completion);
    const tiers = parseTiers(pricing.overrides);
    if (!key || input == null || output == null || tiers == null) continue;
    const row = {
      model_key: key,
      provider,
      source: 'openrouter',
      source_model_id: id.slice(0, 200),
      input_per_mtok: input,
      output_per_mtok: output,
      cache_read_per_mtok: perMillion(pricing.input_cache_read),
      cache_write_per_mtok: cacheWriteRate(pricing),
      reasoning_per_mtok: perMillion(pricing.internal_reasoning),
      audio_input_per_mtok: perMillion(pricing.audio),
      pricing_tiers: tiers.length ? JSON.stringify(tiers) : null,
      fetched_at: fetchedAt,
    };
    // Two ids can still share a key ("x" and "x-latest"): keep the shorter.
    const existing = rows.get(key);
    if (!existing || id.length < existing.source_model_id.length) rows.set(key, row);
  }
  return [...rows.values()];
}

async function pullPrices({ conn = db, fetchImpl = fetch, now = new Date() } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  let body;
  try {
    const res = await fetchImpl(FEED_URL, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`price feed answered ${res.status}`);
    body = await res.json();
  } finally {
    clearTimeout(timer);
  }
  const rows = parseFeed(body, now);
  if (rows.length < MIN_FEED_ROWS) throw new Error(`price feed listed only ${rows.length} usable models; kept the stored prices`);
  // a pull is a snapshot: a model the feed stopped listing loses its price
  // (its calls count as unpriced) rather than billing at a stale one
  const retired = await conn.transaction(async (trx) => {
    await trx(PRICES).insert(rows).onConflict('model_key').merge();
    return trx(PRICES).whereNotIn('model_key', rows.map((r) => r.model_key)).del();
  });
  return { models: rows.length, retired: Number(retired) || 0 };
}

const num = (v) => (v == null ? null : Number(v));

async function loadPrices(conn = db) {
  const rows = await conn(PRICES).select('model_key', 'input_per_mtok', 'output_per_mtok', 'cache_read_per_mtok', 'cache_write_per_mtok', 'reasoning_per_mtok', 'audio_input_per_mtok', 'pricing_tiers', 'fetched_at');
  const map = new Map();
  let oldest = null;
  // the lowest tier threshold of any model: every call below it bills at
  // its model's base rate, so only calls at or above it are read one by one
  let tierFloor = null;
  for (const r of rows) {
    const rates = (x) => ({
      input: num(x.input_per_mtok),
      output: num(x.output_per_mtok),
      cacheRead: num(x.cache_read_per_mtok),
      cacheWrite: num(x.cache_write_per_mtok),
      reasoning: num(x.reasoning_per_mtok),
      audioInput: num(x.audio_input_per_mtok),
    });
    const stored = typeof r.pricing_tiers === 'string' ? JSON.parse(r.pricing_tiers) : r.pricing_tiers;
    const tiers = (Array.isArray(stored) ? stored : []).map((t) => ({ minPromptTokens: Number(t.min_prompt_tokens), ...rates(t) }));
    for (const t of tiers) if (tierFloor == null || t.minPromptTokens < tierFloor) tierFloor = t.minPromptTokens;
    map.set(r.model_key, { ...rates(r), tiers });
    const at = new Date(r.fetched_at);
    if (!oldest || at < oldest) oldest = at;
  }
  return { map, oldestFetchedAt: oldest, tierFloor };
}

// ── Cost ─────────────────────────────────────────────────────────────

// A call's whole prompt as the provider counts it for a long-prompt tier:
// Anthropic reports cache reads and writes beside input, the others inside it.
function promptTokens(provider, t) {
  const n = (v) => Math.max(0, Number(v) || 0);
  return provider === 'anthropic' ? n(t.input_tokens) + n(t.cached_input_tokens) + n(t.cache_write_tokens) : n(t.input_tokens);
}
const PROMPT_TOKENS_SQL = "CASE WHEN provider = 'anthropic' THEN COALESCE(input_tokens, 0) + COALESCE(cached_input_tokens, 0) + COALESCE(cache_write_tokens, 0) ELSE COALESCE(input_tokens, 0) END";

/** The rates one call bills at: the highest tier its prompt reaches, else the base (pure). */
function ratesForCall(p, prompt) {
  let rates = p;
  for (const t of p.tiers || []) if (prompt >= t.minPromptTokens) rates = t;
  return rates;
}

/**
 * Estimated USD for summed token counts on one provider + rates (pure).
 * Providers disagree on what the counts contain (llm-dispatch-metrics
 * extractUsage):
 *   anthropic  input EXCLUDES cache reads and writes, which are reported beside it
 *   openai     input INCLUDES cached tokens; output INCLUDES reasoning (the decision providers report neither)
 *   gemini     input INCLUDES cached tokens; thoughts are billed beside output
 * A missing cache-read / reasoning rate bills at the plain input / output
 * rate (an overestimate, never an underestimate); cache writes with no
 * listed write rate, or an unknown provider → null (unpriced).
 */
// Lanes whose calls send audio. Their totals price input with audioInputRates.
const AUDIO_INPUT_LANES = new Set(['call_sound_check', 'transcription', 'contact_pass', 'tech_dictation', 'voice_fill_transcription', 'social_video_words']);
const sendsAudio = (r) => AUDIO_INPUT_LANES.has(r.lane_id) || /transcribe/.test(r.model || '');

// Lanes whose output is pictures. Picture tokens cost far more than the listed text output rate, so they are unpriced.
const IMAGE_OUTPUT_LANES = new Set(['image_gen']);

// Lanes whose calls go through the provider's batch API, billed at half the listed rates.
const BATCH_LANES = new Set(['station_placement']);
const batchRates = (rates) => rates && scaleRates(rates, 0.5);

// The rates of a call whose input may be audio. Its input count has no audio share in it, so every input token
// is priced at the dearer of the text and the audio input rate (a model with no listed audio rate bills audio as
// text), and a cache read as plain input: the feed lists no cached-audio rate. The figure may read high, never low.
function audioInputRates(rates) {
  if (!rates || rates.input == null) return rates;
  const input = Math.max(rates.input, rates.audioInput ?? rates.input);
  return { ...rates, input, cacheRead: input };
}

// Every token of summed counts, each once: what a provider reports inside
// another count (see costUsd) is not added again.
function totalTokens(provider, t) {
  const n = (v) => Math.max(0, Number(v) || 0);
  return promptTokens(provider, t) + n(t.output_tokens) + (provider === 'gemini' ? n(t.reasoning_tokens) : 0);
}

const DECISION_PROVIDERS = new Set(['typesafe', 'cloudflare']);
function costUsd(provider, t, p) {
  if (!p || p.input == null || p.output == null) return null;
  const n = (v) => Math.max(0, Number(v) || 0);
  // a cache write can cost more than plain input: with no listed rate, unpriced
  if (provider === 'anthropic' && n(t.cache_write_tokens) > 0 && p.cacheWrite == null) return null;
  const input = n(t.input_tokens);
  const cached = n(t.cached_input_tokens);
  const cacheWrite = n(t.cache_write_tokens);
  const output = n(t.output_tokens);
  const reasoning = n(t.reasoning_tokens);
  const cacheRead = p.cacheRead ?? p.input;
  let perMillion;
  if (provider === 'anthropic') {
    perMillion = input * p.input + cached * cacheRead + cacheWrite * (p.cacheWrite || 0) + output * p.output;
  } else if (provider === 'openai' || DECISION_PROVIDERS.has(provider)) {
    perMillion = Math.max(0, input - cached) * p.input + cached * cacheRead + output * p.output;
  } else if (provider === 'gemini') {
    perMillion = Math.max(0, input - cached) * p.input + cached * cacheRead + output * p.output + reasoning * (p.reasoning ?? p.output);
  } else {
    return null;
  }
  return perMillion / 1e6;
}

// Token sums per lane × provider × model over [from, to). `usage_unknown`
// counts calls whose usage was never captured (null counters), except failed
// calls the provider refused before processing (USAGE_UNKNOWN_SQL): those bill
// nothing, and counting them turned a lane's spike check off for a week after
// one refused call. With a
// `tierFloor`, calls whose prompt reaches it come back one row each
// (`per_call`), so each can be priced at its own long-prompt tier; a sum of
// several calls cannot say which tier any of them reached. A session_turn
// row is itself a delta over one or more model calls: below the floor every
// call in it was too, at or above it the turn is ambiguous. `unit` ('hour' or
// 'day') splits every row by its ET bucket too, keyed as text.
const BUCKET_FORMATS = Object.freeze({ hour: 'YYYY-MM-DD"T"HH24', day: 'YYYY-MM-DD' });
function laneModelRows(from, to, conn = db, { tierFloor = null, unit = null } = {}) {
  const bucket = unit ? [conn.raw("to_char(created_at AT TIME ZONE 'America/New_York', ?) AS bucket", [BUCKET_FORMATS[unit]])] : [];
  const scoped = () => conn(LEDGER)
    .whereIn('row_kind', ROW_KINDS)
    .whereNotNull('lane_id')
    .whereRaw(LIVE_WORKLOAD)
    .where('created_at', '>=', from)
    .andWhere('created_at', '<', to);
  const sums = [
    conn.raw('COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens'),
    conn.raw('COALESCE(SUM(cached_input_tokens), 0)::bigint AS cached_input_tokens'),
    conn.raw('COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens'),
    conn.raw('COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens'),
    conn.raw('COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens'),
  ];
  const grouped = scoped();
  if (tierFloor != null) grouped.whereRaw(`${PROMPT_TOKENS_SQL} < ?`, [tierFloor]);
  // cache-writing calls are summed apart: a model with no listed write rate
  // leaves only them unpriced, not the whole lane × model
  grouped
    .groupByRaw(`lane_id, provider, COALESCE(served_model, requested_model), COALESCE(cache_write_tokens, 0) > 0, billed_key${unit ? ', bucket' : ''}`)
    .select(
      ...bucket,
      'lane_id',
      'provider',
      'billed_key',
      conn.raw('COALESCE(served_model, requested_model) AS model'),
      conn.raw('COUNT(*)::int AS calls'),
      conn.raw('COUNT(*) FILTER (WHERE NOT ok)::int AS errors'),
      conn.raw(`COUNT(*) FILTER (WHERE ${USAGE_UNKNOWN_SQL})::int AS usage_unknown`),
      ...sums,
    );
  if (tierFloor == null) return grouped;
  const long = scoped()
    .whereRaw(`${PROMPT_TOKENS_SQL} >= ?`, [tierFloor])
    .select(
      ...bucket,
      'lane_id',
      'row_kind',
      'provider',
      'billed_key',
      conn.raw('COALESCE(served_model, requested_model) AS model'),
      conn.raw('1 AS calls'),
      conn.raw('(NOT ok)::int AS errors'),
      conn.raw(`(${USAGE_UNKNOWN_SQL})::int AS usage_unknown`),
      conn.raw('true AS per_call'),
      ...['input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens']
        .map((c) => conn.raw(`COALESCE(${c}, 0)::bigint AS ${c}`)),
    );
  return Promise.all([grouped, long]).then(([a, b]) => [...a, ...b]);
}

/**
 * Estimated cost of one laneModelRows row (pure): { usd, unpricedCalls }.
 * unpricedCalls = calls with no usage (not counting failed calls the provider
 * refused: they bill nothing), plus every call on a model the price table does
 * not list, at a long-prompt tier the feed gives no rate for, or in a session
 * turn whose total prompt reaches a tier (one turn can be several shorter calls).
 */
function rowCost(r, prices) {
  const price = priceFor(prices, r.model);
  // a summed row holds only calls below every tier threshold: base rates
  let rates = price && r.per_call ? ratesForCall(price, promptTokens(r.provider, r)) : price;
  // a session turn that reached a tier may be several shorter calls: unknown which rate applies
  if (r.row_kind === 'session_turn' && rates !== price) rates = null;
  if (IMAGE_OUTPUT_LANES.has(r.lane_id)) rates = null;
  if (sendsAudio(r)) rates = audioInputRates(rates);
  if (BATCH_LANES.has(r.lane_id)) rates = batchRates(rates);
  const cost = costUsd(r.provider, r, rates);
  if (cost == null) return { usd: 0, unpricedCalls: Number(r.calls) || 0 };
  return { usd: cost, unpricedCalls: Number(r.usage_unknown) || 0 };
}

/** Fold lane × model rows into per-lane estimates (pure): Map(laneId → { usd, unpricedCalls, calls }). */
function foldLaneCosts(rows, prices) {
  const out = new Map();
  for (const r of rows) {
    const lane = out.get(r.lane_id) || { usd: 0, unpricedCalls: 0, calls: 0 };
    const cost = rowCost(r, prices);
    lane.calls += Number(r.calls) || 0;
    lane.usd += cost.usd;
    lane.unpricedCalls += cost.unpricedCalls;
    out.set(r.lane_id, lane);
  }
  return out;
}

/** Estimated spend per lane over [from, to), plus how old the oldest price is. */
async function laneCosts(from, to, { conn = db } = {}) {
  const prices = await loadPrices(conn);
  const rows = await laneModelRows(from, to, conn, { tierFloor: prices.tierFloor });
  return { byLane: foldLaneCosts(rows, prices.map), pricesFetchedAt: prices.oldestFetchedAt, priced: prices.map.size > 0 };
}

// ── Daily spend check ────────────────────────────────────────────────

const etMidnight = (date) => parseETDateTime(`${etDateString(date)}T00:00`);
const usd = (v) => `$${v >= 100 ? v.toFixed(0) : v.toFixed(2)}`;

/**
 * Lanes whose spend on `day` cleared the spike rule against their average
 * day over the baseline (pure). A lane with no baseline spend at all is a
 * spike once it clears the minimum. A lane with unpriced calls in the
 * baseline is not checked: its average would read low, so ordinary spend
 * could look like a spike. (Unpriced calls on the day itself only make its
 * estimate low, so a spike found there stands.)
 */
function findSpikes(dayByLane, baselineByLane, { minUsd = alertMinUsd(), multiplier = alertMultiplier(), baselineDays = BASELINE_DAYS } = {}) {
  const spikes = [];
  for (const [laneId, day] of dayByLane) {
    if (baselineByLane.get(laneId)?.unpricedCalls > 0) continue;
    const avg = (baselineByLane.get(laneId)?.usd || 0) / baselineDays;
    if (day.usd >= minUsd && day.usd >= multiplier * avg) spikes.push({ laneId, usd: day.usd, avgUsd: avg });
  }
  return spikes.sort((a, b) => b.usd - a.usd);
}

/**
 * Intraday runaway-loop check (pure): lanes whose spend since ET midnight
 * cleared `minUsd`, `minCalls`, and `multiplier` × their 7-day daily average.
 * Skips lanes with unpriced baseline calls (same fail-closed rule as findSpikes).
 */
function findIntradaySpikes(
  todayByLane,
  baselineByLane,
  { minUsd = intradayMinUsd(), multiplier = intradayMultiplier(), minCalls = intradayMinCalls(), baselineDays = BASELINE_DAYS } = {},
) {
  const spikes = [];
  for (const [laneId, today] of todayByLane) {
    if (baselineByLane.get(laneId)?.unpricedCalls > 0) continue;
    const avg = (baselineByLane.get(laneId)?.usd || 0) / baselineDays;
    const calls = today.calls || 0;
    if (calls >= minCalls && today.usd >= minUsd && today.usd >= multiplier * avg) {
      spikes.push({ laneId, usd: today.usd, avgUsd: avg, calls });
    }
  }
  return spikes.sort((a, b) => b.usd - a.usd);
}

/**
 * Lanes whose spend on `day` cleared `minUsd` but whose spike check was skipped
 * because the baseline week contained unpriced calls (pure). Logging these keeps
 * a model falling out of the price table from silently blinding spend alerts.
 */
function findSkippedUnpriced(dayByLane, baselineByLane, { minUsd = alertMinUsd() } = {}) {
  const skipped = [];
  for (const [laneId, day] of dayByLane) {
    const unpricedCalls = baselineByLane.get(laneId)?.unpricedCalls || 0;
    if (unpricedCalls > 0 && day.usd >= minUsd) skipped.push({ laneId, usd: day.usd, unpricedCalls });
  }
  return skipped.sort((a, b) => b.usd - a.usd);
}

// Standing spike items that must stay open: those naming a lane whose spend
// cannot be judged (unpriced calls on the day just checked, or in the
// baseline week findSpikes then skips). null = the items could not be read,
// so none may be closed.
async function heldSpikeKeys(conn, ...windows) {
  const unjudged = new Set(windows.flatMap((byLane) => [...byLane].filter(([, c]) => c.unpricedCalls > 0).map(([id]) => id)));
  if (!unjudged.size) return new Set();
  try {
    const episodes = require('./admin-alert-episodes');
    const [dailyRows, intradayRows] = await Promise.all([
      episodes.openAdminAlertMetadata(conn, KEY_PREFIX),
      episodes.openAdminAlertMetadata(conn, INTRADAY_KEY_PREFIX),
    ]);
    return new Set([...dailyRows, ...intradayRows]
      .filter((m) => Array.isArray(m.spikes) && m.spikes.some((sp) => unjudged.has(sp.laneId)))
      .map((m) => m.dedupeKey));
  } catch (err) {
    logger.warn(`[llm-cost] standing spike items unreadable: ${err.message}`);
    return null;
  }
}

// Close every standing spike item under `prefix` except `keep` (keys). keep null = close none.
async function closeSpikeItems(conn, now, reason, keep, prefix = KEY_PREFIX) {
  if (keep === null) return 0;
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, prefix))
    .filter((k) => k.startsWith(prefix) && !keep.has(k));
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, reason, {
    now,
    resolution: reason === 'spend_normal' ? 'AI spend is back to its usual level' : 'Replaced by a newer spend check',
  })) || 0;
}

async function refreshPricesIfStale({ conn, fetchImpl, now }) {
  // `audio` counts the rows that hold an audio input rate. A table last pulled before that rate was stored holds
  // none, so it is pulled again now instead of a week after its last pull.
  const newest = await conn(PRICES).max('fetched_at as at').count('audio_input_per_mtok as audio').first();
  const at = newest?.at ? new Date(newest.at) : null;
  const fresh = at && now.getTime() - at.getTime() < PRICE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  if (fresh && Number(newest.audio) > 0) return { refreshed: false };
  try {
    return { refreshed: true, ...(await pullPrices({ conn, fetchImpl, now })) };
  } catch (err) {
    // Stored prices (if any) stay in use; with none at all the check cannot run.
    if (!at) throw err;
    logger.warn(`[llm-cost] price refresh failed, using prices from ${at.toISOString()}: ${err.message}`);
    return { refreshed: false, error: err.message };
  }
}

function laneNameLookup() {
  const names = new Map(require('./model-switchboard').getSwitchboard().lanes.map((l) => [l.id, l.name]));
  return (id) => names.get(id) || id;
}

async function runLlmCostCheck({ now = new Date(), conn = db, fetchImpl = fetch } = {}) {
  if (!llmCostTrackingLive()) return { ran: false, reason: 'gate_off' };
  // no ledger = no spend data: never read silence as a recovery
  if (!gateEnvValue('GATE_LLM_CALL_LEDGER')) return { ran: false, reason: 'ledger_off' };
  const prices = await refreshPricesIfStale({ conn, fetchImpl, now });

  const todayStart = etMidnight(now);
  const dayStart = etMidnight(addETDays(now, -1));
  const baselineStart = etMidnight(addETDays(now, -(1 + BASELINE_DAYS)));
  const [day, baseline] = await Promise.all([
    laneCosts(dayStart, todayStart, { conn }),
    laneCosts(baselineStart, dayStart, { conn }),
  ]);
  // not one lane call recorded all day: the ledger was off or broken, so
  // standing items are left as they are
  if (!day.byLane.size) return { ran: true, raised: false, reason: 'no_ledger_rows', prices };
  const spikes = findSpikes(day.byLane, baseline.byLane);
  const skippedUnpriced = findSkippedUnpriced(day.byLane, baseline.byLane);
  if (skippedUnpriced.length) {
    const summary = skippedUnpriced.map((s) => `${s.laneId} (${usd(s.usd)} day, ${s.unpricedCalls} unpriced baseline)`).join(', ');
    logger.warn(`[llm-cost] spike check skipped for ${skippedUnpriced.length} lane(s) with unpriced baseline calls: ${summary}`);
  }
  // a standing item naming a lane with unpriced calls (yesterday or in the
  // baseline) stays open on either path: its spend cannot be judged normal
  const held = await heldSpikeKeys(conn, day.byLane, baseline.byLane);
  const todayIntradayKey = `${INTRADAY_KEY_PREFIX}${etDateString(now)}`;
  const retirePriorIntraday = () => closeSpikeItems(
    conn,
    now,
    'superseded',
    held && new Set([...held, todayIntradayKey]),
    INTRADAY_KEY_PREFIX,
  ).catch((err) => logger.warn(`[llm-cost] intraday item close failed: ${err.message}`));

  if (!spikes.length) {
    await closeSpikeItems(conn, now, 'spend_normal', held).catch((err) => logger.warn(`[llm-cost] spike item close failed: ${err.message}`));
    await retirePriorIntraday();
    return { ran: true, raised: false, spikes: 0, skippedUnpriced: skippedUnpriced.length, held: held ? held.size : null, prices };
  }

  const nameOf = laneNameLookup();
  const dayLabel = etDateString(addETDays(now, -1));
  const top = spikes[0];
  const detail = [
    `Estimated AI spend on ${dayLabel} (ET) per lane, against that lane's average day over the ${BASELINE_DAYS} days before. A lane is listed at ${usd(alertMinUsd())} or more and at least ${alertMultiplier()}x its average. Estimates use OpenRouter list prices and the call ledger's token counts; image, audio and embedding calls are not included.`,
    ...spikes.slice(0, MAX_LISTED).map((s) => `${nameOf(s.laneId)}: ${usd(s.usd)} vs ${usd(s.avgUsd)}/day`),
    ...(spikes.length > MAX_LISTED ? [`and ${spikes.length - MAX_LISTED} more`] : []),
    `Lanes: ${LINK}`,
  ].join('\n');

  const dedupeKey = `${KEY_PREFIX}${dayLabel}`;
  const alert = await require('./admin-alert-compose').raiseAdminAlert(ALERT_CATEGORY, {
    area: 'System',
    action: spikes.length === 1 ? 'check AI spend on one lane' : `check AI spend on ${spikes.length} lanes`,
    // the why is capped at 110 characters; a long lane name gives way first
    why: `${nameOf(top.laneId).slice(0, 48)} cost ${usd(top.usd)} yesterday vs ${usd(top.avgUsd)} on an average day`,
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'check', id: 'llm-cost-spike' },
    doneWhen: 'spend_reviewed',
    who: 'person',
  }, {
    detail,
    dedupeKey,
    refreshOnDedupe: true,
    metadata: { lane: 'llm_cost', day: dayLabel, spikes: spikes.map((s) => ({ laneId: s.laneId, usd: Number(s.usd.toFixed(4)), avgUsd: Number(s.avgUsd.toFixed(4)) })) },
  });
  // silenced category (or any other suppression): no new item, so nothing is superseded
  if (alert?.suppressed) return { ran: true, raised: false, reason: 'suppressed', spikes: spikes.length, skippedUnpriced: skippedUnpriced.length, prices };
  if (!alert || alert.id == null) {
    logger.warn('[llm-cost] spend spike item was not persisted');
    return { ran: true, raised: false, reason: 'alert_not_persisted', spikes: spikes.length, skippedUnpriced: skippedUnpriced.length, prices };
  }
  await closeSpikeItems(conn, now, 'superseded', held && new Set([...held, dedupeKey])).catch((err) => logger.warn(`[llm-cost] spike item close failed: ${err.message}`));
  await retirePriorIntraday();
  return { ran: true, raised: true, spikes: spikes.length, skippedUnpriced: skippedUnpriced.length, dedupeKey, prices };
}

async function checkIntradayWindow({ windowStart, windowEnd, baselineStart, dayLabel, labelPhrase, conn }) {
  const [windowCosts, baseline] = await Promise.all([
    laneCosts(windowStart, windowEnd, { conn }),
    laneCosts(baselineStart, windowStart, { conn }),
  ]);
  if (!windowCosts.priced) return { ran: true, raised: false, reason: 'no_prices' };
  if (!windowCosts.byLane.size) return { ran: true, raised: false, reason: 'no_ledger_rows' };

  const spikes = findIntradaySpikes(windowCosts.byLane, baseline.byLane);
  if (!spikes.length) return { ran: true, raised: false, spikes: 0 };

  const nameOf = laneNameLookup();
  const top = spikes[0];
  const detail = [
    `Estimated AI spend on ${dayLabel} (ET) per lane, against that lane's average full day over the ${BASELINE_DAYS} days before. Listed once a lane reaches ${intradayMinCalls()} calls, ${usd(intradayMinUsd())}, and ${intradayMultiplier()}x its daily average.`,
    ...spikes.slice(0, MAX_LISTED).map((s) => `${nameOf(s.laneId)}: ${usd(s.usd)} (${s.calls} calls) ${labelPhrase} vs ${usd(s.avgUsd)}/day`),
    ...(spikes.length > MAX_LISTED ? [`and ${spikes.length - MAX_LISTED} more`] : []),
    `Lanes: ${LINK}`,
  ].join('\n');

  const dedupeKey = `${INTRADAY_KEY_PREFIX}${dayLabel}`;
  const alert = await require('./admin-alert-compose').raiseAdminAlert(ALERT_CATEGORY, {
    area: 'System',
    action: spikes.length === 1 ? 'check runaway AI spend on one lane' : `check runaway AI spend on ${spikes.length} lanes`,
    why: `${nameOf(top.laneId).slice(0, 44)} spent ${usd(top.usd)} (${top.calls} calls) ${labelPhrase} vs ${usd(top.avgUsd)}/day`,
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'check', id: 'llm-cost-intraday' },
    doneWhen: 'spend_reviewed',
    who: 'person',
  }, {
    detail,
    dedupeKey,
    refreshOnDedupe: true,
    // Keep hourly counter increments from reopening/re-ringing an acknowledged alert;
    // ring again only when a new lane enters the spike set.
    ringOnRefresh: (_existing, existingMeta) => {
      const prev = new Set((existingMeta?.spikes || []).map((s) => s.laneId));
      return spikes.some((s) => !prev.has(s.laneId));
    },
    metadata: {
      lane: 'llm_cost',
      kind: 'intraday',
      day: dayLabel,
      spikes: spikes.map((s) => ({
        laneId: s.laneId,
        usd: Number(s.usd.toFixed(4)),
        avgUsd: Number(s.avgUsd.toFixed(4)),
        calls: s.calls,
      })),
    },
  });
  if (alert?.suppressed) return { ran: true, raised: false, reason: 'suppressed', spikes: spikes.length };
  if (!alert || alert.id == null) {
    logger.warn('[llm-cost] intraday spend spike item was not persisted');
    return { ran: true, raised: false, reason: 'alert_not_persisted', spikes: spikes.length };
  }
  return { ran: true, raised: true, spikes: spikes.length, dedupeKey };
}

/**
 * Hourly runaway-loop guard: raises or refreshes ONE `llm_cost` admin alert
 * when any lane's spend since ET midnight clears intradayMinUsd,
 * intradayMinCalls, and intradayMultiplier × its 7-day average day.
 * During the 00:xx ET hour, also checks the completed previous day so spikes
 * in the final 45 minutes before midnight (below the $5 daily threshold) are caught.
 */
async function runIntradayLlmCostCheck({ now = new Date(), conn = db } = {}) {
  if (!llmCostTrackingLive()) return { ran: false, reason: 'gate_off' };
  if (!gateEnvValue('GATE_LLM_CALL_LEDGER')) return { ran: false, reason: 'ledger_off' };
  await require('./llm/credit-out-alert').settleCreditOut(conn, now)
    .catch((err) => logger.warn(`[llm-cost] credit-out bell close failed: ${err.message}`));

  const todayLabel = etDateString(now);
  const todayStart = etMidnight(now);
  const baselineStart = etMidnight(addETDays(now, -BASELINE_DAYS));
  const todayResult = await checkIntradayWindow({
    windowStart: todayStart,
    windowEnd: now,
    baselineStart,
    dayLabel: todayLabel,
    labelPhrase: 'today',
    conn,
  });

  // First hour of the ET day: close the 23:15–23:59 gap on the completed day.
  const prevHourLabel = etDateString(new Date(now.getTime() - 60 * 60 * 1000));
  if (prevHourLabel !== todayLabel) {
    const yesterdayStart = etMidnight(addETDays(now, -1));
    const yesterdayBaselineStart = etMidnight(addETDays(now, -(1 + BASELINE_DAYS)));
    const yesterdayResult = await checkIntradayWindow({
      windowStart: yesterdayStart,
      windowEnd: todayStart,
      baselineStart: yesterdayBaselineStart,
      dayLabel: prevHourLabel,
      labelPhrase: 'yesterday',
      conn,
    });
    if (todayResult.reason === 'alert_not_persisted') return todayResult;
    if (yesterdayResult.reason === 'alert_not_persisted') return yesterdayResult;
    if (!todayResult.raised && yesterdayResult.raised) return yesterdayResult;
  }
  return todayResult;
}

module.exports = {
  REFUSED_STATUSES,
  audioInputRates,
  AUDIO_INPUT_LANES,
  batchRates,
  pullPrices,
  loadPrices,
  laneCosts,
  laneModelRows,
  rowCost,
  totalTokens,
  runLlmCostCheck,
  runIntradayLlmCostCheck,
  // exported for tests
  normalizeModelId,
  parseFeed,
  priceFor,
  costUsd,
  promptTokens,
  ratesForCall,
  parseTiers,
  foldLaneCosts,
  findSpikes,
  findIntradaySpikes,
  findSkippedUnpriced,
  ALERT_CATEGORY,
  KEY_PREFIX,
  INTRADAY_KEY_PREFIX,
  FEED_URL,
  MIN_FEED_ROWS,
};
