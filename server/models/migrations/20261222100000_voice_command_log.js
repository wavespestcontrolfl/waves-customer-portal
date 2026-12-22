'use strict';

/**
 * voice_command_log: one row for each paid voice command call (services/intelligence-bar/voice-spend.js). Two jobs:
 *   - the $25 a month limit for all glasses builds (owner 2026-12-21): the worst cost is reserved here before the call,
 *     the real cost replaces it after, and the month's sum is read under a lock. `lane` names the build that spent it.
 *   - the count of how each spoken command ended (a card, a question, or today's path and why) and how long it took.
 * Never the words, a name or an amount: those stay on the request's own ib_tasks row. No foreign key on purpose, so an
 * expired task never takes its spend off the month.
 */
const TABLE = 'voice_command_log';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('lane', 60).notNullable();
    t.string('month', 7).notNullable(); // Eastern YYYY-MM
    t.uuid('task_id');
    t.string('model', 80).notNullable();
    t.decimal('reserved_usd', 12, 6).notNullable();
    t.decimal('spent_usd', 12, 6); // null until the call settles: the reserve counts
    t.string('action', 80);
    t.string('outcome', 20); // card | asked | full_bar
    t.string('reason', 60);
    t.integer('total_ms');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['month']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
