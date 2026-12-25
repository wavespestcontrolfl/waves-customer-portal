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
const {
  deepStripPriceTokens,
  stripOwnerOnlyProtocolCostFields,
} = require('../services/protocol-reader');
const { baseQuantityUnit, normalizeInventoryUnit } = require('../services/inventory-units');
const { spreaderForMixRow, spreaderInfoForProduct } = require('../services/spreader-settings');
const { resolveProductUseSites } = require('../services/product-use-rates');
const { photoFile } = require('../services/species-library-photos');
const { approvedStaffEntry, lookAlikesOf, staffEntry } = require('../services/species-staff-entry');
const { approvedPhotos, approvedPhotosOf } = require('../services/pest-id-photos');
const { productDocumentUrl, readDocument } = require('../services/product-document-cache');
const { GUIDE_PATHS, loadLawnGuides } = require('../services/lawn-guides');
const { palmTypesGuide } = require('../services/tree-shrub-field-guide');

const RETIRED_MIRROR_SOURCES = ['auto-sync', 'wiki-sync', 'wiki-import'];
const isMlUnit = (unit) => normalizeInventoryUnit(baseQuantityUnit(unit)) === 'ml';
const clean = (v) => String(v || '').trim();

function withoutMlLabelRate(content) {
  return String(content || '').split('\n').filter((line) => !(
    line.startsWith('Default Rate: ') && line.slice('Default Rate: '.length).trim().split(/\s+/).some(isMlUnit)
  )).join('\n');
}

function matchesQuery(fields, query) {
  if (!query) return true;
  return fields.some((field) => String(field || '').toLowerCase().includes(query));
}

async function loadReferenceArticles(query) {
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
    .concat(palmTypesGuide())
    .filter((item) => matchesQuery([item.title, item.category, item.summary, item.content, item.tags.join(' ')], query));
}

function safeJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function extractProductHints(visit) {
  const meta = visit?.lineMeta;
  if (!meta || typeof meta !== 'object') return [];
  const hints = [];
  for (const entry of Object.values(meta)) {
    if (Array.isArray(entry?.catalogProductHints)) {
      for (const hint of entry.catalogProductHints) {
        const text = clean(hint);
        if (text) hints.push(text);
      }
    }
  }
  return [...new Set(hints)];
}

function formatVisitLabelFacts(facts) {
  if (!facts || typeof facts !== 'object') return null;
  const out = {
    rate: facts.rate ? withoutMlLabelRate(clean(facts.rate)) : null,
    area: clean(facts.area) || null,
    limit: clean(facts.limit) || null,
    safety: clean(facts.safety) || null,
    requiresGrass: clean(facts.requiresGrass) || null,
  };
  return Object.values(out).some(Boolean) ? out : null;
}

function formatVisitMixRates(mixRates) {
  if (!Array.isArray(mixRates) || !mixRates.length) return [];
  return mixRates
    .filter((row) => row && clean(row.product))
    .map((row) => {
      const pg = row.perGallon && !isMlUnit(row.perGallon.unit) && Number(row.perGallon.amount) > 0
        ? {
          amount: Number(row.perGallon.amount),
          ...(Number(row.perGallon.amountMax) > Number(row.perGallon.amount) ? { amountMax: Number(row.perGallon.amountMax) } : {}),
          unit: clean(row.perGallon.unit),
        }
        : null;
      const spreader = spreaderForMixRow(row);
      return {
        product: clean(row.product),
        ...(clean(row.generic) ? { generic: clean(row.generic) } : {}),
        ...(clean(row.where) ? { where: clean(row.where) } : {}),
        ...(pg ? { perGallon: pg } : {}),
        ...(Array.isArray(row.sprayers) && row.sprayers.length ? { sprayers: row.sprayers.map(clean).filter(Boolean) } : {}),
        ...(clean(row.dose) ? { dose: withoutMlLabelRate(clean(row.dose)) } : {}),
        ...(spreader ? { spreader } : {}),
        ...(clean(row.sprayVolume) ? { sprayVolume: withoutMlLabelRate(clean(row.sprayVolume)) } : {}),
        ...(clean(row.limit) ? { limit: clean(row.limit) } : {}),
        ...(clean(row.epa) ? { epa: clean(row.epa) } : {}),
      };
    });
}

