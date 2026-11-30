const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const WikiQA = require('../services/knowledge/wiki-qa');
const {
  applyTechnicianKbScope, knowledgeAudience, technicianKnowledgeRow, technicianKnowledgeRows,
} = require('../services/knowledge/technician-categories');
const { withoutSavedGaps } = require('../services/knowledge/knowledge-gaps-weekly');
const WikiLinter = require('../services/knowledge/wiki-linter');

const RETIRED_MIRROR_SOURCES = ['auto-sync', 'wiki-sync', 'wiki-import'];
const WIKI_DIR = path.resolve(__dirname, '../../wiki');
const COMPILER_RETIRED_MSG = 'Legacy wiki source compiler has been retired. Edit SOPs directly in Knowledge -> Articles; repo ops rules live in wiki/*.md.';

function extractMarkdownTitle(content, fallbackSlug) {
  const match = String(content || '').match(/^#\s+(.+)$/m);
  if (match && match[1]) return match[1].trim();
  return fallbackSlug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function walkWikiMarkdown(rootDir, dir = rootDir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const resolved = fs.realpathSync(full);
    if (resolved !== rootDir && !resolved.startsWith(`${rootDir}${path.sep}`)) continue;
    if (entry.isDirectory()) {
      walkWikiMarkdown(rootDir, resolved, acc);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      acc.push(resolved);
    }
  }
  return acc;
}

function loadOpsRulesFromDisk() {
  if (!fs.existsSync(WIKI_DIR)) return [];
  const rootReal = fs.realpathSync(WIKI_DIR);
  const files = walkWikiMarkdown(rootReal).sort();
  return files.map((filePath) => {
    const rel = path.relative(rootReal, filePath).split(path.sep).join('/');
    const parts = rel.split('/');
    const category = parts.length > 1 ? parts[0] : 'operations';
    const slug = rel.replace(/\.md$/i, '');
    const content = fs.readFileSync(filePath, 'utf8');
    const stat = fs.statSync(filePath);
    return {
      id: `ops-rule:${slug}`,
      slug,
      path: `wiki/${rel}`,
      category,
      title: extractMarkdownTitle(content, path.basename(slug)),
      content,
      wordCount: content.split(/\s+/).filter(Boolean).length,
      updatedAt: stat.mtime.toISOString(),
      source: 'ops-rule-file',
      readOnly: true,
    };
  });
}

router.use(adminAuthenticate, requireTechOrAdmin);
// A technician reads the wiki and asks it questions (POST /query). Every
// other write and paid job is owner-only here too, not only behind
// GATE_STAFF_DEFAULT_DENY (operations audit OP-13).

// =========================================================================
// CODE-OWNED OPS RULES (live wiki/*.md, read-only, admin-only)
// =========================================================================

// GET /api/admin/knowledge/ops-rules — read-only code-tested ops rule docs
router.get('/ops-rules', requireAdmin, (req, res, next) => {
  try {
    const rules = loadOpsRulesFromDisk();
    res.json({ rules, total: rules.length });
  } catch (err) { next(err); }
});

// =========================================================================
// ARTICLES
// =========================================================================

// GET /api/admin/knowledge — list articles
router.get('/', async (req, res, next) => {
  try {
    const { category, search, active = 'true' } = req.query;
    // A technician lists explicitly tech-visible active articles only, vendor prices removed.
    const technician = Boolean(knowledgeAudience(req));

    let query = db('knowledge_base').where((b) => b.whereNull('source').orWhereNotIn('source', RETIRED_MIRROR_SOURCES));
    if (technician) {
      applyTechnicianKbScope(query);
    } else if (active === 'true') {
      query = query.where('active', true);
    }
    if (category) query = query.where('category', category);
    if (search) {
      query = query.where(function () {
        this.where('title', 'ilike', `%${search}%`)
          .orWhere('summary', 'ilike', `%${search}%`)
          .orWhereRaw("tags::text ILIKE ?", [`%${search}%`]);
      });
    }

    let articles = await query
      .whereNot('path', 'like', 'wiki/_%')
      .orderBy('category')
      .orderBy('title')
      .select('id', 'path', 'title', 'category', 'summary', 'tags', 'word_count', 'last_compiled', 'last_verified', 'version', 'visible_to_techs', 'status', 'active');

    // Category counts
    const countQuery = db('knowledge_base')
      .where((b) => b.whereNull('source').orWhereNotIn('source', RETIRED_MIRROR_SOURCES))
      .whereNot('path', 'like', 'wiki/_%');
    if (technician) applyTechnicianKbScope(countQuery);
    else countQuery.where('active', true);
    const counts = await countQuery
      .select('category')
      .count('* as count')
      .groupBy('category');
    if (technician) articles = technicianKnowledgeRows(articles);

    const categoryCounts = {};
    counts.forEach(c => { categoryCounts[c.category] = parseInt(c.count); });

    res.json({ articles, categoryCounts, total: articles.length });
  } catch (err) { next(err); }
});

// GET /api/admin/knowledge/article/:id — single article
router.get('/article/:id', async (req, res, next) => {
  try {
    const article = await db('knowledge_base').where('id', req.params.id).first();
    if (!article) return res.status(404).json({ error: 'Article not found' });
    // wiki/_summaries.md and every article without visible_to_techs=true stay out of a technician's reach.
    if (knowledgeAudience(req) && !technicianKnowledgeRow(article)) return res.status(404).json({ error: 'Article not found' });

    // Parse JSON fields
    if (typeof article.tags === 'string') article.tags = JSON.parse(article.tags);
    if (typeof article.backlinks === 'string') article.backlinks = JSON.parse(article.backlinks);
    if (typeof article.source_documents === 'string') article.source_documents = JSON.parse(article.source_documents);

    res.json({ article: knowledgeAudience(req) ? technicianKnowledgeRow(article) : article });
  } catch (err) { next(err); }
});

// PUT /api/admin/knowledge/article/:id — update article
router.put('/article/:id', requireAdmin, async (req, res, next) => {
  try {
    if (req.body && req.body.visible_to_techs !== undefined && typeof req.body.visible_to_techs !== 'boolean') {
      return res.status(400).json({ error: 'visible_to_techs must be a boolean' });
    }
    const updates = { ...req.body, updated_at: new Date() };
    if (updates.content) {
      updates.word_count = updates.content.split(/\s+/).filter(Boolean).length;
    }
    if (updates.tags && Array.isArray(updates.tags)) {
      updates.tags = JSON.stringify(updates.tags);
    }
    const [article] = await db('knowledge_base').where('id', req.params.id).update(updates).returning('*');
    res.json({ article });
  } catch (err) { next(err); }
});

// POST /api/admin/knowledge/article/:id/verify — mark as human-verified
router.post('/article/:id/verify', requireAdmin, async (req, res, next) => {
  try {
    await db('knowledge_base').where('id', req.params.id).update({ last_verified: new Date(), updated_at: new Date() });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// Q&A
// =========================================================================

// POST /api/admin/knowledge/query — ask a question
router.post('/query', async (req, res, next) => {
  try {
    const { question, source } = req.body;
    if (!question) return res.status(400).json({ error: 'Question required' });

    const result = await WikiQA.query(question, { source: source || 'admin_manual', ...(knowledgeAudience(req) || {}) });
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/knowledge/queries — recent queries
// Query LOG (everyone's raw questions and answers) — admin-only (codex #5568 r4 P2).
router.get('/queries', requireAdmin, async (req, res, next) => {
  try {
    const queries = await withoutSavedGaps(db('knowledge_queries'))
      .orderBy('created_at', 'desc')
      .limit(30);
    res.json({ queries });
  } catch (err) { next(err); }
});

// POST /api/admin/knowledge/queries/:id/rate — rate a response
router.post('/queries/:id/rate', requireAdmin, async (req, res, next) => {
  try {
    await db('knowledge_queries').where('id', req.params.id).update({ response_quality: req.body.rating });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /api/admin/knowledge/file-back — file a Q&A answer back into the wiki
router.post('/file-back', requireAdmin, async (req, res, next) => {
  try {
    const result = await WikiQA.fileBack(req.body.queryId);
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// SEARCH
// =========================================================================

// GET /api/admin/knowledge/search?q=term
router.get('/search', async (req, res, next) => {
  try {
    const results = await WikiQA.search(req.query.q || '', parseInt(req.query.limit || 20), knowledgeAudience(req));
    res.json({ results });
  } catch (err) { next(err); }
});

// =========================================================================
// RETIRED SOURCE COMPILER ENDPOINTS (2026-11-29 unification)
// =========================================================================
// Keep requireAdmin ahead of every 410 handler so technicians still get 403.

router.get('/sources', requireAdmin, (req, res) => {
  res.json({ sources: [], retired: true });
});

router.post('/sources', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

router.post('/compile', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

router.post('/compile-all', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

router.post('/rebuild-index', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

router.post('/seed-wiki-folder', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

router.post('/import-blog-posts', requireAdmin, (req, res) => {
  res.status(410).json({ error: COMPILER_RETIRED_MSG });
});

// =========================================================================
// HEALTH CHECK
// =========================================================================

// GET /api/admin/knowledge/health — admin-only: the health report exposes
// brain-wide review/trust state, the owner's surface rather than a tech's.
router.get('/health', requireAdmin, async (req, res, next) => {
  try {
    const result = await WikiLinter.runHealthCheck();
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
