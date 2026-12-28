'use strict';

/** The owner's "Make changes" switch for Claude (services/claude-changes.js, owner "Read and change access. All access." 2026-12-28). */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('claude_access', 'changes_on')) return;
  await knex.schema.alterTable('claude_access', (t) => { t.boolean('changes_on').notNullable().defaultTo(true); });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('claude_access', 'changes_on')) await knex.schema.alterTable('claude_access', (t) => { t.dropColumn('changes_on'); });
};
