/**
 * Endow G2 joins Inventory as Heritage G's generic (owner 2027-01-01: "let's add endow G2 in inventory").
 *
 * The same active at the same strength (azoxystrobin 0.31%), the same 2 to 4 lb per 1,000 sq ft, and home lawns are on the label
 * (EPA 60063-76, label and safety sheet read 2027-01-01). No stock, no price and nothing bought: no store's delivered price is proven.
 * So the pair waits as off for its price (owner 2026-12-28: a generic is used only when it costs less). The weekly price check still
 * asks about it. Florida's registration could not be read, and the row says so.
 *
 * The row stays internal: not public, not on the bid list, not approved for reports. A product or pair the office already added is left
 * alone. down() is a no-op: the row is admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20270101050000';
const READ_AT = '2027-01-01T00:00:00.000Z';
const READ_BY = 'label-check-2027-01-01';
const BRAND = { name: 'Heritage G', epa: '100-1323' };
const LABEL = 'https://www.cdms.net/ldat/ld4H9003.pdf';

const WATERING = {
  mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24, verified_at: READ_AT, verified_by: READ_BY,
  label_note: 'Other diseases: no label line. Owner: 0.25 inch within 24 hours (granular).',
  by_target: [
    { mode: 'water_in', match: ['fairy ring'], label_window: 'directs', water_in_inches: 0.5, water_in_by_hours: 24,
      label_note: 'Label: "Irrigate with at least 0.5 inches water within 24 hours after application if rainfall is not expected."' },
    { mode: 'water_in', match: ['root dysfunction'], label_window: 'directs', water_in_inches: 0.2, water_in_by_hours: 24,
      label_note: 'Label: "Irrigate with 0.1 to 0.2 inches within 24 hours after application to facilitate movement into the root zone."' },
  ],
};

const ROW = {
  name: 'Endow G2', category: 'fungicide', active_ingredient: 'Azoxystrobin 0.31%', epa_reg_number: '60063-76', manufacturer: 'Sipcam Agro USA, Inc.',
  product_type: 'pesticide', signal_word: 'Caution', moa_group: 'Group 11', frac_group: '11', formulation: 'granular', container_size: '30 lb', unit_size_oz: 480,
  inventory_unit: 'lb', default_unit: 'lb', rate_unit: 'lb', min_label_rate_per_1000: 2, max_label_rate_per_1000: 4, max_annual_per_1000: 37,
  service_lines: JSON.stringify(['lawn']), target_pests: JSON.stringify(['Large patch', 'Brown patch', 'Gray leaf spot', 'Take-all', 'Fairy ring']),
  mixing_instructions: 'Spread dry, 2 to 4 lb per 1,000 sq ft every 14 to 28 days. Take-all: every 28 days.',
  burn_or_site_warning: 'Keep granules, and any spreader that held them, away from apple trees.',
  ppe_text: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks.',
  reentry_text: 'Keep people and pets off treated turf until the application is complete.',
  reentry_summary: 'Stay off treated areas until the application is complete.',
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until the application is complete.',
  service_report_summary: 'A fungicide that protects turf and plants from fungal disease; it is absorbed into or coats the plant tissue to stop disease organisms from establishing and spreading.',
  post_application_watering: JSON.stringify(WATERING),
  label_url: LABEL, label_source_url: LABEL, label_version: 'EPA PPLS 060063-00076-20240321.pdf', sds_url: 'https://www.cdms.net/ldat/mp4H9002.pdf',
  label_source_note: 'Same active and strength as Heritage G, at the same rates. Home lawns are on the label. Max 37 lb per 1,000 sq ft and 9 applications a year, no more than 3 in a row. Does not control dollar spot. Florida registration not checked: the state look-up could not be read. Check it before buying.',
  label_verified_at: READ_AT, label_verified_by: READ_BY,
  active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function addProduct(knex) {
  const existing = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [ROW.name]).orWhere({ epa_reg_number: ROW.epa_reg_number }).first('id', 'name');
  if (existing) { console.warn(`[${TAG}] ${ROW.name}: already in the catalog as "${existing.name}", left alone`); return existing; }
  const [product] = await knex('products_catalog').insert(ROW).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: ROW.epa_reg_number, label: LABEL });
  return product;
}

// The count and interval limits the closeout check reads, as the label gives them. It tells the office and never stops a completion.
const LIMITS = [
  { limit_type: 'annual_max_apps', limit_value: 9, limit_unit: 'applications', severity: 'hard_block', description: 'Endow G2: at most 9 applications a year (EPA 60063-76 label).' },
  { limit_type: 'min_interval_days', limit_value: 14, limit_unit: 'days', severity: 'warning', description: 'Endow G2: at least 14 days between applications (EPA 60063-76 label).' },
];

exports.up = async function up(knex) {
  const generic = await addProduct(knex);
  for (const limit of LIMITS) {
    const key = { product_id: generic.id, match_type: 'product', limit_type: limit.limit_type };
    if (!await knex('product_limits').where(key).first('id')) await knex('product_limits').insert({ ...key, ...limit });
  }
  const brand = await knex('products_catalog').where({ name: BRAND.name, epa_reg_number: BRAND.epa }).first('id');
  if (!brand) { console.warn(`[${TAG}] ${BRAND.name}: not in the catalog under EPA ${BRAND.epa}, not paired`); return; }
  const [pair] = await knex('approved_product_generics')
    .insert({ product_name: BRAND.name, product_id: brand.id, generic_name: ROW.name, generic_product_id: generic.id, approved_on: '2027-01-01', active: false, off_for_price: true })
    .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore().returning('id');
  if (pair) await audit(knex, 'pair_added', 'approved_product_generics', pair.id ?? pair, { brand: BRAND.name, generic: ROW.name, off_for_price: true });
};

exports.down = async function down() {};

Object.assign(exports, { ROW, WATERING });
