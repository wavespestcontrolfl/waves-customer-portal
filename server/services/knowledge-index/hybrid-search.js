/**
 * Hybrid knowledge search — vector + full-text lists fused with reciprocal
 * rank fusion (RRF, k=60), the Cerebras pattern sized for this corpus.
 *
 * Ranked lists (each independently best-effort):
 *   1. vector      — cosine over knowledge_embeddings (paraphrase recall)
 *   2. chunk FTS   — websearch_to_tsquery over knowledge_embeddings chunks
 *                    (covers EVERY corpus, incl. services/protocols/labels)
 *   3. kb FTS      — KnowledgeBridge.unifiedSearch claudeopedia list (lane A1)
 *   4. wiki FTS    — KnowledgeBridge.unifiedSearch wiki list (lane A1)
 *
 * Chunks collapse to their parent document (best rank per list) BEFORE
 * fusion, results are capped per source type so one corpus cannot flood the
 * top, and each returned doc carries its best-matching chunk as the snippet.
 *
 * Recency decay applies ONLY to the observational 'resolution' corpus
 * (lane B): a resolution from last month outranks the same answer from a
 * year ago, because operational practice drifts. Curated corpora
 * (protocols, labels, KB, wiki) never decay — they are maintained, not
 * observed.
 *
 * Catalog first: when the query names one approved species-catalog entry
 * ("ghost ants in the kitchen", "large patch in October"), that entry's
 * species/species_tech docs move to the top — the catalog wins every
 * species disagreement (owner ruling 2026-09-28). A name that resolves only
 * to a group ("chinch bugs" → true bugs) pins nothing.
 *
 * Audience: `sources` allowlists corpora. A customer-facing reader passes
 * customer-safe sources only (e.g. ['species', 'kb']) — the default (all
 * sources) includes tech notes, ops rules, label language and call notes.
 *
 * Trust gates: the wiki corpus is trusted-only at INGEST (connectors) and the
 * A1 lists enforce trustedOnly at query time, so unreviewed pages can't
 * surface through any list.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { embedQuery } = require('../llm/embed');
const KnowledgeBridge = require('../knowledge-bridge');
const { toVectorLiteral } = require('./ingest');
const { RETIRED_SOURCES } = require('./connectors');
const { filterLiveCompanyFactDocs } = require('./live-snapshots');

const RRF_K = 60;
const LIST_LIMIT = 20;
// Chunk-level lists overfetch so rrfFuse's per-document collapse still sees
// LIST_LIMIT distinct documents even when one long document matches with
// many chunks (fuse counts ranks per document, not per chunk).
const CHUNK_FETCH_LIMIT = 100;
// Cosine-similarity floor for the vector list: without it, an off-topic
// query still "matches" its nearest 20 chunks and vector-only rows surface
// as unrelated citations. 0.30 is a conservative floor for
// text-embedding-3-small — on-topic pairs typically score well above it.
const MIN_VECTOR_SIMILARITY = 0.30;
const MAX_PER_SOURCE = 6;
// Per-source cap on each chunk list's candidates (see cappedCandidates).
const PER_SOURCE_FETCH_LIMIT = 30;
// Observational sources halve in fused score every ~8 months. Only
// 'resolution' decays (see module doc) — curated corpora don't expire.
const RESOLUTION_HALF_LIFE_DAYS = 240;
const DECAYED_SOURCES = new Set(['resolution']);

const docKey = (source, sourceId) => `${source}:${sourceId}`;

function applyRecencyDecay(doc, now = Date.now()) {
  if (!DECAYED_SOURCES.has(doc.source)) return doc.score;
  const occurredAt = doc.metadata && doc.metadata.occurredAt ? Date.parse(doc.metadata.occurredAt) : NaN;
  if (!Number.isFinite(occurredAt)) return doc.score;
  const ageDays = Math.max(0, (now - occurredAt) / 86400000);
  return doc.score * (2 ** (-ageDays / RESOLUTION_HALF_LIFE_DAYS));
}

/**
 * rrfFuse(lists) — lists: Array<Array<{ key, ...payload }>> (each ranked,
 * best first). Returns [{ key, score, hits, ...firstPayloadSeen }] sorted by
 * fused score. Pure — unit-tested directly.
 */
function rrfFuse(lists, { k = RRF_K } = {}) {
  const docs = new Map();
  for (const list of lists) {
    const seenInList = new Set();
    let rank = 0;
    for (const item of list || []) {
      if (!item || !item.key || seenInList.has(item.key)) continue; // chunk collapse: best rank only
      seenInList.add(item.key);
      rank += 1;
      const entry = docs.get(item.key) || { key: item.key, score: 0, hits: 0, payload: item };
      entry.score += 1 / (k + rank);
      entry.hits += 1;
      docs.set(item.key, entry);
    }
  }
  return [...docs.values()]
    .sort((a, b) => b.score - a.score)
    .map((e) => ({ key: e.key, score: e.score, hits: e.hits, ...e.payload }));
}

