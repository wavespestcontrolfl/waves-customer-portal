/**
 * Knowledge-index connectors — one loader per corpus.
 *
 * Each connector returns [{ sourceId, title, content, metadata, sourceUpdatedAt }]
 * for ingest.js to chunk, hash, and upsert into knowledge_embeddings. Loaders
 * are read-only and defensive: a connector that throws is skipped for the run
 * (logged), never fatal to the sync.
 *
 * v1 corpus decisions (scope doc, Adam-approved 2026-07-18):
 *  - blog_posts EXCLUDED (marketing voice pollutes ops answers)
 *  - SMS/email marketing templates EXCLUDED (prep guides ARE included)
 *  - wiki: TRUSTED pages only (same review gate every agent read uses)
 *  - kb: active rows, wiki-sync mirrors EXCLUDED (their source page is
 *    already indexed — mirrors would double-hit every wiki topic)
 */

const fs = require('fs');
const path = require('path');
const db = require('../../models/db');
const logger = require('../logger');
const { RETIRED_SALE_SERVICE_KEYS } = require('../pricing-engine/retired-sale-catalog');
const { TRUSTED_STATUSES } = require('../agronomic-wiki');
const {
  slugify,
  formatCogsEntryContent,
  formatProductCatalogContent,
  formatPricingEngineContent,
  companyFactCodeSourceId,
  companyFactCodeTitle,
} = require('./live-snapshots');

const clean = (v) => String(v || '').trim();
const joinParts = (parts) => parts.map(clean).filter(Boolean).join('\n\n');

// ── wiki: knowledge_entries (agronomic wiki, trusted only) ──────────
async function loadWiki() {
  const rows = await db('knowledge_entries')
    .whereIn('review_status', TRUSTED_STATUSES)
    .select('slug', 'title', 'category', 'summary', 'content', 'confidence', 'data_point_count', 'updated_at');
  return rows
    .filter((r) => !clean(r.content).includes('*Pending AI generation'))
    .map((r) => ({
      sourceId: r.slug,
      title: r.title,
      content: joinParts([r.summary, r.content]),
      metadata: { category: r.category, confidence: r.confidence, dataPoints: r.data_point_count },
      sourceUpdatedAt: r.updated_at,
    }));
}

// ── kb: knowledge_base (Claudeopedia, active, no wiki-sync mirrors) ─
async function loadKb() {
  const rows = await db('knowledge_base')
    .where({ status: 'active' })
    // A row an admin switched off (active=false, status still 'active') is
    // not shared knowledge; the nightly rebuild prunes its chunks.
    .whereRaw('active IS NOT FALSE')
    .whereNot({ source: 'wiki-sync' })
    .select('slug', 'title', 'category', 'summary', 'content', 'confidence', 'updated_at');
  return rows.map((r) => ({
    sourceId: r.slug,
    title: r.title,
    content: joinParts([r.summary, r.content]),
    metadata: { category: r.category, confidence: r.confidence },
    sourceUpdatedAt: r.updated_at,
  }));
}

// ── service: services catalog ───────────────────────────────────────
async function loadServices() {
  // Same visibility filter as service-library.js — retired/archived catalog
  // rows must not resurface as knowledge.
  const rows = await db('services')
    .where({ is_active: true, is_archived: false })
    // Retired-for-sale rows stay active only for grandfathered plans — never
    // index them as current offerings.
    .whereNotIn('service_key', [...RETIRED_SALE_SERVICE_KEYS])
    .select('service_key', 'name', 'short_name', 'description', 'category', 'subcategory', 'frequency', 'visits_per_year', 'updated_at');
  return rows.map((r) => ({
    sourceId: r.service_key,
    title: r.name,
    content: joinParts([
      r.description,
      r.frequency ? `Frequency: ${r.frequency}${r.visits_per_year ? ` (${r.visits_per_year} visits/year)` : ''}` : '',
    ]),
    metadata: { category: r.category, subcategory: r.subcategory, shortName: r.short_name },
    sourceUpdatedAt: r.updated_at,
  }));
}

