/**
 * Which services use each product, worked out from the protocols themselves (owner 2026-12-24), so there is no second list
 * to keep: the same reading of a protocol visit the Job Card shows. READ ONLY.
 *
 * A product no protocol names falls back to the visits it was recorded on in the last year.
 */
const db = require('../models/db');
const protocols = require('../config/protocols.json');
const { lawnProtocols } = require('./lawn-program');
const { protocolVisitProductIds, loadCatalog } = require('./job-card');
const { GEAR, VISIT_GEAR } = require('./visit-gear');
const { yieldToLoop } = require('../utils/yield-to-loop');

// The words staff say. A program with no name here treats nothing (an assessment, a mechanical job).
const PROGRAM_NAMES = {
  lawn: 'lawn care', tree_shrub: 'tree and shrub', palm_injection: 'palm injection', pest: 'pest control', cockroach: 'cockroach',
  flea: 'flea', bed_bug: 'bed bug', bee_wasp: 'bee and wasp', mosquito: 'mosquito', mosquito_misting: 'mosquito misting',
  rodent: 'rodent', termite: 'termite', area_addon: 'yard add-ons', bed_weeds: 'bed weeds',
};

const visitsOf = (key) => (key === 'lawn' ? Object.values(lawnProtocols() || {}).flatMap((track) => track.visits || []) : protocols[key]?.visits || []);

/** Product id -> the names of the programs whose protocol names it. Every product read has an entry, empty when none does.
 * Reads every visit of every program, so it pauses between visits for the requests that wait. */
async function protocolServices(catalog) {
  const found = new Map(catalog.map((product) => [String(product.id), []]));
  for (const [key, name] of Object.entries(PROGRAM_NAMES)) {
    const ids = new Set();
    for (const visit of visitsOf(key)) {
      for (const id of protocolVisitProductIds(visit, catalog)) ids.add(id);
      await yieldToLoop();
    }
    for (const id of ids) found.get(id)?.push(name);
  }
  // A stocked item a visit brings as gear (visit-gear.js: rat traps, the attractant) belongs to that service too.
  const byName = new Map(catalog.map((product) => [product.name.toLowerCase(), String(product.id)]));
  for (const [visit, { keys }] of Object.entries(VISIT_GEAR)) {
    const name = PROGRAM_NAMES[visit.split('/')[0]];
    for (const key of keys) {
      const names = found.get(byName.get(GEAR[key].machine?.toLowerCase()));
      if (name && names && !names.includes(name)) names.push(name);
    }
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
 * protocol names the product. No entry, so nothing is claimed, for a product a technician cannot pick and for a supply every
 * visit leaves (a yard sign).
 */
async function servicesForProducts(productIds, { conn = db } = {}) {
  const named = await protocolServices(await loadCatalog(conn));
  const supplies = new Set(await conn('products_catalog').whereIn('id', productIds).where('per_completion_usage', '>', 0).pluck('id'));
  const ids = productIds.map(String).filter((id) => named.has(id) && !supplies.has(id));
  const recorded = await recordedServices(ids.filter((id) => !named.get(id).length), conn);
  return new Map(ids.map((id) => [id, { protocol: named.get(id), recorded: recorded.get(id) || [] }]));
}

module.exports = { servicesForProducts };
