'use strict';

// Which products still need a label or a safety sheet (owner 2026-12-27). The Inventory list filters by the SQL
// rule, its count uses the same one, and each row's words come from missingDocuments: the two must agree.
// Supplies (yard signs, bottles, motor oil) and products no longer active are never listed. A snap trap holds no chemical, so its maker
// prints no safety sheet (29 CFR 1910.1200, an article) and none is asked for.
const DOCUMENTS = [
  { column: 'label_url', missing: 'No label', except: null },
  { column: 'sds_url', missing: 'No safety sheet', except: 'snap trap' },
];
const LINK_MAX = 500; // products_catalog.label_url and sds_url

const MISSING_DOCUMENTS_SQL = `(active IS NOT FALSE AND LOWER(BTRIM(COALESCE(category, ''))) <> 'supplies' AND (${
  DOCUMENTS.map(({ column, except }) => `(BTRIM(COALESCE(${column}, '')) = ''${except ? ` AND LOWER(COALESCE(name, '')) NOT LIKE '%${except}%'` : ''})`).join(' OR ')}))`;

const text = (value) => String(value ?? '').trim();

function missingDocuments(product) {
  if (product.active === false || text(product.category).toLowerCase() === 'supplies') return [];
  const name = text(product.name).toLowerCase();
  return DOCUMENTS.filter(({ column, except }) => !text(product[column]) && !(except && name.includes(except))).map(({ missing }) => missing);
}

/** A pasted link as it is saved, or null for a blank. One the portal could never open is refused (400). */
function documentLink(value, name) {
  const link = text(value);
  if (link && (link.length > LINK_MAX || !/^https:\/\/[^\s/]+\.[^\s]+$/i.test(link))) {
    throw Object.assign(new Error(`${name} link must start with https:// and be at most ${LINK_MAX} characters.`), { statusCode: 400, isOperational: true });
  }
  return link || null;
}

module.exports = { MISSING_DOCUMENTS_SQL, missingDocuments, documentLink };
