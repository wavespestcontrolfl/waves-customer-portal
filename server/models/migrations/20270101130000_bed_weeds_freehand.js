/**
 * Bed weed control is sold again, with FreeHand 1.75G (owner 2027-01-01: "we need to add bedding weeds as a separate service or
 * add-on", then "Yes, this is fine" to $69, $99 and $159 on a shrub visit; $99, $129 and $179 on its own trip).
 *
 *   1. PRODUCT: FreeHand 1.75G gets its catalog row, internal, no stock. Nothing is bought. Its Florida registration was not
 *      confirmed by this file's author: the row's label note says so until the office changes it.
 *   2. PRICE: the add-on's material cost goes from $10.32 (Snapshot) to $9.11 per 1,000 sq ft in pricing_config.
 *   3. PROTOCOL ROW: FreeHand at 3.4 lb, twice in 12 months, 16 weeks apart.
 *   4. SERVICE ROW: its price range and staff note.
 *
 * Each row moves only while it still holds the old value; what it held is in pricing_config_audit, lawn_protocol_audit_log or
 * audit_log. down() is a documented no-op: these rows are admin-editable, and a rollback must not undo the office's edits.
 */
const TAG = 'migration:20270101130000';
const REASON = 'Bed weed control is sold with FreeHand 1.75G (owner 2027-01-01)';
const SERVICE_KEY = 'area_addon_bed_pre_emergent';
const CONFIG_KEY = 'area_addon_pricing';
const OLD_PRODUCT = 'Snapshot 2.5TG';
const OLD_MATERIAL = 10.32;
const NEW_MATERIAL = 9.11;
const LIMIT = { maxApplications: 2, windowMonths: 12, minDaysApart: 112 };
const LABEL = 'https://www3.epa.gov/pesticides/chem_search/ppls/007969-00273-20250128.pdf';
const WATER = 'Keep people and pets off treated beds until the granules are watered in and the beds are dry.';

const PRODUCT = {
  name: 'FreeHand 1.75G', category: 'herbicide', product_type: 'pesticide', active_ingredient: 'Dimethenamid-P 0.75% + Pendimethalin 1%',
  epa_reg_number: '7969-273', manufacturer: 'BASF', signal_word: 'Caution', formulation: 'granular', container_size: '50 lb', unit_size_oz: 800,
  inventory_unit: 'lb', default_unit: 'lb', rate_unit: 'lb', service_lines: JSON.stringify(['tree_shrub']),
  min_label_rate_per_1000: 2.3, max_label_rate_per_1000: 4.6, max_annual_per_1000: 9.18,
  mixing_instructions: 'Spread dry on weed-free beds. 2.3 to 4.6 lb per 1,000 sq ft; 3.4 lb on our bed weed service. Water in with 1/2 inch.',
  burn_or_site_warning: 'Not on plants in bud or putting out new growth, or under stress. New plants: wait until the soil has settled. One round a year on viburnum, loropetalum, hydrangea, magnolia and canna. Not beside food plants: no harvest for a year.',
  ppe_text: 'Long-sleeved shirt, long pants, shoes plus socks, waterproof gloves, protective eyewear.',
  reentry_text: WATER, reentry_summary: 'Stay off treated beds until they are watered in and dry.', customer_precaution_summary: `Per the product label: ${WATER[0].toLowerCase()}${WATER.slice(1)}`,
  service_report_summary: 'Granules that stop weed seeds from coming up in landscape beds. They do not kill weeds that are already up.',
  label_url: LABEL, label_source_url: LABEL, label_version: 'EPA PPLS 007969-00273-20250128.pdf',
  label_verified_at: '2027-01-01T00:00:00.000Z', label_verified_by: 'label-check-2027-01-01',
  label_source_note: 'Landscape beds around homes are on the label. Max 200 lb an acre at once and 400 lb an acre a season. Florida registration: not confirmed on 2027-01-01.',
  active: true, tech_selectable: true, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
};

const SERVICE = {
  price_range_min: 69,
  price_range_max: 179,
  internal_notes: 'FreeHand 1.75G at 3.4 lb/1,000 sq ft. Label 400 lb/acre a season: 2 applications in 12 months, at least 112 days apart. It does not kill weeds that are already up. Version 1 sells one application per estimate; a second is a new estimate.',
};

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

