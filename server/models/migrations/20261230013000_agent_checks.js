'use strict';

/** What a chat told the owner it would check later, and what it found (services/agent-checks.js, owner "Yes" 2026-12-30). */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('agent_checks')) return;
  await knex.schema.createTable('agent_checks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('what', 200).notNullable();
    t.string('chat', 80).notNullable();
    t.string('chat_link', 200);
    t.timestamp('due_at', { useTz: true }).notNullable();
    t.string('answer', 600); // null = not answered yet
    t.boolean('needs_you').notNullable().defaultTo(false);
    t.timestamp('answered_at', { useTz: true });
    t.timestamp('done_at', { useTz: true }); // the owner put it away
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'due_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('agent_checks');
};
