/**
 * Certainty and Heritage G are used up (owner 2026-12-28: "I'm out of certainty", "We have no heritage G left. Mark that").
 *
 * Stock goes to zero and the products stay in the list. Set only on the one active product of that name, when the company's stock
 * has not moved since he said so. A truck count or a transfer between trucks does not move it. Anything else is logged and left
 * for the office. down() is a no-op: stock may have moved by then, and the audit rows hold the values from before.
 */
const MIGRATION = '20261228101000_certainty_heritage_g_out';
const COUNTED_AT = '2026-12-28T06:40:00.000Z';
const OUT = ['Certainty Turf Herbicide', 'Heritage G'];

async function setOut(knex, name) {
  const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).where({ active: true }).forUpdate();
  const [product] = rows;
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || moved) {
    console.warn(`[${MIGRATION}] ${name}: not set to zero (${rows.length} active, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const unit = product.inventory_unit || (name === 'Heritage G' ? 'lb' : 'oz');
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: 0, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: 0 - (before || 0), unit, stock_before: before, stock_after: 0,
    metadata: { source: 'owner_count_via_claude', reason: 'The owner said it is used up', setTotal: 0, delta: 0 - (before || 0), countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: product.name, before, unitBefore: product.inventory_unit, after: 0, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${product.name}: ${before} to 0 ${unit}`);
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const name of OUT) await setOut(knex, name);
};

exports.down = async function down() {};
