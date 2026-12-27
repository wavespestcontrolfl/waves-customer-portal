/**
 * TruFuel 50:1 premixed 2-cycle fuel, one 32 fl oz can, half full (owner 2026-12-27, photo of the can: "add this to inventory. It's half full").
 *
 * Stocked in fluid ounces like the other shelf liquids, so half a can is 16. Price and reorder level stay blank: nobody gave them.
 * Category "supplies" keeps it out of treatment lists, reports and recaps.
 * Added only when no row, active or not, already looks like TruFuel; otherwise it is logged and left for the office.
 * down() is a no-op: the row can hold stock, orders or edits by then.
 */
const MIGRATION = '20261227210000_trufuel_50_1_premix';
const NAME = 'TruFuel 50:1 Premixed 2-Cycle Fuel + Oil';
const ON_HAND = 16;

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const same = await knex('products_catalog').whereILike('name', '%tru%fuel%').first('name');
  if (same) {
    console.log(`[${MIGRATION}] ${NAME}: already listed as "${same.name}"`);
    return;
  }
  const [added] = await knex('products_catalog').insert({
    name: NAME, manufacturer: 'TruFuel', category: 'supplies', container_size: '32 fl oz', inventory_unit: 'fl_oz', default_unit: 'fl_oz',
    inventory_on_hand: ON_HAND, active: true, needs_pricing: true, customer_visibility: 'internal_only',
  }).returning('id');
  await knex('product_inventory_movements').insert({
    product_id: added.id, movement_type: 'correction', quantity: ON_HAND, unit: 'fl_oz', stock_before: null, stock_after: ON_HAND,
    metadata: { source: 'owner_count_via_claude', reason: 'Level given by the owner: one 32 fl oz can, half full', setTotal: ON_HAND, delta: ON_HAND },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'products_catalog', resource_id: String(added.id),
    metadata: { migration: MIGRATION, name: NAME, onHand: ON_HAND, unit: 'fl_oz' }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
