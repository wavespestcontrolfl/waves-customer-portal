/**
 * LESCO Stonewall 4L Herbicide (EPA 10404-122) gets its own product row (owner 2026-12-24: "Add to inventory too", with EPA's
 * registration notice). It is not Stonewall 4FL (100-1139-10404, a Barricade 4FL label): same active and strength, another
 * registration, so 4FL keeps its row, number, stock and history.
 *
 * Every figure is from EPA's label copy (accepted 2021-06-17), read 2026-12-24. The row stays internal, as
 * 20261224142700's do: not public, not on the bid list, not approved for reports. No price or safety sheet: none was found for this
 * number. A product the office already added is left alone. down() is a no-op: the row is admin-editable.
 */
const TAG = 'migration:20261224181700';
const READ_AT = '2026-12-24T12:00:00.000Z';
const READ_BY = 'label-check-2026-12-24';
const FILE = '010404-00122-20210617.pdf';
const LABEL = `https://www3.epa.gov/pesticides/chem_search/ppls/${FILE}`;
const DRY = 'Keep people and pets off treated areas until sprays have dried.';

// St. Augustine: 16-32 fl oz an acre per spray, rounded inward per 1,000 sq ft (as Stonewall 4FL, 20261224160000); 48 fl oz a year.
const PRODUCT = {
  name: 'LESCO Stonewall 4L Herbicide', category: 'herbicide', product_type: 'pesticide', active_ingredient: 'Prodiamine 40.7%',
  epa_reg_number: '10404-122', manufacturer: 'LESCO, Inc.', signal_word: 'Caution', moa_group: 'Group 3', hrac_group: '3',
  formulation: 'flowable liquid (4L)', mixing_order_category: 'liquid_flowable_sc', active_ingredient_cap_group: 'prodiamine',
  container_size: '2.5 gal', unit_size_oz: 320, inventory_unit: 'fl_oz', rate_unit: 'fl_oz', application_method: 'broadcast_spray',
  default_rate_per_1000: 0.5, min_label_rate_per_1000: 0.3674, max_label_rate_per_1000: 0.7346, max_annual_per_1000: 1.1,
  service_lines: ['lawn'],
  use_site_rates: [{
    site: 'turf_pre_emergent', siteLabel: 'Lawn pre-emergent (0.5+ gal/1k)', unit: 'fl oz', basis: 'per_1000', rateMin: 0.3674, rateMax: 0.7346, defaultRate: 0.5,
    serviceLines: ['lawn'], note: 'EPA 10404-122: St. Augustine 16-32 fl oz/ac a spray. Max 48 fl oz/ac (1.1/1k) a calendar year.', carrierGalPer1000: 0.5,
  }],
  target_pests: ['Crabgrass (pre-emergent)', 'Goosegrass (pre-emergent)', 'Annual bluegrass (pre-emergent)', 'Prostrate spurge (pre-emergent)', 'Chickweed (pre-emergent)', 'Henbit (pre-emergent)'],
  mixing_instructions: '0.5 fl oz in at least 0.5 gallon of water per 1,000 sq ft.',
  burn_or_site_warning: 'Not on new sod until it has rooted and the edges have filled in. Not on turf stressed by drought, low fertility or pests.',
  ppe_text: 'Long-sleeved shirt, long pants, shoes plus socks.',
  service_report_summary: 'A pre-emergent herbicide that forms a barrier at the soil surface, stopping weed seeds as they germinate. It works on weeds that have not yet emerged.',
  post_application_watering: {
    mode: 'water_in', source: 'label', water_in_inches: 0.5, water_in_by_hours: 336, verified_at: READ_AT, verified_by: READ_BY,
    label_note: 'Label: activated by at least 0.5 inch of rainfall or irrigation before weed seeds germinate and within 14 days following application.',
  },
  reentry_text: DRY, reentry_summary: DRY,
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
  label_url: LABEL, label_source_url: LABEL, label_version: `EPA PPLS ${FILE}`, label_verified_at: READ_AT, label_verified_by: READ_BY,
  label_source_note: 'Same active and strength as Stonewall 4FL and Barricade 4FL (prodiamine 40.7%, 4 lb/gal) under its own EPA number.',
  active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
};
const JSON_COLUMNS = ['service_lines', 'use_site_rates', 'target_pests', 'post_application_watering'];
// One yearly cap over every prodiamine product, a row for each (services/application-limits.js).
const LIMIT = {
  match_type: 'active_ingredient', match_value: 'prodiamine', limit_type: 'annual_max_rate', limit_value: 1.1, limit_unit: 'fl oz/1000sf/year', severity: 'hard_block',
  description: 'Prodiamine yearly cap, all products: 48 fl oz an acre a calendar year on the LESCO Stonewall 4L label, 1.1 fl oz per 1,000 sq ft. Every prodiamine product shares this one cap.',
};

exports.up = async function up(knex) {
  const taken = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [PRODUCT.name]).orWhere({ epa_reg_number: PRODUCT.epa_reg_number }).first('id');
  if (taken) return;
  const values = { ...PRODUCT, ...Object.fromEntries(JSON_COLUMNS.map((column) => [column, JSON.stringify(PRODUCT[column])])) };
  const [product] = await knex('products_catalog').insert(values).returning('id');
  await knex('product_limits').insert({ ...LIMIT, product_id: product.id });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:product_added`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { product: PRODUCT.name, epa: PRODUCT.epa_reg_number, label: LABEL }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};

exports.PRODUCT = PRODUCT;
