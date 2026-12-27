'use strict';

/**
 * Shared live-data snapshot renderers for the knowledge index connectors
 * (product_catalog, pricing, cogs, company_facts) and legacy KB sync.
 *
 * Pure helpers only (no DB writes): keeping one renderer for both surfaces
 * prevents drift while mirror rows are retired in Phase 2.
 */

const crypto = require('crypto');
const { convertToOz, costLineFromUsage, countUnitsCompatible, normalizeUnit, parsePackCount } = require('../product-costing');
const { lawnTrackKnowledgeLines } = require('../lawn-program');

const CONTAINER_USAGE_UNITS = new Set([
  'bottle', 'bottles', 'jug', 'jugs', 'container', 'containers', 'can', 'cans',
  'bag', 'bags', 'pail', 'pails', 'box', 'boxes', 'case', 'cases', 'each', 'ea',
  'unit', 'units',
]);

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

// How many usage units one catalog package holds when both are counts:
// "1 trap" for traps, "4 x 30g tubes" for tubes. Null when the pack is
// measured by weight/volume ("500 g" of packets, an "18 lb pail" of blocks).
function packCountForUsage(containerSize, usageUnit) {
  const singular = (w) => {
    const word = String(w || '').trim().toLowerCase();
    return parsePackCount(`1 ${word}`)?.unit || word.replace(/s$/, '');
  };
  const pack = parsePackCount(containerSize);
  if (pack && countUnitsCompatible(pack.unit, singular(usageUnit))) return pack.count;
  const multi = String(containerSize || '').trim().toLowerCase().match(/^(\d+)\s*x\s.*?([a-z]+)$/);
  // "4 x 1 gal case": a trailing case/pack/box/kit names the outer wrapper,
  // not the multiplied item, so one case keeps the full package price.
  const outer = /^(?:case|pack|box|kit|carton)$/;
  if (multi && Number(multi[1]) > 0 && !outer.test(singular(multi[2])) && singular(multi[2]) === singular(usageUnit)) {
    return Number(multi[1]);
  }
  return null;
}

