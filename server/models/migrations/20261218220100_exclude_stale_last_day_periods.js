'use strict';

/**
 * Follow-up cleanup for 20261218220000_technician_employment_periods (frozen on push):
 * Excludes stale prior-stint paid_week_minimum_last_day values (< hire_date) from the inactive backfill
 * so inactive staff rehired after an earlier last day stay fail-closed until a verified exit date is entered.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('technician_employment_periods'))) return;
  await knex.raw(`
    WITH stale AS (
      SELECT id, paid_week_minimum_last_day
        FROM technicians
       WHERE COALESCE(employment_status, CASE WHEN active THEN 'active' ELSE 'inactive' END) = 'inactive'
         AND hire_date IS NOT NULL
         AND paid_week_minimum_last_day IS NOT NULL
         AND paid_week_minimum_last_day < hire_date
    ),
    removed AS (
      DELETE FROM technician_employment_periods p
       USING stale s
       WHERE p.technician_id = s.id
         AND p.started_on = s.paid_week_minimum_last_day
         AND p.ended_on = s.paid_week_minimum_last_day
      RETURNING p.technician_id
    )
    UPDATE technicians t
       SET employment_ended_on = NULL
      FROM stale s
     WHERE t.id = s.id
       AND t.employment_ended_on = s.paid_week_minimum_last_day
       AND NOT EXISTS (SELECT 1 FROM technician_employment_periods p WHERE p.technician_id = t.id)
  `);
};

exports.down = async function down() {
  // Data-preserving cleanup migration; roll forward rather than synthesizing stale periods.
};
