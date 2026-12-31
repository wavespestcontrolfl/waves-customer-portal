'use strict';

/** His answer starts Claude (services/claude-answers.js; owner "Okay, go." 2026-12-30). One row per thing he said, so it starts one
 * chat at most. `cards_only` marks a key that can look things up and ask him, and never change anything by itself. */
exports.up = async function up(knex) {
  if (!await knex.schema.hasColumn('claude_access_keys', 'cards_only')) {
    await knex.schema.alterTable('claude_access_keys', (t) => t.boolean('cards_only').notNullable().defaultTo(false));
  }
  if (await knex.schema.hasTable('claude_answer_starts')) return;
  await knex.schema.createTable('claude_answer_starts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('kind', 10).notNullable(); // 'check' or 'card'
    t.uuid('about_id').notNullable();
    t.string('said', 40).notNullable(); // which of his answers: its time for a check, its id for a card
    t.boolean('refused').notNullable().defaultTo(false);
    t.timestamp('asked_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('claimed_at', { useTz: true });
    t.unique(['about_id', 'said']);
    t.index(['technician_id', 'asked_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('claude_answer_starts');
  // Without the mark they would be full keys.
  await knex('claude_access_keys').where({ cards_only: true }).del();
  await knex.schema.alterTable('claude_access_keys', (t) => t.dropColumn('cards_only'));
};