function cogsUnitCost(p) {
  const costUnit = p.cost_unit || p.usage_unit;
  const sameUnit = normalizeUnit(costUnit) === normalizeUnit(p.usage_unit);
  const bothMeasured = convertToOz(1, costUnit) != null && convertToOz(1, p.usage_unit) != null;
  const usable = p.cost_per_unit != null && (sameUnit || bothMeasured);
  const unitLine = (withCostPerUnit) => costLineFromUsage({
    ...p, ...(withCostPerUnit ? {} : { cost_per_unit: null }), usage_amount: 1, usage_per_1000sf: null, notes: '',
  }, 0);
  for (const line of usable ? [unitLine(true), unitLine(false)] : [unitLine(false)]) {
    if (!line.warning && Number.isFinite(line.cost) && line.cost > 0) return line.cost;
  }
  const price = parseFloat(p.best_price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const count = packCountForUsage(p.container_size, p.usage_unit);
  if (count) return price / count;
  if (CONTAINER_USAGE_UNITS.has(String(p.usage_unit || '').trim().toLowerCase())) return price;
  return null;
}

function cogsLineForUsage(p) {
  const base = parseFloat(p.usage_amount || 0) || 0;
  const rate = parseFloat(p.usage_per_1000sf || 0) || 0;
  const unit = p.usage_unit || '';
  const n = (x) => Number(x.toFixed(4));
  const $ = (x) => `$${x.toFixed(2)}`;
  const head = `- ${p.product_name} (${p.active_ingredient || 'n/a'}):`;
  const notes = String(p.notes || '');
  const kind = rate <= 0 ? 'flat'
    : notes.includes('[usage:base_plus_per_1000]') ? 'base_plus'
      : notes.includes('[usage:max_base_or_per_1000]') ? 'max' : 'area';
  const amount = kind === 'flat' ? `${p.usage_amount || '?'} ${unit}`
    : kind === 'base_plus' ? `${n(base)} ${unit} + ${n(rate)} ${unit} per 1,000 sq ft`
      : kind === 'max' ? `greater of ${n(base)} ${unit} or ${n(rate)} ${unit} per 1,000 sq ft`
        : `${n(rate)} ${unit} per 1,000 sq ft`;
  const unitCost = cogsUnitCost(p);
  if (unitCost == null) return { term: null, line: `${head} ${amount} — cost unavailable (no normalized price)` };
  const at = `@ ${$(unitCost)}/${unit || 'unit'}`;
  const fixed = base * unitCost;
  const per1000 = rate * unitCost;
  if (kind === 'flat') return { term: { fixed, per1000: 0 }, line: `${head} ${amount} ${at} = ${$(fixed)}` };
  if (kind === 'base_plus') return { term: { fixed, per1000 }, line: `${head} ${amount} ${at} = ${$(fixed)} + ${$(per1000)} per 1,000 sq ft` };
  if (kind === 'max') return { term: { floor: fixed, per1000 }, line: `${head} ${amount} ${at} = greater of ${$(fixed)} or ${$(per1000)} per 1,000 sq ft` };
  return { term: { fixed: 0, per1000 }, line: `${head} ${amount} ${at} = ${$(per1000)} per 1,000 sq ft` };
}

function cogsTotalLine(terms) {
  const $ = (x) => `$${x.toFixed(2)}`;
  let fixed = 0;
  let per1000 = 0;
  const maxes = [];
  let missing = 0;
  for (const t of terms) {
    if (!t) { missing++; continue; }
    if (t.floor != null) { maxes.push(t); continue; }
    fixed += t.fixed;
    per1000 += t.per1000;
  }
  const parts = [];
  if (fixed > 0 || (per1000 === 0 && maxes.length === 0)) parts.push($(fixed));
  if (per1000 > 0) parts.push(`${$(per1000)} per 1,000 sq ft`);
  for (const m of maxes) parts.push(`the greater of ${$(m.floor)} or ${$(m.per1000)} per 1,000 sq ft`);
  const suffix = missing ? ` (excludes ${missing} product${missing === 1 ? '' : 's'} with no normalized price)` : '';
  return `Total COGS per application: ${parts.join(' + ')}${suffix}`;
}

function formatCogsEntryContent(serviceType, products) {
  const lines = [`**${serviceType} — Cost of Goods**\n`];
  const terms = [];
  for (const p of products) {
    const c = cogsLineForUsage(p);
    terms.push(c.term);
    lines.push(c.line);
  }
  lines.push(`\n${cogsTotalLine(terms)}`);
  return lines.join('\n');
}

// Product catalog specs — NEVER includes vendor price or supplier names
// (owner ruling 2026-11-04).
function formatProductCatalogContent(p, { includeCategory = false } = {}) {
  const lines = [`**${p.name}**`];
  if (includeCategory && p.category) lines.push(`Category: ${p.category}`);
  const fields = [
    ['Active Ingredient', p.active_ingredient],
    ['MOA Group', p.moa_group],
    ['Formulation', p.formulation],
    ['Container', p.container_size],
    ['Default Rate', p.default_rate ? `${p.default_rate} ${p.default_unit || ''}` : ''],
    ['Signal Word', p.signal_word],
    ['REI', p.rei_hours ? `${p.rei_hours} hours` : ''],
    ['Rain-Free', p.rain_free_hours ? `${p.rain_free_hours} hours` : ''],
    ['Max Wind', p.max_wind_mph ? `${p.max_wind_mph} mph` : ''],
  ];
  for (const [label, value] of fields) {
    if (value) lines.push(`${label}: ${value}`);
  }
  if (p.restricted_use) lines.push('⚠ RESTRICTED USE PRODUCT');
  if (p.pollinator_precautions) lines.push(`🐝 Pollinator: ${p.pollinator_precautions}`);
  if (p.compatibility_notes) lines.push(`Compatibility: ${p.compatibility_notes}`);
  return lines.join('\n');
}

function formatPricingEngineContent(constants) {
  const { PEST, SPECIALTY, PROPERTY_TYPE_ADJ, WAVEGUARD, LAWN_TIERS, LAWN_PRICING_V2 } = constants;
  const signed = (n) => (n > 0 ? `+$${n}` : n < 0 ? `-$${Math.abs(n)}` : '$0');
  const adj = PEST.additionalAdjustments || {};
  const roachTierText = (rows) => (rows || []).map((r) => `$${r.price}`).join('/');
  const curve = PEST.frequencyDiscounts?.v2 || {};
  const tierPct = (t) => `${Math.round(((WAVEGUARD.tiers?.[t]?.discount) || 0) * 100)}%`;

  return [
    '**Pest Control Pricing**',
    `Base price: $${PEST.base}/visit | Floor: $${PEST.floor}`,
    '',
    'Footprint modifiers (interpolated):',
    (PEST.footprintBrackets || []).map((b) => `${b.sqft.toLocaleString()}sf: ${signed(b.adj)}`).join(' | '),
    `Above ${PEST.aboveTableStartSqFt.toLocaleString()}sf (new quotes): +$${PEST.aboveTablePer1000}/visit per 1,000 sf on the quarterly price, pro-rated, no cap`,
    '',
    'Property features:',
    `Pool cage: small ${signed(adj.poolCageSmall)} | medium ${signed(adj.poolCageMedium)} | large ${signed(adj.poolCageLarge)} | oversized ${signed(adj.poolCageOversized)} | Pool (no cage): ${signed(adj.poolNoCage)}`,
    `Shrubs: light ${signed(adj.shrubs_light)} | moderate ${signed(adj.shrubs_moderate)} | heavy ${signed(adj.shrubs_heavy)} | Landscape: simple ${signed(adj.complexity_simple)} | moderate ${signed(adj.complexity_moderate)} | complex ${signed(adj.complexity_complex)}`,
    `Near water: ${signed(adj.nearWater)} | Indoor service: ${signed(adj.indoor)} | Attached garage: ${signed(adj.attachedGarage)}`,
    '',
    `Property type: Townhome end ${signed(PROPERTY_TYPE_ADJ.townhome_end)} | Townhome interior ${signed(PROPERTY_TYPE_ADJ.townhome_interior)} | Duplex ${signed(PROPERTY_TYPE_ADJ.duplex)} | Condo ground ${signed(PROPERTY_TYPE_ADJ.condo_ground)} | Condo upper ${signed(PROPERTY_TYPE_ADJ.condo_upper)}`,
    '',
    `Per-visit cadence multipliers (v2, LIVE default): Quarterly ${curve.quarterly}x | Bi-Monthly ${curve.bimonthly}x | Monthly ${curve.monthly}x`,
    '(v1 0.85/0.70 is RETIRED — replay-only for estimates sold under it; never quote v1 prices on new estimates)',
    `Roach: recurring roach percentages are retired. Recurring pest with native roach adds a one-time ${PEST.pestInitialRoach?.display?.regular?.name || 'Cockroach Treatment Service'} (${roachTierText(PEST.pestInitialRoach?.regular)}); German adds ${PEST.pestInitialRoach?.display?.german?.name || 'German Cockroach Treatment'} (${roachTierText(PEST.pestInitialRoach?.german)}). These first-visit fees are not waived with annual prepay and do not receive the recurring-customer one-time discount. A standalone cockroach treatment is $${SPECIALTY.germanRoach.price} for a home, ${SPECIALTY.germanRoach.visits} visits, any roach | WaveGuard Membership: flat $${PEST.initialFee} (waived with annual prepay)`,
    '',
    `WaveGuard tiers: Bronze ${tierPct('bronze')} | Silver ${tierPct('silver')} | Gold ${tierPct('gold')} | Platinum ${tierPct('platinum')}`,
    'Tier qualification: 1 service = Bronze | 2 = Silver | 3 = Gold | 4+ = Platinum',
    '',
    '**Lawn Care Pricing**',
    `Version: ${LAWN_PRICING_V2?.pricingVersion || 'LAWN_PRICING_V2'} — market bracket table (turf sqft × tier), DB-authoritative via lawn_pricing_brackets`,
    'One lawn price (new quotes): a St. Augustine, Bermuda or Zoysia plan prices from the St. Augustine rows; Bahia keeps its own rows. A quote made before the rule keeps the rows of its own grass. Grass type still picks the program and the products.',
    `Tiers: ${Object.values(LAWN_TIERS || {}).map((t) => `${t.label}${t.hidden ? ' (retired/hidden)' : ''}`).join(' | ')}`,
    ...lawnTrackKnowledgeLines(),
    'Turf area: fixed hardscape (800sf base + 3% excess) + complexity scoring + smoothed turf factor',
  ].join('\n');
}

function companyFactCodeSourceId(line) {
  const hash = crypto.createHash('sha256').update(cleanText(line), 'utf8').digest('hex').slice(0, 12);
  return `code-${hash}`;
}

function companyFactCodeTitle(line) {
  const trimmed = cleanText(line);
  const colon = trimmed.indexOf(':');
  if (colon > 1 && colon <= 36) {
    const label = trimmed.slice(0, colon).trim();
    if (label && !/[.!?]/.test(label)) return `Company Fact — ${label}`;
  }
  return 'Company Fact';
}

function currentCodeCompanyFactIds() {
  const { COMPANY_FACTS } = require('../sms-company-facts');
  return new Set(COMPANY_FACTS.map((line) => companyFactCodeSourceId(line)));
}

// Fail-closed live lookup of approved bank fact IDs. Returns an empty Set on
// error so retired or unverified bank facts are never served after a DB blip.
async function loadLiveBankFactIds({ dbi } = {}) {
  const logger = require('../logger');
  const { readVerifiedFacts } = require('../company-facts-bank');
  try {
    const { facts } = await readVerifiedFacts(dbi ? { dbi } : {});
    return new Set(facts.map((f) => String(f.id)));
  } catch (err) {
    logger.warn(`[knowledge-index] company_facts bank revalidation failed (fail-closed): ${err.message}`);
    return new Set();
  }
}

async function isLiveCompanyFactId(sourceId, opts = {}) {
  const id = String(sourceId || '');
  if (id.startsWith('code-')) return currentCodeCompanyFactIds().has(id);
  if (id.startsWith('bank-')) {
    const bankId = id.slice('bank-'.length);
    if (!bankId) return false;
    const liveIds = await loadLiveBankFactIds(opts);
    return liveIds.has(bankId);
  }
  return false;
}

// Drop retired or unverified company_facts hits before callers slice to limit.
// Zero extra DB queries when no bank-* candidate is in the list.
async function filterLiveCompanyFactDocs(docs, opts = {}) {
  if (!Array.isArray(docs) || !docs.length) return [];
  const hasCompanyFacts = docs.some((d) => d && d.source === 'company_facts');
  if (!hasCompanyFacts) return docs;

  const codeIds = currentCodeCompanyFactIds();
  const hasBank = docs.some((d) => d && d.source === 'company_facts' && String(d.sourceId || '').startsWith('bank-'));
  const liveBankIds = hasBank ? await loadLiveBankFactIds(opts) : null;

  return docs.filter((d) => {
    if (!d || d.source !== 'company_facts') return true;
    const id = String(d.sourceId || '');
    if (id.startsWith('code-')) return codeIds.has(id);
    if (id.startsWith('bank-')) return Boolean(liveBankIds && liveBankIds.has(id.slice('bank-'.length)));
    return false;
  });
}

module.exports = {
  slugify,
  packCountForUsage,
  cogsUnitCost,
  cogsLineForUsage,
  cogsTotalLine,
  formatCogsEntryContent,
  formatProductCatalogContent,
  formatPricingEngineContent,
  companyFactCodeSourceId,
  companyFactCodeTitle,
  isLiveCompanyFactId,
  filterLiveCompanyFactDocs,
};
