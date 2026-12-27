/**
 * The TruFuel 50:1 can is half full (owner 2026-12-27, photo of one 32 fl oz can), set on the row the office already lists.
 * 20261227210000 adds the can only when no TruFuel row exists, so on its own it leaves a listed can without this level.
 *
 * Set only on the one active TruFuel 50:1 row, in a unit named here, holding no more than one can, whose stock has not moved
 * since the owner said it; anything else is logged and left for the office. down() is a no-op: the audit row holds the value from before.
 */
const MIGRATION = '20261227211000_trufuel_owner_level';
const COUNTED_AT = '2026-12-27T19:40:00.000Z';
const FULL_CAN = { fl_oz: 32, each: 1 };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').whereILike('name', '%tru%fuel%50:1%').where({ active: true }).forUpdate();
  const [can] = rows;
  const unit = can?.inventory_unit ?? 'fl_oz';
  const full = FULL_CAN[unit];
  const before = can?.inventory_on_hand == null ? null : Number(can.inventory_on_hand);
  if (rows.length !== 1 || !full || before > full
    || await knex('product_inventory_movements').where({ product_id: can.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] TruFuel 50:1: level not set (${rows.length} rows, ${before} ${unit})`);
    return;
  }
  const amount = full / 2;
  const change = amount - (before || 0);
  await knex('products_catalog').where({ id: can.id }).update({ inventory_on_hand: amount, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: can.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: amount,
    metadata: { source: 'owner_count_via_claude', reason: 'Level given by the owner: one can, half full', setTotal: amount, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:level`, resource_type: 'products_catalog', resource_id: String(can.id),
    metadata: { migration: MIGRATION, product: can.name, before, unitBefore: can.inventory_unit, after: amount, unit }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
