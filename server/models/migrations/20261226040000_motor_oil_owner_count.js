/**
 * Six full quarts of the Kirkland 5W-30, as the owner counted them (owner 2026-12-26: "all the oil are full").
 *
 * Set only on the one active row of that name that is counted by the piece and has never had a count or a stock movement;
 * anything else is logged and left for the office. down() is a no-op: stock may have moved by then.
 */
const MIGRATION = '20261226040000_motor_oil_owner_count';
const OIL = 'Kirkland Signature 5W-30 Full Synthetic Motor Oil';
const COUNT = 6;

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: OIL, active: true }).forUpdate();
  const [oil] = rows;
  const uncounted = rows.length === 1 && oil.inventory_unit === 'each' && oil.inventory_on_hand == null;
  if (!uncounted || await knex('product_inventory_movements').where({ product_id: oil.id }).first('id')) {
    console.log(`[${MIGRATION}] ${OIL}: count not set`);
    return;
  }
  await knex('products_catalog').where({ id: oil.id }).update({ inventory_on_hand: COUNT, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: oil.id, movement_type: 'correction', quantity: COUNT, unit: 'each', stock_before: null, stock_after: COUNT,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner: 6 full 1 qt bottles', setTotal: COUNT, delta: COUNT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(oil.id),
    metadata: { migration: MIGRATION, product: OIL, before: null, after: COUNT }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
