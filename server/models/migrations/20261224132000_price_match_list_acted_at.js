/**
 * price_match_list.acted_at: the first day the owner asked for or bought the item. Only purchases since then count as
 * saved by the list. decided_at moves with every later decision, so it cannot say this.
 */
const TABLE = 'price_match_list';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'acted_at')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.timestamp('acted_at', { useTz: true }).nullable(); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'acted_at'))) return;
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('acted_at'); });
};
