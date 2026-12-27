const db = require('../../models/db');
const logger = require('../logger');
const MODELS = require('../../config/models');
const { dispatchWithFallback } = require('../llm/call');
const { isEnabled, kbSpeciesQaLive } = require('../../config/feature-gates');
const { KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES } = require('./customer-safe-categories');
const {
  applyTechnicianKbScope, isTechnicianAudience, technicianKnowledgeRow, technicianKnowledgeRows, technicianText,
} = require('./technician-categories');
const { baseQuantityUnit, normalizeInventoryUnit } = require('../inventory-units');

// Callers whose answer goes to staff, never to a customer. Every other
// source (ai_assistant, lead_agent, content_agent, unknown) is treated as
// customer-facing and never sees species tech notes.
const STAFF_SOURCES = new Set(['tech_field', 'admin_manual']);
const MAX_SPECIES = 3;
const MAX_DIRECT_DOCS = 4;
// Retired mirror rows (owner 2026-11-29): never serve frozen auto-sync,
// wiki-sync, or wiki-import copies from knowledge_base; direct connectors
// read live products, protocols, pricing, COGS, and company facts instead.
const MIRROR_EXCLUDE_SQL = "COALESCE(source, '') NOT IN ('auto-sync', 'wiki-sync', 'wiki-import')";
const CUSTOMER_DIRECT_SOURCES = ['company_facts', 'service', 'prep_guide'];
const TECH_DIRECT_SOURCES = ['product_catalog', 'protocol', 'service', 'prep_guide', 'company_facts'];
const ADMIN_DIRECT_SOURCES = [
  'company_facts', 'product_catalog', 'protocol', 'pricing', 'cogs',
  'service', 'prep_guide', 'ops_rule', 'product_label', 'jurisdiction', 'lawn_module',
];

const isMlUnit = (unit) => normalizeInventoryUnit(baseQuantityUnit(unit)) === 'ml';

const DIRECT_STOPWORDS = new Set([
  'about', 'also', 'and', 'are', 'been', 'being', 'can', 'could', 'did', 'does',
  'each', 'every', 'for', 'from', 'have', 'here', 'how', 'into', 'just', 'many',
  'more', 'most', 'much', 'not', 'only', 'onto', 'our', 'over', 'should', 'some',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'they', 'this', 'under',
  'use', 'used', 'using', 'very', 'was', 'were', 'what', 'when', 'where', 'which',
  'who', 'why', 'will', 'with', 'would', 'your',
]);

// Build an OR websearch query from the question's meaningful keywords so
// conversational or multi-topic questions ("base pricing and Celsius WG rate")
// still retrieve matching documents from separate corpora.
function directOrQuery(question) {
  const tokens = String(question || '').toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) || [];
  const terms = [...new Set(tokens.filter((t) => t.length >= 2 && !DIRECT_STOPWORDS.has(t)))].slice(0, 8);
  return terms.length > 1 ? terms.join(' OR ') : '';
}

function stripTechDirectContent(text, { withholdAllRates = false } = {}) {
  if (text == null) return text;
  const filtered = String(text).split('\n').filter((line) => {
    if (!line.startsWith('Default Rate: ')) return true;
    if (withholdAllRates) return false;
    return !line.slice('Default Rate: '.length).trim().split(/\s+/).some(isMlUnit);
  }).join('\n');
  const cleaned = technicianText(filtered);
  return withholdAllRates && String(text).includes('Default Rate: ')
    ? `${cleaned}\nDefault Rate: Check the printed product label (rate not label-verified).`
    : cleaned;
}

function directSourcesFor(source, { customerOnly, technicianOnly }) {
  if (customerOnly || !STAFF_SOURCES.has(source)) return CUSTOMER_DIRECT_SOURCES;
  if (technicianOnly) return TECH_DIRECT_SOURCES;
  return ADMIN_DIRECT_SOURCES;
}

function isAbortError(err, execution) {
  return Boolean(
    execution?.signal?.aborted
    || err?.code === 'PORTAL_CHAT_DEADLINE'
    || err?.name === 'AbortError'
    || err?.code === 'ABORT_ERR',
  );
}

