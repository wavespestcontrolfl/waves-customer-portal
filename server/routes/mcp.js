/**
 * MCP read-only knowledge tools (lane C of the knowledge-retrieval scope).
 *
 * A minimal, stateless Model Context Protocol server over streamable HTTP
 * (single JSON responses — no SSE stream, no sessions) exposing the
 * knowledge index to MCP clients (Claude Code sessions, agents). Tools are
 * deliberately thin, READ-ONLY, and LLM-free (the Cerebras pattern): they
 * run one retrieval primitive each and return raw evidence rows — the
 * calling agent does the orchestration. The one model call is the query
 * embedding (pennies; degrades to FTS-only without OPENAI_API_KEY).
 *
 * Auth: machine-to-machine service token (MCP_SERVICE_TOKEN via
 * `Authorization: Bearer` or `X-MCP-Token`), constant-time compare, behind
 * GATE_MCP_READ_TOOLS. Fails closed exactly like hermes-auth: 403 gate off,
 * 503 unconfigured, 401 mismatch. No customer-PII tools live here — the
 * write surface stays IB-only behind write-gates. Every call is a
 * tool_health_events row (source 'mcp-knowledge'), never its arguments or
 * answer, like /api/mcp-admin.
 *
 * Hand-rolled JSON-RPC on purpose: three methods (initialize, tools/list,
 * tools/call) don't justify an SDK dependency.
 */

const express = require('express');
const { isEnabled } = require('../config/feature-gates');
const { safeEqual } = require('../middleware/hermes-auth');
const db = require('../models/db');
const logger = require('../services/logger');
const { RETIRED_SALE_SERVICE_KEYS } = require('../services/pricing-engine/retired-sale-catalog');
const { embedQuery } = require('../services/llm/embed');
const { rrfFuse, applyRecencyDecay, vectorRows, chunkFtsRows } = require('../services/knowledge-index/hybrid-search');
const { toVectorLiteral } = require('../services/knowledge-index/ingest');
const { filterLiveCompanyFactDocs, isLiveCompanyFactId } = require('../services/knowledge-index/live-snapshots');
const { RETIRED_SOURCES } = require('../services/knowledge-index/connectors');
const { recordToolEvent } = require('../services/intelligence-bar/tool-events');

const router = express.Router();

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BATCH = 20;
// A single batch may fan out to at most this many tools/call executions —
// each search can spend an embedding call, so the batch must not multiply
// the per-request budget the /api limiter assumes.
const MAX_BATCH_TOOL_CALLS = 5;
// Query-embedding budget: well inside the stdio bridge's 30s request
// timeout, so a slow embeddings API degrades to FTS-only instead of the
// bridge aborting the whole search.
const EMBED_TIMEOUT_MS = 8000;
const KNOWN_SOURCES = [
  'kb', 'company_facts', 'service', 'protocol', 'lawn_module',
  'jurisdiction', 'product_catalog', 'product_label', 'prep_guide',
  'ops_rule', 'pricing', 'cogs', 'resolution', 'species', 'species_tech',
];
// A search snippet is one matching chunk cut to this length, so it is the
// whole entry only for a one-chunk entry this short: `partial` says which,
// and get_document reads the rest (a snippet once hid two products of a
// four-product rotation).
const SNIPPET_CHARS = 500;
// get_document answers a long entry in parts of this size; `offset` pages on.
const DOCUMENT_PART_CHARS = 20000;

function mcpAuth(req, res, next) {
  if (!isEnabled('mcpReadTools')) return res.status(403).json({ error: 'mcp read tools disabled' });
  const expected = process.env.MCP_SERVICE_TOKEN;
  if (!expected) return res.status(503).json({ error: 'mcp not configured' });
  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-mcp-token'] || '');
  if (!safeEqual(provided, expected)) return res.status(401).json({ error: 'invalid token' });
  return next();
}

// ── Retrieval primitives ────────────────────────────────────────────

async function searchIndex(query, { sources = null, limit = 10 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { results: [], usedVector: false };
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 25) : 10;
  const sourceFilter = Array.isArray(sources) && sources.length
    ? sources.filter((s) => KNOWN_SOURCES.includes(s))
    : null;
  if (sourceFilter && !sourceFilter.length) return { usedVector: false, results: [] };

  const key = (r) => `${r.source}:${r.source_id}`;
  const toItem = (r) => ({ key: key(r), source: r.source, sourceId: r.source_id, title: r.title, snippet: r.content, metadata: r.metadata });

  // Same candidate queries as hybridKnowledgeSearch (per-source capped).
  const ftsList = (await chunkFtsRows(q, sourceFilter)).map(toItem);

  let vectorList = [];
  let usedVector = false;
  const embedded = await embedQuery(q, { timeoutMs: EMBED_TIMEOUT_MS });
  if (embedded.ok) {
    usedVector = true;
    vectorList = (await vectorRows(toVectorLiteral(embedded.vector), sourceFilter)).map(toItem);
  }

  // Decay observational hits, then re-rank — mirrors hybridKnowledgeSearch:
  // a stale resolution must drop below fresher docs it out-fused. Revalidate
  // company_facts hits before capping so retired bank/code lines never serve.
  const fused = rrfFuse([vectorList, ftsList])
    .map((d) => ({ ...d, score: applyRecencyDecay(d) }))
    .sort((a, b) => b.score - a.score);
  const live = await filterLiveCompanyFactDocs(fused, { dbi: db });
  const top = live.slice(0, cap);
  const chunkCounts = await countChunks(top);
  return {
    usedVector,
    results: top.map((d) => {
      const text = d.snippet ? String(d.snippet) : '';
      return {
        source: d.source,
        sourceId: d.sourceId,
        title: d.title,
        snippet: text ? text.slice(0, SNIPPET_CHARS) : null,
        // An unknown chunk count reads as partial: the safe side is "read more".
        partial: text.length > SNIPPET_CHARS || chunkCounts.get(d.key) !== 1,
        score: Number(d.score.toFixed(5)),
      };
    }),
  };
}

