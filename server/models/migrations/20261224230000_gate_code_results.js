'use strict';

/**
 * What happened when staff tried a neighborhood gate code on a visit (owner 2026-12-24): it worked, or it did not. One
 * answer per code and stop (`stop`: the customer, home, technician and day it was tried); the newest stands. `code` is the code that was tried, so an answer never counts for a code
 * the office typed in later. Written and read by services/gate-code-results.js. Staff only, like the codes themselves.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('gate_code_results')) return;
  await knex.schema.createTable('gate_code_results', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('neighborhood_access_id').notNullable().references('id').inTable('neighborhood_access').onDelete('CASCADE');
    t.uuid('scheduled_service_id').notNullable().references('id').inTable('scheduled_services').onDelete('CASCADE');
    t.string('stop', 160).notNullable();
    t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.string('code', 100).notNullable();
    t.boolean('worked').notNullable();
    t.timestamp('tried_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['neighborhood_access_id', 'stop', 'code'], { indexName: 'gate_code_results_one_per_stop' });
    t.index('scheduled_service_id');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('gate_code_results');
};
