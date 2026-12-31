'use strict';

/**
 * Truck care in the monthly score (owner 2026-12-28): 15%, for a technician who has signed the letter that says so.
 *
 * - tech_truck_care_terms: the letter each technician signed and the day. No row = truck care is not in their score.
 * - tech_truck_care_excuses: one truck task the owner took out of the score (truck in the shop, the app was down).
 *
 * Additive. The down keeps both: dropping them would change scores that already set a commission rate.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tech_truck_care_terms'))) {
    await knex.schema.createTable('tech_truck_care_terms', (t) => {
      t.uuid('technician_id').primary().references('id').inTable('technicians').onDelete('CASCADE');
      t.string('letter', 60).notNullable();
      t.date('signed_on').notNullable();
      t.uuid('recorded_by').nullable();
      t.timestamp('recorded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }
  if (!(await knex.schema.hasTable('tech_truck_care_excuses'))) {
    await knex.schema.createTable('tech_truck_care_excuses', (t) => {
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      t.string('task_key', 40).notNullable();
      t.uuid('excused_by').nullable();
      t.timestamp('excused_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.primary(['technician_id', 'task_key']);
    });
  }
};

exports.down = async function down() {};