// ── protocol: server/config/protocols.json (static by design) ──────
function renderVisit(v) {
  const parts = [`Visit ${v.visit}${v.month ? ` (${v.month})` : ''}`];
  if (v.primary) parts.push(`Primary: ${v.primary}`);
  if (v.secondary) parts.push(`Secondary: ${v.secondary}`);
  if (v.notes) parts.push(`Notes: ${v.notes}`);
  return parts.join('. ');
}

function loadProtocols() {
  // Require inside the loader so a malformed JSON edit breaks one corpus,
  // not module load of every connector.
   
  const protocols = { ...require('../../config/protocols.json'), lawn: require('../lawn-program').lawnProtocols() };
  const docs = [];
  const walk = (node, keyPath) => {
    for (const [key, value] of Object.entries(node)) {
      if (!value || typeof value !== 'object') continue;
      const fullKey = keyPath ? `${keyPath}.${key}` : key;
      if (Array.isArray(value.visits)) {
        docs.push({
          sourceId: fullKey,
          title: `${value.name || fullKey} protocol`,
          content: joinParts([
            value.notes,
            ...value.visits.map(renderVisit),
            Array.isArray(value.safety_rules) ? `Safety rules: ${value.safety_rules.join(' ')}` : '',
          ]),
          metadata: { protocolKey: fullKey },
          sourceUpdatedAt: null,
        });
      } else {
        walk(value, fullKey);
      }
    }
  };
  walk(protocols, '');
  return docs;
}

// ── lawn_module: service-outline content modules (approved) ────────
async function loadLawnModules() {
  // Mirrors lawn-service-outline.js loadApprovedModules: currently-valid
  // approved rows, newest version per key — a superseded approved version
  // must neither be indexed nor collide on (source, source_id, chunk_index).
  const rows = await db('lawn_service_content_modules')
    .where({ status: 'approved' })
    .where(function () {
      this.whereNull('valid_to').orWhere('valid_to', '>', db.fn.now());
    })
    .orderBy('version', 'desc')
    .select('key', 'title', 'audience', 'plain_text', 'version', 'updated_at');
  const newestByKey = new Map();
  for (const r of rows) if (!newestByKey.has(r.key)) newestByKey.set(r.key, r);
  return [...newestByKey.values()].map((r) => ({
    sourceId: r.key,
    title: r.title,
    content: clean(r.plain_text),
    metadata: { audience: r.audience, version: r.version },
    sourceUpdatedAt: r.updated_at,
  }));
}

// ── jurisdiction: county fertilizer rules ──────────────────────────
async function loadJurisdictions() {
  // Row identity is (jurisdiction_id, version) — county names repeat across
  // municipal rules and versions, so the connector keys by jurisdiction_id
  // and keeps only the newest approved version of each.
  const rows = await db('jurisdiction_fertilizer_rules')
    .where({ status: 'approved' })
    .orderBy('version', 'desc')
    .select('jurisdiction_id', 'jurisdiction_name', 'county', 'municipality', 'version', 'public_summary', 'admin_summary', 'updated_at');
  const newestById = new Map();
  for (const r of rows) if (!newestById.has(r.jurisdiction_id)) newestById.set(r.jurisdiction_id, r);
  return [...newestById.values()].map((r) => ({
    sourceId: r.jurisdiction_id,
    title: `${r.jurisdiction_name || r.municipality || `${r.county} County`} fertilizer rules`,
    content: joinParts([r.public_summary, r.admin_summary]),
    metadata: { county: r.county, municipality: r.municipality, version: r.version },
    sourceUpdatedAt: r.updated_at,
  }));
}

