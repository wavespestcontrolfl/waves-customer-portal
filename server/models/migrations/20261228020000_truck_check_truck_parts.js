'use strict';

/**
 * The truck check also looks at the truck itself (owner 2026-12-28): tires, lights, leaks and warning lights.
 *
 * - equipment_checks.truck_results: [{ part, state: ok | problem, note, photos }]. Null on a check from before this.
 * - maintenance_alerts.photos: storage keys of the pictures a technician added to the problem, [{ key, mimeType }].
 *
 * Additive, no backfill. The down keeps the columns: dropping them would lose what technicians reported.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('equipment_checks', 'truck_results'))) {
    await knex.schema.alterTable('equipment_checks', (t) => { t.jsonb('truck_results').nullable(); });
  }
  if (!(await knex.schema.hasColumn('maintenance_alerts', 'photos'))) {
    await knex.schema.alterTable('maintenance_alerts', (t) => { t.jsonb('photos').nullable(); });
  }
};

exports.down = async function down() {};
