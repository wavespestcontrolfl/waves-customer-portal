/**
 * Termite stations on the shelf, as the owner counted them (owner 2026-12-24: "We have 11 Trilona stations and 6 Hexpro ... base
 * stations").
 *
 * A count is set only on the one active product of that name, stocked by the each, and only when its stock has not moved since the
 * owner counted. Anything else is logged and left for the office. down() is a no-op: the audit rows hold the values from before.
 */
const MIGRATION = '20261224121000_owner_station_counts';
const COUNTED_AT = '2026-12-24T05:37:00.000Z';
const COUNTS = [['Trelona ATBS Bait Station', 11], ['HexPro Termite Monitoring Baiting System', 6]];

async function setCount(knex, name, count) {
  const rows = await knex('products_catalog').where({ name, active: true }).forUpdate();
  const [product] = rows;
  const countable = rows.length === 1 && (product.inventory_unit == null || product.inventory_unit === 'each');
  if (!countable || await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] ${name}: count not set`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = count - (before || 0);
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: 'each', updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit: 'each', stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: name, before, unitBefore: product.inventory_unit, after: count }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const [name, count] of COUNTS) await setCount(knex, name, count);
};

exports.down = async function down() {};