// ── product_label: products_catalog compliance/summary language ────
async function loadProductLabels() {
  const rows = await db('products_catalog')
    .where({ active: true })
    .select('id', 'name', 'display_name', 'category', 'signal_word', 'epa_reg_number',
      'public_summary', 'portal_summary', 'customer_safety_summary', 'service_report_summary',
      'customer_precaution_summary', 'reentry_summary', 'reentry_text', 'heat_restrictions',
      'irrigation_notes', 'pet_kid_guidance_text', 'updated_at');
  return rows
    .map((r) => ({
      sourceId: String(r.id),
      title: r.display_name || r.name,
      content: joinParts([
        r.public_summary, r.portal_summary, r.customer_safety_summary,
        r.service_report_summary, r.customer_precaution_summary,
        r.reentry_summary || r.reentry_text,
        r.heat_restrictions ? `Heat restrictions: ${r.heat_restrictions}` : '',
        r.irrigation_notes ? `Irrigation: ${r.irrigation_notes}` : '',
        r.pet_kid_guidance_text,
      ]),
      metadata: { category: r.category, signalWord: r.signal_word, epaRegNumber: r.epa_reg_number },
      sourceUpdatedAt: r.updated_at,
    }))
    .filter((d) => d.content);
}

// ── prep_guide: published prep.* email-template content ────────────
function blocksToText(blocks) {
  const parts = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    if (typeof block.content === 'string') parts.push(block.content);
    if (Array.isArray(block.items)) parts.push(block.items.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('\n'));
    if (Array.isArray(block.rows)) {
      for (const row of block.rows) {
        if (row?.q || row?.question) parts.push(`Q: ${row.q || row.question}\nA: ${row.a || row.answer || ''}`);
      }
    }
  }
  return parts.map(clean).filter(Boolean).join('\n\n');
}

async function loadPrepGuides() {
  const rows = await db('email_templates as t')
    .join('email_template_versions as v', 'v.template_id', 't.id')
    .where('t.template_key', 'like', 'prep.%')
    .where('v.status', 'active')
    .select('t.template_key', 't.name', 'v.subject', 'v.blocks', 'v.text_body', 'v.version_number', 'v.updated_at')
    .orderBy('v.version_number', 'desc');
  const latestByKey = new Map();
  for (const r of rows) if (!latestByKey.has(r.template_key)) latestByKey.set(r.template_key, r);
  return [...latestByKey.values()].map((r) => {
    const blocks = typeof r.blocks === 'string' ? JSON.parse(r.blocks) : r.blocks;
    return {
      sourceId: r.template_key,
      title: r.name || r.subject,
      content: joinParts([blocksToText(blocks), r.text_body]),
      metadata: { version: r.version_number },
      sourceUpdatedAt: r.updated_at,
    };
  }).filter((d) => d.content);
}

// ── resolution: distilled call/visit resolutions (lane B) ──────────
// Text is already PII-redacted at artifact-write time (resolution-sync).
// occurredAt rides metadata so hybrid search can apply recency decay —
// observational knowledge expires; the curated corpora above don't.
async function loadResolutions() {
  const rows = await db('resolution_artifacts')
    .select('id', 'source', 'question', 'situation', 'resolution', 'systems', 'occurred_at', 'updated_at');
  return rows.map((r) => ({
    sourceId: r.id,
    title: r.question,
    content: joinParts([r.situation, `Resolution: ${r.resolution}`]),
    metadata: {
      kind: r.source,
      systems: typeof r.systems === 'string' ? JSON.parse(r.systems) : r.systems,
      occurredAt: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
    },
    sourceUpdatedAt: r.updated_at,
  }));
}

// ── call_research: voice-of-customer quote chunks ──────────────────
// Text is already PII-redacted at mine time (call-research-miner).
// occurredAt rides metadata for recency decay — what customers said is
// observational and expires like resolutions do. Re-mines replace rows
// under fresh ids, so absent sourceIds prune on sync like any connector.
async function loadCallResearch() {
  const rows = await db('call_research_chunks')
    .select('id', 'speaker', 'quote', 'context', 'tag', 'topics', 'service_mentioned', 'occurred_at', 'created_at');
  return rows.map((r) => ({
    sourceId: r.id,
    title: `${r.tag}: ${String(r.quote).slice(0, 80)}`,
    content: joinParts([`${r.speaker === 'agent' ? 'Agent' : 'Caller'}: "${r.quote}"`, r.context]),
    metadata: {
      tag: r.tag,
      topics: typeof r.topics === 'string' ? JSON.parse(r.topics) : r.topics,
      serviceMentioned: r.service_mentioned || null,
      occurredAt: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
    },
    sourceUpdatedAt: r.created_at,
  }));
}

