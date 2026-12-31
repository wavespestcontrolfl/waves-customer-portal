'use strict';

/** "Use this answer next time" (owner "Okay, go." 2026-12-30): what he answered, by the topic the chat gave. He can remove each. */
exports.up = async function up(knex) {
  if (!await knex.schema.hasColumn('agent_checks', 'topic')) await knex.schema.alterTable('agent_checks', (t) => t.string('topic', 60));
  if (await knex.schema.hasTable('owner_saved_answers')) return;
  await knex.schema.createTable('owner_saved_answers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('topic', 60).notNullable();
    t.string('ask', 140).notNullable();
    t.text('answer').notNullable();
    t.integer('used').notNullable().defaultTo(0);
    t.timestamp('used_at', { useTz: true });
    t.timestamp('saved_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['technician_id', 'topic']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('owner_saved_answers');
  await knex.schema.alterTable('agent_checks', (t) => t.dropColumn('topic'));
};
