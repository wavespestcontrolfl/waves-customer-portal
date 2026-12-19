'use strict';

/**
 * Separate-statement cleanup following 20261218220100_exclude_stale_last_day_periods (frozen on push):
 * Because PostgreSQL evaluates CTE DELETE and outer UPDATE under one snapshot, NOT EXISTS inside the
 * same statement saw the deleted period row. Running the UPDATE in its own statement clears any stale
 * employment_ended_on mirror once its synthetic period is gone.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('technician_employment_periods'))) return;
  await knex.raw(`
    UPDATE technicians t
       SET employment_ended_on = NULL
     WHERE COALESCE(t.employment_status, CASE WHEN t.active THEN 'active' ELSE 'inactive' END) = 'inactive'
       AND t.hire_date IS NOT NULL
       AND t.paid_week_minimum_last_day IS NOT NULL
       AND t.paid_week_minimum_last_day < t.hire_date
       AND t.employment_ended_on = t.paid_week_minimum_last_day
       AND NOT EXISTS (
         SELECT 1 FROM technician_employment_periods p WHERE p.technician_id = t.id
       )
  `);
};

exports.down = async function down() {
  // Data-preserving cleanup migration; roll forward rather than restoring stale separation dates.
};
