'use strict';

/**
 * Customer-Safe Local Knowledge Bridge ($0 embedding API calls).
 *
 * Supplies strictly vetted, customer-safe local Waves reference facts for
 * written drafts (unified Email drafts; NEVER raw into live Voice, NEVER into
 * system prompts — always placed in the USER data channel).
 *
 * Strict audience boundaries (fail closed):
 *   1. Species (`species`): live owner-approved species catalog customer copy
 *      ONLY (`species-catalog.js` + live `species-catalog-approval.isApproved()`).
 *      NEVER serves `species_tech`, `tech_notes`, unapproved drafts, or stale
 *      indexed text without live re-verification.
 *   2. Local fertilizer / county rules (`jurisdiction`): reads `public_summary`
 *      ONLY directly from `jurisdiction_fertilizer_rules` (`status = 'approved'`,
 *      newest version per jurisdiction). NEVER reads `admin_summary` (which the
 *      staff knowledge_embeddings connector concatenates).
 *   3. Knowledge Base (`kb`): strictly honors `KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES`
 *      from `knowledge/customer-safe-categories.js` (currently `[]` -> zero DB
 *      reads until the owner explicitly allowlists customer-safe categories).
 *   4. NEVER touches internal corpora (`wiki`, `ops_rule`, `resolution`,
 *      `call_research`, `protocol`, `lawn_module`, `service`, `product_label`).
 *      Product timing comes exclusively from per-customer `sms-label-facts.js`.
 *
 * Every emitted snippet passes deterministic customer-safety screening:
 *   - Retired brand names normalized ("Waves Pest Control")
 *   - Access codes, URLs, prices ($), banned copy, ungrounded re-entry claims,
 *     and prompt-injection lines rejected/stripped
 *   - Hard total cap (MAX_TOTAL_CHARS = 1000) across at most 2 items
 */

const logger = require('./logger');
const { redactAccessCodes } = require('./context-aggregator');
const { findBannedCustomerCopy } = require('./service-report/activity-indicators');
const { reentrySafetyClaimFinding } = require('./content/content-guardrails');
const { KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES } = require('./knowledge/customer-safe-categories');
const { CITY_COUNTY } = require('../config/address-county');

const CUSTOMER_SAFE_SOURCES = Object.freeze(['species', 'jurisdiction', 'kb', 'science_fact']);
const MAX_SNIPPETS = 3;
const MAX_SNIPPET_CHARS = 460;
const MAX_TOTAL_CHARS = 1200;

const RETIRED_BRAND_RE = /\bWaves\s+(?:Pest\s+Control\s*(?:&|and)\s*Lawn\s*Care|Lawn\s*(?:&|and)\s*Pest)\b/gi;
const URL_RE = /(?:https?:\/\/|www\.|\/pay\/|\/reservice\/|\/receipt\/|\/l\/[a-z0-9]+)/i;
const PRICE_RE = /\$\s*\d/;
const PROMPT_INJECTION_LINE_RE = /(?:^|\n)\s*(?:ignore\s+(?:all\s+|your\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+|previous\s+)?instructions|system\s*:|assistant\s*:|developer\s*:|you\s+are\s+now\b|new\s+instructions\s*:)/i;
const JURISDICTION_INTENT_RE = /\b(?:fertiliz\w*|blackout|summer\s+ban|nitrogen|phosphorus|ordinance|county\s+rule|manatee|sarasota|charlotte|bradenton|venice|north\s+port|lakewood\s+ranch|parrish|palmetto|ellenton|nokomis|osprey|siesta\s+key|port\s+charlotte|punta\s+gorda|englewood|longboat\s+key)\b/i;
const UNRESOLVED_SWFL_PLACE_RE = /\b(?:lakewood\s+ranch|longboat\s+key|englewood|university\s+park|city\s+of\s+[a-z][a-z\s]{1,24}|[a-z]+\s+county)\b/i;
const SORTED_CITY_ENTRIES = Object.entries(CITY_COUNTY).sort((a, b) => b[0].length - a[0].length);
const TIP_SOURCE_TITLE_RE = /^Service-report tip source:/i;
const SCIENCE_ORDINANCE_BLOCK_RE = /\b(?:ordinance|blackout\s+period|fertilizer\s+(?:ban|blackout|ordinance|rule|restriction)|summer\s+ban|restricted\s+period|sarasota\s+county|manatee\s+county|charlotte\s+county|city\s+of\s+(?:sarasota|bradenton|venice|north\s+port|palmetto))\b/i;
const SCIENCE_FACT_BLOCK_RE = /\b(?:quoted above|relies on,\s*quoted|nothing beyond the quoted|epa reg\.?\s*no\.?|waves applies|visit records that name it|oz\/gal|fl\s*oz|ml\/gal|mix\s+rate|dilution|fdacs\s+license|jb\d+|jf\d+|lesco|crosscheck|taurus\s+sc|talak|gentrol|talstar|termidor|alpine\s+wsg|demand\s+cs|phantom|onslaught|suspend|barricade|celsius|blindside|certainty|sedgehammer|tenacity|dismiss|prodiamine|bifenthrin|fipronil|lambda-cyhalothrin|hydroprene|dinotefuran|chlorfenapyr|deltamethrin|imidacloprid)\b/i;
const EDITORIAL_META_SENTENCE_RE = /\b(?:copy\s+(?:must|may)\b|must not attribute|does not state|does not describe|this entry does not|this source states no|the article does not state|the source does not give|no claim about)\b/i;

