/**
 * epa_registrations, second step. asked_at: the last time a product's price was searched for, so the ones that wait longest go
 * first when the day's searches run out. read_at becomes facts_read_at: in this code read_at means a notification was read.
 */
const TABLE = 'epa_registrations';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'read_at')) await knex.schema.alterTable(TABLE, (t) => t.renameColumn('read_at', 'facts_read_at'));
  if (!(await knex.schema.hasColumn(TABLE, 'asked_at'))) await knex.schema.alterTable(TABLE, (t) => t.timestamp('asked_at', { useTz: true }));
};

exports.down = async function down(knex) {
  await knex.schema.alterTable(TABLE, (t) => {
    t.dropColumn('asked_at');
    t.renameColumn('facts_read_at', 'read_at');
  });
};
