// Model discovery — search the providers' live model lists so the Models tab
// can offer an id the day it ships (Fable 5.1 yesterday, Astra tomorrow)
// without a deploy, and without dumping OpenAI's fine-tune/snapshot noise
// into a picker. Every provider exposes a list endpoint and a retrieve
// endpoint; both are read-only and spend no tokens:
//
//   Anthropic  GET https://api.anthropic.com/v1/models[/{id}]
//   OpenAI     GET https://api.openai.com/v1/models[/{id}]
//   Gemini     GET https://generativelanguage.googleapis.com/v1beta/models[/{id}]
//
// Lists are cached in-process for LIST_TTL_MS; a provider whose key is missing
// or whose call fails is reported as unavailable rather than failing the
// search. `probe(provider, id)` is the entitlement check the composer runs
// before it offers an env line for a searched id — a listed model is not
// necessarily enabled on this account, and the retrieve endpoint is what
// proves it (that is how gemini-3.8-flash was verified on the prod key).

const logger = require('./logger');

const LIST_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const MAX_RESULTS = 25;
const NEWEST_PER_PROVIDER = 10;

const PROVIDERS = ['anthropic', 'openai', 'gemini'];

const geminiKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

// Per-provider request shape + normaliser to { id, label, createdAt }.
const ADAPTERS = {
  anthropic: {
    hasKey: () => !!process.env.ANTHROPIC_API_KEY,
    listUrl: () => 'https://api.anthropic.com/v1/models?limit=1000',
    retrieveUrl: (id) => `https://api.anthropic.com/v1/models/${encodeURIComponent(id)}`,
    headers: () => ({ 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }),
    items: (body) => (body.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id, createdAt: m.created_at || null })),
  },
  openai: {
    hasKey: () => !!process.env.OPENAI_API_KEY,
    listUrl: () => 'https://api.openai.com/v1/models',
    retrieveUrl: (id) => `https://api.openai.com/v1/models/${encodeURIComponent(id)}`,
    headers: () => ({ Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }),
    items: (body) => (body.data || [])
      // Fine-tunes (ft:…), audio / realtime / image / embedding / moderation
      // families are noise for a text-or-vision picker; the search still
      // matches anything left (the prod list's newest entries were
      // gpt-live-transcribe and gpt-realtime-2.1 before this filter).
      .filter((m) => !/^ft:|^(dall-e|tts|whisper|text-embedding|omni-moderation|davinci|babbage|gpt-image|sora)|transcribe|realtime|-audio|-tts/.test(m.id))
      .map((m) => ({ id: m.id, label: m.id, createdAt: m.created ? new Date(m.created * 1000).toISOString() : null })),
  },
  gemini: {
    hasKey: () => !!geminiKey(),
    // Key travels in the x-goog-api-key header, never the URL — URLs end up
    // in proxy logs and error tooling.
    listUrl: () => 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    retrieveUrl: (id) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}`,
    headers: () => ({ 'x-goog-api-key': geminiKey() }),
    // Only the gemini-* generation family: the list also carries gemma,
    // deep-research and other previews no lane can use.
    items: (body) => (body.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /^models\/gemini-/.test(m.name || ''))
      .map((m) => ({ id: String(m.name || '').replace(/^models\//, ''), label: m.displayName || m.name, createdAt: null })),
  },
};

// "fable 5.1" should find the Fable 5.1 id (dashes, not dots); "Astra" should
// find whatever id OpenAI ships. Compare on lower-case alphanumerics only,
// token by token.
function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function tokens(q) {
  return String(q || '').toLowerCase().split(/[\s,]+/).map(normalize).filter(Boolean);
}
function matches(item, queryTokens) {
  const hay = normalize(item.id) + ' ' + normalize(item.label);
  return queryTokens.every((t) => hay.includes(t));
}

// ── release lists (the new-model bell, services/model-releases.js) ─────
// Wider than the picker's lists above: a voice, picture or transcription model
// is news even though no picker offers it. Each maker's own list comes first
// because OpenRouter's leaves most voice models out, or adds them weeks late
// (2026-12-30 check against the official release notes). OpenRouter's public
// list needs no key and covers the makers we hold no account with.
const FEED_MAKERS = Object.freeze({ 'x-ai': 'xAI', meta: 'Meta' });
const RELEASE_LISTS = {
  anthropic: ADAPTERS.anthropic,
  openai: {
    ...ADAPTERS.openai,
    items: (body) => (body.data || [])
      .filter((m) => !/^ft:/.test(m.id))
      .map((m) => ({ id: m.id, label: m.id, createdAt: m.created ? new Date(m.created * 1000).toISOString() : null })),
  },
  gemini: {
    ...ADAPTERS.gemini,
    items: (body) => (body.models || [])
      .filter((m) => /^models\/gemini-/.test(m.name || ''))
      .map((m) => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name, createdAt: null })),
  },
  openrouter: {
    hasKey: () => true,
    listUrl: () => 'https://openrouter.ai/api/v1/models?output_modalities=all',
    headers: () => ({ accept: 'application/json' }),
    // ":batch" / ":free" are variants of a listed model and "~" ids are moving aliases.
    items: (body) => (body.data || [])
      .filter((m) => FEED_MAKERS[String(m.id).split('/')[0]] && !m.id.includes(':'))
      .map((m) => ({
        id: m.id,
        label: String(m.name || m.id).replace(/^[^:]+:\s*/, ''),
        maker: FEED_MAKERS[m.id.split('/')[0]],
        createdAt: m.created ? new Date(m.created * 1000).toISOString() : null,
      })),
  },
};
const RELEASE_SOURCES = Object.keys(RELEASE_LISTS);

// ── cache ──────────────────────────────────────────────────────────────
const cache = new Map(); // provider → { at, items }

async function fetchJson(url, headers, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchList(provider, adapter, fetchImpl) {
  if (!adapter.hasKey()) return { provider, available: false, reason: 'no_key', items: [] };
  try {
    const { status, body } = await fetchJson(adapter.listUrl(), adapter.headers(), fetchImpl);
    if (status !== 200 || !body) {
      logger.warn(`[model-discovery] ${provider} list HTTP ${status}`);
      return { provider, available: false, reason: `http_${status}`, items: [] };
    }
    return { provider, available: true, items: adapter.items(body).filter((m) => m.id) };
  } catch (err) {
    logger.warn(`[model-discovery] ${provider} list failed: ${err.message}`);
    return { provider, available: false, reason: err.name === 'AbortError' ? 'timeout' : 'fetch_failed', items: [] };
  }
}

/** Everything one source lists today, uncached, for the new-model bell. */
const listReleases = (source, { fetchImpl = fetch } = {}) => fetchList(source, RELEASE_LISTS[source], fetchImpl);

async function listProvider(provider, { fetchImpl = fetch } = {}) {
  const adapter = ADAPTERS[provider];
  if (!adapter) return { provider, available: false, reason: 'unknown_provider', items: [] };
  const hit = adapter.hasKey() ? cache.get(provider) : null;
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return { provider, available: true, items: hit.items, cached: true };
  const list = await fetchList(provider, adapter, fetchImpl);
  if (!list.available) return { ...list, items: hit?.items || [] };
  cache.set(provider, { at: Date.now(), items: list.items });
  return { ...list, cached: false };
}

// Modalities the live search can serve. The list endpoints describe text
// generation only — none of the three says whether a model accepts images —
// so `vision` results are returned flagged `capUnverified` and the client
// says so; image / video / embedding selectors are locked and never search.
const SEARCHABLE_CAPS = new Set(['text', 'vision']);

/**
 * search('fable 5.1', { providers: ['anthropic'], cap: 'vision' }) →
 *   { query, cap, capUnverified, results: [{ provider, id, label, createdAt }], unavailable: [{ provider, reason }] }
 * Results newest-first, capped at MAX_RESULTS. Empty query → empty results
 * (the picker is the browse surface for the catalog; search is for the new).
 * An unsearchable cap → no results and reason 'cap_not_searchable'.
 */
async function search(query, { providers = PROVIDERS, cap = 'text', fetchImpl = fetch } = {}) {
  const q = tokens(query);
  if (!SEARCHABLE_CAPS.has(cap)) {
    return { query: query || '', cap, capUnverified: false, results: [], unavailable: [{ provider: 'all', reason: 'cap_not_searchable' }] };
  }
  const wanted = providers.filter((p) => PROVIDERS.includes(p));
  const lists = await Promise.all(wanted.map((p) => listProvider(p, { fetchImpl })));
  const unavailable = lists.filter((l) => !l.available).map((l) => ({ provider: l.provider, reason: l.reason }));
  const capUnverified = cap === 'vision';
  // Empty query → the newest ids per provider. OpenAI lists ids without
  // display names, so a release whose id doesn't carry its marketing name
  // ("Astra" shipping as gpt-5.7) is still findable by recency.
  if (!q.length) {
    const newest = lists.filter((l) => l.available).map((l) => ({
      provider: l.provider,
      items: [...l.items].sort(byRecency).slice(0, NEWEST_PER_PROVIDER).map((m) => ({ provider: l.provider, ...m, requiresDeep: requiresDeep(m.id) })),
    }));
    return { query: query || '', cap, capUnverified, results: [], newest, unavailable };
  }
  const results = lists
    .flatMap((l) => l.items.filter((m) => matches(m, q)).map((m) => ({ provider: l.provider, ...m, requiresDeep: requiresDeep(m.id) })))
    .sort(byRecency)
    .slice(0, MAX_RESULTS);
  return { query, cap, capUnverified, results, unavailable };
}

// Newest first. Gemini's list carries no dates, so fall back to the version
// number in the id (gemini-3.8-flash > gemini-3.5-flash > gemini-2.5-pro).
function versionOf(id) {
  const m = /(\d+(?:\.\d+)?)/.exec(String(id || '').replace(/^gpt-|^claude-|^gemini-/, ''));
  return m ? parseFloat(m[1]) : 0;
}
function byRecency(a, b) {
  const da = new Date(a.createdAt || 0).getTime();
  const dbb = new Date(b.createdAt || 0).getTime();
  if (da !== dbb) return dbb - da;
  const va = versionOf(a.id);
  const vb = versionOf(b.id);
  if (va !== vb) return vb - va;
  return a.id.localeCompare(b.id);
}

// Fable / Mythos need services/llm/deep.js (thinking blocks, refusal
// fallback); only DEEP / EXTREME selectors reach the model through it.
function requiresDeep(id) {
  return /^claude-(fable|mythos)/.test(String(id || ''));
}

/**
 * probe(provider, id) → { ok, status, reason }. ok=true means the account can
 * see the model on that provider's retrieve endpoint; 404/403 → not entitled.
 */
async function probe(provider, id, { fetchImpl = fetch } = {}) {
  const adapter = ADAPTERS[provider];
  if (!adapter) return { ok: false, reason: 'unknown_provider' };
  if (!adapter.hasKey()) return { ok: false, reason: 'no_key' };
  if (!/^[\w.:@/-]{2,120}$/.test(id || '')) return { ok: false, reason: 'bad_id' };
  try {
    const { status } = await fetchJson(adapter.retrieveUrl(id), adapter.headers(), fetchImpl);
    if (status === 200) return { ok: true, status };
    return { ok: false, status, reason: status === 404 ? 'not_found' : status === 403 ? 'not_entitled' : `http_${status}` };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'timeout' : 'fetch_failed' };
  }
}

function clearCache() {
  cache.clear();
}

module.exports = { search, probe, listProvider, listReleases, clearCache, normalize, matches, tokens, requiresDeep, PROVIDERS, RELEASE_SOURCES, SEARCHABLE_CAPS, LIST_TTL_MS };
