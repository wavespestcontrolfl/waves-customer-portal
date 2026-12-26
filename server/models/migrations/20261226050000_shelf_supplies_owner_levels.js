/**
 * How full the filmed jugs and bottles are, as the owner said (owner 2026-12-26): vinegar 2/3; one low-splash bleach 2/3 and the
 * other full; Biokleen Bac-Out 2/3; Swan 70% alcohol 1/8;
 * one empty spray bottle.
 *
 * A level is part of one container, written in the row's own unit (Bac-Out is a 128 fl oz jug and may be stocked in fluid ounces).
 * Set only on the one active row of that name, in a unit named here, whose stock has not moved since the owner said it; anything
 * else is logged and left for the office. down() is a no-op: the audit rows hold the values from before.
 */
const MIGRATION = '20261226050000_shelf_supplies_owner_levels';
const COUNTED_AT = '2026-12-26T02:14:00.000Z';
// amounts: stock unit -> amount. noUnit: the unit a row with none gets.
const LEVELS = [
  { name: 'Great Value Low-Splash Bleach', said: 'one jug full, one 2/3 full', amounts: { each: 1.67 }, noUnit: 'each' },
  { name: 'Great Value Distilled White Vinegar', said: '2/3 full', amounts: { each: 0.67 }, noUnit: 'each' },
  { name: 'Swan 70% Isopropyl Alcohol', said: 'about 1/8 full', amounts: { each: 0.125 }, noUnit: 'each' },
  { name: 'Empty trigger spray bottle', said: 'one, empty', amounts: { each: 1 }, noUnit: 'each' },
  { name: 'Biokleen Bac-Out Carpet Stain + Odor Remover', said: 'about 2/3 full', amounts: { fl_oz: 85, gal: 0.67, each: 0.67 }, noUnit: 'fl_oz' },
];

async function setLevel(knex, { name, said, amounts, noUnit }) {
  const rows = await knex('products_catalog').where({ name, active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit ?? noUnit;
  const amount = amounts[unit];
  if (rows.length !== 1 || !amount || await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] ${name}: level not set`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = Number((amount - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: amount, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: amount,
    metadata: { source: 'owner_count_via_claude', reason: `Level given by the owner: ${said}`, setTotal: amount, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:level`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: name, before, unitBefore: product.inventory_unit, after: amount, unit }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const level of LEVELS) await setLevel(knex, level);
};

exports.down = async function down() {};
