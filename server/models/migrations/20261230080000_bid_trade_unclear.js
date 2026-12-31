'use strict';

// A bid notice whose title does not name our work (services/bid-desk/index.js): listed as Check, with no alert.
const TABLE = 'bid_opportunities';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || (await knex.schema.hasColumn(TABLE, 'trade_unclear'))) return;
  await knex.schema.alterTable(TABLE, (t) => t.boolean('trade_unclear').notNullable().defaultTo(false));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, 'trade_unclear'))) return;
  await knex.schema.alterTable(TABLE, (t) => t.dropColumn('trade_unclear'));
};