function formatProtocolVisit(v) {
  const mixRates = formatVisitMixRates(v.mixRates);
  return {
    visit: v.visit,
    month: v.month || null,
    visitType: clean(v.visit_type) || null,
    mainGoal: clean(v.main_goal) || null,
    productHints: extractProductHints(v),
    primary: withoutMlLabelRate(v.primary || ''),
    secondary: withoutMlLabelRate(v.secondary || ''),
    notes: withoutMlLabelRate(v.notes || ''),
    labelFacts: formatVisitLabelFacts(v.labelFacts),
    ...(mixRates.length ? { mixRates } : {}),
  };
}

function walkProtocolTree(node, keyPath, acc) {
  for (const [key, value] of Object.entries(node || {})) {
    if (!value || typeof value !== 'object') continue;
    const fullKey = keyPath ? `${keyPath}.${key}` : key;
    if (Array.isArray(value.visits)) {
      const safe = deepStripPriceTokens(stripOwnerOnlyProtocolCostFields(value));
      acc.push({
        id: fullKey,
        title: safe.name || fullKey,
        category: keyPath ? keyPath.split('.')[0] : key,
        notes: Array.isArray(safe.notes) ? safe.notes.map(clean).filter(Boolean) : (safe.notes ? [clean(safe.notes)] : []),
        safetyRules: Array.isArray(safe.safety_rules) ? safe.safety_rules.map(clean).filter(Boolean) : [],
        visits: safe.visits.map(formatProtocolVisit),
      });
    } else {
      walkProtocolTree(value, fullKey, acc);
    }
  }
}

function visitSearchBlob(v) {
  const lf = v.labelFacts || {};
  const mix = (v.mixRates || []).map((r) => [r.product, r.generic, r.where, r.dose, r.sprayVolume, r.limit, r.epa].filter(Boolean).join(' ')).join(' ');
  return [
    v.visitType, v.mainGoal, (v.productHints || []).join(' '),
    v.primary, v.secondary, v.notes, mix,
    lf.rate, lf.area, lf.limit, lf.safety,
  ].filter(Boolean).join(' ');
}

function loadReferenceProtocols(query) {
  const protocols = {
    ...require('../config/protocols.json'),
    lawn: require('../services/lawn-program').lawnProtocols(),
  };
  const items = [];
  walkProtocolTree(protocols, '', items);
  return items.filter((item) => matchesQuery([
    item.title,
    item.category,
    item.notes.join(' '),
    item.safetyRules.join(' '),
    item.visits.map(visitSearchBlob).join(' '),
  ], query));
}

function canonicalRainFreeHours(p) {
  const rainfastMins = p.rainfast_minutes != null && p.rainfast_minutes !== '' ? Number(p.rainfast_minutes) : null;
  if (Number.isFinite(rainfastMins) && rainfastMins > 0) return Number((rainfastMins / 60).toFixed(2));
  const legacyHours = p.rain_free_hours != null && p.rain_free_hours !== '' ? Number(p.rain_free_hours) : null;
  return Number.isFinite(legacyHours) && legacyHours > 0 ? legacyHours : null;
}

