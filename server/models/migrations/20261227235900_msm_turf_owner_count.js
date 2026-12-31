/**
 * QP MSM 60DF Turf Herbicide, as the owner counted it (owner 2026-12-27: "MSM is 7/8 full"): 7 oz by weight in his 8 oz bottle.
 *
 * Set only on the one active product of that name, stocked by weight, when the company's stock has not moved since he counted. A truck
 * count or a transfer between trucks does not move it. down() is a no-op: the audit row holds the value from before.
 */
const MIGRATION = '20261227235900_msm_turf_owner_count';
const COUNTED_AT = '2026-12-27T23:15:00.000Z';
const NAME = 'QP MSM 60DF Turf Herbicide';
const OUNCES = 7;
// Dry weight only: a row stocked in fluid ounces holds something else and is left for the office.
const PER_OZ = { oz: 1, lb: 1 / 16, g: 28.3495 };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'oz';
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || !PER_OZ[unit] || moved) {
    console.warn(`[${MIGRATION}] ${NAME}: count not set (${rows.length} active, stocked in ${unit}, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const count = Number((OUNCES * PER_OZ[unit]).toFixed(4));
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner: 7/8 of an 8 oz bottle', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: product.name, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${product.name}: ${before} to ${count} ${unit}`);
};

exports.down = async function down() {};
