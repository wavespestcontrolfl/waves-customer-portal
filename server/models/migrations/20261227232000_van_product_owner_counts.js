/**
 * Six van products as the owner counted them (owner 2026-12-27, by how full each bottle is, or how much he has used, and its size):
 *
 *   Cyper TC 1/16 of 1 gal           Onslaught 16 fl oz less 2         Kontos 250 ml less 1 fl oz
 *   Taurus SC 1/4 of 78 fl oz        Crosscheck Plus 1/2 of 1 gal      Crossfire 1/4 of 13 fl oz
 *
 * Set only on the one active product of that name, in the volume unit it is stocked in, when the company's stock has not moved
 * since he counted. A truck count or a transfer between trucks does not move it. Anything else is logged and left for the office.
 * down() is a no-op: stock may have moved by then, and the audit rows hold the values from before.
 */
const MIGRATION = '20261227232000_van_product_owner_counts';
const COUNTED_AT = '2026-12-27T23:05:00.000Z';
const COUNTS = [
  ['Cyper TC', 8, '1/16 of a 1 gal jug'],
  ['Onslaught Fastcap', 14, 'a 16 fl oz bottle with 2 fl oz used'],
  ['Kontos Insecticide/Miticide', 7.45, 'a 250 ml bottle with 1 fl oz used'],
  ['Taurus SC', 19.5, '1/4 of a 78 fl oz jug'],
  ['LESCO Crosscheck Plus', 64, '1/2 of a 1 gal jug'],
  ['MGK Crossfire Bed Bug Concentrate', 3.25, '1/4 of a 13 fl oz bottle'],
];
const PER_FL_OZ = { fl_oz: 1, gal: 1 / 128, ml: 29.5735 };

async function setCount(knex, [name, flOz, seen]) {
  const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).where({ active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'fl_oz';
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || !PER_FL_OZ[unit] || moved) {
    console.warn(`[${MIGRATION}] ${name}: count not set (${rows.length} active, stocked in ${unit}, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const count = Number((flOz * PER_FL_OZ[unit]).toFixed(4));
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: `Physical count by the owner: ${seen}`, setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: product.name, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${product.name}: ${before} to ${count} ${unit}`);
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const count of COUNTS) await setCount(knex, count);
};

exports.down = async function down() {};
