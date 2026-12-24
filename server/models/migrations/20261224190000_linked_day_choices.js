'use strict';

/**
 * linked_day_choices: the office's own answer to "does this job go on the same invoice as the customer's other jobs
 * that day?" (owner 2026-12-24, "the option of joining or linking services"). One row per job. `service_date` is the
 * day the answer was given for: a job moved to another day drops the answer, a move within the day keeps it.
 * Read and written by services/linked-day-jobs.js. It changes no time, route, price or invoice by itself.
 */
const TABLE = 'linked_day_choices';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('scheduled_service_id').primary().references('id').inTable('scheduled_services').onDelete('CASCADE');
    t.date('service_date').notNullable();
    t.boolean('linked').notNullable();
    t.uuid('chosen_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamp('chosen_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