async function addProduct(knex) {
  const existing = await knex('products_catalog').where({ epa_reg_number: PRODUCT.epa_reg_number }).orWhereRaw('LOWER(name) = LOWER(?)', [PRODUCT.name]).first('id', 'name');
  if (existing) { console.warn(`[${TAG}] already in the catalog as "${existing.name}", left alone`); return existing; }
  const [product] = await knex('products_catalog').insert(PRODUCT).returning(['id', 'name']);
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:product_added`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { product: product.name, epa: PRODUCT.epa_reg_number, label: LABEL }, critical: true, trx: knex,
  });
  return product;
}

const record = (knex, key, from, to) => knex('pricing_config_audit').insert({
  config_key: key, old_value: JSON.stringify(from), new_value: JSON.stringify(to), changed_by: TAG, reason: REASON,
});

async function movePrice(knex) {
  const row = await knex('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first('data');
  const data = row && parse(row.data);
  const item = data?.items?.bed_pre_emergent;
  if (!item) return;
  if (item.materialPer1000 !== OLD_MATERIAL) { console.warn(`[${TAG}] bed material cost left at ${item.materialPer1000}`); return; }
  const next = { ...data, items: { ...data.items, bed_pre_emergent: { ...item, materialPer1000: NEW_MATERIAL } } };
  await record(knex, CONFIG_KEY, data, next);
  await knex('pricing_config').where({ config_key: CONFIG_KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  const was = { bed_pre_emergent: { materialPer1000: OLD_MATERIAL, maxPerYear: 4, minDaysApart: 60 } };
  const now = { bed_pre_emergent: { materialPer1000: NEW_MATERIAL, maxPerYear: LIMIT.maxApplications, minDaysApart: LIMIT.minDaysApart } };
  await knex('pricing_changelog').insert({
    version_from: 'v4.9', version_to: 'v4.9', changed_by: TAG, category: 'rule', summary: REASON, affected_services: JSON.stringify(['area_addon', SERVICE_KEY]),
    before_value: JSON.stringify(was), after_value: JSON.stringify(now),
    rationale: 'Owner 2027-01-01: bed weeds are their own service at $69, $99 and $159 on a shrub visit, $99, $129 and $179 on its own trip. FreeHand is $133.90 a 50 lb bag at 3.4 lb per 1,000 sq ft.',
  });
}

async function moveProtocolRows(knex, product) {
  const rows = await knex('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': SERVICE_KEY, 'p.product_name': OLD_PRODUCT })
    .select('p.id', 'p.product_id', 'p.product_name', 'p.annual_counter', 'w.lawn_protocol_id').forUpdate('p');
  for (const { id, lawn_protocol_id: protocolId, ...before } of rows) {
    const after = { product_id: product.id, product_name: PRODUCT.name, annual_counter: LIMIT };
    await knex('lawn_protocol_products').where({ id }).update({ ...after, annual_counter: JSON.stringify(LIMIT), updated_at: knex.fn.now() });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId, actor_name: 'migration 20270101130000', entity_type: 'product', entity_id: id, action: 'bed_weeds_freehand',
      changed_fields: JSON.stringify(Object.keys(after)), before_snapshot: JSON.stringify({ ...before, annual_counter: parse(before.annual_counter) }),
      after_snapshot: JSON.stringify(after), metadata: JSON.stringify({ migration: TAG }),
    });
  }
}

async function moveService(knex) {
  const row = await knex('services').where({ service_key: SERVICE_KEY }).forUpdate().first('id', ...Object.keys(SERVICE));
  if (!row) return;
  const { id, ...before } = row;
  if (!String(before.internal_notes || '').startsWith(OLD_PRODUCT)) { console.warn(`[${TAG}] ${SERVICE_KEY} left as the office wrote it`); return; }
  await record(knex, `service:${SERVICE_KEY}`, before, SERVICE);
  await knex('services').where({ id }).update({ ...SERVICE, updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  const product = await addProduct(knex);
  await movePrice(knex);
  await moveProtocolRows(knex, product);
  await moveService(knex);
};

exports.down = async function down() {};

Object.assign(exports, { PRODUCT, SERVICE, LIMIT, NEW_MATERIAL });
