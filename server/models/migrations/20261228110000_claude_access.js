'use strict';

/**
 * What the owner lets Claude reach in the portal (services/claude-access.js, owner "Yes." 2026-12-28): one row for the
 * login, kept when the key is renewed or deleted, so an area that is off stays off. The key itself is never stored.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('claude_access')) return;
  await knex.schema.createTable('claude_access', (t) => {
    t.uuid('technician_id').primary().references('id').inTable('technicians').onDelete('CASCADE');
    t.boolean('is_on').notNullable().defaultTo(true);
    t.jsonb('areas_off').notNullable().defaultTo('[]');
    t.uuid('key_id'); // the one key that works; null = none
    t.timestamp('key_expires_at', { useTz: true });
    t.timestamp('last_used_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('claude_access');
};
