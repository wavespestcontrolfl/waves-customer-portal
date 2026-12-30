const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const { applyListSearch } = require('./list-search-sql');

let Anthropic;
try { Anthropic = require('@anthropic-ai/sdk'); } catch { Anthropic = null; }

const { createDeepMessage } = require('./llm/deep');
const { etDateString } = require('../utils/datetime-et');
const {
  cogsLineForUsage,
  cogsTotalLine,
} = require('./knowledge-index/live-snapshots');

// ══════════════════════════════════════════════════════════════
// SLUG GENERATION
// ══════════════════════════════════════════════════════════════
function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function slugify(text, fallback = 'knowledge-entry') {
  const slug = cleanText(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 190);
  return slug || fallback;
}

function normalizeCategory(category) {
  return slugify(category || 'general', 'general').substring(0, 80);
}

function knowledgePath(category, slug) {
  return `kb/${normalizeCategory(category)}/${slugify(slug)}.md`;
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) return tags.map(cleanText).filter(Boolean);
  if (typeof tags === 'string') {
    try {
      const parsed = JSON.parse(tags);
      if (Array.isArray(parsed)) return normalizeTags(parsed);
    } catch {}
    return tags.split(',').map(cleanText).filter(Boolean);
  }
  return [];
}

async function uniqueSlug(base) {
  let slug = slugify(base);
  let counter = 0;
  while (true) {
    const candidate = counter === 0 ? slug : `${slug}-${counter}`;
    const exists = await db('knowledge_base').where({ slug: candidate }).first();
    if (!exists) return candidate;
    counter++;
  }
}

// ══════════════════════════════════════════════════════════════
// AI AUDIT HELPERS
// ══════════════════════════════════════════════════════════════
// Auto-sync entries are rebuilt from live data on every sync, so a finding on
// one is fixed at its source, never in the KB row (the next sync would
// overwrite the edit). Those rows stay searchable; the finding routes to the
// source's admin screen instead of hiding the entry. Wiki mirrors
// (source='wiki-sync') are the same: agronomic-wiki.js syncKbCopyTrust owns
// their status, so the audit never hides or restores them.
function auditSourceFor(entry) {
  if (entry && entry.source === 'wiki-sync') return { fixIn: 'agronomic_wiki', label: 'Agronomic wiki', link: '/admin/knowledge' };
  if (entry && entry.source === 'protocol-sync') return { fixIn: 'protocols', label: 'Protocols', link: '/admin/service-library?tab=protocols' };
  if (!entry || entry.source !== 'auto-sync') return null;
  const slug = cleanText(entry.slug);
  if (slug.startsWith('product-')) return { fixIn: 'products_catalog', label: 'Products catalog', link: '/admin/inventory?tab=products' };
  if (slug.startsWith('cogs-')) return { fixIn: 'service_product_usage', label: 'Service product usage', link: '/admin/inventory?tab=protocols' };
  if (slug.startsWith('pricing-')) return { fixIn: 'pricing_config', label: 'Pricing config', link: '/admin/pricing-logic' };
  return { fixIn: 'protocols', label: 'Protocols', link: '/admin/service-library?tab=protocols' };
}

// The words an entry was written from (fact-register rows keep them in
// metadata). Without them the reviewer calls every "quoted above" missing.
function sourceQuoteOf(entry) {
  let meta = entry.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  return cleanText(meta && meta.quote);
}

function buildAuditPrompt(entry, now = new Date()) {
  const source = auditSourceFor(entry);
  const quote = sourceQuoteOf(entry);
  return `You are auditing a knowledge base entry for a pest control & lawn care company (Waves Pest Control) in Southwest Florida. Review this entry for accuracy.

Today's date: ${etDateString(now)}. Timestamps on or before today are not errors — judge the content, not when it was verified.
${source ? `This entry is generated from the ${source.label} data; a finding means that source record needs fixing.
` : ''}
ENTRY:
Title: ${entry.title}
Category: ${entry.category}
Content:
${entry.content}
${quote ? `
SOURCE QUOTE (stored with this entry; "quoted above" in the content means these words):
${quote}

Flag a statement the quote contradicts or does not support. Do not flag one the quote states, or a missing quote or citation.
` : ''}
Respond ONLY with a JSON object (no markdown fences):
{
  "status": "pass" | "flag" | "update-needed",
  "confidence": "high" | "medium" | "low",
  "issues": ["list of specific concerns if any"],
  "summary": "one-line assessment"
}

Flag if: outdated regulations, incorrect chemical rates, expired certifications, wrong pricing logic, stale API references, or anything a SWFL pest/lawn pro would catch as wrong. Only call a label rate or active-ingredient percentage wrong when you are sure of the label value, and state that value; if you are unsure, say "verify against label" and do not flag for that alone. If it looks solid, pass it.`;
}

const AUDIT_CONFIDENCE = new Set(['high', 'medium', 'low']);

