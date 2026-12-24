/**
 * station_placement_plans.notice: what the office still has to be told about a plan ({ action, why, doneWhen }), written with the
 * plan itself and cleared once the alert is saved, so a failed alert is tried again. Additive; down drops the column.
 */
const TABLE = 'station_placement_plans';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'notice')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.jsonb('notice'); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'notice'))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('notice'); });
};
