/**
 * The 3 uniform shirts on the shelf are Port Authority K540LS (owner 2026-12-28, asked "are all three uniform shirts K110LS, or are
 * some K540LS?": "K540LS"). 20261228230000 saved his count on K110LS, so the 3 move to their own row and K110LS has none on hand.
 *
 * - K110LS stays the shirt to reorder, with its specs and prices.
 * - K540LS specs are those several sellers agree on, 2026-12-28. They differ on the fabric weight, so it is left out. No store page
 *   could be opened for a price, so it has none.
 *
 * Only a count that file wrote, while nothing else has moved that stock. A K540LS already listed is left alone.
 * down() is a no-op: stock may have moved by then, and audit_log holds what was written.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228230200_counted_shirts_are_k540ls';
const COUNT = 3;
const REASON = 'The 3 uniform shirts the owner counted are K540LS';
const SHIRT = {
  name: 'Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)', manufacturer: 'Port Authority', sku: 'K540LS',
  label_source_note: 'Silk Touch Performance. 100% polyester double knit, snag resistant. Silky self-fabric collar, 3 buttons, no neck tag. '
    + 'Sold blank; the Waves patch is ironed on. Reorder K110LS instead: it has the flat knit collar.',
  container_size: '1 each', category: 'supplies', inventory_unit: 'each', default_unit: 'each', inventory_on_hand: COUNT, active: true,
  needs_pricing: true, customer_visibility: 'internal_only',
};

const recordCount = (knex, id, before, after) => knex('product_inventory_movements').insert({
  product_id: id, movement_type: 'correction', quantity: after - (before || 0), unit: 'each', stock_before: before, stock_after: after,
  metadata: { source: 'owner_count_via_claude', reason: REASON, setTotal: after, delta: after - (before || 0) },
});

const audit = (knex, action, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'products_catalog', resource_id: String(id),
  metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
});

// The K110LS row still holding the count 20261228230000 gave it, and no other stock change.
async function wronglyCounted(knex) {
  const rows = await knex('products_catalog').whereRaw("name ~* 'k110ls'").where({ inventory_on_hand: COUNT, inventory_unit: 'each' }).forUpdate().select('id', 'name');
  if (rows.length !== 1) return null;
  const moves = await knex('product_inventory_movements').where({ product_id: rows[0].id }).select('metadata');
  const ours = moves.length === 1 && moves[0].metadata?.reason === `Physical count by the owner: ${COUNT}`;
  return ours ? rows[0] : null;
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const listed = await knex('products_catalog').whereRaw("name ~* 'k540ls'").first('name');
  const k110 = await wronglyCounted(knex);
  if (listed || !k110) {
    console.warn(`[${MIGRATION}] count not moved: ${listed ? `already listed as "${listed.name}"` : 'the K110LS count is not the one we wrote, or its stock has moved'}`);
    return;
  }
  await knex('products_catalog').where({ id: k110.id }).update({ inventory_on_hand: 0, updated_at: knex.fn.now() });
  await recordCount(knex, k110.id, COUNT, 0);
  await audit(knex, 'none_on_hand', k110.id, { name: k110.name, before: COUNT, after: 0 });
  const [{ id }] = await knex('products_catalog').insert(SHIRT).returning('id');
  await recordCount(knex, id, null, COUNT);
  await audit(knex, 'added', id, { name: SHIRT.name, count: COUNT });
};

exports.down = async function down() {};
