/** A staff photo of a piece of equipment, kept like products_catalog.photo_s3_key. Shown to staff only, never to customers. */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment')) || await knex.schema.hasColumn('equipment', 'photo_s3_key')) return;
  await knex.schema.alterTable('equipment', (t) => t.string('photo_s3_key', 300));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('equipment')) || !(await knex.schema.hasColumn('equipment', 'photo_s3_key'))) return;
  await knex.schema.alterTable('equipment', (t) => t.dropColumn('photo_s3_key'));
};
