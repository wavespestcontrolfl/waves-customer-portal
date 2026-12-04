/**
 * Partial unique index for live `auto_inventory` restock requests (PR 2 of
 * zero-tech-work full-auto inventory, owner 2026-12-04 "build live now").
 * Ensures at most one non-terminal (open|ordered) auto_inventory request per
 * product even under concurrent Friday sweep retries.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('product_restock_requests'))) return;
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS product_restock_requests_auto_inventory_live_uniq
      ON product_restock_requests (product_id)
      WHERE status NOT IN ('received', 'cancelled') AND source = 'auto_inventory'
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('product_restock_requests'))) return;
  await knex.raw('DROP INDEX IF EXISTS product_restock_requests_auto_inventory_live_uniq');
};
