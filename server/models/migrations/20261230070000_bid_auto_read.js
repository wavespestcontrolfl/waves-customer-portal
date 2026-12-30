'use strict';

// The portal's own read of a bid (GATE_BID_AUTO_READ): when it started, and what it cost in cents. The cost is the most it could
// be until the read is over. Both stay when a person reads the bid again, so a month's total never drops.
const TABLE = 'bid_drafts';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || (await knex.schema.hasColumn(TABLE, 'auto_read_at'))) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.timestamp('auto_read_at', { useTz: true }).nullable();
    t.decimal('auto_cost_cents', 10, 4).notNullable().defaultTo(0);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, 'auto_read_at'))) return;
  await knex.schema.alterTable(TABLE, (t) => t.dropColumns('auto_read_at', 'auto_cost_cents'));
};
