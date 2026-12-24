/**
 * "Don't restock" (owner 2026-12-24): products_catalog.no_restock (boolean, NOT NULL, default false).
 *
 * An admin ticks it on a product in Inventory. The Running low list and the weekly low-stock alert then leave the product
 * out, unless a booked visit needs more of it than there is. Every row starts false, so nothing changes until someone
 * ticks one. down() drops the column and the ticks with it.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('products_catalog', 'no_restock')) return;
  await knex.schema.alterTable('products_catalog', (t) => { t.boolean('no_restock').notNullable().defaultTo(false); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'no_restock'))) return;
  await knex.schema.alterTable('products_catalog', (t) => { t.dropColumn('no_restock'); });
};
