const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const KBService = require('../services/knowledge-base');
const logger = require('../services/logger');
const {
  knowledgeAudience, technicianKnowledgeRow, technicianKnowledgeRows,
} = require('../services/knowledge/technician-categories');

const parseOptionalBool = (value) => (value === 'true' ? true : value === 'false' ? false : undefined);
const parseCsvList = (value) => (typeof value === 'string'
  ? value.split(',').map((item) => item.trim()).filter(Boolean)
  : undefined);
const RETIRED_MIRRORS = KBService.RETIRED_MIRROR_SOURCES || ['auto-sync', 'wiki-sync', 'wiki-import'];

function mergeExcludedSources(explicitSource, rawExclude) {
  const list = parseCsvList(rawExclude) || [];
  if (explicitSource && RETIRED_MIRRORS.includes(explicitSource)) return list.length ? list : undefined;
  return [...new Set([...RETIRED_MIRRORS, ...list])];
}

router.use(adminAuthenticate, requireTechOrAdmin);
// A technician reads tech-visible active knowledge base entries only; every write,
// verify, flag and paid job below is owner-only here too, not only behind
// GATE_STAFF_DEFAULT_DENY (operations audit OP-13).

// ═══════════════════════════════════════════
// STATS
// ═══════════════════════════════════════════
router.get('/stats', async (req, res, next) => {
  try {
    const stats = await KBService.getStats();
    res.json(stats);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// SEARCH
// ═══════════════════════════════════════════
router.get('/search', async (req, res, next) => {
  try {
    const { category, source, excludeSources, limit, page, status } = req.query;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) return res.status(400).json({ error: 'q param required' });
    // A technician reads explicitly tech-visible active rows only, vendor prices removed.
    const technician = Boolean(knowledgeAudience(req));
    const pageSize = parseInt(limit) || 20;
    const pageNumber = Math.max(parseInt(page) || 1, 1);
    const { results, total } = await KBService.searchPage(q, {
      category,
      limit: pageSize,
      offset: (pageNumber - 1) * pageSize,
      partialWords: true,
      ...(technician
        ? { visibleToTechs: true, hideInternalWiki: true, excludeSources: RETIRED_MIRRORS }
        : {
          allStatuses: true,
          status,
          source: source || undefined,
          excludeSources: mergeExcludedSources(source, excludeSources),
        }),
    });
    res.json({ results: technician ? technicianKnowledgeRows(results) : results, query: q, total, page: pageNumber });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// LIST
// ═══════════════════════════════════════════
router.get('/', async (req, res, next) => {
  try {
    const { category, status, confidence, source, excludeSources, visible_to_techs, limit = 50, page = 1, sort, order } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const technician = Boolean(knowledgeAudience(req));
    const { entries, total } = await KBService.list({
      category,
      status: technician ? 'active' : status,
      confidence,
      ...(technician
        ? { visibleToTechs: true, activeOnly: true, hideInternalWiki: true, excludeSources: RETIRED_MIRRORS }
        : {
          visibleToTechs: parseOptionalBool(visible_to_techs),
          source: source || undefined,
          excludeSources: mergeExcludedSources(source, excludeSources),
        }),
      limit: parseInt(limit), offset,
      sort: sort || 'updated_at', order: order || 'desc',
    });
    res.json({ entries: technician ? technicianKnowledgeRows(entries) : entries, total, page: parseInt(page) });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// GET SINGLE
// ═══════════════════════════════════════════
router.get('/:id', async (req, res, next) => {
  try {
    const entry = await KBService.getById(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    if (knowledgeAudience(req)) {
      // Audit findings quote the article, so a technician gets the tech-visible article alone.
      const fieldEntry = technicianKnowledgeRow(entry);
      if (!fieldEntry) return res.status(404).json({ error: 'Not found' });
      return res.json({ entry: fieldEntry, audits: [] });
    }
    const audits = await KBService.getAudits(req.params.id);
    res.json({ entry, audits });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// CREATE
// ═══════════════════════════════════════════
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { title, content, category, tags, source, confidence, metadata, visible_to_techs } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });
    if (visible_to_techs !== undefined && typeof visible_to_techs !== 'boolean') {
      return res.status(400).json({ error: 'visible_to_techs must be a boolean' });
    }
    const entry = await KBService.create({ title, content, category, tags, source, confidence, metadata, visible_to_techs });
    logger.info(`[kb] Created: ${entry.title} (${entry.slug})`);
    res.status(201).json(entry);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// UPDATE
// ═══════════════════════════════════════════
router.put('/:id', requireAdmin, async (req, res, next) => {
  try {
    if (req.body && req.body.visible_to_techs !== undefined && typeof req.body.visible_to_techs !== 'boolean') {
      return res.status(400).json({ error: 'visible_to_techs must be a boolean' });
    }
    const entry = await KBService.update(req.params.id, req.body);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    logger.info(`[kb] Updated: ${entry.title}`);
    res.json(entry);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// DELETE
// ═══════════════════════════════════════════
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await KBService.delete(req.params.id);
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// VERIFY (mark as reviewed / high-confidence)
// ═══════════════════════════════════════════
router.post('/:id/verify', requireAdmin, async (req, res, next) => {
  try {
    const entry = await KBService.verify(req.params.id, req.body.verifiedBy || 'waves');
    res.json(entry);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════
// FLAG
// ═══════════════════════════════════════════
router.post('/:id/flag', requireAdmin, async (req, res, next) => {
  try {
    const entry = await KBService.flag(req.params.id, req.body.reason);
    res.json(entry);
  } catch (err) { next(err); }
});

// POST /audit/run — retired 2026-11-29 (owner unification: replaced paid Claude
// audit cron/endpoint with $0 deterministic Health & Gaps + Mac stale-facts Check H).
router.post('/audit/run', requireAdmin, (req, res) => {
  res.status(410).json({
    error: 'Paid AI knowledge base audit has been retired. Use Knowledge › Health for free deterministic checks.',
  });
});

// POST /auto-sync — retired 2026-11-29 (owner unification: zero live-data mirrors;
// search and MCP read live products, protocols, pricing, and COGS directly).
router.post('/auto-sync', requireAdmin, (req, res) => {
  res.status(410).json({
    error: 'Knowledge Base mirror auto-sync has been retired. Search reads live inventory, protocols, pricing, and COGS directly.',
  });
});

// ═══════════════════════════════════════════
// TOKEN HEALTH
// ═══════════════════════════════════════════
const TOKEN_ERROR_SECRET_RE = /(Bearer\s+\S+|(?:access_token|refresh_token|api_key|token|key|secret)=[^&\s]+)/gi;

function sanitizeTokenError(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.replace(TOKEN_ERROR_SECRET_RE, '[redacted]').slice(0, 200);
}

function sanitizeTokenUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:') return null;
    for (const key of [...parsed.searchParams.keys()]) {
      if (/token|key|secret|auth/i.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatTokenStatusRow(row) {
  const rawMeta = typeof row.metadata === 'string'
    ? (() => { try { return JSON.parse(row.metadata); } catch { return {}; } })()
    : (row.metadata && typeof row.metadata === 'object' ? row.metadata : {});
  const metadata = {};
  if (typeof rawMeta.ttl === 'string' && rawMeta.ttl.trim()) metadata.ttl = rawMeta.ttl.trim();
  const authUrl = sanitizeTokenUrl(rawMeta.authUrl);
  if (authUrl) metadata.authUrl = authUrl;
  const refreshUrl = sanitizeTokenUrl(rawMeta.refreshUrl);
  if (refreshUrl) metadata.refreshUrl = refreshUrl;
  return {
    id: row.id ?? null,
    platform: row.platform ?? null,
    env_var_name: row.env_var_name ?? null,
    status: row.status ?? null,
    last_error: sanitizeTokenError(row.last_error),
    expires_at: row.expires_at ?? null,
    last_verified_at: row.last_verified_at ?? null,
    metadata,
  };
}

router.get('/tokens/status', requireAdmin, async (req, res, next) => {
  try {
    const rows = await KBService.getTokenStatus();
    res.json({ tokens: (rows || []).map(formatTokenStatusRow) });
  } catch (err) { next(err); }
});

router.post('/tokens/check', requireAdmin, async (req, res, next) => {
  try {
    const result = await KBService.checkTokenHealth();
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
