/**
 * One full and one two-thirds-full 1.25 oz bottle of Certainty, as the owner counted them (owner 2026-12-27: "I have 1 2/3 of
 * certainty, roughly"). It replaces his December 24 count of the two-thirds bottle alone. Both bottles are one product, one amount.
 *
 * Set only on the one active product of that name, in the weight unit it is stocked in, when the company's stock has not moved
 * since he counted. A truck count or a transfer between trucks does not move it. Anything else is logged and left for the office.
 * down() is a no-op: stock may have moved by then, and the audit row holds the value from before.
 */
const MIGRATION = '20261227230000_certainty_owner_count';
const NAME = 'Certainty Turf Herbicide';
const COUNTED_AT = '2026-12-27T22:50:00.000Z';
const COUNT = { oz: 2.08, g: 59.06, lb: 0.1302 };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'oz';
  const count = COUNT[unit];
  const before = product?.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || !count || moved) {
    console.log(`[${MIGRATION}] ${NAME}: count not set (${rows.length} active, ${before} ${unit} on hand, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner: about 1 2/3 bottles of 1.25 oz', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: NAME, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${NAME}: ${before} to ${count} ${unit}`);
};

exports.down = async function down() {};