// Chunks per result entry, in one grouped read. A failed read returns an
// empty map, so every result reads as partial.
async function countChunks(docs) {
  if (!docs.length) return new Map();
  try {
    const rows = await db('knowledge_embeddings')
      .whereIn(['source', 'source_id'], docs.map((d) => [d.source, d.sourceId]))
      .select('source', 'source_id')
      .count('id as chunks')
      .groupBy('source', 'source_id');
    return new Map(rows.map((r) => [`${r.source}:${r.source_id}`, parseInt(r.chunks, 10)]));
  } catch (err) {
    logger.warn(`[mcp] chunk count failed: ${err.message}`);
    return new Map();
  }
}

// One whole entry, rebuilt from its chunks in order. The chunker starts every
// chunk with the entry title, so the title is cut from each chunk and returned
// once (a title cut to the stored 500 characters stays in the text).
async function getDocument(source, sourceId, offset) {
  if (!KNOWN_SOURCES.includes(source)) return { error: 'unknown source', knownSources: KNOWN_SOURCES };
  const id = String(sourceId || '');
  if (source === 'company_facts' && !(await isLiveCompanyFactId(id, { dbi: db }))) {
    return { error: 'document not found' };
  }
  const rows = await db('knowledge_embeddings')
    .where({ source, source_id: id })
    .orderBy('chunk_index')
    .select('title', 'content');
  if (!rows.length) return { error: 'document not found' };
  const title = rows[0].title || '';
  const prefix = title ? `${title}\n\n` : '';
  const text = rows
    .map((r) => String(r.content || ''))
    .map((content) => (prefix && content.startsWith(prefix) ? content.slice(prefix.length) : content))
    .join('\n\n');
  const start = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), text.length);
  const part = text.slice(start, start + DOCUMENT_PART_CHARS);
  const end = start + part.length;
  return { source, sourceId: id, title, totalChars: text.length, offset: start, text: part, nextOffset: end < text.length ? end : null };
}

async function getService(serviceKey) {
  // Active catalog only — mirrors the knowledge-index service connector, so
  // a known key can't resurface retired/archived service guidance here.
  const row = await db('services')
    .where({ service_key: String(serviceKey || ''), is_active: true, is_archived: false })
    // Retired-for-sale rows (active only for grandfathered plans) are not
    // presented to agents as a current service.
    .whereNotIn('service_key', [...RETIRED_SALE_SERVICE_KEYS])
    .first('service_key', 'name', 'short_name', 'description', 'category', 'subcategory', 'billing_type', 'frequency', 'visits_per_year');
  return row || { error: 'service not found' };
}

function getProtocol(protocolKey) {
   
  const protocols = { ...require('../config/protocols.json'), lawn: require('../services/lawn-program').lawnProtocols() };
  const node = String(protocolKey || '').split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), protocols);
  if (!node || !Array.isArray(node.visits)) return { error: 'protocol not found', availableExamples: ['pest', 'termite', 'lawn.st_augustine', 'tree_shrub'] };
  return node;
}

async function listSources() {
  const query = db('knowledge_embeddings')
    .select('source')
    .count('id as chunks')
    .max('updated_at as last_updated')
    .groupBy('source')
    .orderBy('source');
  if (RETIRED_SOURCES.length) query.whereNotIn('source', RETIRED_SOURCES);
  const rows = await query;
  return { sources: rows.map((r) => ({ source: r.source, chunks: parseInt(r.chunks, 10), lastUpdated: r.last_updated })) };
}

// ── Tool registry ───────────────────────────────────────────────────

