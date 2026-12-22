'use strict';

/**
 * technicians.can_manage_billing — may this technician handle billing for customers on
 * their own route (owner 2026-12-22: give the technician the access, tell the admins
 * with a notification each time).
 *
 * Read only behind GATE_TECH_BILLING (services/tech-billing.js). Every row starts false
 * (the column default); the owner turns a technician on in the Team tab
 * (PUT /admin/timetracking/technicians/:id, `canManageBilling`). Additive and idempotent.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('technicians', 'can_manage_billing')) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.boolean('can_manage_billing').notNullable().defaultTo(false);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'can_manage_billing'))) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.dropColumn('can_manage_billing');
  });
};
