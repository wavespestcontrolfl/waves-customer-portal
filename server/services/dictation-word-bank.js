/**
 * Daily in-memory Waves dictation word bank and 365-day usage rankings (PR A, $0).
 * Strict allow-list only: never reads customers, calls, pricing, COGS, or HR/legal docs.
 * Refreshes at most once every 24h off the request path; failed refresh keeps last good bank.
 */
const db = require('../models/db');
const logger = require('./logger');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { STT_HINTS } = require('../config/transcription-vocabulary');
const { isCommonEnglishWord } = require('../config/common-english-words');
const curatedTermsConfig = require('../config/dictation-curated-terms.json');

const ALLOWED_CONNECTOR_SOURCES = Object.freeze([
  'kb', 'company_facts', 'service', 'protocol', 'lawn_module', 'jurisdiction',
  'product_catalog', 'product_label', 'prep_guide', 'ops_rule', 'species', 'species_tech',
]);
const ALLOWED_CONNECTOR_SET = new Set(ALLOWED_CONNECTOR_SOURCES);
const ALLOWED_TEMPLATE_DOC_TYPES = Object.freeze([
  'treatment_outline', 'customer_guide', 'prep_form', 'safety_program', 'product_guide',
]);

const BANK_TTL_MS = 24 * 60 * 60 * 1000;
const USAGE_WINDOW_DAYS = 365;
const MIN_CORPUS_OCCURRENCES = 2;
const MAX_BANK_TERMS = 2000;

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HTML_TAG_RE = /<[^>]+>/g;
const CONTRACTION_RE = /^[a-z]+(?:'|’)(?:t|s|re|ve|ll|d|m)$/i;
const TOKEN_RE = /[A-Za-z][A-Za-z0-9'’-]{1,40}/g;
const PURE_DIGITS_OR_UNIT_RE = /^\d+(?:\.\d+)?[a-z]{0,3}$/i;
const BRAND_CONFLICT_RE = /waves\s+(?:pest\s+control\s+(?:&|and)\s+lawn\s+care|lawn\s+(?:&|and)\s+pest|lawn\s+care)/i;
const PACKAGING_TAIL_RE = /\s*(?:\([^)]*\)|\b\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|oz|gal(?:lon)?s?|lb|lbs|qt|pt|ml|l|g|kg|ct|pk|pack|ea|each|bag|jug|bottle|case|syringe|tube)s?\b|\b\d+\s*x\s*\d+\w*\b|\bconcentrate\b).*$/i;

const SOURCE_DOMAIN_MAP = Object.freeze({
  lawn_module: 'lawn', jurisdiction: 'sms', company_facts: 'sms', service: 'sms',
  prep_guide: 'sms', product_catalog: 'chemical', product_label: 'chemical',
  species: 'pest', species_tech: 'pest', protocol: 'pest', kb: 'general',
  ops_rule: 'general', document_template: 'general', stt_hint: 'sms',
});

const DOMAIN_ORDER_BY_CONTEXT = Object.freeze({
  lawn: ['lawn', 'chemical', 'tree_shrub', 'general', 'pest', 'sms'],
  tree_shrub: ['tree_shrub', 'lawn', 'chemical', 'general', 'pest', 'sms'],
  termite: ['termite', 'pest', 'chemical', 'general', 'sms', 'lawn'],
  rodent: ['rodent', 'pest', 'general', 'sms', 'chemical', 'lawn'],
  pest: ['pest', 'chemical', 'termite', 'rodent', 'general', 'sms', 'lawn'],
  sms: ['sms', 'pest', 'lawn', 'termite', 'rodent', 'tree_shrub', 'chemical', 'general'],
  general: ['sms', 'pest', 'lawn', 'chemical', 'termite', 'rodent', 'tree_shrub', 'general'],
});