const MCP_TOOLS = [
  {
    name: 'search_knowledge',
    description: 'Hybrid (semantic + full-text) search over the Waves knowledge index: company facts, curated KB articles (including archived lawn notes), services, protocols, product catalog specs, product-label compliance summaries, county fertilizer rules, prep guides, ops rules, live pricing, cost of goods, species catalog, and past-resolution memory. Returns raw evidence rows. Each snippet is one matching passage of at most 500 characters. When partial is true the entry holds more text: read the whole entry with get_document before you state what Waves uses (products, rotations, timing, rates, rules).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look up' },
        sources: { type: 'array', items: { type: 'string', enum: KNOWN_SOURCES }, description: 'Optional source filter' },
        limit: { type: 'number', description: 'Max documents (default 10, cap 25)' },
      },
      required: ['query'],
    },
    execute: (args) => searchIndex(args.query, { sources: args.sources, limit: args.limit || 10 }),
  },
  {
    name: 'search_resolutions',
    description: 'Search ONLY the past-resolution memory (PII-redacted distillations of how Waves actually handled previous calls and visits). Answers "how did we handle X before". Rows are shaped like search_knowledge rows: read a partial one whole with get_document.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The situation to look up' },
        limit: { type: 'number', description: 'Max documents (default 10, cap 25)' },
      },
      required: ['query'],
    },
    execute: (args) => searchIndex(args.query, { sources: ['resolution'], limit: args.limit || 10 }),
  },
  {
    name: 'get_document',
    description: 'Read one whole knowledge-index entry, every passage in order. Pass the source and sourceId of a search_knowledge or search_resolutions result. A long entry comes in parts of 20,000 characters: call again with offset set to nextOffset until nextOffset is null.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: KNOWN_SOURCES },
        source_id: { type: 'string', description: 'The sourceId of a search result' },
        offset: { type: 'number', description: 'Character offset to start from (default 0): the nextOffset of the previous part' },
      },
      required: ['source', 'source_id'],
    },
    execute: (args) => getDocument(args.source, args.source_id, args.offset),
  },
  {
    name: 'get_service',
    description: "Fetch one catalog service by service_key (name, description, category, frequency). A service_key is the sourceId of a search_knowledge result with sources ['service'].",
    inputSchema: {
      type: 'object',
      properties: { service_key: { type: 'string' } },
      required: ['service_key'],
    },
    execute: (args) => getService(args.service_key),
  },
  {
    name: 'get_protocol',
    description: "Fetch one treatment protocol from the static protocol config by dotted key (e.g. 'pest', 'termite', 'lawn.st_augustine'). Other keys are the sourceId of a search_knowledge result with sources ['protocol'].",
    inputSchema: {
      type: 'object',
      properties: { protocol_key: { type: 'string' } },
      required: ['protocol_key'],
    },
    execute: (args) => getProtocol(args.protocol_key),
  },
  {
    name: 'list_sources',
    description: 'List the knowledge-index corpora with chunk counts and last-updated timestamps.',
    inputSchema: { type: 'object', properties: {} },
    execute: () => listSources(),
  },
];

// ── JSON-RPC plumbing (shared with /api/public/mcp — services/mcp-rpc.js) ──

const { createMcpRpc, createBodyErrorHandler } = require('../services/mcp-rpc');

// The tools as served: each call is logged once, with its outcome and time only.
const loggedTools = MCP_TOOLS.map((tool) => ({
  ...tool,
  execute: async (args) => {
    const startedAt = Date.now();
    let result;
    try {
      result = await tool.execute(args);
    } catch (err) {
      recordToolEvent({ source: 'mcp-knowledge', context: 'mcp', toolName: tool.name, success: false, durationMs: Date.now() - startedAt });
      throw err;
    }
    recordToolEvent({ source: 'mcp-knowledge', context: 'mcp', toolName: tool.name, success: !(result && result.error), durationMs: Date.now() - startedAt });
    return result;
  },
}));

const rpc = createMcpRpc({
  tools: loggedTools,
  serverInfo: { name: 'waves-knowledge', version: '1.0.0' },
  protocolVersion: PROTOCOL_VERSION,
  logPrefix: 'mcp',
});
const executeMcpTool = rpc.executeTool;
const handleRpc = rpc.handleRpc;

// Body parsing: server/index.js mounts mcpPreParsers (below) on /api/mcp
// BEFORE the legacy 50 MB global parsers — auth runs first, then a small
// capped parse, so unauthenticated callers can't force large JSON parse
// work (same pattern as staff auth). mcpAuth also runs here so the router
// stays fail-closed even if mounted without the pre-chain.
router.post('/', mcpAuth, rpc.createPostHandler({ maxBatch: MAX_BATCH, maxBatchToolCalls: MAX_BATCH_TOOL_CALLS }));

// Stateless server: no SSE stream to offer.
router.get('/', mcpAuth, (req, res) => res.status(405).json({ error: 'streaming not supported; POST JSON-RPC' }));

// Mounted by server/index.js on /api/mcp AHEAD of the 50 MB global body
// parsers: authenticate first, then parse with a small cap. The trailing
// error handler turns parser failures into JSON-RPC shapes (auth has
// already passed by the time they can fire).
const mcpBodyErrorHandler = createBodyErrorHandler({ limitLabel: '256kb' });
const mcpPreParsers = [mcpAuth, express.json({ limit: '256kb' }), mcpBodyErrorHandler];

module.exports = router;
module.exports.executeMcpTool = executeMcpTool;
module.exports.handleRpc = handleRpc;
module.exports.MCP_TOOLS = MCP_TOOLS;
module.exports.mcpPreParsers = mcpPreParsers;
