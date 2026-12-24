'use strict';

// Message office (owner 2026-12-22): a technician's questions to the owner and his answers. Kept apart from customer texts
// (sms_log, conversations, messages) on purpose, so nothing here can be sent to a customer. One thread per technician.
// technician_id and scheduled_service_id carry no foreign key, so a write never takes a lock on a visit or staff row.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('staff_chat_messages')) return;
  await knex.schema.createTable('staff_chat_messages', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable(); // whose thread
    t.text('sender').notNullable(); // technician | owner
    t.uuid('sender_id').notNullable();
    t.uuid('client_id').notNullable().unique(); // one per message, so a resend never writes it twice
    t.text('body').notNullable().defaultTo('');
    t.jsonb('photos').notNullable().defaultTo(knex.raw("'[]'::jsonb")); // [{ key, mimeType }]
    t.uuid('scheduled_service_id'); // the stop he asked from
    t.timestamp('read_at', { useTz: true }); // the owner opened a question
    t.timestamp('acked_at', { useTz: true }); // the technician tapped Got it on an answer
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'created_at']);
  });
  await knex.raw("ALTER TABLE staff_chat_messages ADD CONSTRAINT staff_chat_messages_sender_check CHECK (sender IN ('technician', 'owner'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('staff_chat_messages');
};
