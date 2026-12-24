/**
 * Certainty, Celsius and Safari on the shelf, as the owner counted them (owner 2026-12-24: "about 2/3 left of certainty ... half of
 * Celsius", a 10 oz bottle, "certainty is a 1.25 ounce bottle", Safari "a 12 ounce. I have about half of that too").
 *
 * Ounces by weight: 2/3 of 1.25 = 0.83, half of 10 = 5, half of 12 = 6. A product stocked in pounds or grams gets the same weight in
 * its own unit, so its limits and past movements keep their meaning; one with no stock unit is set to oz.
 *
 * A count is set only on the one active product of that name, and only when its stock has not moved since the owner counted.
 * Anything else (a product not in the catalog, another unit) is logged and left for the office. down() is a no-op: the audit rows
 * hold the values from before.
 */
const MIGRATION = '20261224130000_owner_lawn_product_counts';
const COUNTED_AT = '2026-12-24T06:48:00.000Z';
const COUNTS = [['certainty%', 0.83], ['celsius%', 5], ['safari%', 6]];
const PER_OZ = { oz: 1, lb: 1 / 16, g: 28.3495 };

async function setCount(knex, name, ounces) {
  const rows = await knex('products_catalog').whereRaw('name ILIKE ?', [name]).where({ active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'oz';
  const countable = rows.length === 1 && PER_OZ[unit];
  if (!countable || await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] ${name}: count not set`);
    return;
  }
  const count = Number((ounces * PER_OZ[unit]).toFixed(4));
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
  for (const [name, ounces] of COUNTS) await setCount(knex, name, ounces);
};

exports.down = async function down() {};
