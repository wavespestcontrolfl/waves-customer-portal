'use strict';

/**
 * stop_text_holds: one row per finished visit whose finished-visit text waits for the other jobs at its stop
 * (owner 2026-12-30: "The text message went out. Should have held."). Written and emptied by services/stop-text-hold.js,
 * dark behind GATE_HOLD_STOP_TEXT. `message` is the sms_log row the text goes out as. The row is deleted when the text goes out.
 */
const TABLE = 'stop_text_holds';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('scheduled_service_id').primary().references('id').inTable('scheduled_services').onDelete('CASCADE');
    t.uuid('service_record_id').notNullable().references('id').inTable('service_records').onDelete('CASCADE');
    t.jsonb('message').notNullable();
    // The report's link as the text prints it, and as the home's own contacts get it (null: they get none).
    t.text('report_url').notNullable();
    t.text('contact_report_url');
    // Null = the office was told; it waits for their Send or for the last job.
    t.timestamp('next_check_at', { useTz: true }).defaultTo(knex.fn.now());
    t.timestamp('send_requested_at', { useTz: true });
    t.uuid('send_requested_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.integer('tries').notNullable().defaultTo(0);
    t.timestamps(true, true);
    t.index(['next_check_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
