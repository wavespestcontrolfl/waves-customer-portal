/**
 * What a one-time lawn visit treats when neither its service nor its estimate says (owner 2026-12-26: "the treatment picker on
 * the job card"). Saved from the job card; the booked service, its price and its estimate link stay as they are. Null on every
 * other visit.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('scheduled_services', 'lawn_treatment')) return;
  await knex.schema.alterTable('scheduled_services', (table) => { table.string('lawn_treatment', 20); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('scheduled_services', 'lawn_treatment'))) return;
  await knex.schema.alterTable('scheduled_services', (table) => { table.dropColumn('lawn_treatment'); });
};
