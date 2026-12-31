/**
 * rebate_money.owed_before: what the row said before it was marked paid ({ status, amount }), so Undo puts it back.
 * Null for points redeemed without being owed first.
 * rebate_programs.window_on: the day of the source the dates came from. An older email never replaces newer dates.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('rebate_money', 'owed_before'))) await knex.schema.alterTable('rebate_money', (t) => { t.jsonb('owed_before').nullable(); });
  if (!(await knex.schema.hasColumn('rebate_programs', 'window_on'))) await knex.schema.alterTable('rebate_programs', (t) => { t.date('window_on').nullable(); });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('rebate_money', 'owed_before')) await knex.schema.alterTable('rebate_money', (t) => { t.dropColumn('owed_before'); });
  if (await knex.schema.hasColumn('rebate_programs', 'window_on')) await knex.schema.alterTable('rebate_programs', (t) => { t.dropColumn('window_on'); });
};