const SERVICE_DOMAIN_PATTERNS = [
  ['termite', /\b(termite|wdo|sentricon|borate|bora-?care|tent|fumigat|wood[- ]destroying)\b/i],
  ['rodent', /\b(rodent|exclusion|rat|mouse|mice|wildlife|trapping)\b/i],
  ['tree_shrub', /\b(tree|shrub|ornamental|palm|arbor)\b/i],
  ['lawn', /\b(lawn|turf|fertiliz|weed|fungicide|sod|st\.?\s*augustine|zoysia|bahia|chinch)\b/i],
];

function classifyVisitDomain(serviceType) {
  const text = String(serviceType || '').replace(/[_/-]+/g, ' ').trim();
  if (!text) return 'pest';
  for (const [domain, re] of SERVICE_DOMAIN_PATTERNS) if (re.test(text)) return domain;
  return 'pest';
}
const cleanTerm = (raw) => String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[,;:"`<>{}[\]\\]/g, ' ').replace(/\s+/g, ' ').trim();
const stripNonText = (raw) => String(raw || '').replace(URL_RE, ' ').replace(EMAIL_RE, ' ').replace(HTML_TAG_RE, ' ');

function shouldSkipTerm(cleaned, key, structured) {
  if (!cleaned || BRAND_CONFLICT_RE.test(cleaned)) return true;
  if (structured) return false;
  if (cleaned.length < 4) return true;
  return CONTRACTION_RE.test(cleaned) || PURE_DIGITS_OR_UNIT_RE.test(cleaned) || isCommonEnglishWord(key);
}
function recordEntry(map, term, { source, domain, priority, structured = false }) {
  const cleaned = cleanTerm(term);
  const key = cleaned.toLowerCase();
  if (shouldSkipTerm(cleaned, key, structured)) return;
  let entry = map.get(key);
  if (!entry) {
    entry = { key, spellings: new Map(), sources: new Set(), domains: new Set(), useCount: 0, priority, structured };
    map.set(key, entry);
  }
  entry.spellings.set(cleaned, (entry.spellings.get(cleaned) || 0) + 1);
  entry.sources.add(source);
  if (domain) entry.domains.add(domain);
  entry.useCount += 1;
  if (priority > entry.priority) entry.priority = priority;
  if (structured) entry.structured = true;
}
function inferDocDomain(source, doc) {
  const base = SOURCE_DOMAIN_MAP[source] || 'general';
  if (base !== 'general' && source !== 'species' && source !== 'species_tech' && source !== 'protocol') return base;
  const text = `${doc?.title || ''} ${doc?.sourceId || ''} ${doc?.metadata?.category || ''}`;
  for (const [domain, re] of SERVICE_DOMAIN_PATTERNS) if (re.test(text)) return domain;
  return base;
}
function extractCorpusTokens(text, map, opts) {
  const matches = stripNonText(text).match(TOKEN_RE);
  if (!matches) return;
  for (const rawTok of matches) {
    const tok = rawTok.replace(/^['’-]+|['’-]+$/g, '');
    if (tok.length < 4 || CONTRACTION_RE.test(tok) || /\d/.test(tok)) continue;
    recordEntry(map, tok, { ...opts, structured: false });
  }
}
function mostCommonSpelling(spellingsMap) {
  let best = '';
  let bestCount = -1;
  for (const [spelling, count] of spellingsMap.entries()) {
    if (count > bestCount || (count === bestCount && spelling < best)) { best = spelling; bestCount = count; }
  }
  return best;
}
function finalizeBankEntries(entryMap) {
  const items = [];
  for (const entry of entryMap.values()) {
    if (!entry.structured && entry.useCount < MIN_CORPUS_OCCURRENCES) continue;
    const term = mostCommonSpelling(entry.spellings);
    if (!term) continue;
    items.push({ term, key: entry.key, sourceCount: entry.sources.size, useCount: entry.useCount, priority: entry.priority, domains: [...entry.domains] });
  }
  items.sort((a, b) => (b.priority - a.priority) || (b.sourceCount - a.sourceCount) || (b.useCount - a.useCount) || a.term.localeCompare(b.term));
  if (items.length <= MAX_BANK_TERMS) return items;
  // The owner's own words sort last, so the cap must come out of the other words, never out of his.
  const ownerWord = (item) => entryMap.get(item.key).sources.has('owner_list');
  let room = MAX_BANK_TERMS - items.filter(ownerWord).length;
  return items.filter((item) => ownerWord(item) || room-- > 0);
}
async function loadSafeDocumentTemplates(knex) {
  const rows = await knex('document_templates as dt')
    .join('document_template_versions as dtv', 'dtv.id', 'dt.active_version_id')
    .where('dt.status', 'active')
    .whereIn('dt.document_type', ALLOWED_TEMPLATE_DOC_TYPES)
    .whereRaw("COALESCE(LOWER(dt.audience), '') <> 'hr'")
    .select('dt.name', 'dt.category', 'dt.document_type', 'dtv.title', 'dtv.body');
  return Array.isArray(rows) ? rows : [];
}
async function loadProductUsageMap(knex, now = new Date()) {
  const since = new Date(now.getTime() - USAGE_WINDOW_DAYS * 86400 * 1000);
  const rows = await knex('product_inventory_movements as pim')
    .join('products_catalog as pc', 'pc.id', 'pim.product_id')
    .where('pim.created_at', '>=', since)
    .where('pim.movement_type', 'usage')
    .whereRaw("COALESCE(LOWER(pc.category), '') <> 'supplies'")
    .groupBy('pim.product_id')
    .select('pim.product_id')
    .count('* as uses');
  const map = new Map();
  for (const row of rows || []) if (row?.product_id != null) map.set(String(row.product_id), Number(row.uses) || 0);
  return map;
}
async function loadServiceUsageMap(knex, now = new Date()) {
  const since = etDateString(addETDays(now, -USAGE_WINDOW_DAYS));
  const rows = await knex('scheduled_services as ss')
    .where('ss.scheduled_date', '>=', since)
    .whereNot('ss.status', 'cancelled')
    .groupBy('ss.service_id', 'ss.service_type')
    .select('ss.service_id', 'ss.service_type')
    .count('* as uses');
  const byId = new Map();
  const byLabel = new Map();
  for (const row of rows || []) {
    const n = Number(row?.uses) || 0;
    if (row?.service_id != null) byId.set(String(row.service_id), (byId.get(String(row.service_id)) || 0) + n);
    const label = String(row?.service_type || '').trim().toLowerCase();
    if (label) byLabel.set(label, (byLabel.get(label) || 0) + n);
  }
  return { byId, byLabel };
}
function addStructuredSeeds(entryMap) {
  for (const hint of STT_HINTS) recordEntry(entryMap, hint, { source: 'stt_hint', domain: 'sms', priority: 3, structured: true });
  for (const [domain, terms] of Object.entries(curatedTermsConfig?.domains || {})) {
    for (const term of Array.isArray(terms) ? terms : []) {
      recordEntry(entryMap, term, { source: 'owner_list', domain, priority: 1, structured: true });
    }
  }
}
function addCatalogRowTerms(entryMap, row, aliases) {
  const dom = classifyVisitDomain(row.category);
  for (const name of shortSpokenProductNames(row, aliases)) {
    recordEntry(entryMap, name, { source: 'product_catalog', domain: dom, priority: 3, structured: true });
  }
  if (!row.active_ingredient) return;
  // Spoken without its strength: "indoxacarb", never "Indoxacarb 0.6%".
  for (const ing of String(row.active_ingredient).replace(/\s*\d+(?:\.\d+)?\s*%/g, '').split(/[,/+]/)) {
    recordEntry(entryMap, ing, { source: 'product_catalog', domain: 'chemical', priority: 3, structured: true });
  }
}
async function addCatalogSeeds(knex, entryMap, deps) {
  const voiceFill = deps.voiceFill || require('./fast-complete-voice-fill');
  const loadCatalog = deps.loadRecapCatalogProducts || require('./pest-recap').loadRecapCatalogProducts;
  try {
    const catalog = (await loadCatalog(knex))
      .filter((r) => r && r.id != null && String(r.name || '').trim() && !voiceFill.HIDDEN_CATEGORIES.has(voiceFill.categoryKey(r)));
    const aliases = await voiceFill.loadProductAliases(knex, catalog.map((r) => r.id));
    for (const row of catalog) addCatalogRowTerms(entryMap, row, aliases.get(String(row.id)) || []);
    return 1;
  } catch (err) {
    logger.warn(`[dictation-word-bank] catalog seed unavailable: ${err?.code || err?.name || 'Error'}`);
    return 0;
  }
}
async function addServiceSeeds(knex, entryMap) {
  try {
    const svcs = await knex('services').where({ is_active: true }).select('name', 'short_name', 'category');
    for (const row of svcs || []) {
      const dom = classifyVisitDomain(`${row.category || ''} ${row.name || ''}`);
      if (row.short_name) recordEntry(entryMap, row.short_name, { source: 'service', domain: dom, priority: 3, structured: true });
      if (row.name) recordEntry(entryMap, row.name, { source: 'service', domain: dom, priority: 3, structured: true });
    }
    return 1;
  } catch (err) {
    logger.warn(`[dictation-word-bank] service seed unavailable: ${err?.code || err?.name || 'Error'}`);
    return 0;
  }
}
async function addAllowedConnectorDocs(entryMap, deps) {
  let loaded = 0;
  const ki = deps.knowledgeConnectors || require('./knowledge-index/connectors');
  if (typeof ki?.loadCorpus !== 'function') return loaded;
  for (const connector of Array.isArray(ki.CONNECTORS) ? ki.CONNECTORS : []) {
    if (!connector || !ALLOWED_CONNECTOR_SET.has(connector.source)) continue;
    const docs = await ki.loadCorpus(connector);
    if (!Array.isArray(docs)) continue;
    loaded += 1;
    for (const doc of docs) {
      extractCorpusTokens(`${doc.title || ''} ${doc.content || ''}`, entryMap, {
        source: connector.source, domain: inferDocDomain(connector.source, doc), priority: 2,
      });
    }
  }
  return loaded;
}
async function addTemplateDocs(knex, entryMap) {
  try {
    for (const row of await loadSafeDocumentTemplates(knex)) {
      extractCorpusTokens(`${row.name || ''} ${row.title || ''} ${row.body || ''}`, entryMap, {
        source: 'document_template', domain: classifyVisitDomain(`${row.category || ''} ${row.name || ''}`), priority: 2,
      });
    }
    return 1;
  } catch (err) {
    logger.warn(`[dictation-word-bank] template seed unavailable: ${err?.code || err?.name || 'Error'}`);
    return 0;
  }
}
async function buildDictationWordBank(knex = db, deps = {}) {
  const now = deps.now || new Date();
  const entryMap = new Map();
  addStructuredSeeds(entryMap);
  const [catalogOk, serviceOk, connectorsOk, templatesOk] = [
    await addCatalogSeeds(knex, entryMap, deps), await addServiceSeeds(knex, entryMap),
    await addAllowedConnectorDocs(entryMap, deps), await addTemplateDocs(knex, entryMap),
  ];
  if (catalogOk + serviceOk + connectorsOk + templatesOk === 0) throw new Error('All dynamic dictation word bank sources failed');
  let usageFailed = false;
  const [productUsage, serviceUsage] = await Promise.all([
    loadProductUsageMap(knex, now).catch(() => { usageFailed = true; return new Map(); }),
    loadServiceUsageMap(knex, now).catch(() => { usageFailed = true; return { byId: new Map(), byLabel: new Map() }; }),
  ]);
  const degraded = !catalogOk || !serviceOk || !templatesOk || usageFailed;
  const terms = finalizeBankEntries(entryMap);
  return { builtAt: now.getTime(), terms, size: terms.length, productUsage, serviceUsage, degraded };
}

function dedupeTerms(list) {
  const seen = new Set();
  const out = [];
  for (const name of list) {
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** Short spoken product names and short aliases before long catalog listing titles. */
function shortSpokenProductNames(row, aliases = []) {
  const display = cleanTerm(row?.display_name);
  const full = cleanTerm(row?.name);
  const stripped = full ? cleanTerm(full.replace(PACKAGING_TAIL_RE, '')) : '';
  const shortAliases = (Array.isArray(aliases) ? aliases : [])
    .map(cleanTerm).filter((a) => a && (!full || a.length <= full.length))
    .sort((a, b) => a.length - b.length).slice(0, 6);
  const candidates = [display, ...shortAliases];
  if (stripped.length >= 3) candidates.push(stripped);
  candidates.push(full);
  return dedupeTerms(candidates);
}

/** Pick bank terms ordered for the active channel and visit domain. */
function pickContextTerms(snapshot, { channel = 'general', visitDomain = null } = {}) {
  const terms = Array.isArray(snapshot?.terms) ? snapshot.terms : [];
  if (!terms.length) return [];
  const contextKey = channel === 'sms' ? 'sms' : (visitDomain || 'general');
  const domainOrder = DOMAIN_ORDER_BY_CONTEXT[contextKey] || DOMAIN_ORDER_BY_CONTEXT.general;
  const domainRank = new Map(domainOrder.map((d, i) => [d, i]));
  const rankOf = (item) => {
    let best = domainOrder.length;
    for (const d of item.domains || []) {
      const r = domainRank.get(d);
      if (r !== undefined && r < best) best = r;
    }
    return best;
  };
  return [...terms]
    .sort((a, b) => (rankOf(a) - rankOf(b)) || (b.priority - a.priority) || (b.sourceCount - a.sourceCount) || (b.useCount - a.useCount) || a.term.localeCompare(b.term))
    .map((item) => item.term);
}

let cachedSnapshot = null;
let inFlightRefresh = null;

function resetWordBankCache() { cachedSnapshot = null; inFlightRefresh = null; }
function seedFallbackSnapshot() {
  const entryMap = new Map();
  addStructuredSeeds(entryMap);
  const terms = finalizeBankEntries(entryMap);
  return { builtAt: 0, terms, size: terms.length, productUsage: new Map(), serviceUsage: { byId: new Map(), byLabel: new Map() } };
}
async function refreshDictationWordBank(knex = db, deps = {}) {
  if (inFlightRefresh) return inFlightRefresh;
  inFlightRefresh = (async () => {
    try {
      const next = await buildDictationWordBank(knex, deps);
      if (next.degraded && cachedSnapshot) {
        logger.warn('[dictation-word-bank] refresh degraded (database source unavailable); keeping last good bank');
        return cachedSnapshot;
      }
      cachedSnapshot = next.degraded ? { ...next, builtAt: 0 } : next;
      return cachedSnapshot;
    } catch (err) {
      logger.warn(`[dictation-word-bank] refresh failed: ${err?.code || err?.name || 'Error'}`);
      return cachedSnapshot;
    } finally { inFlightRefresh = null; }
  })();
  return inFlightRefresh;
}
function getDictationWordBankSnapshot(knex = db, { now = new Date(), triggerRefresh = process.env.NODE_ENV !== 'test', deps = {} } = {}) {
  const stale = !cachedSnapshot || (now.getTime() - cachedSnapshot.builtAt >= BANK_TTL_MS);
  if (stale && triggerRefresh && !inFlightRefresh) refreshDictationWordBank(knex, deps).catch(() => {});
  return cachedSnapshot || seedFallbackSnapshot();
}

module.exports = {
  ALLOWED_CONNECTOR_SOURCES, ALLOWED_TEMPLATE_DOC_TYPES, BANK_TTL_MS, USAGE_WINDOW_DAYS,
  classifyVisitDomain, shortSpokenProductNames, pickContextTerms, buildDictationWordBank,
  refreshDictationWordBank, getDictationWordBankSnapshot, loadProductUsageMap,
  loadServiceUsageMap, resetWordBankCache,
  _internal: { extractCorpusTokens, finalizeBankEntries, loadSafeDocumentTemplates },
};
