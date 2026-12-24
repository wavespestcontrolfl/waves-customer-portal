/**
 * The In2Mix refill sachet is what a serviced In2Care station uses (owner 2026-12-24, with SiteOne's page: "what we use. It's per
 * packet per station"). The station card now names it (server/config/protocols.json, mosquito visit 5), so a service visit takes one
 * sachet per station off stock and leaves the station count alone.
 *
 * - One product: the row the office already has is kept and made active, with only its blanks filled; with none, one is added. The
 *   label facts come from the station's row: EPA 91720-1 is the In2Mix label.
 * - SiteOne's own title for the box starts with "In2Care Mosquito Station", so an invoice line for refills matched the station. The
 *   title becomes this product's second name.
 * - No stock count is set: the owner has not given one.
 *
 * down() is a no-op: the row is admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261224120000';
const NAME = 'In2Care In2Mix Refill Sachets';
const STATION = 'In2Care Mosquito Station';
const SITEONE_TITLE = 'In2Care Mosquito Station In2Mix Refill Sachet (contains 25 refills) (QGCY)';
const SITEONE = { vendorCode: 1, price: 148.75, sku: 'IN2MIX-RFL', quantity: '25 count' };
const LABEL_COLUMNS = ['category', 'active_ingredient', 'epa_reg_number', 'signal_word', 'restricted_use', 'product_type', 'label_url', 'sds_url',
  'reentry_text', 'pet_kid_guidance_text', 'target_pests', 'application_zones', 'service_lines', 'application_method'];
const OWN = { container_size: '25 count', inventory_unit: 'each', default_rate: '1', default_unit: 'each/station', cost_per_unit: 5.95, cost_unit: 'each' };

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});
const json = (value) => (value && typeof value === 'object' ? JSON.stringify(value) : value);

async function saveProduct(knex, station) {
  const facts = { ...Object.fromEntries(LABEL_COLUMNS.map((column) => [column, station?.[column] ?? null])), ...OWN };
  const rows = await knex('products_catalog').whereRaw('name ILIKE ?', ['%in2mix%']).forUpdate();
  if (rows.length > 1) return null;
  const [before] = rows;
  if (!before) {
    const values = Object.fromEntries(Object.entries(facts).filter(([, value]) => value != null).map(([column, value]) => [column, json(value)]));
    const [added] = await knex('products_catalog').insert({ name: NAME, active: true, tech_selectable: true, ...values }).returning('*');
    await audit(knex, 'product_added', 'products_catalog', added.id, { product: NAME });
    return added;
  }
  const blanks = Object.fromEntries(Object.entries(facts).filter(([column, value]) => value != null && before[column] == null).map(([column, value]) => [column, json(value)]));
  await knex('products_catalog').where({ id: before.id }).update({ ...blanks, active: true, tech_selectable: true, updated_at: knex.fn.now() });
  await audit(knex, 'product_updated', 'products_catalog', before.id, { product: before.name, before });
  return knex('products_catalog').where({ id: before.id }).first();
}

async function addSecondName(knex, product) {
  if (await knex('product_aliases').whereRaw('LOWER(alias_name) = LOWER(?)', [SITEONE_TITLE]).first('id')) return;
  await knex('product_aliases').insert({ product_id: product.id, alias_name: SITEONE_TITLE });
}

async function addPrice(knex, product) {
  const vendor = await knex('vendors').where({ code: SITEONE.vendorCode, active: true }).first('id');
  if (!vendor || await knex('vendor_pricing').where({ product_id: product.id }).first('id')) return;
  const { price, sku, quantity } = SITEONE;
  await knex('vendor_pricing').insert({
    product_id: product.id, vendor_id: vendor.id, price, price_amount: price, landed_cost: price, currency: 'USD', vendor_sku: sku, quantity,
    price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
    availability: 'in_stock', availability_status: 'in_stock', approval_status: 'approved', is_active: true, last_checked_at: knex.fn.now(),
  });
  await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_aliases', 'vendor_pricing', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const product = await saveProduct(knex, await knex('products_catalog').where({ name: STATION, active: true }).first());
  if (!product) {
    console.log(`[${TAG}] more than one In2Mix product: left for the office`);
    return;
  }
  await addSecondName(knex, product);
  await addPrice(knex, product);
};

exports.down = async function down() {};