function productRateFields(p, serviceLine = null) {
  const resolved = resolveProductUseSites(p, { serviceLine });
  const rateAllowed = Boolean(p.label_verified_at) && !isMlUnit(p.default_unit) && p.default_rate != null && p.default_rate !== '';
  return {
    defaultRate: rateAllowed ? p.default_rate : null,
    defaultUnit: rateAllowed ? p.default_unit : null,
    rateNote: rateAllowed ? null : (resolved.rateNote || 'Check product label for current application rate.'),
    useSiteRates: resolved.sites,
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

function formatReferenceProduct(p, serviceLine = null) {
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
    ...productRateFields(p, serviceLine),
    ...(spreader ? { spreader } : {}),
    netBagWeightLb,
    burnOrSiteWarning: p.burn_or_site_warning ? technicianText(p.burn_or_site_warning) : null,
    techSelectable: p.tech_selectable !== false,
    labelVerified: Boolean(p.label_verified_at),
    inStock: Number(p.inventory_on_hand || 0) > 0,
    ...formatReferenceProductSafety(p),
  };
}

async function loadReferenceProducts(query, { isAdmin = false, serviceLine = null } = {}) {
  const rows = await db('products_catalog')
    .where({ active: true })
    .orderBy('name', 'asc')
    .select(
      'id', 'name', 'category', 'active_ingredient', 'moa_group', 'formulation',
      'container_size', 'default_rate', 'default_unit', 'default_rate_per_1000',
      'min_label_rate_per_1000', 'max_label_rate_per_1000', 'rate_unit', 'service_lines',
      'use_site_rates', 'net_bag_weight_lb', 'burn_or_site_warning', 'tech_selectable',
      'inventory_on_hand', 'signal_word', 'rei_hours',
      'reentry_text', 'reentry_summary', 'rainfast_minutes', 'rain_free_hours', 'max_wind_mph',
      'restricted_use', 'pollinator_precautions', 'compatibility_notes',
      'label_verified_at', 'label_url', 'sds_url',
    );

  return rows
    .filter((p) => p && clean(p.name) && (isAdmin || p.tech_selectable !== false))
    .map((p) => formatReferenceProduct(p, serviceLine))
    .filter((item) => matchesQuery([
      item.name,
      item.category,
      item.activeIngredient,
      item.moaGroup,
      item.signalWord,
      item.burnOrSiteWarning,
      item.spreader ? 'spreader dial' : null,
      ...(item.spreader?.rows || []).map((r) => `${r.settingLabel} ${r.lbPer1000} lb ${r.basisLabel}`),
      item.spreader?.weighTestOnly?.reason,
      item.spreader?.noNumber?.reason,
    ], query));
}

async function loadReferenceSpecies(query) {
  // Pictures are extra: the list still answers when they cannot be read.
  const photos = await approvedPhotos().catch((err) => { logger.warn(`[tech-knowledge] Pest ID pictures not read: ${err.message}`); return []; });
  const catalog = require('../services/species-catalog');
  const { isApproved } = require('../services/species-catalog-approval');
  return catalog.listEntries()
    .filter(isApproved)
    .map((e) => staffEntry(e, photos))
    .filter((item) => matchesQuery([
      item.title, item.category, item.verdict, item.whatItMeans, item.techNotes, item.aliases.join(' '), ...item.fieldChecks,
    ], query));
}

// Tech field Q&A & mobile Field Reference — Staff-authenticated, mobile-optimized responses.
router.use(adminAuthenticate, requireTechOrAdmin);

// GET /api/tech/knowledge/reference?q=&section=
// Returns tech-safe approved SOPs, cost-stripped protocols, price-free/label-verified products,
// and approved species ID entries for the mobile Field Reference screen.
router.get('/reference', async (req, res, next) => {
  try {
    const query = clean(req.query.q).toLowerCase();
    const section = clean(req.query.section).toLowerCase();
    const want = (name) => !section || section === 'all' || section === name;

    const isAdmin = req.techRole === 'admin';
    const serviceLine = clean(req.query.serviceLine).toLowerCase() || null;
    const [articles, products, guides] = await Promise.all([
      want('articles') ? loadReferenceArticles(query) : Promise.resolve([]),
      want('products') ? loadReferenceProducts(query, { isAdmin, serviceLine }) : Promise.resolve([]),
      want('articles') ? loadLawnGuides() : Promise.resolve([]),
    ]);
    const protocols = want('protocols') ? loadReferenceProtocols(query) : [];
    const species = want('species') ? await loadReferenceSpecies(query) : [];

    res.json({
      guides,
      articles,
      protocols,
      products,
      species,
      counts: {
        articles: articles.length,
        protocols: protocols.length,
        products: products.length,
        species: species.length,
      },
    });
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

// GET /api/tech/knowledge/products/:id/documents/:type   (label | sds)
// A catalog product's own label or safety sheet as a PDF, for the viewer that opens over a stop. The address is always the
// catalog's, never the caller's. 502: the maker's site did not hand it over, and the screen links to it instead.
const PRODUCT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
router.get('/products/:id/documents/:type', async (req, res, next) => {
  const { id, type } = req.params;
  try {
    const url = PRODUCT_ID.test(id) ? await productDocumentUrl(id, type) : null;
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
