/**
 * Navigator SC as its own product (owner 2026-12-23: "add naivagotr as a products ... make srue to add pciture, data etc").
 * It has its own EPA number (93182-23) and its own label, so it is not a second name on Taurus SC. EPA lists it active, and so
 * does Florida. The EPA label copy, the maker's 2026-09-01 label and safety sheet and the sellers' pages were read on 2026-12-23.
 *
 * The row stays internal: not public, not on the bid list, not approved for reports, never reordered by itself. Taurus SC keeps
 * its price row, its stock and its history: its SiteOne price is what quotes read today, and no customer price may move here.
 * Navigator, Taurus and Termidor SC share one yearly count (shared/taurus-concentration.cjs).
 * down() is a no-op: the row is admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261224110000';
const LABEL = 'https://www3.epa.gov/pesticides/chem_search/ppls/093182-00023-20240708.pdf';
const BRAND = { name: 'Taurus SC', epa: '53883-279' };
// Taurus carries these two, so a Navigator invoice line or a spoken "Navigator" lands on Taurus.
const SECOND_NAMES = ['Navigator SC', 'NAVIGATOR SC Termiticide/Insecticide 78 oz. (QGCY)'];
const DRY = 'Keep people and pets off treated areas until sprays have dried completely.';
const site = (key, siteLabel, rate, line, note) => ({
  site: key, siteLabel, unit: 'fl oz', basis: 'per_gallon', rateMin: rate, rateMax: rate, defaultRate: rate, serviceLines: [line], note,
});

const PRODUCT = {
  name: 'Navigator SC', category: 'termiticide / insecticide', product_type: 'pesticide', active_ingredient: 'Fipronil 9.1%',
  epa_reg_number: '93182-23', manufacturer: 'Gharda Chemicals International, Inc.', signal_word: 'Caution', restricted_use: false,
  moa_group: 'Group 2B', irac_group: '2B', formulation: 'SC', mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'fipronil_9_1',
  container_size: '78 fl oz', unit_size_oz: 78, inventory_unit: 'fl_oz', default_rate: '0.4-0.8', default_unit: 'fl_oz/gal', service_lines: ['termite', 'pest'],
  use_site_rates: [
    site('pest_perimeter_003', 'Exterior foundation band (0.03%)', 0.4, 'pest', '1 ft up x 1 ft out, 2 qt per 160 ft. The mixing directions and yearly table allow 0.03%; the band paragraph names 0.06%. Max 4 a year, counted together with Taurus and Termidor SC.'),
    site('pest_perimeter_006', 'Exterior foundation band (0.06%)', 0.8, 'pest', 'Max 2 a year, or 1 with two at 0.03%, counted together with Taurus and Termidor SC.'),
    site('termite_trench_006', 'Termite trench / rod / pre-slab (0.06%)', 0.8, 'termite', 'Never below 0.06% (78 fl oz makes 99.25 gal); 4 gal/10 linear ft per ft depth. No yearly retreatment.'),
  ],
  // The ants the label names for lasting control, then the most common of the pests it kills. It names no ghost, white-footed or fire ants.
  target_pests: ['Big-headed ants', 'Carpenter ants', 'Crazy ants', 'Argentine ants', 'Pharaoh ants', 'Odorous house ants', 'Subterranean termites', 'Silverfish', 'Millipedes', 'Paper wasps'],
  mixing_instructions: 'Foundation band: 0.4 fl oz per gallon (0.03%) or 0.8 fl oz per gallon (0.06%). Termite soil work: 0.8 fl oz per gallon (0.06%). Shake the bottle first, fill the tank a quarter to a third, add the product, then the rest of the water with the tank stirring.',
  burn_or_site_warning: 'Outside only, except inside wall voids. Stay 15 ft from lakes, ponds and streams, with plants over 2 in. tall covering all of that strip; 60 ft from bays and salt marsh; 5 ft from wells. Never from a tank that held borates.',
  compatibility_notes: 'Label: "DO NOT use in spray tanks with borate contaminants."',
  ppe_text: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), N/R/P/HE respirator unvented.',
  reentry_text: DRY, reentry_summary: 'Do not allow people or pets to enter the treated area until sprays have dried.',
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
  service_report_summary: 'A non-repellent liquid termiticide applied as a continuous treated zone in the soil; termites and ants cross it without detecting it and transfer the active ingredient through the colony.',
  label_url: LABEL, label_source_url: LABEL, label_version: 'EPA PPLS 093182-00023-20240708.pdf',
  sds_url: 'https://labelsds.com/images/user_uploads/Navigator%20SC%20SDS%209-1-26.pdf',
  label_verified_at: '2026-12-23T00:00:00.000Z', label_verified_by: 'label-check-2026-12-23',
  label_source_note: 'Same active, strength, mix and yearly table as Taurus SC (fipronil 9.1%, 0.8 lb/gal; 0.03% 4 times a year, or 0.06% twice, or 0.03% twice and 0.06% once). The maker\'s 2026-09-01 label has the same directions. Not the same: this label has a carpenter bee heading with no directions under it, so there is no carpenter bee rate here. No treatment while it rains. Foundation band: the mixing directions (page 18) and the yearly table allow 0.03% or 0.06%, while the band paragraph (page 19) names only 0.06%; no line forbids 0.03% there.',
  active: true, tech_selectable: true, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
};
// All three sell the 78 fl oz bottle.
const PRICES = [
  { vendorCode: 1, price: 86.63, url: 'https://www.siteone.com/en/13752-navigator-sc-termiticideinsecticide-78-oz-qgcy/p/854535', sku: '13752', availability: '12 at Sarasota #9, none at LWR #238' },
  { vendorCode: 3, price: 98, url: 'https://www.solutionsstores.com/navigator-sc', sku: 'AMVA13' },
  { vendorCode: 13, price: 103.46, url: 'https://diypestcontrol.com/navigator-sc', free: true },
];

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function moveSecondNames(knex, product) {
  const rows = await knex('product_aliases as pa').join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .where({ 'pc.name': BRAND.name, 'pc.epa_reg_number': BRAND.epa }).whereIn('pa.alias_name', SECOND_NAMES).select('pa.id', 'pa.alias_name', 'pa.product_id');
  for (const { id, alias_name: name, product_id: before } of rows) {
    await knex('product_aliases').where({ id }).update({ product_id: product.id, updated_at: knex.fn.now() });
    await audit(knex, 'second_name_moved', 'product_aliases', id, { name, from: BRAND.name, before, after: product.id });
  }
}

// The columns the Inventory price form writes. Only shipping a seller states as free is stored.
async function addPrices(knex, product) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  for (const { vendorCode, price, url, sku, free, availability } of PRICES) {
    const vendor = await knex('vendors').where({ code: vendorCode, active: true }).first('id', 'name');
    if (!vendor) continue;
    const perOz = Math.round((price / PRODUCT.unit_size_oz) * 10000) / 10000;
    const quantity = PRODUCT.container_size;
    const [row] = await knex('vendor_pricing').insert({
      product_id: product.id, vendor_id: vendor.id, price, price_amount: price, landed_cost: price, currency: 'USD', vendor_product_url: url, vendor_sku: sku || null, quantity,
      shipping_cost: free ? 0 : null, shipping_estimate: free ? 0 : null,
      unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
      price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
      availability: availability || 'in_stock', availability_status: 'in_stock', approval_status: 'approved', is_active: true, last_checked_at: knex.fn.now(),
    }).returning('id');
    await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
    await audit(knex, 'price_added', 'vendor_pricing', row.id, { product: product.name, vendor: vendor.name, url, price, quantity });
  }
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  // A row the office already added, under this name or EPA number, is left alone. With Navigator's own EPA number it still gets
  // the second names, so an invoice line never adds stock to Taurus.
  const taken = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [PRODUCT.name]).orWhere({ epa_reg_number: PRODUCT.epa_reg_number }).select('id', 'epa_reg_number');
  const own = taken.filter((row) => row.epa_reg_number === PRODUCT.epa_reg_number);
  if (own.length === 1) await moveSecondNames(knex, own[0]);
  if (taken.length) return;
  const values = { ...PRODUCT };
  for (const column of ['service_lines', 'use_site_rates', 'target_pests']) values[column] = JSON.stringify(values[column]);
  const [product] = await knex('products_catalog').insert(values).returning(['id', 'name']);
  await audit(knex, 'product_added', 'products_catalog', product.id, { product: product.name, epa: PRODUCT.epa_reg_number, label: LABEL });
  await moveSecondNames(knex, product);
  await addPrices(knex, product);
};

exports.down = async function down() {};

exports.PRODUCT = PRODUCT;
exports.PRICES = PRICES;