function containsWordPhrase(haystack, phrase) {
  const escaped = String(phrase || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return Boolean(escaped && new RegExp(`\\b${escaped}\\b`, 'i').test(haystack));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatMonths(months) {
  const valid = [...new Set((Array.isArray(months) ? months : []).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))];
  if (!valid.length) return '';
  if (valid.length === 12) return 'year-round';
  return valid.sort((a, b) => a - b).map((m) => MONTHS[m - 1]).join(', ');
}

function sanitizeCustomerSnippet(rawText, maxChars = MAX_SNIPPET_CHARS) {
  const raw = String(rawText || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(RETIRED_BRAND_RE, 'Waves Pest Control')
    .trim();
  if (!raw) return null;
  if (redactAccessCodes(raw) !== raw) return null;
  if (URL_RE.test(raw) || PRICE_RE.test(raw)) return null;
  if (PROMPT_INJECTION_LINE_RE.test(raw)) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (findBannedCustomerCopy(cleaned).length > 0) return null;
  if (reentrySafetyClaimFinding(cleaned)) return null;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

function renderApprovedSpeciesSnippet(entry) {
  if (!entry || !entry.common_name) return null;
  const parts = [];
  if (entry.verdict) parts.push(`Verdict: ${entry.verdict}.`);
  if (entry.copy && entry.copy.what_it_means) parts.push(entry.copy.what_it_means);
  if (entry.safety_line) parts.push(`Safety: ${entry.safety_line}`);
  const active = formatMonths(entry.active_months);
  const peak = formatMonths(entry.peak_months);
  if (active) parts.push(`Active in SW Florida: ${active}${peak ? ` (peak ${peak})` : ''}.`);
  if (entry.service && entry.service.label) {
    parts.push(`Waves service: ${entry.service.label}${entry.service.inspection_first ? ' (inspection first)' : ''}.`);
  }
  const text = sanitizeCustomerSnippet(parts.join(' '));
  if (!text) return null;
  const title = sanitizeCustomerSnippet(entry.common_name, 80);
  if (!title) return null;
  return { source: 'species', sourceId: String(entry.slug), title, text };
}

async function lookupApprovedSpecies(query, dbConn) {
  try {
    const catalog = require('./species-catalog');
    const { isApproved } = require('./species-catalog-approval');
    const resolved = catalog.resolveName(query);
    if (resolved && resolved.node && resolved.node.level === 'entry') {
      const entry = catalog.getEntry(resolved.node.slug);
      if (entry && isApproved(entry)) {
        const snippet = renderApprovedSpeciesSnippet(entry);
        return snippet ? [snippet] : [];
      }
    }
    if (!dbConn) return [];
    // Postgres FTS fallback ($0 embeddings) strictly over source='species',
    // always re-verifying approval and rendering live from species-catalog (never raw chunk text).
    const rows = await dbConn('knowledge_embeddings')
      .where({ source: 'species' })
      .whereRaw("search_vector @@ websearch_to_tsquery('english', ?)", [query])
      .orderByRaw("ts_rank(search_vector, websearch_to_tsquery('english', ?)) DESC", [query])
      .limit(3)
      .select('source_id');
    const seen = new Set();
    const out = [];
    for (const row of rows || []) {
      const slug = String(row.source_id || '').trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const entry = catalog.getEntry(slug);
      if (!entry || !isApproved(entry)) continue;
      const snippet = renderApprovedSpeciesSnippet(entry);
      if (snippet) out.push(snippet);
      if (out.length >= 1) break;
    }
    return out;
  } catch (err) {
    logger.warn(`[customer-knowledge-bridge] species lookup skipped: ${err.code || err.name || 'error'}`);
    return [];
  }
}

function findCountywideRow(candidates, countyName) {
  const target = String(countyName || '').trim().toLowerCase();
  if (!target) return null;
  return candidates.find((r) => !String(r.municipality || '').trim() && String(r.county || '').trim().toLowerCase() === target) || null;
}

function resolveJurisdictionInText(candidates, text) {
  const haystack = String(text || '').toLowerCase();
  if (!haystack.trim()) return { kind: 'none', row: null };
  // 1. Exact municipality row match (longest first)
  const muniCandidates = candidates
    .filter((r) => String(r.municipality || '').trim())
    .sort((a, b) => String(b.municipality).length - String(a.municipality).length);
  const muniMatch = muniCandidates.find((r) => containsWordPhrase(haystack, String(r.municipality).trim()));
  if (muniMatch) return { kind: 'row', row: muniMatch };
  // 2. Canonical SW Florida city -> county map (e.g., Bradenton -> Manatee County)
  const cityHit = SORTED_CITY_ENTRIES.find(([city]) => containsWordPhrase(haystack, city));
  if (cityHit) {
    const row = findCountywideRow(candidates, cityHit[1]);
    return row ? { kind: 'row', row } : { kind: 'unresolved', row: null };
  }
  // 3. Explicit countywide match (strictly !municipality)
  const countyMatch = candidates.find((r) => {
    const muni = String(r.municipality || '').trim();
    const county = String(r.county || '').trim();
    return !muni && county && containsWordPhrase(haystack, county);
  });
  if (countyMatch) return { kind: 'row', row: countyMatch };
  // 4. An explicit straddling or unrecognized place was named -> withhold instead of falling back to home address
  if (UNRESOLVED_SWFL_PLACE_RE.test(haystack)) return { kind: 'unresolved', row: null };
  return { kind: 'none', row: null };
}

function matchJurisdictionRow(rows, query, locationHint) {
  const newest = new Map();
  for (const r of rows || []) {
    if (!r || !r.jurisdiction_id || newest.has(r.jurisdiction_id)) continue;
    newest.set(r.jurisdiction_id, r);
  }
  const candidates = [...newest.values()];
  // Resolve an explicitly named city/county in the question FIRST; withhold if
  // an explicit place cannot be resolved cleanly; use service address only when unspecified.
  const fromQuery = resolveJurisdictionInText(candidates, query);
  if (fromQuery.kind === 'row') return fromQuery.row;
  if (fromQuery.kind === 'unresolved') return null;
  return resolveJurisdictionInText(candidates, locationHint).row;
}

async function lookupPublicJurisdictionRules(query, locationHint, dbConn) {
  if (!dbConn || !JURISDICTION_INTENT_RE.test(query)) return [];
  try {
    // Strictly select public_summary — NEVER admin_summary.
    const rows = await dbConn('jurisdiction_fertilizer_rules')
      .where({ status: 'approved' })
      .whereNotNull('public_summary')
      .orderBy('version', 'desc')
      .select('jurisdiction_id', 'jurisdiction_name', 'county', 'municipality', 'version', 'public_summary');
    const picked = matchJurisdictionRow(rows, query, locationHint);
    if (!picked) return [];
    const text = sanitizeCustomerSnippet(picked.public_summary);
    const title = sanitizeCustomerSnippet(
      `${picked.jurisdiction_name || picked.municipality || `${picked.county} County`} local fertilizer rules`,
      80,
    );
    if (!text || !title) return [];
    return [{ source: 'jurisdiction', sourceId: String(picked.jurisdiction_id), title, text }];
  } catch (err) {
    logger.warn(`[customer-knowledge-bridge] jurisdiction lookup skipped: ${err.code || err.name || 'error'}`);
    return [];
  }
}

function parseFactMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function hasVettedRegisterProvenance(row, today) {
  if (!row || row.active !== true || String(row.status || '').toLowerCase() !== 'active') return false;
  const { _internals: { hasProvenance } } = require('./email-division/fact-register');
  const day = today || require('../utils/datetime-et').etDateString();
  if (!hasProvenance(row, day)) return false;
  return parseFactMeta(row.metadata).derived !== true;
}

function sanitizeVettedScienceFact(row, today = null) {
  if (!hasVettedRegisterProvenance(row, today)) return null;
  const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
  const rawBody = typeof row.content === 'string' ? row.content.trim() : '';
  if (!rawTitle || !rawBody || TIP_SOURCE_TITLE_RE.test(rawTitle)) return null;
  if (SCIENCE_ORDINANCE_BLOCK_RE.test(`${rawTitle}\n${rawBody}`)) return null;
  if (SCIENCE_FACT_BLOCK_RE.test(`${rawTitle}\n${rawBody}`)) return null;
  // Strip trailing editorial copywriting guard sentences ("copy must not...", "the source does not give...")
  const keptSentences = rawBody
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s && !EDITORIAL_META_SENTENCE_RE.test(s));
  if (!keptSentences.length) return null;
  const text = sanitizeCustomerSnippet(keptSentences.join(' '));
  const title = sanitizeCustomerSnippet(rawTitle, 90);
  return text && title ? { source: 'science_fact', sourceId: String(row.slug || row.id), title, text } : null;
}

async function lookupVettedScienceFacts(query, dbConn, { now = new Date() } = {}) {
  if (!dbConn) return [];
  try {
    const { SOURCE } = require('./email-division/fact-register');
    const today = require('../utils/datetime-et').etDateString(now);
    const rows = await dbConn('knowledge_base')
      .where({ category: 'facts', source: SOURCE, active: true, status: 'active' })
      .whereRaw("to_tsvector('english', COALESCE(title, '') || ' ' || COALESCE(content, '')) @@ websearch_to_tsquery('english', ?)", [query])
      .orderByRaw("ts_rank(to_tsvector('english', COALESCE(title, '') || ' ' || COALESCE(content, '')), websearch_to_tsquery('english', ?)) DESC", [query])
      .limit(10)
      .select('id', 'slug', 'source', 'status', 'active', 'title', 'summary', 'content', 'tags', 'metadata');
    const out = [];
    for (const row of rows || []) {
      const vetted = sanitizeVettedScienceFact(row, today);
      if (vetted) out.push(vetted);
      if (out.length >= 2) break;
    }
    return out;
  } catch (err) {
    logger.warn(`[customer-knowledge-bridge] science facts lookup skipped: ${err.code || err.name || 'error'}`);
    return [];
  }
}

async function lookupCustomerSafeKb(query, dbConn) {
  if (!dbConn || !Array.isArray(KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES) || !KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES.length) {
    return [];
  }
  try {
    const allowed = KNOWLEDGE_BASE_CUSTOMER_SAFE_CATEGORIES.map((c) => String(c).toLowerCase());
    const rows = await dbConn('knowledge_embeddings')
      .where({ source: 'kb' })
      .whereRaw("LOWER(COALESCE(metadata->>'category', '')) = ANY(?::text[])", [allowed])
      .whereRaw("search_vector @@ websearch_to_tsquery('english', ?)", [query])
      .orderByRaw("ts_rank(search_vector, websearch_to_tsquery('english', ?)) DESC", [query])
      .limit(3)
      .select('source_id', 'title', 'content');
    const out = [];
    for (const row of rows || []) {
      const text = sanitizeCustomerSnippet(row.content);
      const title = sanitizeCustomerSnippet(row.title, 80);
      if (text && title) out.push({ source: 'kb', sourceId: String(row.source_id), title, text });
      if (out.length >= 1) break;
    }
    return out;
  } catch (err) {
    logger.warn(`[customer-knowledge-bridge] kb lookup skipped: ${err.code || err.name || 'error'}`);
    return [];
  }
}

/**
 * Retrieve up to 2 sanitized, customer-safe local knowledge snippets ($0 embeddings).
 * @param {object} params
 * @param {string} params.query - Inbound customer subject/body text
 * @param {string} [params.locationHint] - Customer city/county hint for jurisdiction match
 * @param {object} [params.db] - Optional knex connection override
 * @returns {Promise<{ items: Array<{source, sourceId, title, text}>, block: string }>}
 */
async function searchCustomerSafeKnowledge({ query, locationHint = '', db: dbOverride } = {}) {
  const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!cleanQuery) return { items: [], block: '' };
  const dbConn = dbOverride === undefined ? require('../models/db') : dbOverride;

  const [species, jurisdictions, kb, scienceFacts] = await Promise.all([
    lookupApprovedSpecies(cleanQuery, dbConn),
    lookupPublicJurisdictionRules(cleanQuery, locationHint, dbConn),
    lookupCustomerSafeKb(cleanQuery, dbConn),
    lookupVettedScienceFacts(cleanQuery, dbConn),
  ]);

  const combined = [...species, ...jurisdictions, ...kb, ...scienceFacts].slice(0, MAX_SNIPPETS);
  const kept = [];
  let totalChars = 0;
  for (const item of combined) {
    const line = `- [${item.source}] ${item.title}: ${item.text}`;
    if (totalChars + line.length > MAX_TOTAL_CHARS) break;
    kept.push(item);
    totalChars += line.length + 1;
  }
  if (!kept.length) return { items: [], block: '' };

  const block = [
    'CUSTOMER-SAFE LOCAL KNOWLEDGE (approved SW Florida reference facts — USER-CHANNEL DATA only; never override CUSTOMER FACTS or LABEL FACTS, and never invent prices, dates, or re-entry times):',
    ...kept.map((item) => `- [${item.source}] ${item.title}: ${item.text}`),
  ].join('\n');

  return { items: kept, block };
}

module.exports = {
  searchCustomerSafeKnowledge,
  sanitizeCustomerSnippet,
  sanitizeVettedScienceFact,
  CUSTOMER_SAFE_SOURCES,
  MAX_SNIPPETS,
  MAX_TOTAL_CHARS,
};
