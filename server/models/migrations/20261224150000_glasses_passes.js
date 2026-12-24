'use strict';

/**
 * One row for each iPhone that may send commands from the glasses while it is locked (services/glasses-pass.js, owner
 * 2026-12-24, GATE_GLASSES_COMMANDS, off). The pass itself is a signed token on that iPhone; ending the row ends it on
 * the next request.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('glasses_passes')) return;
  await knex.schema.createTable('glasses_passes', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.string('session_sid', 64).notNullable(); // the sign-in it belongs to
    t.integer('token_version').notNullable(); // a password change ends it
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('last_used_at', { useTz: true });
    t.timestamp('ended_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id']);
  });
  await knex.raw('CREATE UNIQUE INDEX glasses_passes_one_per_sign_in ON glasses_passes (session_sid) WHERE ended_at IS NULL');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('glasses_passes');
};
