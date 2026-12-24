/**
 * Lawn and pest products on the shelf, as the owner counted them (owner 2026-12-24, by how full each bottle is and its size):
 *
 *   Certainty 2/3 of 1.25 oz         Celsius 1/2 of 10 oz              Safari 1/2 of 12 oz
 *   Arena 7/8 of 2 lb 8 oz           Armada a little under 1/2 of 2 lb  Antapex 3 bottles of 200 g
 *   LESCO 90/10 2/3 of 2.5 gal       Imidacloprid 2F 1/2 of 1 gal      Conserve 7/8 of 1 qt        Tekko Pro 16 fl oz, full
 *
 * A product keeps the unit it is stocked in and gets the same amount in that unit, so its limits and past movements keep their
 * meaning; one with no stock unit gets the unit listed here. Weight never turns into volume.
 *
 * A count is set only on the one active product of that name, and only when its stock has not moved since the owner counted.
 * Anything else (a product not in the catalog, another unit) is logged and left for the office. down() is a no-op: the audit rows
 * hold the values from before.
 */
const MIGRATION = '20261224130000_owner_lawn_product_counts';
const COUNTED_AT = '2026-12-24T06:48:00.000Z';
const COUNTS = [
  ['certainty%', 0.83, 'oz'], ['celsius%', 5, 'oz'], ['safari%', 6, 'oz'], ['arena%', 35, 'oz'], ['armada%', 15, 'oz'], ['%antapex%', 600, 'g'],
  ['lesco 90/10%', 213.33, 'fl_oz'], ['%imidacloprid 2F%', 64, 'fl_oz'], ['conserve%', 28, 'fl_oz'], ['tekko pro%', 16, 'fl_oz'],
];
// How many of each unit make one ounce, by weight and by volume.
const SIZES = [{ oz: 1, lb: 1 / 16, g: 28.3495 }, { fl_oz: 1, gal: 1 / 128, ml: 29.5735 }];

function inUnit(amount, from, to) {
  const size = SIZES.find((units) => units[from] && units[to]);
  return size ? Number(((amount / size[from]) * size[to]).toFixed(4)) : null;
}

async function setCount(knex, name, amount, countedUnit) {
  const rows = await knex('products_catalog').whereRaw('name ILIKE ?', [name]).where({ active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || countedUnit;
  const count = inUnit(amount, countedUnit, unit);
  if (rows.length !== 1 || count == null || await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] ${name}: count not set`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: product.name, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const [name, amount, unit] of COUNTS) await setCount(knex, name, amount, unit);
};

exports.down = async function down() {};
