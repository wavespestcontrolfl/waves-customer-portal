/**
 * property_preferences.preferred_day accepts Saturday and Sunday (owner 2026-12-26): a customer can pick a weekend
 * day as their best day. The column's own CHECK (20260401000005) allowed Monday to Friday only.
 */
const CHECK = 'property_preferences_preferred_day_check';
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'no_preference'];

async function allowDays(knex, days) {
  await knex.raw(`ALTER TABLE property_preferences DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE property_preferences ADD CONSTRAINT ${CHECK}
    CHECK (preferred_day IN (${days.map((day) => `'${day}'`).join(', ')}))`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('property_preferences'))) return;
  await allowDays(knex, [...WEEKDAYS, 'saturday', 'sunday']);
};

// The old CHECK cannot hold a weekend pick, so those go back to no preference first.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('property_preferences'))) return;
  await knex('property_preferences').whereIn('preferred_day', ['saturday', 'sunday']).update({ preferred_day: 'no_preference' });
  await allowDays(knex, WEEKDAYS);
};
