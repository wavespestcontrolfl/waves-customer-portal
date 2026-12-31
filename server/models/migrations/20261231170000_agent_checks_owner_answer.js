'use strict';

/** The owner answers a chat's question on Agents, Waiting (owner "Okay, go." 2026-12-30): what it asks him in one line, up to
 * three answers to pick from, and what he said. His answer counts only while it is newer than `answered_at`: a question the
 * chat wrote again makes it old. */
const COLUMNS = ['ask', 'choices', 'owner_answer', 'owner_answered_at'];

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('agent_checks', 'ask')) return;
  await knex.schema.alterTable('agent_checks', (t) => {
    t.string('ask', 140);
    t.jsonb('choices');
    t.text('owner_answer');
    t.timestamp('owner_answered_at', { useTz: true });
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('agent_checks', (t) => t.dropColumns(...COLUMNS));
};