// Decide what one AI verdict does to its entry. Only an explicit pass
// verifies; an unparsed or unknown verdict changes nothing. A flagged verdict
// never stamps last_verified_at (a flag is not a verification) and never hides
// a generated row. A pass restores an entry only when the AI audit hid it — a
// person's flag stays until a person clears it.
function planAuditOutcome(entry, parsed, now = new Date()) {
  const verdict = parsed && parsed.status;
  const source = auditSourceFor(entry);
  if (verdict !== 'pass' && verdict !== 'flag' && verdict !== 'update-needed') {
    return { auditResult: 'error', rowResult: 'error', updates: {}, findings: parsed || {}, source };
  }
  const flagged = verdict !== 'pass';
  const updates = {};
  if (flagged) {
    if (!source && entry.status !== 'flagged') updates.status = 'flagged';
  } else {
    updates.last_verified_at = now;
    updates.verified_by = 'ai-cron';
    if (AUDIT_CONFIDENCE.has(parsed.confidence)) updates.confidence = parsed.confidence;
    if (entry.status === 'flagged' && entry.flag_owner === 'ai-review') updates.status = 'active';
  }
  const findings = source && flagged
    ? { ...parsed, fix_in: source.fixIn, fix_link: source.link }
    : parsed;
  // The stored row result is what flag ownership reads: 'flagged' only when
  // this verdict is what hides the entry; a generated row's finding is
  // 'flagged-source' and never owns a flag.
  const rowResult = !flagged ? 'passed' : (updates.status === 'flagged' ? 'flagged' : 'flagged-source');
  return { auditResult: flagged ? 'flagged' : 'passed', rowResult, updates, findings, source };
}

// Latest flag provenance for an entry: 'ai-review' or 'manual-flag'.
const FLAG_OWNER_SQL = `(SELECT a.audit_type FROM knowledge_base_audits a
  WHERE a.kb_entry_id = knowledge_base.id AND a.audit_type IN ('ai-review', 'manual-flag')
    AND a.result = 'flagged'
  ORDER BY a.created_at DESC LIMIT 1)`;

// True when an entry's current flag came from the AI audit (not a person), so
// a content change — the fix — should put it back in search. Callers hold the
// entry's row lock (every flag write takes it), so the answer cannot move
// under them.
async function flagIsFromAIAudit(entry, conn = db) {
  if (!entry || entry.source === 'wiki-sync') return false;
  const latest = await conn('knowledge_base_audits')
    .where({ kb_entry_id: entry.id })
    .whereIn('audit_type', ['ai-review', 'manual-flag'])
    .where({ result: 'flagged' })
    .orderBy('created_at', 'desc')
    .first();
  return !!latest && latest.audit_type === 'ai-review';
}

// ══════════════════════════════════════════════════════════════
// CORE CRUD
// ══════════════════════════════════════════════════════════════
// COGS helpers live in ./knowledge-index/live-snapshots.js (shared with the
// direct `cogs` knowledge-index connector and re-exported on _internals below).

function lawnWordingLive() {
  const gates = require('../config/feature-gates');
  const v13 = gates.lawnV13Live?.() === true;
  return { v13, reclaimed: v13 };
}
// Which program the direct `protocol` index corpus last finished syncing
// ('v13:...' | 'legacy'), written to system_settings only AFTER that corpus's
// sync succeeds. An absent marker is unknown and reads as stale (the corpus
// may hold either program), so the first tick after deploy syncs it once.
const LAWN_CORPUS_MARKERS = { protocol: 'lawn_knowledge.protocol_corpus' };

// ── Protocol entry formatting helper (kept for protocol rendering tests) ──
// Visit costs are NUMERIC only on the lawn tracks; the other programs carry token
// costs ('inventory', 'standard'), which once rendered as literal "$inventory" garbage.
function protocolCostLine(v) {
  const mc = Number(v.material_cost);
  const lc = Number(v.labor_cost);
  // Zero-zero placeholders (termite v1) are as uninformative as tokens.
  if (Number.isFinite(mc) && Number.isFinite(lc) && (mc > 0 || lc > 0)) {
    return `  Legacy materials: $${mc} | Labor: $${lc}`;
  }
  return '  Materials: inventory/rate-based (see admin protocols for product detail)';
}

// A one-time program (area add-on treatments) is not a yearly cycle and carries no legacy costs or
// tiers: list its treatments, not "Visits/Year".
function oneTimeTreatmentLines(track) {
  return [
    `**${track.visits.length} one-time treatments (each sold on an estimate; not a yearly cycle):**\n`,
    ...track.visits.map((v) => `Treatment ${v.visit}: ${v.visit_type || v.primary?.split('\n')[0] || ''}`),
  ];
}

function yearlyVisitLines(track) {
  const lines = [`**${track.visits.length} Visits/Year:**\n`];
  for (const v of track.visits) {
    const tierList = Object.entries(v.tiers || {}).filter(([, on]) => on).map(([t]) => t).join(', ');
    lines.push(`Visit ${v.visit} (${v.month}): ${v.primary?.split('\n')[0] || ''}`);
    lines.push(`${protocolCostLine(v)}${tierList ? ` | Tiers: ${tierList}` : ''}`);
    if (v.notes) lines.push(`  Notes: ${v.notes}`);
  }
  return lines;
}