// ── ops_rule: static wiki/*.md operating rules ─────────────────────
function loadOpsRules() {
  const wikiDir = path.join(__dirname, '..', '..', '..', 'wiki');
  const docs = [];
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walkDir(full); continue; }
      if (!entry.name.endsWith('.md')) continue;
      const content = fs.readFileSync(full, 'utf8');
      const title = content.match(/^#\s+(.+)$/m)?.[1] || entry.name.replace(/\.md$/, '');
      docs.push({
        sourceId: path.relative(wikiDir, full).replace(/\\/g, '/'),
        title,
        content,
        metadata: {},
        sourceUpdatedAt: fs.statSync(full).mtime,
      });
    }
  };
  walkDir(wikiDir);
  return docs;
}

// ── species / species_tech: the owner-approved species catalog ─────
// server/data/species-catalog-v1 is the fact-checked, UF/IFAS-cited store
// that wins every species disagreement (owner ruling 2026-09-28). Two
// sources split it by audience so a customer-facing reader can allowlist
// `species` alone: `species` carries only the customer copy (traits, what
// it means, verdict, safety, season, look-alikes, citations);
// `species_tech` carries tech_notes (products, methods) for staff readers.
// Approved entries only — isApproved() re-checks the approval hash, so a
// draft or an entry edited after approval never reaches an agent.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthList(months) {
  const valid = [...new Set((Array.isArray(months) ? months : []).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))];
  if (valid.length === 12) return 'year-round';
  return valid.sort((a, b) => a - b).map((m) => MONTHS[m - 1]).join(', ');
}

function approvedSpeciesEntries() {
  const catalog = require('../species-catalog');
  const { isApproved } = require('../species-catalog-approval');
  return catalog.listEntries().filter(isApproved);
}

const speciesTitle = (e) => (e.scientific_name ? `${e.common_name} (${e.scientific_name})` : e.common_name);

function speciesMetadata(e) {
  return { slug: e.slug, kind: e.kind, group: e.group, verdict: e.verdict || null, sources: Array.isArray(e.sources) ? e.sources : [] };
}

function renderSpeciesCustomer(e) {
  const catalog = require('../species-catalog');
  const { isApproved } = require('../species-catalog-approval');
  const names = [...new Set([...(e.aliases || []), ...(e.aka || [])].map(clean).filter(Boolean))];
  const flags = Object.entries(e.safety || {}).filter(([, v]) => v === true).map(([k]) => k.replace(/_/g, ' '));
  const lookAlikes = (e.look_alikes || [])
    .map((l) => {
      // The target's own fields count only while IT is approved: this
      // entry's hash covers the slug and difference, not the target's name.
      const other = catalog.getEntry(l.slug);
      return l.difference && other && isApproved(other) ? `${other.common_name}: ${l.difference}` : '';
    })
    .filter(Boolean);
  const service = e.service && e.service.label
    ? `${e.service.label}${e.service.inspection_first ? ' (inspection first)' : ''}`
    : '';
  // Authoritative fields first: search results carry a 500-character
  // snippet, so verdict, safety and meaning must lead the document.
  return joinParts([
    e.verdict ? `Verdict: ${e.verdict}${e.urgency ? ` (urgency ${e.urgency})` : ''}` : '',
    e.safety_line ? `Safety: ${e.safety_line}` : '',
    flags.length ? `Safety flags: ${flags.join(', ')}` : '',
    e.copy && e.copy.what_it_means ? `What it means: ${e.copy.what_it_means}` : '',
    service ? `Waves service: ${service}` : '',
    monthList(e.active_months) ? `Active: ${monthList(e.active_months)}${monthList(e.peak_months) ? `; peak ${monthList(e.peak_months)}` : ''}` : '',
    names.length ? `Also called: ${names.join(', ')}` : '',
    e.site_category ? `Category: ${e.site_category}` : '',
    (e.traits || []).length ? `How to recognize it: ${e.traits.join('; ')}` : '',
    e.copy && e.copy.fact ? `Fact: ${e.copy.fact}` : '',
    lookAlikes.length ? `Look-alikes: ${lookAlikes.join(' ')}` : '',
    (e.sources || []).length ? `Sources: ${e.sources.join(' ')}` : '',
  ]);
}

