/**
 * No Gentrol Complete EC3 on hand (owner 2026-12-27: "the bottle in the video is all I have", and that one is Gentrol IGR Concentrate).
 * His December 26 count of two-thirds of a bottle was the same Concentrate bottle, which now has its own row (20261227235000).
 *
 * Set only on the one active product of that name, when the company's stock has not moved since he said so. A truck count or a
 * transfer does not move it. down() is a no-op: the audit row holds the value from before.
 */
const MIGRATION = '20261227235700_gentrol_ec3_none_on_hand';
const NAME = 'Gentrol Complete EC3';
const COUNTED_AT = '2026-12-27T23:17:00.000Z';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).forUpdate();
  const [product] = rows;
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || moved) {
    console.warn(`[${MIGRATION}] ${NAME}: not set (${rows.length} active, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const unit = product.inventory_unit || 'fl_oz';
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: 0, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: -(before || 0), unit, stock_before: before, stock_after: 0,
    metadata: { source: 'owner_count_via_claude', reason: 'The owner has none: his only Gentrol bottle is the IGR Concentrate', setTotal: 0, delta: -(before || 0), countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: NAME, before, after: 0, unit }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
