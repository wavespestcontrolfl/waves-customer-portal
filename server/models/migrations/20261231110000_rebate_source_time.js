/**
 * rebate_programs.window_at replaces window_on (20261231104500): the moment of the source the dates came from, so the
 * later of two emails on one day stands. window_on never held anything a run cannot write again.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('rebate_programs', 'window_at'))) await knex.schema.alterTable('rebate_programs', (t) => { t.timestamp('window_at', { useTz: true }).nullable(); });
  if (await knex.schema.hasColumn('rebate_programs', 'window_on')) await knex.schema.alterTable('rebate_programs', (t) => { t.dropColumn('window_on'); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('rebate_programs', 'window_on'))) await knex.schema.alterTable('rebate_programs', (t) => { t.date('window_on').nullable(); });
  if (await knex.schema.hasColumn('rebate_programs', 'window_at')) await knex.schema.alterTable('rebate_programs', (t) => { t.dropColumn('window_at'); });
};
