/** A staff photo of the product (owner 2026-12-22: pictures instead of icons). Shown to staff only, never to customers. */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('products_catalog', 'photo_s3_key')) return;
  await knex.schema.alterTable('products_catalog', (t) => t.string('photo_s3_key', 300));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'photo_s3_key'))) return;
  await knex.schema.alterTable('products_catalog', (t) => t.dropColumn('photo_s3_key'));
};
