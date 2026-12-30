'use strict';

/** The outside services the owner turned off for Claude (services/claude-access-areas.js CONNECTIONS, owner "Yes." 2026-12-30). None at first. */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('claude_access', 'connections_off')) return;
  await knex.schema.alterTable('claude_access', (t) => { t.jsonb('connections_off').notNullable().defaultTo('[]'); });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('claude_access', 'connections_off')) await knex.schema.alterTable('claude_access', (t) => { t.dropColumn('connections_off'); });
};
