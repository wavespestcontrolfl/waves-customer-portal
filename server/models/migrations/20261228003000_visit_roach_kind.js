/**
 * Which roach a cockroach visit treats, 'german' or 'native', picked on the visit's screen (owner 2026-12-27: the cockroach
 * services become one Cockroach Treatment, so the booked name no longer says it). Null until picked, and on every other visit.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('scheduled_services', 'roach_kind')) return;
  await knex.schema.alterTable('scheduled_services', (table) => { table.string('roach_kind', 20); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('scheduled_services', 'roach_kind'))) return;
  await knex.schema.alterTable('scheduled_services', (table) => { table.dropColumn('roach_kind'); });
};
