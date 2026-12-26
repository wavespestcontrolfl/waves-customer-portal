'use strict';

/**
 * WDO inspection and Arborjet injection are Cleared for every technician (owner 2026-12-26: "make them
 * on for all"). 20261225040000 started anyone not taking field work at Off; this gives every technician
 * a Cleared row for both. A row that is already Cleared keeps who verified it. New hires get the same
 * from seedNewHireCapabilities (services/technician-capabilities.js).
 *
 * Down is a no-op: a later choice made in Staff > Skills must not be undone by a rollback.
 */
const TABLE = 'technician_capabilities';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`
    INSERT INTO ${TABLE} (technician_id, service_category, capability_level, source, active, updated_at)
    SELECT t.id, c.category, 'qualified', 'system_default', true, now()
      FROM technicians t CROSS JOIN (VALUES ('wdo'), ('arborjet')) AS c(category)
    ON CONFLICT (technician_id, service_category) DO UPDATE
      SET capability_level = 'qualified', active = true, source = 'system_default',
          verified_by = NULL, verified_at = NULL, updated_at = now()
      WHERE NOT (${TABLE}.active AND ${TABLE}.capability_level = 'qualified')
  `);
};

exports.down = async function down() {};
