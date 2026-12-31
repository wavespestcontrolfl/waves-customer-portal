/**
 * Four granular products kept in 5 gal buckets (owner 2026-12-28: "just do your best guess about how many pounds are in each
 * bucket", no other bags of them on hand, and the bucket marked "8 0 0" / "0 0 8" is Stonewall 0-0-8). The pounds are estimates
 * read from his video by how full each bucket is, not weights, and each movement says so.
 *
 * The amount is the whole stock and replaces what the app shows; nothing is added to it, and no product is created. Set only on
 * the one active product whose name starts that way, in the weight unit it is stocked in, when the company's stock has not moved
 * since he filmed them. A truck count or a transfer between trucks does not move it. Anything else is logged and left for the
 * office. down() is a no-op: stock may have moved by then, and the audit rows hold the values from before.
 */
const MIGRATION = '20261228100000_bucket_fertilizer_owner_estimates';
const COUNTED_AT = '2026-12-28T06:00:00.000Z';
// [how the product's long name starts, pounds, what he filmed]
const COUNTS = [
  ['LESCO 10-0-22 50% PolyPlus', 75, 'three buckets, about 30, 30 and 15 lb'],
  ['LESCO 8-2-12 100% Poly Plus', 40, 'two buckets, about 35 and 5 lb'],
  ['LESCO Elite 0-0-28 AM', 20, 'one bucket, a little under half full'],
  ['LESCO Stonewall 0.43% 0-0-8 AM', 20, 'one bucket, a little under half full'],
];
const PER_LB = { lb: 1, oz: 16 };

async function setCount(knex, [name, pounds, seen]) {
  const rows = await knex('products_catalog').whereILike('name', `${name.replace(/%/g, '\\%')}%`).where({ active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'lb';
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || !PER_LB[unit] || moved) {
    console.warn(`[${MIGRATION}] ${name}: count not set (${rows.length} active, stocked in ${unit}, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const count = pounds * PER_LB[unit];
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = Number((count - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: `Estimated from the owner's video, not weighed: ${seen}`, setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: product.name, before, unitBefore: product.inventory_unit, after: count, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${product.name}: ${before} to ${count} ${unit}`);
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const count of COUNTS) await setCount(knex, count);
};

exports.down = async function down() {};
