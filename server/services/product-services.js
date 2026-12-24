/**
 * Which services use each product, worked out from the protocols themselves (owner 2026-12-24), so there is no second list
 * to keep: the same reading of a protocol visit the Job Card shows. READ ONLY.
 *
 * A product no protocol names falls back to the visits it was recorded on in the last year.
 */
const db = require('../models/db');
const protocols = require('../config/protocols.json');
const { lawnProtocols } = require('./lawn-program');
const { protocolVisitLines, loadCatalog } = require('./job-card');

// The words staff say. A program with no name here treats nothing (an assessment, a mechanical job).
const PROGRAM_NAMES = {
  lawn: 'lawn care', tree_shrub: 'tree and shrub', palm_injection: 'palm injection', pest: 'pest control', cockroach: 'cockroach',
  flea: 'flea', bed_bug: 'bed bug', bee_wasp: 'bee and wasp', mosquito: 'mosquito', mosquito_misting: 'mosquito misting',
  rodent: 'rodent', termite: 'termite', area_addon: 'yard add-ons',
};

const visitsOf = (key) => (key === 'lawn' ? Object.values(lawnProtocols() || {}).flatMap((track) => track.visits || []) : protocols[key]?.visits || []);

/** Product id -> the names of the programs whose protocol names it. Every product read has an entry, empty when none does. */
function protocolServices(catalog) {
  const found = new Map(catalog.map((product) => [String(product.id), []]));
  for (const [key, name] of Object.entries(PROGRAM_NAMES)) {
    const ids = new Set(visitsOf(key).flatMap((visit) => protocolVisitLines(visit, catalog)).map((line) => String(line.product.id)));
    for (const id of ids) found.get(id).push(name);
  }
  return found;
}

async function recordedServices(ids, conn) {
  const rows = ids.length ? await conn('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id')
    .whereIn('sp.product_id', ids).whereNotNull('sr.service_type').whereRaw("sp.created_at > now() - interval '1 year'")
    .groupBy('sp.product_id', 'sr.service_type').orderByRaw('count(*) desc, sr.service_type')
    .select('sp.product_id', 'sr.service_type') : [];
  const found = new Map();
  for (const row of rows) found.set(String(row.product_id), [...(found.get(String(row.product_id)) || []), row.service_type]);
  return found;
}

/**
 * Product id -> { protocol: [program names], recorded: [service names] }, for the ids asked. `recorded` is read only where no
 * protocol names the product. A product a technician cannot pick is not read, so it has no entry: nothing is claimed of it.
 */
async function servicesForProducts(productIds, { conn = db } = {}) {
  const named = protocolServices(await loadCatalog(conn));
  const ids = productIds.map(String).filter((id) => named.has(id));
  const recorded = await recordedServices(ids.filter((id) => !named.get(id).length), conn);
  return new Map(ids.map((id) => [id, { protocol: named.get(id), recorded: recorded.get(id) || [] }]));
}

module.exports = { servicesForProducts, protocolServices };
