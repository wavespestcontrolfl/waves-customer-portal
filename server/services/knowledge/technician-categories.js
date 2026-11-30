// Technician knowledge visibility guard and projection (owner rulings
// 2026-11-04 & 2026-11-29: explicit fail-closed `visible_to_techs = true`
// opt-in, plus vendor-price line and dollar-token stripping as defense in depth).
const { stripPriceTokensFromText } = require('../protocol-reader');
const { isTechnicianRequest } = require('../technician-visit-scope');

// Legacy field-category list kept for reference and UI suggestions; runtime
// access control is strictly governed by `visible_to_techs === true`.
const TECHNICIAN_KNOWLEDGE_CATEGORIES = Object.freeze([
  'protocols', 'chemicals', 'products', 'compliance', 'equipment', 'pests', 'turf',
]);

// The audience marker a route puts on the context it hands to WikiQA. The
// source keeps a technician on the staff side of the customer-audience gate.
// Null for an admin, so an admin call keeps its exact context.
const TECHNICIAN_AUDIENCE = 'technician';

const knowledgeAudience = (req) => (isTechnicianRequest(req)
  ? { audience: TECHNICIAN_AUDIENCE, source: 'tech_field' }
  : null);
const isTechnicianAudience = (context) => context?.audience === TECHNICIAN_AUDIENCE;

// Apply fail-closed technician visibility predicate to a knowledge_base query.
// Uses an exact literal prefix check (not LIKE) so `_` is never treated as a
// SQL single-character wildcard blocking `wiki/protocols/...` articles.
function applyTechnicianKbScope(queryBuilder) {
  return queryBuilder
    .where('visible_to_techs', true)
    .whereRaw('active IS NOT FALSE')
    .whereRaw("(status = 'active' OR status IS NULL)")
    .whereRaw("LEFT(COALESCE(path, ''), 6) <> 'wiki/_'");
}

// "Best Price: $X (<vendor>)" lines written by the legacy sync before the
// owner's 2026-11-04 ruling; the price-token strip alone would leave the vendor name.
const VENDOR_PRICE_LINE = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?best price(?:\*\*)?[ \t]*:.*(?:\r?\n|$)/gim;

function technicianText(value) {
  if (typeof value !== 'string') return value;
  return stripPriceTokensFromText(value.replace(VENDOR_PRICE_LINE, ''));
}

const TEXT_FIELDS = ['title', 'summary', 'content', 'snippet'];
// Columns derived from the stored text. search_vector is the tsvector
// PostgreSQL builds from the original title and content: its lexemes keep
// the price numbers and vendor names the text strip removes.
const WITHHELD_FIELDS = ['search_vector'];

// One row for a technician: null unless explicitly marked visible_to_techs === true,
// active, and not an internal wiki/_* summary. Vendor price lines and dollar tokens
// are always stripped and search_vector withheld as defense in depth.
function technicianKnowledgeRow(row) {
  if (!row || row.visible_to_techs !== true) return null;
  if (row.active === false) return null;
  if (row.status != null && row.status !== 'active') return null;
  if (String(row.path || '').startsWith('wiki/_')) return null;
  const out = { ...row };
  for (const field of WITHHELD_FIELDS) delete out[field];
  for (const field of TEXT_FIELDS) {
    if (field in out) out[field] = technicianText(out[field]);
  }
  return out;
}

const technicianKnowledgeRows = (rows) => (rows || []).map(technicianKnowledgeRow).filter(Boolean);

module.exports = {
  TECHNICIAN_KNOWLEDGE_CATEGORIES,
  TECHNICIAN_AUDIENCE,
  knowledgeAudience,
  isTechnicianAudience,
  applyTechnicianKbScope,
  technicianText,
  technicianKnowledgeRow,
  technicianKnowledgeRows,
};
