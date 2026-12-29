/**
 * Archive for Inventory products (owner 2026-12-29). archived_at takes a product off the list; `active` goes off with it, so every
 * picker that already leaves inactive products out leaves it out too. active_before_archive is what Restore puts back, so a
 * product retired earlier does not come back into use. No row changes here.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  if (await knex.schema.hasColumn('products_catalog', 'archived_at')) return;
  await knex.schema.alterTable('products_catalog', (t) => {
    t.timestamp('archived_at', { useTz: true }).nullable();
    t.boolean('active_before_archive').nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'archived_at'))) return;
  await knex('products_catalog').whereNotNull('archived_at').update({ active: knex.ref('active_before_archive') });
  await knex.schema.alterTable('products_catalog', (t) => t.dropColumns('archived_at', 'active_before_archive'));
};
