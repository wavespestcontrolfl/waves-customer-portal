'use strict';

/**
 * technicians.can_use_office_messages — may this technician use Messages the way the office
 * does (owner 2026-12-22: "Even the communications need to be mirrored by the admin section")?
 *
 * Read only by services/tech-messages.js. Every row starts false (the column default); the
 * owner turns a technician on in the Team tab (PUT /admin/timetracking/technicians/:id,
 * `canUseOfficeMessages`). Additive and idempotent.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('technicians', 'can_use_office_messages')) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.boolean('can_use_office_messages').notNullable().defaultTo(false);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'can_use_office_messages'))) return;
  await knex.schema.alterTable('technicians', (t) => {
    t.dropColumn('can_use_office_messages');
  });
};
