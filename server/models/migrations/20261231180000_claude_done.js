'use strict';

/** What Claude did without asking (owner "Okay, go." 2026-12-30: "WITHOUT ASKING, only" a lead status the records prove and a new
 * staff document draft). One row for each, made before the change, so the hourly limit counts it. `undo` holds what puts it back. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('claude_done')) return;
  await knex.schema.createTable('claude_done', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('change', 80).notNullable();
    t.uuid('target').notNullable();
    t.uuid('action_id').unique();
    t.jsonb('undo');
    t.timestamp('undone_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'created_at']);
    t.index(['change', 'target']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('claude_done');
};