// Keys of the species docs for the ONE catalog entry the query names, or
// none. Group/subgroup matches don't pin: they name many entries.
function catalogPinKeys(query) {
  try {
    const catalog = require('../species-catalog');
    const { isApproved } = require('../species-catalog-approval');
    const resolved = catalog.resolveName(query);
    const slug = resolved && resolved.node && resolved.node.slug;
    const entry = slug && catalog.getEntry(slug);
    // Approval is re-checked live: an entry edited after approval must not
    // pin its stale indexed docs before the nightly sync removes them.
    if (!entry || !isApproved(entry)) return [];
    return [docKey('species', slug), docKey('species_tech', slug)];
  } catch (err) {
    logger.warn(`[knowledge-index] catalog pin skipped: ${err.message}`);
    return [];
  }
}

// Stable: pinned docs first in their fused order, everything else after.
function pinFirst(docs, pinKeys) {
  if (!pinKeys.length) return docs;
  const pins = new Set(pinKeys);
  return [...docs.filter((d) => pins.has(d.key)), ...docs.filter((d) => !pins.has(d.key))];
}

// `eligible`: { [source]: () => a query for the ids this reader may see }. It narrows BEFORE every cap, so records the
// reader cannot see never take the places of ones they can. A source it does not name is not narrowed.
const applySources = (qb, sources, eligible = null) => {
  let query = qb;
  if (RETIRED_SOURCES.length) query = query.whereNotIn('source', RETIRED_SOURCES);
  for (const [source, ids] of Object.entries(eligible || {})) {
    query = query.where((either) => either.whereNot('source', source).orWhereIn('source_id', ids()));
  }
  return sources ? query.whereIn('source', sources) : query;
};
const toListItem = (r) => ({ key: docKey(r.source, r.source_id), source: r.source, sourceId: r.source_id, title: r.title, snippet: r.content, metadata: r.metadata });

// Candidate chunks, best first, at most PER_SOURCE_FETCH_LIMIT per source
// BEFORE the global CHUNK_FETCH_LIMIT: a large corpus whose chunks share a
// phrase (75 species docs name "General Pest Control") must not fill the
// whole window and starve services, protocols or labels out of fusion.
function cappedCandidates(inner, scoreSql, bindings) {
  return db.select('source', 'source_id', 'title', 'content', 'metadata')
    .from(inner
      .select('source', 'source_id', 'title', 'content', 'metadata',
        db.raw(`${scoreSql} as score`, bindings),
        db.raw(`row_number() over (partition by source order by ${scoreSql} desc) as source_rank`, bindings))
      .as('candidates'))
    .where('source_rank', '<=', PER_SOURCE_FETCH_LIMIT)
    .orderBy('score', 'desc')
    .limit(CHUNK_FETCH_LIMIT);
}

function vectorRows(literal, sources, eligible) {
  return cappedCandidates(
    applySources(db('knowledge_embeddings'), sources, eligible)
      .whereNotNull('embedding')
      .whereRaw('1 - (embedding <=> ?::vector) >= ?', [literal, MIN_VECTOR_SIMILARITY]),
    '(1 - (embedding <=> ?::vector))', [literal],
  );
}

function chunkFtsRows(query, sources, eligible) {
  return cappedCandidates(
    applySources(db('knowledge_embeddings'), sources, eligible)
      .whereRaw("search_vector @@ websearch_to_tsquery('english', ?)", [query]),
    "ts_rank(search_vector, websearch_to_tsquery('english', ?))", [query],
  );
}

async function vectorList(query, sources, { eligible, embedTimeoutMs }) {
  const embedded = await embedQuery(query, { timeoutMs: embedTimeoutMs });
  if (!embedded.ok) return { list: [], usedVector: false, reason: embedded.reason };
  const rows = await vectorRows(toVectorLiteral(embedded.vector), sources, eligible);
  return { usedVector: true, list: rows.map(toListItem) };
}

async function chunkFtsList(query, sources, eligible) {
  return (await chunkFtsRows(query, sources, eligible)).map(toListItem);
}

