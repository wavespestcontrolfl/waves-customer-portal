const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const WikiQA = require('../services/knowledge/wiki-qa');
const {
  applyTechnicianKbScope,
  knowledgeAudience,
  technicianKnowledgeRow,
  technicianText,
} = require('../services/knowledge/technician-categories');
const { baseQuantityUnit, normalizeInventoryUnit } = require('../services/inventory-units');
const { spreaderInfoForProduct } = require('../services/spreader-settings');
const { resolveProductUseSites } = require('../services/product-use-rates');
const { photoFile } = require('../services/species-library-photos');
const { approvedStaffEntry, lookAlikesOf, staffEntry } = require('../services/species-staff-entry');
const { calculatorUses, notUsed } = require('../config/label-rate-steps');
const { grassNotes } = require('../config/grass-notes');
const { approvedPhotos, approvedPhotosOf } = require('../services/pest-id-photos');
const { productDocumentUrl, readDocument } = require('../services/product-document-cache');
const { GUIDE_PATHS, loadLawnGuides } = require('../services/lawn-guides');
const { palmTypesGuide } = require('../services/tree-shrub-field-guide');
const { filmVisitGuide } = require('../services/film-visit-guide');

const RETIRED_MIRROR_SOURCES = ['auto-sync', 'wiki-sync', 'wiki-import'];
const isMlUnit = (unit) => normalizeInventoryUnit(baseQuantityUnit(unit)) === 'ml';
const clean = (v) => String(v || '').trim();

function withoutMlLabelRate(content) {
  return String(content || '').split('\n').filter((line) => !(
    line.startsWith('Default Rate: ') && line.slice('Default Rate: '.length).trim().split(/\s+/).some(isMlUnit)
  )).join('\n');
}

async function loadReferenceArticles() {
  const rows = await applyTechnicianKbScope(db('knowledge_base'))
    .where((b) => b.whereNull('source').orWhereNotIn('source', RETIRED_MIRROR_SOURCES))
    .whereNotIn('path', GUIDE_PATHS) // shown once, as a guide with its live numbers
    .orderBy('category')
    .orderBy('title')
    .select('id', 'path', 'title', 'category', 'summary', 'content', 'tags', 'visible_to_techs', 'status', 'active', 'updated_at');

  return rows
    .map(technicianKnowledgeRow)
    .filter(Boolean)
    .map((row) => ({
      id: String(row.id),
      title: row.title,
      category: row.category || 'general',
      summary: row.summary || null,
      content: withoutMlLabelRate(row.content || ''),
      tags: typeof row.tags === 'string' ? safeJsonArray(row.tags) : (Array.isArray(row.tags) ? row.tags : []),
      updatedAt: row.updated_at || null,
    }))
    .concat(palmTypesGuide(), filmVisitGuide());
}

function safeJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function canonicalRainFreeHours(p) {
  const rainfastMins = p.rainfast_minutes != null && p.rainfast_minutes !== '' ? Number(p.rainfast_minutes) : null;
  if (Number.isFinite(rainfastMins) && rainfastMins > 0) return Number((rainfastMins / 60).toFixed(2));
  const legacyHours = p.rain_free_hours != null && p.rain_free_hours !== '' ? Number(p.rain_free_hours) : null;
  return Number.isFinite(legacyHours) && legacyHours > 0 ? legacyHours : null;
}

function productRateFields(p) {
  const resolved = resolveProductUseSites(p);
  const rateAllowed = Boolean(p.label_verified_at) && !isMlUnit(p.default_unit) && p.default_rate != null && p.default_rate !== '';
  return {
    defaultRate: rateAllowed ? p.default_rate : null,
    defaultUnit: rateAllowed ? p.default_unit : null,
    rateNote: rateAllowed ? null : (resolved.rateNote || 'Check product label for current application rate.'),
    useSiteRates: calculatorUses(p.name, resolved.sites),
    defaultSite: resolved.defaultSite,
  };
}

