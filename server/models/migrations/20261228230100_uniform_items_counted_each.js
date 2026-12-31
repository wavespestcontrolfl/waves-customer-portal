/**
 * The uniform belt, shirt and patches are sized "1 each". 20261228230000 wrote "1 belt", "1 shirt" and "1 patch", which the price
 * calculator (parsePackCount) cannot count, so a later price save would have left the shirt's price stale. It can count "1 pair".
 *
 * Only the sizes and price rows that file wrote, found by its audit rows, and only while they still say what it wrote.
 * down() is a no-op: the rows are admin-editable.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228230100_uniform_items_counted_each';
const WROTE = 'migration:20261228230000_uniform_items';
const OLD_SIZES = ['1 belt', '1 shirt', '1 patch'];
const EACH = '1 each';

const wroteIds = (knex, actions) => knex('audit_log').whereIn('action', actions.map((action) => `${WROTE}:${action}`));

async function resize(knex, table, column, id) {
  const [row] = await knex(table).where({ id }).whereIn(column, OLD_SIZES).update({ [column]: EACH, updated_at: knex.fn.now() }).returning('id');
  if (!row) return;
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:resized`, resource_type: table, resource_id: String(id),
    metadata: { migration: MIGRATION, column, after: EACH }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'vendor_pricing', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const priceIds = await wroteIds(knex, ['price_added']).pluck('resource_id');
  const productIds = priceIds.length ? await knex('vendor_pricing').whereIn('id', priceIds).distinct().orderBy('product_id').pluck('product_id') : [];
  // The price form's order: this lock first, then the product's rows.
  for (const id of productIds) await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(id)]);
  for (const id of priceIds) await resize(knex, 'vendor_pricing', 'quantity', id);
  const sized = await wroteIds(knex, ['added', 'blanks_filled'])
    .whereRaw("(action = ? OR metadata->'after'->>'container_size' IS NOT NULL)", [`${WROTE}:added`]).distinct('resource_id').pluck('resource_id');
  for (const id of sized) await resize(knex, 'products_catalog', 'container_size', id);
  for (const id of productIds) await require('../../routes/admin-inventory').recalcBestPrice(id, knex);
};

exports.down = async function down() {};