// The pinned catalog docs the fused lists did not surface (a query whose
// other words match nothing in the entry, or no embedding): read them by
// key so the catalog-first guarantee holds whatever the lists found.
async function missingPinnedDocs(pinKeys, fused, allowed) {
  const present = new Set(fused.map((d) => d.key));
  const wanted = pinKeys
    .filter((key) => !present.has(key))
    .map((key) => { const i = key.indexOf(':'); return { source: key.slice(0, i), sourceId: key.slice(i + 1) }; })
    .filter((k) => allowed(k.source));
  if (!wanted.length) return [];
  const rows = await db('knowledge_embeddings')
    .where('chunk_index', 0)
    .where((qb) => { for (const k of wanted) qb.orWhere({ source: k.source, source_id: k.sourceId }); })
    .select('source', 'source_id', 'title', 'content', 'metadata');
  return rows.map((r) => ({ ...toListItem(r), score: 0, hits: 0 }));
}

const RETIRED_SOURCE_SET = new Set(RETIRED_SOURCES);

function normalizeAllowedSources(sources) {
  if (!Array.isArray(sources)) return null;
  return [...new Set(sources.map((s) => String(s || '').trim()).filter((s) => s && !RETIRED_SOURCE_SET.has(s)))];
}

/**
 * hybridKnowledgeSearch(query, { limit, sources, eligible, visibleToTechsOnly, embedTimeoutMs }) →
 *   { results: [{ source, sourceId, title, snippet, score, lists }], usedVector }
 * or null when the search cannot run at all (caller falls back to lane A1).
 */
async function hybridKnowledgeSearch(query, { limit = 15, sources = null, eligible = null, visibleToTechsOnly = false, embedTimeoutMs } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  // null = every active source. An empty/all-retired list is a caller bug or retired
  // corpus request — return nothing rather than silently widening to everything.
  const allow = normalizeAllowedSources(sources);
  if (allow && !allow.length) return { results: [], usedVector: false };
  const wants = (source) => !RETIRED_SOURCE_SET.has(source) && (!allow || allow.includes(source));

  try {
    const [vector, chunkFts, unified] = await Promise.all([
      vectorList(q, allow, { eligible, embedTimeoutMs }).catch((err) => { logger.warn(`[knowledge-index] vector list failed: ${err.message}`); return { list: [], usedVector: false }; }),
      chunkFtsList(q, allow, eligible).catch((err) => { logger.warn(`[knowledge-index] chunk FTS list failed: ${err.message}`); return []; }),
      (wants('kb')
        ? KnowledgeBridge.unifiedSearch(q, { limit: LIST_LIMIT, trustedOnly: true, ...(visibleToTechsOnly ? { visibleToTechsOnly } : {}) })
        : Promise.resolve({ claudeopedia: [], wiki: [] }))
        .catch((err) => { logger.warn(`[knowledge-index] unified list failed: ${err.message}`); return { claudeopedia: [], wiki: [] }; }),
    ]);

    const kbList = (wants('kb') ? unified.claudeopedia || [] : []).map((r) => ({ key: docKey('kb', r.slug), source: 'kb', sourceId: r.slug, title: r.title, snippet: null, metadata: { category: r.category, confidence: r.confidence } }));

    const fused = rrfFuse([vector.list, chunkFts, kbList]);
    const pinKeys = catalogPinKeys(q);
    const pinned = pinKeys.length
      ? await missingPinnedDocs(pinKeys, fused, wants).catch((err) => { logger.warn(`[knowledge-index] pinned catalog read failed: ${err.message}`); return []; })
      : [];
    if (!fused.length && !pinned.length) return { results: [], usedVector: vector.usedVector };

    // Decay observational hits, then re-rank — a decayed resolution can drop
    // below a curated doc it out-fused. Revalidate company_facts hits so
    // retired bank/code facts never surface between sync runs.
    const decayed = await filterLiveCompanyFactDocs(pinFirst(
      [...fused, ...pinned]
        .map((doc) => ({ ...doc, score: applyRecencyDecay(doc) }))
        .sort((a, b) => b.score - a.score),
      pinKeys,
    ), { dbi: db });

    const perSource = new Map();
    const results = [];
    for (const doc of decayed) {
      const used = perSource.get(doc.source) || 0;
      if (used >= MAX_PER_SOURCE) continue;
      perSource.set(doc.source, used + 1);
      results.push({
        source: doc.source,
        sourceId: doc.sourceId,
        title: doc.title,
        snippet: doc.snippet ? String(doc.snippet).slice(0, 500) : null,
        score: Number(doc.score.toFixed(5)),
        lists: doc.hits,
      });
      if (results.length >= limit) break;
    }
    return { results, usedVector: vector.usedVector };
  } catch (err) {
    logger.error(`[knowledge-index] hybrid search failed: ${err.message}`);
    return null;
  }
}

module.exports = { hybridKnowledgeSearch, rrfFuse, applyRecencyDecay, catalogPinKeys, pinFirst, vectorRows, chunkFtsRows, RRF_K, RESOLUTION_HALF_LIFE_DAYS };
