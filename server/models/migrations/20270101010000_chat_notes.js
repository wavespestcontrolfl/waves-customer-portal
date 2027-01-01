'use strict';

/** Where each piece of work stands, saved by the chat that does it (services/chat-notes.js, owner "Yes." 2026-12-31). One row for each save. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('chat_notes')) return;
  await knex.schema.createTable('chat_notes', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('name_key', 80).notNullable(); // the name in small letters and single spaces: one piece of work
    t.integer('version').notNullable();
    t.string('name', 80).notNullable();
    t.text('goal').notNullable();
    t.text('done').notNullable();
    t.text('next').notNullable();
    t.text('waits_on_him').notNullable();
    t.jsonb('links').notNullable();
    t.boolean('finished').notNullable();
    t.timestamp('saved_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['technician_id', 'name_key', 'version']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('chat_notes');
};