function collectUniqueDocs(byDoc, rows) {
  for (const row of rows || []) {
    if (!row?.source || !row?.source_id || !row?.content) continue;
    const key = `${row.source}:${row.source_id}`;
    if (!byDoc.has(key)) {
      byDoc.set(key, { source: row.source, sourceId: row.source_id, title: row.title || row.source_id, content: row.content });
    }
  }
}

const wordsOf = (text) => String(text || '').toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
// The question means this product: it has its brand word ("PT" is a maker's prefix), and that is its whole name, or another word
// of it is there too, or no other product here is of that brand. "Which bait" names none.
function asksFor(words, title, otherTitles) {
  const [brand, ...rest] = wordsOf(title).filter((word) => word !== 'pt');
  return words.has(brand) && (!rest.length || rest.some((word) => words.has(word)) || !otherTitles.some((other) => wordsOf(other).includes(brand)));
}

function assertActive(context, stage) {
  context?.signal?.throwIfAborted();
  context?.assertActive?.(stage);
}
async function runRead(context, query, stage) {
  assertActive(context, stage);
  const result = await (context?.read ? context.read(query, stage) : query);
  assertActive(context, stage);
  return result;
}
async function runWrite(context, work, stage) {
  assertActive(context, stage);
  const result = await (context?.write ? context.write(work, stage) : work(db));
  assertActive(context, stage);
  return result;
}
const modelBudget = (context) => context?.remainingMs
  ? { timeoutMs: Math.max(1, context.remainingMs()), signal: context.signal }
  : (context?.signal ? { signal: context.signal } : {});

