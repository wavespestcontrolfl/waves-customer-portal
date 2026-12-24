/**
 * scheduled_services.same_day_fee: how much of the visit's price is the $75 same-day fee on a dead rodent job
 * (owner 2026-12-24). estimated_price stays the full total; the invoice prints this part as its own line.
 * Null = no fee. A column and not an add-on row, because an add-on row is read as a second service.
 */
const TABLE = 'scheduled_services';
const COLUMN = 'same_day_fee';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.schema.alterTable(TABLE, (t) => { t.decimal(COLUMN, 10, 2); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn(COLUMN); });
};