function formatReferenceProductSafety(p) {
  const rainfastMins = p.rainfast_minutes != null && p.rainfast_minutes !== '' ? Number(p.rainfast_minutes) : null;
  return {
    reiHours: p.rei_hours > 0 ? p.rei_hours : null,
    reentry: p.reentry_text || p.reentry_summary || null,
    rainfastMinutes: Number.isFinite(rainfastMins) && rainfastMins > 0 ? rainfastMins : null,
    rainFreeHours: canonicalRainFreeHours(p),
    maxWindMph: p.max_wind_mph ?? null,
    restrictedUse: Boolean(p.restricted_use),
    pollinatorPrecautions: p.pollinator_precautions ? technicianText(p.pollinator_precautions) : null,
    compatibilityNotes: p.compatibility_notes ? technicianText(p.compatibility_notes) : null,
    labelUrl: p.label_url || null,
    sdsUrl: p.sds_url || null,
  };
}

function formatReferenceProduct(p) {
  const spreader = spreaderInfoForProduct(p.name);
  const netBagWeightLb = p.net_bag_weight_lb != null ? Number(p.net_bag_weight_lb) : null;
  return {
    id: String(p.id),
    name: technicianText(clean(p.name)),
    category: p.category || null,
    activeIngredient: p.active_ingredient || null,
    moaGroup: p.moa_group || null,
    formulation: p.formulation || null,
    signalWord: p.signal_word || null,
    ...productRateFields(p),
    ...(spreader ? { spreader } : {}),
    netBagWeightLb,
    burnOrSiteWarning: p.burn_or_site_warning ? technicianText(p.burn_or_site_warning) : null,
    techSelectable: p.tech_selectable !== false,
    ...(notUsed(p.name) ? { notUsed: true } : {}),
    grassNotes: grassNotes(p.name),
    labelVerified: Boolean(p.label_verified_at),
    inStock: Number(p.inventory_on_hand || 0) > 0,
    ...formatReferenceProductSafety(p),
  };
}

// With two trucks, in stock means on the technician's own (truck-limits.js).
async function loadReferenceProducts({ techRole, technicianId }) {
  const isAdmin = techRole === 'admin';
  const rows = await db('products_catalog')
    .where({ active: true })
    .orderBy('name', 'asc')
    .select(
      'id', 'name', 'category', 'active_ingredient', 'moa_group', 'formulation',
      'container_size', 'default_rate', 'default_unit', 'default_rate_per_1000',
      'min_label_rate_per_1000', 'max_label_rate_per_1000', 'rate_unit', 'service_lines',
      'use_site_rates', 'net_bag_weight_lb', 'burn_or_site_warning', 'tech_selectable',
      'inventory_on_hand', 'inventory_unit', 'signal_word', 'rei_hours',
      'reentry_text', 'reentry_summary', 'rainfast_minutes', 'rain_free_hours', 'max_wind_mph',
      'restricted_use', 'pollinator_precautions', 'compatibility_notes',
      'label_verified_at', 'label_url', 'sds_url',
    );

  return (await require('../services/truck-limits').withOwnStock(isAdmin ? null : technicianId, rows))
    .filter((p) => p && clean(p.name) && (isAdmin || p.tech_selectable !== false))
    .map(formatReferenceProduct);
}

async function loadReferenceSpecies() {
  // Pictures are extra: the list still answers when they cannot be read.
  const photos = await approvedPhotos().catch((err) => { logger.warn(`[tech-knowledge] Pest ID pictures not read: ${err.message}`); return []; });
  const catalog = require('../services/species-catalog');
  const { isApproved } = require('../services/species-catalog-approval');
  return catalog.listEntries()
    .filter(isApproved)
    .map((e) => staffEntry(e, photos));
}

// Tech field Q&A and what SOPs shows beside the services. Staff only.
router.use(adminAuthenticate, requireTechOrAdmin);