// The answer model ends with one coverage line (stripped before anyone sees
// the answer) so the weekly knowledge-gaps email can list what the
// knowledge base could not answer. A missing or malformed line records NULL.
const COVERAGE_RULE = ' After your answer, add one final line exactly "COVERAGE: full", "COVERAGE: partial" or "COVERAGE: none" — full when the articles fully answer the question, partial when they answer only part of it, none when they do not answer it.';
// Only the END of the answer is read: the upper-case COVERAGE token, any
// markdown around it, the value, and anything after it on that line (a
// trailing explanation). Ordinary text such as a "Coverage: none" row in a
// warranty table is never touched.
const COVERAGE_TAIL = /(^|[\s.;)])[>*_`\s-]*COVERAGE[*_`]*[ \t]*[:=][ \t*_`]*([A-Za-z]+)[^\n]*\s*$/;
const COVERAGE_VALUES = new Set(['full', 'partial', 'none']);

function splitCoverage(text) {
  const raw = String(text || '');
  const m = raw.match(COVERAGE_TAIL);
  const coverage = m ? m[2].toLowerCase() : null;
  if (!m || !COVERAGE_VALUES.has(coverage)) return { answer: raw.trimEnd(), coverage: null };
  return { answer: raw.slice(0, m.index + m[1].length).trimEnd(), coverage };
}
const CATALOG_FILE_BACK_REASON = 'Answer drew on the species catalog; it is not filed back into the knowledge base';

// Structured-output contract for the routing step (llm/call.js jsonSchema).
// The path list is still capped to 8 and resolved against knowledge_base.
const ROUTING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['paths'],
  properties: {
    paths: { type: 'array', items: { type: 'string', description: 'wiki article file path from the index' } },
  },
};

// Appended to the answer prompt only when species entries were supplied, so
// with GATE_KB_SPECIES_QA off the prompt is byte-identical to before.
const SPECIES_RULE = ' Articles titled "SPECIES CATALOG" are the owner-approved species catalog: where they disagree with another article about what an organism is, how serious it is, or its safety, the catalog wins.';

// Staff callers (STAFF_SOURCES) ride the ROUTINE tier (owner 2026-10-04);
// every customer-facing or unknown source stays on highStakes / FLAGSHIP,
// because the portal assistant and the lead agent repeat this answer to a
// customer. Two lane ids so the ledger and the Models tab show both.
function qaLaneFor(source) {
  return STAFF_SOURCES.has(source)
    ? { policy: MODELS.TEXT_POLICIES.routineAnswer, laneId: 'wiki_qa_staff' }
    : { policy: MODELS.TEXT_POLICIES.highStakes, laneId: 'wiki_qa' };
}

// NOTE: WikiQA.query stays off DEEP — it serves interactive
// surfaces (tech field lookup, admin Q&A, assistant tools) where a
// minutes-long DEEP turn is unacceptable. The DEEP tier writes/audits the
// wiki content offline; this path just reads it back fast.

// Limits a knowledge_base read to the audience the caller may see: the
// customer-safe allowlist for a customer-facing caller,
// or explicit visible_to_techs=true active rows for a technician. Staff admin reads are unchanged.
function limitToAudience(builder, { customerOnly, technicianOnly }) {
  if (customerOnly) builder.whereIn('category', KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES);
  if (technicianOnly) applyTechnicianKbScope(builder);
  return builder;
}

const allowsEmptyIndex = ({ customerOnly, technicianOnly }) => customerOnly || technicianOnly;

// Every read here uses `active IS NOT FALSE`: an admin's active=false hides
// the article, and a legacy row with no flag (NULL) counts as on.
class WikiQA {

  /**
   * True when the caller is customer-facing (any source outside STAFF_SOURCES;
   * a missing source counts), so every knowledge_base read is limited to the
   * customer-safe categories. Staff callers: false.
   */
  customerAudienceOnly(source) {
    return !STAFF_SOURCES.has(source);
  }

  /**
   * Answer a question using the knowledge base.
   * Two-step: route to relevant articles, then answer with full context.
   */
  // Execution hooks are private caller options, separate from the context JSON
  // accepted by the authenticated knowledge route.
  async query(question, context = {}, execution = {}) {
    assertActive(execution, 'knowledge query');
    // A customer-facing caller reads only the customer-safe categories on every
    // knowledge_base read below.
    const customerOnly = this.customerAudienceOnly(context.source);
    // A technician's answer draws only on field categories, with vendor prices
    // removed from every article the model reads (owner ruling 2026-11-04).
    const technicianOnly = isTechnicianAudience(context);
    const scope = { customerOnly, technicianOnly };
    const lane = qaLaneFor(context.source);

    // Build live index directly from knowledge_base (written articles only; retired mirrors excluded)
    const indexQuery = db('knowledge_base')
      .whereRaw('active IS NOT FALSE') // NULL counts as on, the same rule as the article load below
      .whereRaw(MIRROR_EXCLUDE_SQL)
      // The compiler's own wiki/_index and wiki/_summaries pages stay out. A literal
      // prefix: in LIKE the underscore matches any character, which also dropped
      // every article filed under wiki/<name>.
      .whereRaw("LEFT(COALESCE(path, ''), 6) <> 'wiki/_'");
    limitToAudience(indexQuery, scope);
    const indexRows = await runRead(execution, indexQuery
      .select('path', 'title', 'summary', 'category', 'visible_to_techs', 'status', 'active')
      .orderBy('category'), 'knowledge index');

    // An empty index is "the wiki is empty" for an admin only when direct corpora
    // also have nothing relevant. Load direct corpora after routing when the index
    // is non-empty so cancelled routing never triggers an extra database read.
    let directDocs = null;
    if (indexRows.length === 0 && !allowsEmptyIndex(scope)) {
      directDocs = await this.liveOperationalContext(question, context.source, scope, execution);
      if (directDocs.length === 0) {
        const answer = 'The knowledge base is empty. Add articles via the compiler before asking questions.';
        await this.logQuery(question, answer, [], context.source, 'none', execution);
        return { answer, articlesUsed: [] };
      }
    }

    // The routing model reads titles and summaries too: a technician's index
    // goes through the same projection as the articles.
    const liveIndex = (technicianOnly ? technicianKnowledgeRows(indexRows) : indexRows)
      .map(r => `${r.path} [${r.category}]: ${r.title} — ${r.summary || ''}`)
      .join('\n');

    if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
      // Fallback: keyword search
      return this.keywordSearch(question, context, execution);
    }

    // Owner-approved species-catalog entries for this question
    // (GATE_KB_SPECIES_QA; [] when off).
    const species = await this.speciesContext(question, context.source, execution);

    // Step 1: Route to relevant articles (the lane's Claude tier first, Sol on a miss)
    let paths = await this.routeArticlePaths(question, indexRows, liveIndex, lane, scope, execution);

    if (directDocs === null) {
      directDocs = await this.liveOperationalContext(question, context.source, scope, execution);
    }

    if (paths.length === 0 && species.length === 0 && directDocs.length === 0) {
      const answer = "I couldn't find relevant articles in the knowledge base for this question. The topic may not be documented yet.";
      await this.logQuery(question, answer, [], context.source, 'none', execution);
      return { answer, articlesUsed: [] };
    }

    // Step 2: Load articles. Knowledge-base paths stay first in the refs so the
    // file-back route (which appends to refs[0]) never targets a species or direct entry.
    let kbArticles = [];
    if (paths.length) {
      const articleQuery = db('knowledge_base')
        .whereIn('path', paths)
        .whereRaw('active IS NOT FALSE') // an admin's active=false hides the row (NULL counts as on), as in every other reader
        .whereRaw(MIRROR_EXCLUDE_SQL);
      // A routed path outside the allowlist can never load for a customer or technician caller.
      limitToAudience(articleQuery, scope);
      kbArticles = await runRead(execution, articleQuery.select('path', 'title', 'content', 'category', 'visible_to_techs', 'status', 'active'), 'knowledge articles');
      if (technicianOnly) {
        // Vendor prices come out of the text; the refs list only articles that loaded.
        kbArticles = technicianKnowledgeRows(kbArticles);
        const loaded = new Set(kbArticles.map((a) => a.path));
        paths = paths.filter((p) => loaded.has(p));
      }
    }
    const articles = [...kbArticles, ...species, ...directDocs];
    const refs = [...paths, ...species.map((a) => a.path), ...directDocs.map((a) => a.path)];

    // Step 3: Answer with full context (the lane's Claude tier first, Sol on a miss; a
    // two-leg miss throws like the SDK path did)
    const answered = await dispatchWithFallback(lane.policy, {
      laneId: lane.laneId,
      system: `You are the Waves Pest Control knowledge base assistant. Answer questions using ONLY the provided wiki articles. Be specific — include exact numbers, rates, products, and procedures. If the wiki doesn't contain the answer, say so clearly. Keep answers concise and actionable.${species.length ? SPECIES_RULE : ''}${COVERAGE_RULE}`,
      text: `Question: ${question}

Wiki articles:
${articles.map(a => `\n--- ${a.title} (${a.path}) ---\n${a.content}`).join('\n\n')}`,
      jsonMode: false,
      maxTokens: 2000,
      ...modelBudget(execution),
    });
    assertActive(execution, 'knowledge answer');
    if (!answered.ok) throw new Error(`wiki answer failed: ${answered.reason}`);

    const { answer, coverage } = splitCoverage(answered.text);
    await this.logQuery(question, answer, refs, context.source, coverage, execution);

    return { answer, articlesUsed: refs, articleTitles: articles.map(a => ({ path: a.path, title: a.title })) };
  }

  async routeArticlePaths(question, indexRows, liveIndex, lane, scope, execution = {}) {
    if (!indexRows.length) return [];
    const knownPaths = new Set(indexRows.map((r) => r.path));
    try {
      const routing = await dispatchWithFallback(lane.policy, {
        laneId: lane.laneId,
        text: `Given this question about Waves Pest Control, which wiki articles should I read? List the file paths (max 8).

Question: ${question}

Available articles:
${liveIndex}`,
        jsonMode: true,
        jsonSchema: ROUTING_SCHEMA,
        maxTokens: 500,
        ...modelBudget(execution),
      }, {
        // Every routed path must be an article from the index the model was
        // shown: an invented one used to be cited back as a source and stored
        // as referenced while nothing loaded (Codex-class gap on #4884). An
        // empty list stays a valid "nothing relevant".
        validate: (result) => {
          const listed = result.json?.paths;
          if (!Array.isArray(listed)) return 'invalid_output';
          return listed.every((p) => typeof p === 'string' && knownPaths.has(p)) ? null : 'invalid_output';
        },
      });
      assertActive(execution, 'knowledge routing');
      if (!routing.ok || !Array.isArray(routing.json?.paths)) throw new Error(routing.reason || 'no_paths');
      return routing.json.paths.slice(0, 8);
    } catch (err) {
      if (isAbortError(err, execution)) throw err;
      const keywords = question.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const fallbackQuery = db('knowledge_base')
        .whereRaw('active IS NOT FALSE')
        .whereRaw(MIRROR_EXCLUDE_SQL)
        .where(function () {
          for (const kw of keywords.slice(0, 5)) {
            this.orWhere('content', 'ilike', `%${kw}%`)
              .orWhere('title', 'ilike', `%${kw}%`);
          }
        });
      limitToAudience(fallbackQuery, scope);
      const fallbackArticles = await runRead(execution, fallbackQuery.limit(5).select('path'), 'knowledge fallback');
      return fallbackArticles.map(a => a.path);
    }
  }

  /**
   * Species-catalog entries relevant to the question, as answer articles
   * (`path: species:<slug>`). Approved entries only. Customer-facing callers
   * get the customer copy; staff callers also get the tech notes. Hybrid
   * search (species sources only) when GATE_HYBRID_KNOWLEDGE is on, else the
   * catalog's own name match. Never throws: a failure is no species context.
   */
  async speciesContext(question, source, context = null) {
    assertActive(context, 'species context');
    if (!kbSpeciesQaLive()) return [];
    try {
      const catalog = require('../species-catalog');
      const { isApproved } = require('../species-catalog-approval');
      const { speciesTitle, renderSpeciesCustomer, renderSpeciesTech } = require('../knowledge-index/connectors');
      // A caller that names no source is treated as customer-facing.
      const staff = STAFF_SOURCES.has(source);

      // The entry the question names, if exactly one; always relevant.
      const resolved = catalog.resolveName(question);
      const named = resolved?.node?.slug && catalog.getEntry(resolved.node.slug) ? resolved.node.slug : null;

      // Relevance floor: a hybrid hit counts only when at least two ranked
      // lists agree on it (vector + full text). Most entries share phrases
      // like "General Pest Control", so a lone full-text match is noise.
      let slugs = named ? [named] : [];
      // Hybrid enrichment has its own unscoped embedding/read work. A
      // caller's signal or deadline must not enter that unbounded path.
      if (isEnabled('hybridKnowledge') && !context?.signal && !context?.remainingMs) {
        const { hybridKnowledgeSearch } = require('../knowledge-index/hybrid-search');
        const hits = await hybridKnowledgeSearch(question, { limit: 8, sources: staff ? ['species', 'species_tech'] : ['species'] });
        slugs.push(...(hits?.results || []).filter((r) => r.lists >= 2).map((r) => r.sourceId));
      }

      const entries = [...new Set(slugs)]
        .map((slug) => catalog.getEntry(slug))
        .filter((e) => e && isApproved(e))
        .slice(0, MAX_SPECIES);
      return entries.map((e) => ({
        path: `species:${e.slug}`,
        title: `${speciesTitle(e)} — SPECIES CATALOG`,
        content: staff && String(e.tech_notes || '').trim()
          ? `${renderSpeciesCustomer(e)}\n\n${renderSpeciesTech(e)}`
          : renderSpeciesCustomer(e),
      }));
    } catch (err) {
      logger.warn(`[wiki-qa] species context skipped: ${err.message}`);
      return [];
    }
  }

  /**
   * Hydrate all chunks of the selected direct documents in chunk_index order
   * so multi-chunk protocols/pricing docs never lose safety or rate sections.
   */
  async hydrateDirectDocs(selected, execution = {}) {
    if (!selected.length) return [];
    try {
      const chunkQuery = db('knowledge_embeddings')
        .where(function () {
          for (const doc of selected) {
            this.orWhere({ source: doc.source, source_id: doc.sourceId });
          }
        })
        .orderBy('source')
        .orderBy('source_id')
        .orderBy('chunk_index')
        .select('source', 'source_id', 'title', 'content', 'chunk_index');
      const rows = await runRead(execution, chunkQuery, 'knowledge direct chunks');
      if (!Array.isArray(rows) || !rows.length) return selected;

      const grouped = new Map();
      for (const row of rows) {
        const key = `${row.source}:${row.source_id}`;
        if (!grouped.has(key)) grouped.set(key, []);
        if (row.content) grouped.get(key).push(row.content);
      }
      return selected.map((doc) => {
        const parts = grouped.get(`${doc.source}:${doc.sourceId}`);
        return parts?.length ? { ...doc, content: parts.join('\n\n') } : doc;
      });
    } catch (err) {
      if (isAbortError(err, execution)) throw err;
      logger.warn(`[wiki-qa] direct doc chunk hydration fell back to matched chunks: ${err.message}`);
      return selected;
    }
  }

  /**
   * Live-check the products a technician's answer would name. Only one that is
   * active and not hidden from technicians comes back (tech_selectable), with
   * whether its label is verified. Fails closed: on any lookup failure no
   * product is named, so a hidden one or an unverified rate never reaches
   * field Q&A.
   */
  async loadTechProducts(docs, execution = {}) {
    const ids = [...new Set(docs.filter((d) => d.source === 'product_catalog').map((d) => d.sourceId))];
    if (!ids.length) return new Map();
    try {
      const rows = await runRead(
        execution,
        db('products_catalog').whereIn('id', ids).select('id', 'active', 'tech_selectable', 'label_verified_at'),
        'knowledge product visibility',
      );
      return new Map((rows || []).filter((r) => r.active === true && r.tech_selectable === true).map((r) => [String(r.id), Boolean(r.label_verified_at)]));
    } catch (err) {
      if (isAbortError(err, execution)) throw err;
      logger.warn(`[wiki-qa] product visibility check failed (fail-closed): ${err.message}`);
      return new Map();
    }
  }

  /**
   * Audience-safe live direct corpora (products, protocols, pricing, COGS,
   * company facts) retrieved via Postgres full-text search on
   * knowledge_embeddings (zero extra embedding spend). Uses AND-precision
   * first, then OR-keyword fallback for conversational / multi-topic prompts,
   * hydrates full multi-chunk documents, and live-verifies product labels
   * before exposing any rate to technicians.
   */
  async liveOperationalContext(question, source, scope, execution = {}) {
    assertActive(execution, 'knowledge direct corpora');
    const q = String(question || '').trim();
    if (!q) return [];
    const allowedSources = directSourcesFor(source, scope);
    try {
      const { chunkFtsRows } = require('../knowledge-index/hybrid-search');
      if (typeof chunkFtsRows !== 'function') return [];
      const { filterLiveCompanyFactDocs } = require('../knowledge-index/live-snapshots');

      const byDoc = new Map();
      const techProducts = new Map();
      const words = new Set(wordsOf(q));
      const isProduct = (doc) => scope.technicianOnly && doc.source === 'product_catalog';
      const hidden = [];
      // Adds what a search found, less the products hidden from technicians. When the question names one of those, another product
      // stays only if its whole name is in the question too: its rate must not stand in for the hidden one's.
      const collect = async (terms, label) => {
        const found = new Map();
        collectUniqueDocs(found, await runRead(execution, chunkFtsRows(terms, allowedSources), label));
        if (scope.technicianOnly) (await this.loadTechProducts([...found.values()], execution)).forEach((verified, id) => techProducts.set(id, verified));
        found.forEach((doc, key) => {
          if (isProduct(doc) && !techProducts.has(String(doc.sourceId))) hidden.push(doc.title);
          else if (!byDoc.has(key)) byDoc.set(key, doc);
        });
        const visible = [...byDoc.values()].filter(isProduct).map((doc) => doc.title);
        if (hidden.some((title) => asksFor(words, title, visible))) {
          byDoc.forEach((doc, key) => { if (isProduct(doc) && !wordsOf(doc.title).every((word) => words.has(word))) byDoc.delete(key); });
        }
      };
      await collect(q, 'knowledge direct corpora');
      if (byDoc.size < MAX_DIRECT_DOCS) {
        const orQuery = directOrQuery(q);
        if (orQuery) await collect(orQuery, 'knowledge direct corpora OR');
      }
      if (!byDoc.size) return [];

      const live = await filterLiveCompanyFactDocs([...byDoc.values()], { dbi: db });
      const hydrated = await this.hydrateDirectDocs(live.slice(0, MAX_DIRECT_DOCS), execution);

      return hydrated.map((doc) => {
        if (!scope.technicianOnly) {
          return { path: `direct:${doc.source}:${doc.sourceId}`, title: doc.title, content: doc.content };
        }
        const withholdAllRates = doc.source === 'product_catalog' && !techProducts.get(String(doc.sourceId));
        return {
          path: `direct:${doc.source}:${doc.sourceId}`,
          title: technicianText(doc.title),
          content: stripTechDirectContent(doc.content, { withholdAllRates }),
        };
      });
    } catch (err) {
      if (isAbortError(err, execution)) throw err;
      logger.warn(`[wiki-qa] direct corpus context skipped: ${err.message}`);
      return [];
    }
  }

  /**
   * Quick lookup by topic — used by other services for fast retrieval.
   * Excludes retired KB mirrors and falls back to live direct corpora.
   */
  async lookup(topic, context = null) {
    const cleanTopic = String(topic || '').trim();
    if (!cleanTopic) return null;
    const technicianOnly = isTechnicianAudience(context);
    const query = db('knowledge_base')
      .whereRaw('active IS NOT FALSE')
      .whereRaw(MIRROR_EXCLUDE_SQL)
      .where(function () {
        this.where('title', 'ilike', `%${cleanTopic}%`)
          .orWhereRaw("tags::text ILIKE ?", [`%${cleanTopic.toLowerCase()}%`]);
      });
    if (technicianOnly) {
      applyTechnicianKbScope(query);
      const article = await query.first();
      const kbContent = technicianKnowledgeRow(article)?.content;
      if (kbContent) return kbContent;
    } else {
      const article = await query.first();
      if (article?.content) return article.content;
    }

    const scope = {
      customerOnly: context ? this.customerAudienceOnly(context.source) : false,
      technicianOnly,
    };
    const directDocs = await this.liveOperationalContext(cleanTopic, context?.source || (technicianOnly ? 'tech_field' : 'admin_manual'), scope);
    return directDocs[0]?.content || null;
  }

  /**
   * Search articles by text content, title, or tags.
   */
  async search(query, limit = 20, context = null, execution = {}) {
    assertActive(execution, 'knowledge search');
    const keywords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
    if (keywords.length === 0) return [];

    const searchQuery = db('knowledge_base')
      .whereRaw('active IS NOT FALSE')
      .whereRaw(MIRROR_EXCLUDE_SQL)
      .where(function () {
        for (const kw of keywords) {
          this.orWhere('title', 'ilike', `%${kw}%`)
            .orWhere('summary', 'ilike', `%${kw}%`)
            .orWhere('content', 'ilike', `%${kw}%`)
            .orWhereRaw("tags::text ILIKE ?", [`%${kw}%`]);
        }
      });
    // Callers that pass no context object (admin lists, dispatch) are
    // unchanged; a context object with a customer-facing or missing source
    // is filtered.
    if (context && this.customerAudienceOnly(context.source)) {
      searchQuery.whereIn('category', KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES);
    }
    const technicianOnly = isTechnicianAudience(context);
    if (technicianOnly) applyTechnicianKbScope(searchQuery);
    const results = await runRead(execution, searchQuery
      .select('id', 'path', 'title', 'summary', 'category', 'tags', 'word_count', 'last_compiled', 'visible_to_techs', 'status', 'active')
      .limit(limit), 'knowledge search');

    return technicianOnly ? technicianKnowledgeRows(results) : results;
  }

  /**
   * Keyword-based fallback when AI is unavailable.
   */
  async keywordSearch(question, context, execution = {}) {
    const results = await this.search(question, 5, context, execution);
    if (results.length === 0) {
      const answer = 'No matching articles found. Try different keywords.';
      await this.logQuery(question, answer, [], context?.source || 'keyword_fallback', 'none', execution);
      return { answer, articlesUsed: [] };
    }

    const articleQuery = db('knowledge_base')
      .whereIn('path', results.map(r => r.path))
      .whereRaw('active IS NOT FALSE')
      .whereRaw(MIRROR_EXCLUDE_SQL);
    if (this.customerAudienceOnly(context?.source)) {
      articleQuery.whereIn('category', KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES);
    }
    const technicianOnly = isTechnicianAudience(context);
    if (technicianOnly) applyTechnicianKbScope(articleQuery);
    let articles = await runRead(execution, articleQuery.select('path', 'title', 'content', 'category', 'visible_to_techs', 'status', 'active'), 'knowledge articles');
    if (technicianOnly) articles = technicianKnowledgeRows(articles);

    const answer = `Found ${results.length} relevant article(s):\n\n` +
      articles.map(a => `**${a.title}**\n${(a.content || '').substring(0, 500)}...`).join('\n\n---\n\n');

    await this.logQuery(question, answer, results.map(r => r.path), context?.source || 'keyword_fallback', null, execution);
    return { answer, articlesUsed: results.map(r => r.path) };
  }

  /**
   * True when an answer drew on species-catalog or live direct-corpus entries.
   * Such answers are never filed back into knowledge_base so live source tables
   * remain the single source of truth.
   */
  drewOnCatalog(articlesReferenced) {
    const refs = typeof articlesReferenced === 'string' ? JSON.parse(articlesReferenced) : (articlesReferenced || []);
    return refs.some((ref) => String(ref).startsWith('species:') || String(ref).startsWith('direct:'));
  }

  async logQuery(query, answer, articlesReferenced, askedBy, coverage = null, execution = {}) {
    try {
      await runWrite(execution, (database) => database('knowledge_queries').insert({
        query, answer,
        articles_referenced: JSON.stringify(articlesReferenced),
        asked_by: askedBy || 'admin_manual',
        ...(coverage ? { coverage } : {}),
      }), 'knowledge query log');
    } catch (err) {
      if (execution.signal?.aborted || (typeof execution.write === 'function'
        && (['PORTAL_CHAT_DEADLINE', 'ABORT_ERR', '57014'].includes(err?.code)
          || ['AbortError', 'KnexTimeoutError'].includes(err?.name)))) throw err;
      logger.error(`Log knowledge query failed: ${err.message}`);
    }
  }

  /**
   * Get all articles in a specific category.
   */
  async getCategory(category, context = null) {
    const query = db('knowledge_base').where({ category }).whereRaw('active IS NOT FALSE').whereRaw(MIRROR_EXCLUDE_SQL);
    if (isTechnicianAudience(context)) applyTechnicianKbScope(query);
    const rows = await query.select('path', 'title', 'summary', 'content', 'tags', 'visible_to_techs', 'status', 'active');
    return isTechnicianAudience(context) ? technicianKnowledgeRows(rows.map((r) => ({ ...r, category }))) : rows;
  }

  /**
   * List all active articles (used by dispatch module).
   */
  async listAll(context = null) {
    const query = db('knowledge_base').whereRaw('active IS NOT FALSE').whereRaw(MIRROR_EXCLUDE_SQL)
      .select('path', 'title', 'category', 'summary', 'tags', 'word_count', 'last_compiled', 'visible_to_techs', 'status', 'active')
      .orderBy('category');
    if (isTechnicianAudience(context)) {
      applyTechnicianKbScope(query);
      return technicianKnowledgeRows(await query);
    }
    return query;
  }
}

module.exports = new WikiQA();
module.exports.CATALOG_FILE_BACK_REASON = CATALOG_FILE_BACK_REASON;
module.exports.splitCoverage = splitCoverage;
module.exports.directOrQuery = directOrQuery;