function protocolEntry(programKey, track, tags) {
  if (!track || typeof track !== 'object') return null;
  const lines = [`**${track.name || programKey}**\n`];
  if (track.notes?.length) lines.push('Key Notes:\n' + track.notes.map(n => `- ${n}`).join('\n') + '\n');
  if (track.visits?.length) lines.push(...(track.one_time === true ? oneTimeTreatmentLines(track) : yearlyVisitLines(track)));
  return { slug: `protocol-${slugify(programKey)}`, title: track.name || programKey, content: lines.join('\n'), category: 'protocols', tags };
}

// What a corpus marker says its chunks hold: 'legacy' for the old program, or 'v13:' plus the sorted
// track keys of the v13 recipe. The track set is part of the marker so a recipe that gains or loses a
// track (v13 files no bahia copy) marks an already-indexed corpus stale, and the next 15-minute reconcile
// rebuilds it, instead of waiting for the nightly sync with the removed text still searchable.
// '+reclaimed' is added while the chunks hold the reclaimed-water wording (absent = the original wording, the marker unchanged).
function lawnCorpusMarker(v13, reclaimed = false) {
  if (!v13) return 'legacy';
  return `v13:${Object.keys(require('../config/lawn-protocol-v13.json')).sort().join(',')}${reclaimed ? '+reclaimed' : ''}`;
}

// The index corpora still on the other program (a corpus with no chunks is never stale).
async function staleCorpora(gateOn, reclaimedOn = false) {
  const want = lawnCorpusMarker(gateOn, reclaimedOn);
  const keys = Object.values(LAWN_CORPUS_MARKERS);
  const stored = Object.fromEntries((await db('system_settings').whereIn('key', keys).select('key', 'value')).map((row) => [row.key, row.value]));
  const stale = Object.keys(LAWN_CORPUS_MARKERS).filter((source) => stored[LAWN_CORPUS_MARKERS[source]] !== want);
  // A corpus is checked only while it has chunks.
  const inUse = await Promise.all(stale.map((source) => db('knowledge_embeddings').where({ source }).first('id')));
  return stale.filter((_, i) => inUse[i]);
}

const RETIRED_MIRROR_SOURCES = Object.freeze(['auto-sync', 'wiki-sync', 'wiki-import']);
const READONLY_REGISTER_SOURCE = 'email-division-fact-register';

function applyExcludeSources(query, sources) {
  if (!Array.isArray(sources) || !sources.length) return query;
  return query.where((builder) => builder.whereNull('source').orWhereNotIn('source', sources));
}

function applyListFilters(query, {
  category, categories, status, confidence, visibleToTechs, activeOnly, hideInternalWiki, source, excludeSources,
}) {
  let q = query;
  if (categories) q = q.whereIn('category', categories);
  if (category) q = q.where({ category });
  if (status) q = q.where({ status });
  if (confidence) q = q.where({ confidence });
  if (typeof visibleToTechs === 'boolean') q = q.where({ visible_to_techs: visibleToTechs });
  if (activeOnly) q = q.whereRaw('active IS NOT FALSE');
  // The internal wiki/_ summaries a technician's projection drops: left out
  // here too, so a technician's page and its total count the same rows.
  if (hideInternalWiki) q = q.whereRaw("LEFT(COALESCE(path, ''), 6) <> 'wiki/_'");
  if (source) q = q.where({ source });
  q = applyExcludeSources(q, excludeSources);
  return q;
}

// The entries a search matches, before ranking and paging. Active entries
// only, unless `allStatuses` (the admin browse list): then `status` narrows
// like the list's own filter. `partialWords` (the browse list's search box)
// also finds entries holding every typed word as part of a longer one, in the
// title, the text, the category or a tag.
function searchMatches(query, { allStatuses = false, status, partialWords = false, ...filters }) {
  const matches = db('knowledge_base').where((match) => {
    match.whereRaw("search_vector @@ websearch_to_tsquery('english', ?)", [query]);
    if (partialWords) match.orWhere((words) => applyListSearch(words, query, { textExprs: ['title', 'content', 'category', 'tags'] }));
  });
  // An admin's active=false (status left 'active') hides the row too; a NULL
  // flag on an old row still counts as on.
  return applyListFilters(matches, allStatuses ? { ...filters, status } : { ...filters, status: 'active', activeOnly: true });
}

