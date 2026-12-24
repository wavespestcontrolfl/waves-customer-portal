'use strict';

/**
 * One row for each command from the glasses (services/glasses-commands.js, GATE_GLASSES_COMMANDS, off): which pass, which
 * card it made, how it may be confirmed, how it ended. Never the words, a name or an amount: those stay on the request's
 * own ib_tasks row. What it cost is in voice_command_log under the same task_id.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('glasses_commands')) return;
  await knex.schema.createTable('glasses_commands', (t) => {
    t.bigIncrements('seq'); // the order the server took them in: only the newest one can be confirmed from the glasses
    t.uuid('pass_id').notNullable().references('id').inTable('glasses_passes').onDelete('CASCADE');
    t.uuid('request_id').notNullable(); // made on the phone: one id runs once
    t.uuid('task_id');
    t.string('action', 80); // the tool of its card, or the first tool that answered
    t.string('outcome', 20); // card | asked | answered | on_phone | limit | failed; null while it runs
    t.integer('total_ms');
    t.boolean('asked_aloud').notNullable().defaultTo(false); // he heard a question: the next command may answer it
    t.uuid('card_id');
    t.string('card_hash', 64);
    t.string('ends', 10); // press | phone
    t.timestamp('press_until', { useTz: true });
    t.timestamp('pressed_at', { useTz: true });
    t.string('press_outcome', 30);
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['pass_id', 'request_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('glasses_commands');
};
