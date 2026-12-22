'use strict';

// What Waves would say in the glasses, one row per trigger (owner 2026-12-21, "ok start"). Written by
// services/spoken-alerts.js. Dry run for now: nothing speaks and nothing is sent.
// items holds a stable id and a topic code only ({"id":"text:SM...","code":"way_in"}): never a word of a text, a note
// or a name. technician_id and scheduled_service_id carry no foreign key on purpose, so a write here never takes a
// lock on a visit or a technician row.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('spoken_alerts')) return;
  await knex.schema.createTable('spoken_alerts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id'); // null: the visit has no technician
    t.text('kind').notNullable(); // parked | text
    t.text('trigger_ref').notNullable(); // the Bouncie trip id, or the message sid
    t.text('dedupe_key').notNullable().unique();
    t.uuid('scheduled_service_id');
    t.jsonb('items').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    t.timestamp('engine_event_at', { useTz: true });
    t.text('outcome').notNullable();
    t.timestamp('sent_at', { useTz: true });
    t.timestamp('spoken_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'created_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('spoken_alerts');
};