function loadSpeciesCatalog() {
  return approvedSpeciesEntries().map((e) => ({
    sourceId: e.slug,
    title: speciesTitle(e),
    content: renderSpeciesCustomer(e),
    metadata: { ...speciesMetadata(e), audience: 'customer' },
    sourceUpdatedAt: null,
  }));
}

function renderSpeciesTech(e) {
  return joinParts([`Tech notes: ${e.tech_notes}`, (e.sources || []).length ? `Sources: ${e.sources.join(' ')}` : '']);
}

function loadSpeciesTechNotes() {
  return approvedSpeciesEntries()
    .filter((e) => clean(e.tech_notes))
    .map((e) => ({
      sourceId: e.slug,
      title: `${speciesTitle(e)} — tech notes`,
      content: renderSpeciesTech(e),
      metadata: { ...speciesMetadata(e), audience: 'staff' },
      sourceUpdatedAt: null,
    }));
}

// ── company_facts: standing COMPANY_FACTS + verified company_fact_bank ──
// Reads both the static owner-approved lines (sms-company-facts.js) and the
// live owner-approved bank rows (company-facts-bank.js readVerifiedFacts).
// Fails closed on a bank read error so a DB blip preserves existing chunks
// instead of dropping approved bank facts.
async function loadCompanyFacts() {
  const { COMPANY_FACTS } = require('../sms-company-facts');
  const { readVerifiedFacts } = require('../company-facts-bank');
  const { facts: bankFacts } = await readVerifiedFacts({ dbi: db });
  const docs = [];
  const seenText = new Set();

  for (const rawLine of COMPANY_FACTS) {
    const text = clean(rawLine);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seenText.has(key)) continue;
    seenText.add(key);
    docs.push({
      sourceId: companyFactCodeSourceId(text),
      title: companyFactCodeTitle(text),
      content: text,
      metadata: { origin: 'code', audience: 'customer' },
      sourceUpdatedAt: null,
    });
  }

  for (const fact of bankFacts) {
    const text = clean(fact.text);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seenText.has(key)) continue;
    seenText.add(key);
    docs.push({
      sourceId: `bank-${fact.id}`,
      title: fact.topic ? `Company Fact — ${clean(fact.topic)}` : 'Company Fact',
      content: text,
      metadata: { origin: 'bank', topic: fact.topic || null, audience: 'customer' },
      sourceUpdatedAt: fact.approvedAt || null,
    });
  }

  return docs;
}

// ── product_catalog: active products_catalog specs (no vendor prices) ──
// Direct replacement for the legacy knowledge_base product mirror rows.
// Never selects or emits best_price / best_vendor (owner ruling 2026-11-04).
async function loadProductCatalog() {
  const rows = await db('products_catalog')
    .where({ active: true })
    .orderBy([{ column: 'name', order: 'asc' }, { column: 'id', order: 'asc' }])
    .select(
      'id', 'name', 'category', 'active_ingredient', 'moa_group', 'formulation',
      'container_size', 'default_rate', 'default_unit', 'signal_word', 'rei_hours',
      'rain_free_hours', 'max_wind_mph', 'restricted_use', 'pollinator_precautions',
      'compatibility_notes', 'updated_at',
    );
  return rows
    .filter((p) => p && p.id != null && clean(p.name))
    .map((p) => ({
      sourceId: String(p.id),
      title: clean(p.name),
      content: formatProductCatalogContent(p, { includeCategory: true }),
      metadata: {
        category: p.category || null,
        activeIngredient: p.active_ingredient || null,
        moaGroup: p.moa_group || null,
        signalWord: p.signal_word || null,
        restrictedUse: Boolean(p.restricted_use),
      },
      sourceUpdatedAt: p.updated_at || null,
    }));
}

