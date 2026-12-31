'use strict';

/** Which chat took a start (services/claude-answers.js), so the same one can ask again after a lost reply. */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('claude_answer_starts', 'claimed_by')) return;
  await knex.schema.alterTable('claude_answer_starts', (t) => t.string('claimed_by', 40));
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('claude_answer_starts', (t) => t.dropColumn('claimed_by'));
};
