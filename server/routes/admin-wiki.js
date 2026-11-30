/**
 * Admin Agronomic Wiki Routes
 *
 * Browse, search, and manage the AI-maintained agronomic knowledge base.
 */

const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const wiki = require('../services/agronomic-wiki');

router.use(adminAuthenticate);

// =========================================================================
// GET / — list all pages (filterable by category)
// =========================================================================
router.get('/', async (req, res, next) => {
  try {
    const { category, staleOnly, orderBy, orderDir, limit, offset } = req.query;
    const pages = await wiki.listPages(category || null, {
      staleOnly: staleOnly === 'true',
      orderBy,
      orderDir,
      limit: limit ? parseInt(limit) : undefined,
      offset: offset ? parseInt(offset) : undefined,
    });
    res.json({ pages });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /search?q=... — full-text search
// =========================================================================
router.get('/search', async (req, res, next) => {
  try {
    const { q } = req.query;
    if (!q || !q.trim()) return res.json({ results: [] });
    const results = await wiki.searchWiki(q);
    res.json({ results });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /stats — dashboard stats
// =========================================================================
router.get('/stats', async (req, res, next) => {
  try {
    const stats = await wiki.getStats();
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /log — recent update log
// =========================================================================
router.get('/log', async (req, res, next) => {
  try {
    const limit = req.query.limit ? parseInt(req.query.limit) : 50;
    const log = await wiki.getLog(limit);
    res.json({ log });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /review/queue — exception queue: pending red pages, blocked pages,
// recently-updated yellow pages. Must register before the /:slug(*) catch-all.
// =========================================================================
router.get('/review/queue', requireAdmin, async (req, res, next) => {
  try {
    const queue = await wiki.getReviewQueue();
    res.json(queue);
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /review/:slug(*) — approve or block a page awaiting review
// Body: { action: 'approve' | 'block', notes? }
// =========================================================================
router.post('/review/:slug(*)', requireAdmin, async (req, res, next) => {
  try {
    const { action, notes } = req.body || {};
    if (!['approve', 'block'].includes(action)) {
      return res.status(400).json({ error: "action must be 'approve' or 'block'" });
    }
    const page = await wiki.reviewPage(req.params.slug, { action, notes, reviewedBy: req.technician?.name || 'admin' });
    if (!page) return res.status(404).json({ error: 'Page not found' });
    res.json({ success: true, page });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// PUT /tier/:slug(*) — pin a page's review tier (manual override; the
// generator respects the pin on subsequent regenerations)
// Body: { tier: 'green' | 'yellow' | 'red' }
// =========================================================================
router.put('/tier/:slug(*)', requireAdmin, async (req, res, next) => {
  try {
    const { tier } = req.body || {};
    if (!['green', 'yellow', 'red'].includes(tier)) {
      return res.status(400).json({ error: "tier must be 'green', 'yellow' or 'red'" });
    }
    const page = await wiki.setTierOverride(req.params.slug, tier, { reviewedBy: req.technician?.name || 'admin' });
    if (!page) return res.status(404).json({ error: 'Page not found' });
    res.json({ success: true, page });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /:slug(*) — get single page (slug can contain slashes like product/celsius-wg)
// =========================================================================
router.get('/:slug(*)', async (req, res, next) => {
  try {
    const page = await wiki.getPage(req.params.slug);
    if (!page) return res.status(404).json({ error: 'Page not found' });
    res.json({ page });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /update/:slug(*) — retired 2026-11-29 (owner unification)
// =========================================================================
router.post('/update/:slug(*)', requireAdmin, (req, res) => {
  res.status(410).json({
    error: 'Agronomic wiki AI page regeneration has been retired. Useful lawn notes are archived in Knowledge Base articles.',
  });
});

// =========================================================================
// POST /generate — retired 2026-11-29 (owner unification)
// =========================================================================
router.post('/generate', requireAdmin, (req, res) => {
  res.status(410).json({
    error: 'Agronomic wiki AI page generation has been retired. Useful lawn notes are archived in Knowledge Base articles.',
  });
});

module.exports = router;
