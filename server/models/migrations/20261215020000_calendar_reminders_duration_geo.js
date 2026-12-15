'use strict';

/**
 * Add 30-minute default duration and free-geocoded coordinates to `calendar_reminders`
 * so timed reminders and drive-bys tie into auto-dispatch, route planning, and drive time.
 *
 * down() refuses when any reminder stores custom duration or coordinates so an
 * accidental rollback never silently drops recorded reminder timing or pins.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('calendar_reminders'))) return;

  const hasDuration = await knex.schema.hasColumn('calendar_reminders', 'duration_minutes');
  const hasLat = await knex.schema.hasColumn('calendar_reminders', 'lat');
  const hasLng = await knex.schema.hasColumn('calendar_reminders', 'lng');
  const hasGeocodeAttempted = await knex.schema.hasColumn('calendar_reminders', 'geocode_attempted_at');

  await knex.schema.alterTable('calendar_reminders', (table) => {
    if (!hasDuration) table.integer('duration_minutes').notNullable().defaultTo(30);
    if (!hasLat) table.double('lat');
    if (!hasLng) table.double('lng');
    if (!hasGeocodeAttempted) table.timestamp('geocode_attempted_at', { useTz: true });
  });

  await knex.raw(`
    ALTER TABLE calendar_reminders
      DROP CONSTRAINT IF EXISTS calendar_reminders_duration_check,
      DROP CONSTRAINT IF EXISTS calendar_reminders_coords_check,
      ADD CONSTRAINT calendar_reminders_duration_check CHECK (duration_minutes BETWEEN 15 AND 480),
      ADD CONSTRAINT calendar_reminders_coords_check CHECK (
        (lat IS NULL AND lng IS NULL)
        OR (lat IS NOT NULL AND lng IS NOT NULL AND lat <> 0 AND lng <> 0)
      )
  `);

  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_calendar_reminders_date_status_timed
      ON calendar_reminders (reminder_date, status, assigned_to_id)
      WHERE reminder_time IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('calendar_reminders'))) return;
  const hasLat = await knex.schema.hasColumn('calendar_reminders', 'lat');
  const hasDuration = await knex.schema.hasColumn('calendar_reminders', 'duration_minutes');
  if (hasLat || hasDuration) {
    const [{ count }] = await knex('calendar_reminders')
      .where((qb) => {
        if (hasLat) qb.whereNotNull('lat');
        if (hasDuration) qb.orWhereNot('duration_minutes', 30);
      })
      .count('id as count');
    if (Number(count) > 0) {
      throw new Error('Refusing to drop calendar_reminders duration/geo columns while populated rows exist');
    }
  }

  await knex.raw('DROP INDEX IF EXISTS idx_calendar_reminders_date_status_timed');
  await knex.raw(`
    ALTER TABLE calendar_reminders
      DROP CONSTRAINT IF EXISTS calendar_reminders_duration_check,
      DROP CONSTRAINT IF EXISTS calendar_reminders_coords_check
  `);

  const hasLng = await knex.schema.hasColumn('calendar_reminders', 'lng');
  const hasGeocodeAttempted = await knex.schema.hasColumn('calendar_reminders', 'geocode_attempted_at');
  await knex.schema.alterTable('calendar_reminders', (table) => {
    if (hasGeocodeAttempted) table.dropColumn('geocode_attempted_at');
    if (hasLng) table.dropColumn('lng');
    if (hasLat) table.dropColumn('lat');
    if (hasDuration) table.dropColumn('duration_minutes');
  });
};
