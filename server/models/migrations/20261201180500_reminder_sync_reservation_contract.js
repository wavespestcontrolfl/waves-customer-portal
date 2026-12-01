/**
 * Restore the single-line `(old_appt_time AT TIME ZONE 'America/New_York')::date,
 * (old_appt_time AT TIME ZONE 'America/New_York')::time,` call formatting inside
 * sync_appointment_reminder_on_service_change() so 20260906000020_reservation_arrival
 * rollback/reapply string contract checks stay green.
 *
 * Supersedes 20261201180000_reminder_same_property_tech_bucket (frozen after push).
 */

const SPLIT_CALL_ARGS = /\(old_appt_time AT TIME ZONE 'America\/New_York'\)::date,\s*\n\s*\(old_appt_time AT TIME ZONE 'America\/New_York'\)::time,/g;
const CONTRACT_CALL_ARGS = "(old_appt_time AT TIME ZONE 'America/New_York')::date, (old_appt_time AT TIME ZONE 'America/New_York')::time,";

exports.up = async function up(knex) {
  const hasServices = await knex.schema.hasTable('scheduled_services');
  const hasReminders = await knex.schema.hasTable('appointment_reminders');
  if (!hasServices || !hasReminders) return;

  const result = await knex.raw(
    `SELECT pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proname = 'sync_appointment_reminder_on_service_change'
        AND n.nspname = current_schema()`
  );
  if (result.rows.length !== 1) return;

  const current = result.rows[0].definition;
  const updated = current.replace(SPLIT_CALL_ARGS, CONTRACT_CALL_ARGS);
  if (updated !== current) {
    await knex.raw(updated);
  }
};

exports.down = async function down() {
  // Formatting-only contract alignment; no behavioral change to revert and
  // keeping single-line call formatting preserves 20260906000020 rollback safety.
};
