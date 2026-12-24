/**
 * purchase-receipts/siteone-tech-attribution.js — deterministic $0 technician
 * attribution for SiteOne restock receipts.
 *
 * Resolution order (fail closed — never guess when ambiguous):
 *   1. Purchase order (`purchaseOrder`): if the PO matches a SiteOne
 *      vendor_orders or product_restock_requests row carrying a unique
 *      technician UUID whose technician is active, return that UUID.
 *   2. Branch (`branchNumber` / `branchName`): match against active
 *      technicians' `technicians.supply_store` (exact store number token like
 *      "#238" / "238", or normalized city/branch phrase like "sarasota" /
 *      "lakewood ranch"). Return ONLY when there is a UNIQUE active technician
 *      match (0 or 2+ matches -> null).
 */
const db = require('../../models/db');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAVES_PO_RE = /^waves-([0-9a-f]{8})$/i;
const PREFIXED_STORE_NUM_RE = /(?:#|\b(?:branch|store|loc(?:ation)?|no\.?|num(?:ber)?)\s*#?\s*)0*(\d{1,5})\b/gi;
const STANDALONE_STORE_NUM_RE = /^\s*#?0*(\d{1,5})\s*$/;
const TRAILING_STORE_NUM_RE = /(?:[\s\-–—(/])0*(\d{2,4})\s*\)?\s*$/;
const EXPLICIT_NUM_TOKEN_RE = /0*(\d{1,5})/g;
const GENERIC_BRANCH_WORDS = new Set([
  'siteone', 'site', 'one', 'landscape', 'supply', 'llc', 'inc', 'co', 'corp',
  'branch', 'store', 'location', 'loc', 'fl', 'florida', 'center', 'nursery',
  'wholesale', 'no', 'num', 'number',
]);

function normalizeUuid(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parseJsonObject(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isActiveTech(tech) {
  if (!tech || !tech.id) return false;
  if (tech.employment_status !== undefined && tech.employment_status !== null && tech.employment_status !== 'active') {
    return false;
  }
  if (tech.active !== undefined && tech.active !== null && tech.active === false) {
    return false;
  }
  return true;
}

function extractStoreNumbersFromText(text) {
  const nums = new Set();
  if (typeof text !== 'string' || !text.trim()) return nums;
  const trimmed = text.trim();
  const standalone = STANDALONE_STORE_NUM_RE.exec(trimmed);
  if (standalone) nums.add(standalone[1]);
  for (const match of trimmed.matchAll(PREFIXED_STORE_NUM_RE)) {
    nums.add(match[1]);
  }
  const trailing = TRAILING_STORE_NUM_RE.exec(trimmed);
  if (trailing) nums.add(trailing[1]);
  return nums;
}

function extractExplicitBranchNumbers(branchNumber) {
  const nums = new Set();
  const raw = typeof branchNumber === 'string'
    ? branchNumber.trim()
    : (typeof branchNumber === 'number' && Number.isFinite(branchNumber) ? String(branchNumber).trim() : '');
  if (!raw) return nums;
  for (const match of raw.matchAll(EXPLICIT_NUM_TOKEN_RE)) {
    nums.add(match[1]);
  }
  return nums;
}

function normalizeBranchPhrase(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const cleaned = text
    .toLowerCase()
    .replace(PREFIXED_STORE_NUM_RE, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const words = cleaned
    .split(/\s+/)
    .filter((word) => word && !GENERIC_BRANCH_WORDS.has(word) && !/^\d+$/.test(word));
  return words.join(' ');
}

function containsWholePhrase(haystack, needle) {
  if (!haystack || !needle || needle.length < 3) return false;
  if (haystack === needle) return true;
  return (` ${haystack} `).includes(` ${needle} `);
}

function branchPhrasesMatch(a, b) {
  return containsWholePhrase(a, b) || containsWholePhrase(b, a);
}

function hasSharedNumber(a, b) {
  for (const num of a) {
    if (b.has(num)) return true;
  }
  return false;
}

/**
 * Pure matcher: resolves a unique active technician from `techs` whose
 * `supply_store` matches `branchNumber` or `branchName`.
 * Returns the unique technician's `id` or `null` when 0 or 2+ match.
 */
function matchSupplyStoreTechnician(techs, { branchName = null, branchNumber = null } = {}) {
  if (!Array.isArray(techs) || !techs.length) return null;
  const invoiceNums = new Set([
    ...extractExplicitBranchNumbers(branchNumber),
    ...extractStoreNumbersFromText(branchName),
  ]);
  const invoicePhrase = normalizeBranchPhrase(branchName);
  if (!invoiceNums.size && invoicePhrase.length < 3) return null;

  const activeCandidates = techs
    .filter((tech) => isActiveTech(tech) && typeof tech.supply_store === 'string' && tech.supply_store.trim())
    .map((tech) => ({
      id: tech.id,
      nums: extractStoreNumbersFromText(tech.supply_store),
      phrase: normalizeBranchPhrase(tech.supply_store),
    }));
  if (!activeCandidates.length) return null;

  // Store-number matching takes precedence when invoice carries a store number.
  if (invoiceNums.size) {
    const numberMatches = activeCandidates.filter((c) => hasSharedNumber(invoiceNums, c.nums));
    if (numberMatches.length > 1) return null;
    if (numberMatches.length === 1) {
      const matched = numberMatches[0];
      // If another active tech has NO store number on supply_store yet matches the same
      // branch/city name, treat it as ambiguous instead of guessing.
      const unnumberedConflict = invoicePhrase.length >= 3 && activeCandidates.some(
        (c) => c.id !== matched.id && !c.nums.size && branchPhrasesMatch(invoicePhrase, c.phrase),
      );
      return unnumberedConflict ? null : matched.id;
    }
  }

  if (invoicePhrase.length < 3) return null;

  // Fallback to normalized branch/city phrase match. A technician carrying an explicit
  // DIFFERENT store number than the invoice's explicit store number is excluded.
  const phraseMatches = activeCandidates.filter((c) => {
    if (invoiceNums.size && c.nums.size && !hasSharedNumber(invoiceNums, c.nums)) return false;
    return branchPhrasesMatch(invoicePhrase, c.phrase);
  });
  return phraseMatches.length === 1 ? phraseMatches[0].id : null;
}

function techIdFromPayload(obj) {
  const parsed = parseJsonObject(obj);
  if (!parsed) return null;
  return normalizeUuid(
    parsed.technicianId
    || parsed.technician_id
    || parsed.forTechnicianId
    || parsed.for_technician_id
    || null,
  );
}

function extractTechIdFromRow(row) {
  return normalizeUuid(row.technician_id)
    || techIdFromPayload(row.request_metadata)
    || techIdFromPayload(row.metadata)
    || techIdFromPayload(row.request_payload)
    || techIdFromPayload(row.evidence)
    || null;
}

// The product's own lines decide when the order has any: one PO can hold office lines and technicians' lines.
function pickUniqueTechId(rows, productId) {
  const own = productId ? rows.filter((row) => String(row.product_id || '') === String(productId)) : [];
  const annotated = (own.length ? own : rows)
    .map((row) => ({ techId: extractTechIdFromRow(row) }))
    .filter((entry) => entry.techId);
  // The office's product on a PO that also has a technician's: nobody's, so the branch does not get to name one.
  if (!annotated.length) return { status: rows.some(extractTechIdFromRow) ? 'ambiguous' : 'none', techId: null };
  const unique = [...new Set(annotated.map((entry) => entry.techId))];
  if (unique.length === 1) return { status: 'unique', techId: unique[0] };
  return { status: 'ambiguous', techId: null };
}

async function resolveByPurchaseOrder(purchaseOrder, productId, conn) {
  const po = typeof purchaseOrder === 'string' ? purchaseOrder.trim() : '';
  if (!po) return { status: 'none', techId: null };
  const poLower = po.toLowerCase();
  const wavesMatch = WAVES_PO_RE.exec(po);
  const ledgerPrefix = wavesMatch ? wavesMatch[1].toLowerCase() : null;

  const orderRows = await conn('vendor_orders as vo')
    .leftJoin('product_restock_requests as r', 'r.id', 'vo.restock_request_id')
    .where('vo.adapter', 'siteone')
    .where(function matchPo() {
      this.whereRaw("LOWER(BTRIM(COALESCE(vo.request_payload->>'poNumber', ''))) = ?", [poLower])
        .orWhereRaw("LOWER(BTRIM(COALESCE(vo.evidence->>'poNumber', ''))) = ?", [poLower]);
      if (ledgerPrefix) {
        this.orWhereRaw("LOWER(LEFT(REPLACE(vo.id::text, '-', ''), 8)) = ?", [ledgerPrefix]);
      }
    })
    .select(
      'vo.request_payload',
      'vo.evidence',
      'r.product_id',
      'r.metadata as request_metadata',
    );

  const requestRows = await conn('product_restock_requests as r')
    .whereRaw(
      "LOWER(BTRIM(COALESCE(r.metadata->>'purchaseOrder', r.metadata->>'poNumber', r.metadata->>'purchase_order', ''))) = ?",
      [poLower],
    )
    .select('r.product_id', 'r.metadata');

  const picked = pickUniqueTechId([...orderRows, ...requestRows], productId);
  if (picked.status !== 'unique') return picked;

  const tech = await conn('technicians')
    .where({ id: picked.techId, employment_status: 'active' })
    .where((q) => q.where('active', true).orWhereNull('active'))
    .first('id');
  return tech ? { status: 'unique', techId: tech.id } : { status: 'none', techId: null };
}

/**
 * Deterministic $0 DB + pure resolver for SiteOne receipt technician attribution.
 * Returns an active technician UUID or null (never guesses).
 */
async function resolveSiteOneTechnician({ purchaseOrder = null, branchName = null, branchNumber = null, productId = null } = {}, conn = db) {
  const hasPo = typeof purchaseOrder === 'string' && purchaseOrder.trim().length > 0;
  const hasBranch = (typeof branchName === 'string' && branchName.trim().length > 0)
    || (typeof branchNumber === 'string' && branchNumber.trim().length > 0)
    || (typeof branchNumber === 'number' && Number.isFinite(branchNumber));
  if (!hasPo && !hasBranch) return null;

  if (hasPo) {
    const byPo = await resolveByPurchaseOrder(purchaseOrder, productId, conn);
    if (byPo.status === 'unique') return byPo.techId;
    if (byPo.status === 'ambiguous') return null;
  }

  if (!hasBranch) return null;

  const techs = await conn('technicians')
    .where({ employment_status: 'active' })
    .where((q) => q.where('active', true).orWhereNull('active'))
    .whereNotNull('supply_store')
    .select('id', 'name', 'supply_store', 'employment_status', 'active');
  return matchSupplyStoreTechnician(techs, { branchName, branchNumber });
}

module.exports = {
  matchSupplyStoreTechnician,
  resolveSiteOneTechnician,
  extractStoreNumbersFromText,
  normalizeBranchPhrase,
  branchPhrasesMatch,
};