// ── pricing: live Pest & Lawn pricing engine snapshot (internal) ───────
// Fails closed when syncConstantsFromDB returns false so stale code defaults
// never overwrite verified live pricing chunks.
async function loadPricing() {
  const pricingEngine = require('../pricing-engine');
  const synced = await pricingEngine.syncConstantsFromDB(db);
  if (synced === false) {
    throw new Error('live pricing sync unavailable — keeping previous snapshot');
  }
  return [{
    sourceId: 'pricing-engine-current',
    title: 'Pest & Lawn Pricing Engine',
    content: formatPricingEngineContent(pricingEngine.constants),
    metadata: { category: 'pricing', audience: 'internal' },
    sourceUpdatedAt: null,
  }];
}

// ── cogs: live per-service cost of goods from service_product_usage ────
// Internal-only corpus; ordered deterministically so chunk hashes stay stable.
async function loadCogs() {
  const usage = await db('service_product_usage')
    .join('products_catalog', 'service_product_usage.product_id', 'products_catalog.id')
    .select(
      'service_product_usage.*',
      'products_catalog.name as product_name',
      'products_catalog.best_price',
      'products_catalog.active_ingredient',
      'products_catalog.unit_size_oz',
      'products_catalog.cost_per_unit',
      'products_catalog.cost_unit',
      'products_catalog.container_size',
      'products_catalog.inventory_unit',
    )
    .orderBy([
      { column: 'service_product_usage.service_type', order: 'asc' },
      { column: 'products_catalog.name', order: 'asc' },
      { column: 'service_product_usage.id', order: 'asc' },
    ]);

  const grouped = new Map();
  for (const row of usage) {
    const svcType = clean(row.service_type);
    if (!svcType) continue;
    if (!grouped.has(svcType)) grouped.set(svcType, []);
    grouped.get(svcType).push(row);
  }

  return [...grouped.entries()].map(([svcType, products]) => ({
    sourceId: slugify(svcType),
    title: `${svcType} — Cost of Goods`,
    content: formatCogsEntryContent(svcType, products),
    metadata: { serviceType: svcType, audience: 'internal' },
    sourceUpdatedAt: null,
  }));
}

const CONNECTORS = [
  { source: 'wiki', load: loadWiki },
  { source: 'kb', load: loadKb },
  { source: 'company_facts', load: loadCompanyFacts },
  { source: 'service', load: loadServices },
  { source: 'protocol', load: loadProtocols },
  { source: 'lawn_module', load: loadLawnModules },
  { source: 'jurisdiction', load: loadJurisdictions },
  { source: 'product_catalog', load: loadProductCatalog },
  { source: 'product_label', load: loadProductLabels },
  { source: 'prep_guide', load: loadPrepGuides },
  { source: 'ops_rule', load: loadOpsRules },
  { source: 'pricing', load: loadPricing },
  { source: 'cogs', load: loadCogs },
  { source: 'resolution', load: loadResolutions },
  { source: 'call_research', load: loadCallResearch },
  { source: 'species', load: loadSpeciesCatalog },
  { source: 'species_tech', load: loadSpeciesTechNotes },
];

async function loadCorpus(connector) {
  try {
    const docs = await connector.load();
    return docs.filter((d) => d && clean(d.sourceId) && clean(d.content));
  } catch (err) {
    logger.error(`[knowledge-index] connector ${connector.source} failed: ${err.message}`);
    return null; // null = skip corpus this run (leave existing rows alone)
  }
}

module.exports = { CONNECTORS, loadCorpus, speciesTitle, renderSpeciesCustomer, renderSpeciesTech };
