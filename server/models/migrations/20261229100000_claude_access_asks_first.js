'use strict';

/** The owner's "Ask me first" switch for Claude (services/claude-changes.js, owner "Give it access to everything." 2026-12-28).
 * On until he turns it off himself. */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('claude_access', 'asks_first')) return;
  await knex.schema.alterTable('claude_access', (t) => { t.boolean('asks_first').notNullable().defaultTo(true); });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('claude_access', 'asks_first')) await knex.schema.alterTable('claude_access', (t) => { t.dropColumn('asks_first'); });
};