const KnowledgeBaseService = {
  async create({ title, content, category, tags, source, confidence, metadata, status, visible_to_techs }) {
    const safeTitle = cleanText(title) || 'Knowledge Base Entry';
    const safeCategory = normalizeCategory(category);
    const slug = await uniqueSlug(safeTitle);
    const [entry] = await db('knowledge_base').insert({
      path: knowledgePath(safeCategory, slug),
      slug,
      title: safeTitle,
      content: cleanText(content),
      category: safeCategory,
      tags: JSON.stringify(normalizeTags(tags)),
      source: source || 'manual',
      confidence: confidence || 'medium',
      metadata: JSON.stringify(metadata || {}),
      status: status || 'active',
      visible_to_techs: visible_to_techs === true,
      last_verified_at: new Date(),
      verified_by: source === 'wiki-import' ? 'wiki-import' : 'waves',
    }).returning('*');
    return entry;
  },

  async update(id, updates) {
    const allowed = ['title', 'content', 'category', 'tags', 'source', 'confidence',
      'metadata', 'status', 'last_verified_at', 'verified_by', 'supersedes', 'visible_to_techs'];
    const data = { updated_at: new Date() };
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        if (key === 'visible_to_techs') {
          if (typeof updates[key] === 'boolean') data.visible_to_techs = updates[key];
          continue;
        }
        data[key] = (key === 'tags' || key === 'metadata')
          ? JSON.stringify(updates[key]) : updates[key];
      }
    }
    return db.transaction(async (trx) => {
      const current = await trx('knowledge_base').where({ id }).forUpdate().first();
      if (!current) return undefined;
      // An edit that changes an AI-hidden entry's content returns it to
      // search — the kb_restore_ai_flag_on_content_change trigger does that
      // for every writer.
      // A person's Verify is the review a flag asks for. It never overrides
      // a wiki mirror's trust gate or a non-flag status like archived.
      if (updates.restoreFlag && updates.status === undefined
        && current.status === 'flagged' && current.source !== 'wiki-sync') {
        data.status = 'active';
      }
      // A person's flag records its owner in the same transaction — an
      // explicit Flag always, an editor status change when it hides the entry
      // — and before the row write, so the content trigger sees it.
      if (updates.flagReason !== undefined || (data.status === 'flagged' && current.status !== 'flagged')) {
        await trx('knowledge_base_audits').insert({
          kb_entry_id: id,
          audit_type: 'manual-flag',
          findings: cleanText(updates.flagReason) || 'Manually flagged for review',
          result: 'flagged',
          audited_by: 'waves',
        });
      }
      const [entry] = await trx('knowledge_base').where({ id }).update(data).returning('*');
      return entry;
    });
  },

  async getById(id) {
    return db('knowledge_base').where({ id }).first();
  },

  async getBySlug(slug) {
    return db('knowledge_base').where({ slug }).first();
  },

  async delete(id) {
    await db('knowledge_base_audits').where({ kb_entry_id: id }).del();
    await db('knowledge_base').where({ id }).del();
    return true;
  },

  async list(opts = {}) {
    const { limit = 50, offset = 0, sort = 'updated_at', order = 'desc' } = opts;
    const entries = await applyListFilters(db('knowledge_base'), opts)
      .orderBy(sort, order)
      .limit(limit)
      .offset(offset);

    const [{ count }] = await applyListFilters(db('knowledge_base'), opts).count('* as count');

    return { entries, total: parseInt(count) };
  },

  // ── Full-Text Search ──
  // Best match first; equal matches newest first, so paging never repeats or skips one.
  async search(query, { limit = 20, offset = 0, ...filters } = {}) {
    return searchMatches(query, filters)
      .select('*', db.raw("ts_rank(search_vector, websearch_to_tsquery('english', ?)) as rank", [query]))
      .orderBy([{ column: 'rank', order: 'desc' }, { column: 'updated_at', order: 'desc' }, { column: 'id' }])
      .limit(limit)
      .offset(offset);
  },

  // One page of a search and how many entries match in all (the browse list).
  async searchPage(query, opts = {}) {
    const results = await this.search(query, opts);
    const [{ count }] = await searchMatches(query, opts).count('* as count');
    return { results, total: parseInt(count) };
  },

  // ── Stats ──
  async getStats() {
    const writtenBase = applyExcludeSources(
      db('knowledge_base'),
      [...RETIRED_MIRROR_SOURCES, READONLY_REGISTER_SOURCE],
    );
    const [totals] = await writtenBase.clone().select(
      db.raw("COUNT(*) as total"),
      db.raw("COUNT(*) FILTER (WHERE status = 'active' AND active IS NOT FALSE) as active"),
      db.raw("COUNT(*) FILTER (WHERE status = 'flagged') as flagged"),
      db.raw("COUNT(*) FILTER (WHERE status = 'archived') as archived"),
      db.raw("COUNT(*) FILTER (WHERE visible_to_techs = true AND status = 'active' AND active IS NOT FALSE) as tech_visible"),
      db.raw("COUNT(*) FILTER (WHERE source = 'lawn-archive' AND status = 'active' AND active IS NOT FALSE) as lawn_archive"),
      db.raw("COUNT(*) FILTER (WHERE status = 'active' AND active IS NOT FALSE AND confidence = 'high') as high_confidence"),
      db.raw("COUNT(*) FILTER (WHERE status = 'active' AND active IS NOT FALSE AND confidence = 'medium') as medium_confidence"),
      db.raw("COUNT(*) FILTER (WHERE status = 'active' AND active IS NOT FALSE AND (confidence = 'low' OR confidence = 'unverified')) as low_confidence"),
      db.raw("COUNT(*) FILTER (WHERE status = 'active' AND active IS NOT FALSE AND (COALESCE(last_verified_at, updated_at, created_at) < NOW() - INTERVAL '120 days')) as stale"),
    );
    const [citedRow] = await db('knowledge_base')
      .where({ source: READONLY_REGISTER_SOURCE, status: 'active' })
      .whereRaw('active IS NOT FALSE')
      .count('* as count');
    const categories = await writtenBase.clone()
      .where({ status: 'active' })
      .whereRaw('active IS NOT FALSE')
      .select('category')
      .count('* as count')
      .groupBy('category')
      .orderBy('count', 'desc');
    return {
      total: parseInt(totals.total || 0, 10),
      active: parseInt(totals.active || 0, 10),
      flagged: parseInt(totals.flagged || 0, 10),
      archived: parseInt(totals.archived || 0, 10),
      techVisible: parseInt(totals.tech_visible || 0, 10),
      lawnArchive: parseInt(totals.lawn_archive || 0, 10),
      citedResearch: parseInt(citedRow?.count || 0, 10),
      highConfidence: parseInt(totals.high_confidence || 0, 10),
      mediumConfidence: parseInt(totals.medium_confidence || 0, 10),
      lowConfidence: parseInt(totals.low_confidence || 0, 10),
      stale: parseInt(totals.stale || 0, 10),
      categories,
    };
  },
  RETIRED_MIRROR_SOURCES,

  // ── Verify (mark as reviewed) ──
  async verify(id, verifiedBy = 'waves') {
    return this.update(id, { last_verified_at: new Date(), verified_by: verifiedBy, confidence: 'high', restoreFlag: true });
  },

  // ── Flag ──
  async flag(id, reason) {
    return this.update(id, { status: 'flagged', flagReason: reason || '' });
  },

  // ══════════════════════════════════════════════════════════════
  // AI AUDIT — "Question Your Assumptions" cron
  // ══════════════════════════════════════════════════════════════
  async runAIAudit({ maxEntries = 10, forceAll = false, flaggedOnly = false, ids = null } = {}) {
    if (!Anthropic || !process.env.ANTHROPIC_API_KEY) {
      logger.warn('[kb] ANTHROPIC_API_KEY not set — skipping AI audit');
      return { audited: 0, flagged: 0, results: [] };
    }

    // Get entries that need review: stale, low confidence, or unverified.
    // flaggedOnly re-reviews entries an earlier audit hid. Rotation is by the
    // last AI review, not last_verified_at — a flag no longer stamps that, so
    // ordering on it would re-pick the same rows every week.
    let query = db('knowledge_base')
      .select('knowledge_base.*', db.raw(
        '(SELECT MAX(a.created_at) FROM knowledge_base_audits a WHERE a.kb_entry_id = knowledge_base.id AND a.audit_type = ?) AS last_ai_review_at',
        ['ai-review'],
      ));
    if (Array.isArray(ids)) query = query.whereIn('knowledge_base.id', ids);
    if (flaggedOnly) {
      // Only entries the AI audit hid — a person's flag is a person's call.
      query = query.where({ status: 'flagged' }).whereNot({ source: 'wiki-sync' })
        .whereRaw(`${FLAG_OWNER_SQL} = 'ai-review'`);
    } else {
      query = query.where({ status: 'active' });
      if (!forceAll) {
        query = query.where(function () {
          this.where('confidence', '!=', 'high')
            .orWhere('last_verified_at', '<', db.raw("NOW() - INTERVAL '30 days'"))
            .orWhereNull('last_verified_at');
        });
      }
    }
    const entries = await query
      .orderByRaw('last_ai_review_at ASC NULLS FIRST')
      .orderBy('last_verified_at', 'asc')
      .limit(maxEntries);

    if (!entries.length) {
      logger.info('[kb] AI audit: nothing to review');
      return { audited: 0, flagged: 0, results: [] };
    }

    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const results = [];
    let flagged = 0;
    let passed = 0;

    for (const entry of entries) {
      try {
        const response = await createDeepMessage(client, {
          laneId: 'kb_audit',
          // Internal job: Sonnet 5.5 on the ROUTINE tier, not Opus on DEEP (owner 2026-10-25, "cheaper internal").
          model: MODELS.ROUTINE,
          max_tokens: 4096, // DEEP: thinking spends from max_tokens — keep headroom for the visible answer
          messages: [{
            role: 'user',
            content: buildAuditPrompt(entry),
          }],
        });

        const text = response.content[0]?.text?.trim() || '{}';
        let parsed;
        try {
          parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
        } catch {
          parsed = { status: 'unparsed', issues: [], summary: 'Could not parse AI response' };
        }

        // The model call is slow: apply the verdict under the row lock, and
        // only to the version that was audited. An edit or a person's flag in
        // the meantime wins; the verdict is kept as a 'stale' audit row.
        const { auditResult, source } = await db.transaction(async (trx) => {
          const current = await trx('knowledge_base').where({ id: entry.id }).forUpdate().first();
          // updated_at moves on every write (edit, verify, flag, sync) but
          // not on an audit verdict, so any change since the read shows here.
          const stamp = (v) => (v ? new Date(v).getTime() : null);
          if (!current || stamp(current.updated_at) !== stamp(entry.updated_at)
            || current.content !== entry.content || current.status !== entry.status) {
            await trx('knowledge_base_audits').insert({
              kb_entry_id: entry.id, audit_type: 'ai-review', findings: JSON.stringify(parsed || {}), result: 'stale', audited_by: 'ai-cron',
            });
            return { auditResult: 'stale', updates: {}, findings: parsed, source: null };
          }
          const flagOwner = current.status === 'flagged' && await flagIsFromAIAudit(current, trx) ? 'ai-review' : null;
          const outcome = planAuditOutcome({ ...current, flag_owner: flagOwner }, parsed);
          await trx('knowledge_base_audits').insert({
            kb_entry_id: entry.id,
            audit_type: 'ai-review',
            findings: JSON.stringify(outcome.findings),
            result: outcome.rowResult,
            audited_by: 'ai-cron',
          });
          if (Object.keys(outcome.updates).length) {
            await trx('knowledge_base').where({ id: entry.id }).update(outcome.updates);
          }
          return outcome;
        });
        if (auditResult === 'flagged') flagged++;
        if (auditResult === 'passed') passed++;

        results.push({
          id: entry.id,
          title: entry.title,
          ...parsed,
          ...(auditResult === 'stale' ? { status: 'stale', summary: 'Entry changed during the audit; verdict not applied' } : {}),
          ...(source && auditResult === 'flagged' ? { fixIn: source.fixIn, fixLabel: source.label, fixLink: source.link } : {}),
        });
        logger.info(`[kb] AI audit: ${entry.title} → ${auditResult}`);
      } catch (err) {
        logger.error(`[kb] AI audit failed for "${entry.title}": ${err.message}`);
        results.push({ id: entry.id, title: entry.title, status: 'error', summary: err.message });
      }
    }

    return { audited: entries.length, flagged, passed, results };
  },

  // ── Get audits for an entry ──
  async getAudits(kbEntryId) {
    return db('knowledge_base_audits')
      .where({ kb_entry_id: kbEntryId })
      .orderBy('created_at', 'desc')
      .limit(20);
  },

  // ══════════════════════════════════════════════════════════════
  // TOKEN HEALTH CHECKS
  // ══════════════════════════════════════════════════════════════
  async checkTokenHealth() {
    const results = [];

    // ── Facebook ──
    try {
      const token = process.env.FACEBOOK_ACCESS_TOKEN;
      const credential = { platform: 'facebook', credential_type: 'oauth-token', env_var_name: 'FACEBOOK_ACCESS_TOKEN' };
      if (!token) {
        results.push({ ...credential, status: 'error', error: 'Not configured' });
      } else {
        const res = await fetch(`https://graph.facebook.com/v25.0/me?access_token=${token}`);
        if (res.ok) {
          // Also check token expiration via debug endpoint
          const debugRes = await fetch(`https://graph.facebook.com/v25.0/debug_token?input_token=${token}&access_token=${token}`);
          let expiresAt = null;
          if (debugRes.ok) {
            const debug = await debugRes.json();
            if (debug.data?.expires_at) expiresAt = new Date(debug.data.expires_at * 1000);
          }
          results.push({ ...credential, status: expiresAt && expiresAt < new Date(Date.now() + 7 * 86400000) ? 'expiring-soon' : 'healthy', expires_at: expiresAt });
        } else {
          const err = await res.text();
          results.push({ ...credential, status: 'expired', error: err });
        }
      }
    } catch (err) {
      results.push({ platform: 'facebook', credential_type: 'oauth-token', status: 'error', error: err.message });
    }

    // ── LinkedIn ──
    // OAuth model (services/linkedin.js): app creds in env, page token stored in
    // the DB by the Settings → Integrations connect flow. The legacy
    // LINKEDIN_ACCESS_TOKEN env path is retired — reading it here would report a
    // false failure after the OAuth connection succeeds. Mirrors token-health.js.
    try {
      const credential = { platform: 'linkedin', credential_type: 'oauth-token', env_var_name: 'LINKEDIN_CLIENT_ID' };
      const linkedin = require('./linkedin');
      if (!linkedin.configured) {
        results.push({ ...credential, status: 'error', error: 'LINKEDIN_CLIENT_ID/SECRET not set' });
      } else {
        const status = await linkedin.getStatus();
        if (!status.connected) {
          results.push({ ...credential, status: 'error', error: 'Not connected — authorize via Admin Settings → Integrations' });
        } else if (!status.companyId) {
          // Creds + OAuth present but no org to post to — createPost() throws
          // "LINKEDIN_COMPANY_ID not configured", so don't report a health the
          // publish path can't honor (same guard as token-health.js).
          results.push({ ...credential, status: 'error', error: 'LINKEDIN_COMPANY_ID not set' });
        } else {
          const expiresAt = status.tokenExpiresAt ? new Date(status.tokenExpiresAt) : null;
          if (expiresAt && expiresAt.getTime() <= Date.now()) {
            // Expired by stored metadata: run the refresh exchange (as
            // token-health does) so a refreshable grant reads healthy and a
            // revoked one surfaces here instead of at the next publish.
            const refresh = await linkedin.tryRefresh();
            results.push(refresh.ok
              ? { ...credential, status: 'healthy', expires_at: refresh.expiresAt ? new Date(refresh.expiresAt) : expiresAt }
              : { ...credential, status: 'expired', error: `Re-authorize — ${refresh.error}`, expires_at: refresh.expiresAt ? new Date(refresh.expiresAt) : expiresAt });
          } else {
            // Stored expiry alone can't catch a revoked grant — getStatus()
            // only reads system_settings. Send the token to LinkedIn
            // (organizationAcls, the same call the connect flow soft-verifies
            // with) before persisting a green status; otherwise createPost()
            // is the first thing to discover the 401.
            const okStatus = expiresAt && expiresAt < new Date(Date.now() + 7 * 86400000) ? 'expiring-soon' : 'healthy';
            try {
              const { adminedOrganizations } = await linkedin.verifyOrgAccess();
              // Same comparison as _recordOrgVerification(): numeric org id,
              // EQUALITY not substring. An authorized user removed from the
              // page after connecting would otherwise read green until
              // createPost() hits the page-permission 403.
              const target = String(status.companyId).trim();
              const orgId = (o) => String(o).trim().replace(/^urn:li:organization:/, '');
              const adminsTarget = (adminedOrganizations || []).some((o) => orgId(o) === target);
              results.push(adminsTarget
                ? { ...credential, status: okStatus, expires_at: expiresAt }
                : { ...credential, status: 'error', error: `Authorized account does not administer org ${target} — reconnect with a page admin`, expires_at: expiresAt });
            } catch (verifyErr) {
              if (/\b401\b/.test(verifyErr.message)) {
                results.push({ ...credential, status: 'expired', error: `Re-authorize — ${verifyErr.message}`, expires_at: expiresAt });
              } else if (/\b403\b/.test(verifyErr.message)) {
                // Expected under the default scopes: /organizationAcls needs an
                // org-admin READ scope we deliberately don't request
                // (linkedin.js SCOPES note), and the connect flow records this
                // same 403 as "verification skipped" — never a false negative.
                // The token can still publish, so keep the green status.
                results.push({ ...credential, status: okStatus, expires_at: expiresAt });
              } else {
                results.push({ ...credential, status: 'error', error: verifyErr.message, expires_at: expiresAt });
              }
            }
          }
        }
      }
    } catch (err) {
      results.push({ platform: 'linkedin', credential_type: 'oauth-token', status: 'error', error: err.message });
    }

    // ── GBP (per location) ──
    // Delegated to TokenHealthService.checkSingle: it exchanges the refresh
    // token on every check (catching invalid_grant after a revocation), whereas
    // google-business's cached client can hand back a still-valid access token
    // and report a revoked grant as healthy. Same canonical gbp_* keys the
    // scheduled checker maintains; this loop only persists the result.
    try {
      const TokenHealthService = require('./token-health');
      const GBP_PLATFORMS = { gbp_lwr: 'LWR', gbp_parrish: 'PARRISH', gbp_sarasota: 'SARASOTA', gbp_venice: 'VENICE' };
      for (const [platform, envKey] of Object.entries(GBP_PLATFORMS)) {
        const res = await TokenHealthService.checkSingle(platform);
        // TokenHealth vocabulary → this route's contract (healthy / expired /
        // expiring-soon / error): a missing credential set was always reported
        // here as status 'error' with the reason, and the KB page has no badge
        // for 'not_configured'.
        const notConfigured = res.status === 'not_configured';
        results.push({
          platform,
          credential_type: 'refresh-token',
          env_var_name: `GBP_REFRESH_TOKEN_${envKey}`,
          status: notConfigured ? 'error' : res.status,
          error: res.lastError || (notConfigured ? `Missing GBP OAuth credentials for ${envKey}` : null),
          expires_at: res.expiresAt || null,
        });
      }
    } catch (err) {
      logger.warn(`[token-health] GBP check skipped: ${err.message}`);
    }

    // ── Persist results ──
    for (const r of results) {
      try {
        // platform is the table's unique key (migration 079). token-health.js
        // creates rows without credential_type, so matching on it misses those
        // rows and the fallback insert trips the unique constraint (swallowed
        // below) — the row would never receive this check's result.
        const existing = await db('token_credentials')
          .where({ platform: r.platform }).first();
        const data = {
          credential_type: r.credential_type || null,
          status: r.status,
          last_verified_at: new Date(),
          last_error: r.error || null,
          expires_at: r.expires_at || null,
          updated_at: new Date(),
        };
        // Keep the stored env var pointer current on updates too — the LinkedIn
        // check's source var changed (LINKEDIN_ACCESS_TOKEN → LINKEDIN_CLIENT_ID)
        // and a pre-existing row would otherwise keep showing the retired var.
        // Only when the result carries one: the catch-path results don't, and a
        // transient failure must not null out a good pointer.
        if (r.env_var_name) data.env_var_name = r.env_var_name;
        if (existing) {
          await db('token_credentials').where({ id: existing.id }).update(data);
        } else {
          await db('token_credentials').insert({
            platform: r.platform,
            credential_type: r.credential_type,
            env_var_name: r.env_var_name || null,
            ...data,
          });
        }
      } catch (err) {
        logger.warn(`[token-health] Could not persist result for ${r.platform}: ${err.message}`);
      }
    }

    // ── Failures ──
    // 'error' (invalid credentials, provider/API failure, not configured) is a
    // failure needing attention too — excluding it made an all-error check
    // report zero failures. This check runs when a person asks for it (the
    // knowledge-base route), so the result goes back to them; it no longer
    // texts the owner's phone, which reached nobody since about 2026-09-01.
    // The 7 AM check writes its own owner alert (scheduler.js, credential-check).
    const failures = results.filter(r => r.status === 'expired' || r.status === 'expiring-soon' || r.status === 'error');
    if (failures.length > 0) {
      logger.warn(`[token-health] ${failures.length} credential(s) need attention: ${failures.map(f => `${f.platform}: ${f.status}`).join(', ')}`);
    }

    return { checked: results.length, healthy: results.filter(r => r.status === 'healthy').length, failures: failures.length, results };
  },

  async getTokenStatus() {
    const { KNOWN_PLATFORMS } = require('./token-health');
    return db('token_credentials')
      .whereIn('platform', [...KNOWN_PLATFORMS])
      .orderBy('platform', 'asc');
  },

  // ══════════════════════════════════════════════════════════════
  // AI ASSISTANT TOOL — for the chat widget / SMS assistant
  // ══════════════════════════════════════════════════════════════
  async assistantSearch(query) {
    const results = await this.search(query, { limit: 5 });
    if (!results.length) return 'No knowledge base entries found for that query.';
    return results.map(r => `[${r.category}] ${r.title}\n${r.content?.substring(0, 500)}`).join('\n\n---\n\n');
  },

  // ══════════════════════════════════════════════════════════════
  // LAWN PROTOCOL INDEX RECONCILE — keeps direct `protocol` corpus
  // aligned with GATE_LAWN_V13 (auto-sync KB mirrors retired 2026-11-29).
  // ══════════════════════════════════════════════════════════════

  // True when the direct `protocol` knowledge-index corpus holds the other
  // program than GATE_LAWN_V13 selects now (a corpus with no chunks is never
  // stale). One small settings read when nothing changed.
  async lawnKnowledgeStale() {
    const { v13: gateOn, reclaimed: reclaimedOn } = lawnWordingLive();
    return (await staleCorpora(gateOn, reclaimedOn)).length > 0;
  },

  // The lawn program the `protocol` index corpus is ABOUT to load, read before
  // its load so a gate flip mid-sync can only make the marker conservative.
  async lawnCorpusProgram(source) {
    if (source !== 'protocol') return null;
    const live = lawnWordingLive();
    return lawnCorpusMarker(live.v13, live.reclaimed);
  },

  // Called by syncCorpus for the 'protocol' corpus after a sync that really ran
  // (never a skipped one), by the reconcile and the nightly alike: the marker says
  // which program those chunks now hold. One writer at a time (the knowledge-index
  // lock): update, else insert.
  async recordLawnCorpusProgram(source, program) {
    const key = LAWN_CORPUS_MARKERS[source];
    if (!key || !program) return;
    const updated = await db('system_settings').where({ key }).update({ value: program, updated_at: new Date() });
    if (!updated) await db('system_settings').insert({ key, value: program, category: 'knowledge', updated_at: new Date() });
  },

  // The reconcile under the nightly knowledge-index lock ('knowledge-index-sync', the
  // same one the 02:40 ET run takes), so the two never rebuild the corpora together:
  // a held lock skips this tick and the next one retries. The outer lock records no
  // job health (it is the nightly's row); the reconcile records its own under
  // 'lawn-knowledge-reconcile' while holding it.
  async runLawnKnowledgeReconcile() {
    const { runExclusive } = require('../utils/cron-lock');
    return runExclusive(
      'knowledge-index-sync',
      () => runExclusive('lawn-knowledge-reconcile', () => this.reconcileLawnProtocolKnowledge()),
      { recordHealth: false },
    );
  },

  // Unsetting (or setting) GATE_LAWN_V13 must not wait for the 2:40 AM run:
  // the direct `protocol` knowledge-index corpus is rebuilt from lawnProtocols()
  // as soon as this notices it holds the other program. Cheap no-op otherwise.
  // The index rows re-embed on the next nightly run; full-text search is current now.
  async reconcileLawnProtocolKnowledge() {
    if (!(await this.lawnKnowledgeStale())) return { stale: false };
    const live = lawnWordingLive();
    const index = {};
    const { syncCorpus } = require('./knowledge-index/ingest');
    const { CONNECTORS } = require('./knowledge-index/connectors');
    // syncCorpus itself writes the marker (see recordLawnCorpusProgram), and only when the
    // sync really ran: a skipped corpus leaves it stale for the next tick.
    for (const source of await staleCorpora(live.v13, live.reclaimed)) {
      index[source] = await syncCorpus(CONNECTORS.find((connector) => connector.source === source));
    }
    logger.info(`[kb-sync] Lawn protocol knowledge reconciled: ${JSON.stringify({ index })}`);
    return { stale: true, index };
  },
};

module.exports = KnowledgeBaseService;
module.exports._internals = { protocolEntry, auditSourceFor, buildAuditPrompt, planAuditOutcome, flagIsFromAIAudit, cogsLineForUsage, cogsTotalLine };
