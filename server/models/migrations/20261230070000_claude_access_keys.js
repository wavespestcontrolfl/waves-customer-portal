'use strict';

/**
 * One Claude key for each place it is saved, so renewing one leaves the others working (services/claude-access.js,
 * owner "Yes." 2026-12-30). The key in use moves over and keeps working. claude_access.key_id stays for the server
 * that is still running while this deploys. A key itself is never stored.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('claude_access_keys')) return;
  await knex.schema.createTable('claude_access_keys', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('name', 40).notNullable();
    t.uuid('key_id').notNullable().unique();
    t.timestamp('key_expires_at', { useTz: true }).notNullable();
    t.timestamp('last_used_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw('CREATE UNIQUE INDEX claude_access_keys_one_name ON claude_access_keys (technician_id, lower(name))');
  await knex.raw(`INSERT INTO claude_access_keys (technician_id, name, key_id, key_expires_at, last_used_at)
    SELECT technician_id, 'waves-portal-and-astro', key_id, key_expires_at, last_used_at FROM claude_access
    WHERE key_id IS NOT NULL AND key_expires_at IS NOT NULL`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('claude_access_keys');
};
