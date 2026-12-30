'use strict';

/** What the owner tapped on a teaching question or an audit in Agents (services/agent-board.js, owner "Yes" 2026-12-30).
 * `refs` holds record ids only, so an answer can become a test later without keeping names here. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('agent_board_answers')) return;
  await knex.schema.createTable('agent_board_answers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('item_key', 160).notNullable();
    t.string('kind', 30).notNullable();
    t.enu('answer', ['right', 'wrong', 'done'], { useNative: false, enumName: 'agent_board_answers_answer_check' }).notNullable();
    t.jsonb('refs').notNullable().defaultTo('{}');
    t.timestamp('answered_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['technician_id', 'item_key']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('agent_board_answers');
};
