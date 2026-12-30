'use strict';

// What the call move agent read on a call (services/call-move-agent.js): both answers and the decision. One row per
// call, mode and version: a call processed again replaces its row, and the replay skips a call that has one.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('call_move_reads')) return;
  await knex.schema.createTable('call_move_reads', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('call_log_id').notNullable().references('id').inTable('call_log').onDelete('CASCADE');
    t.string('mode', 10).notNullable();
    t.string('version', 40).notNullable();
    t.string('action', 10).notNullable();
    t.string('reason', 100);
    t.jsonb('decision').notNullable();
    t.jsonb('first_read').notNullable();
    t.jsonb('second_read');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['call_log_id', 'mode', 'version']);
    t.index(['mode', 'created_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('call_move_reads');
};