// GET /api/tech/knowledge/reference?section=articles|products|species
// What SOPs shows beside the services: guides and articles staff may read, products without prices (a rate only from a checked
// label), and approved Pest ID entries. No section answers all of them.
router.get('/reference', async (req, res, next) => {
  try {
    const section = clean(req.query.section).toLowerCase();
    const read = (name, load) => (!section || section === name ? load() : []);
    const [guides, articles, products, species] = await Promise.all([
      read('articles', loadLawnGuides),
      read('articles', loadReferenceArticles),
      read('products', () => loadReferenceProducts(req)),
      read('species', loadReferenceSpecies),
    ]);
    res.json({ guides, articles, products, species });
  } catch (err) { next(err); }
});

// GET /api/tech/knowledge/species/:slug
// One approved Pest ID entry with its pictures and look-alikes, for what a stop opens over its screen.
router.get('/species/:slug', async (req, res, next) => {
  try {
    const entry = approvedStaffEntry(req.params.slug);
    if (!entry) return res.status(404).json({ error: 'Not found' });
    // Pictures are extra: the entry still answers when they cannot be read.
    const photos = await approvedPhotosOf(entry.slug).catch((err) => { logger.warn(`[tech-knowledge] Pest ID pictures not read: ${err.message}`); return []; });
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ entry: { ...staffEntry(entry, photos), lookAlikes: lookAlikesOf(entry.slug) } });
  } catch (err) { return next(err); }
});

// GET /api/tech/knowledge/products/:id/documents/:type?url=   (label | sds)
// A product's own label or safety sheet as a PDF, for the viewer. The address read is always one the portal holds, never the
// caller's: `url` only says which one the screen shows, and 404 is the answer when the portal no longer holds that one. 502: the maker's site did not hand it over, and the screen links to it instead.
const PRODUCT_ID = /^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|document-[\d-]+)$/i;
router.get('/products/:id/documents/:type', async (req, res, next) => {
  const { id, type } = req.params;
  try {
    const url = PRODUCT_ID.test(id) ? await productDocumentUrl(id, type, req.query.url) : null;
    if (!url) return res.status(404).json({ error: 'Document not found' });
    const bytes = await readDocument(url).catch((err) => { logger.warn(`[tech-knowledge] ${type} of product ${id} not read: ${err.message}`); return null; });
    if (!bytes) return res.status(502).json({ error: 'This document did not load from its site.' });
    res.setHeader('Cache-Control', 'private, no-cache');
    return res.type('application/pdf').send(bytes);
  } catch (err) { return next(err); }
});

// GET /api/tech/knowledge/species-photos/:id?size=small
// One Pest ID picture, behind the same staff sign-in as the list. The day-long
// cache is the phone's own (private), so scrolling back costs no data.
router.get('/species-photos/:id', (req, res, next) => {
  const file = photoFile(req.params.id, { small: req.query.size === 'small' });
  if (!file) return res.status(404).json({ error: 'Photo not found' });
  return res.sendFile(file, { cacheControl: false, headers: { 'Cache-Control': 'private, max-age=86400' } }, (err) => {
    // ECONNABORTED: the row scrolled away before its picture finished.
    if (err && err.code !== 'ECONNABORTED' && !res.headersSent) next(err);
  });
});

// POST /api/tech/knowledge/query
router.post('/query', async (req, res, next) => {
  try {
    const { question } = req.body;
    if (!question) return res.status(400).json({ error: 'Question required' });

    const result = await WikiQA.query(question, { source: 'tech_field', ...(knowledgeAudience(req) || {}) });
    res.json({ answer: result.answer, sources: result.articleTitles || [] });
  } catch (err) { next(err); }
});

// GET /api/tech/knowledge/lookup?topic=celsius
router.get('/lookup', async (req, res, next) => {
  try {
    const content = await WikiQA.lookup(req.query.topic || '', knowledgeAudience(req));
    if (!content) return res.json({ found: false, content: null });
    res.json({ found: true, content: content.substring(0, 3000) });
  } catch (err) { next(err); }
});

module.exports = router;
