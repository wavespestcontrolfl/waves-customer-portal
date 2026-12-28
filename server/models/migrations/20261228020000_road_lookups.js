/** road_lookups: one row per Eastern month, how many paid road lines were asked of Google (services/scheduling/roads.js). */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('road_lookups')) return;
  await knex.schema.createTable('road_lookups', (t) => {
    t.text('month').primary();
    t.integer('lookups').notNullable().defaultTo(0);
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('road_lookups');
};
