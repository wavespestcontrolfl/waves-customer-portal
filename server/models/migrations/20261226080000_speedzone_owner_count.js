/**
 * One full 2.5 gal jug of SpeedZone Southern, as the owner counted it (owner 2026-12-26: "the speed zone is full. We haven't
 * used it. That 2.5 gallon jug, yeah, it's full").
 *
 * Set only on the one active product of that name, in the volume unit it is stocked in, when its stock has not moved since he
 * counted and the app does not already show more than one jug. Anything else is logged and left for the office. down() is a
 * no-op: stock may have moved by then, and the audit row holds the value from before.
 */
const MIGRATION = '20261226080000_speedzone_owner_count';
const NAME = 'SpeedZone Southern';
const COUNTED_AT = '2026-12-26T04:03:00.000Z';
const FULL_JUG = { fl_oz: 320, gal: 2.5 };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'fl_oz';
  const count = FULL_JUG[unit];
  const before = product?.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id');
  if (rows.length !== 1 || !count || before > count || moved) {
    console.log(`[${MIGRATION}] ${NAME}: count not set (${rows.length} active, ${before} ${unit} on hand, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner: one full 2.5 gal jug', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: NAME, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${NAME}: ${before} to ${count} ${unit}`);
};

exports.down = async function down() {};
