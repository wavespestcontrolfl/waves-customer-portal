/**
 * Stops a technician adds to their day from the Truck page (owner 2026-12-24): gas, or a SiteOne branch with an order waiting.
 *
 * calendar_reminders.stop_key         'gas' or 'siteone:<branch>'; null for every other reminder. One live stop of each per technician and day.
 * calendar_reminders.google_place_id  the gas station's Google place id (Google lets it be kept; its name and price are never stored).
 * gas_lookups                         one row per Eastern month: how many paid gas price lookups were sent (services/gas-stations.js).
 *
 * Additive. down() drops the counter and leaves the two columns, which hold a technician's own stops.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('calendar_reminders')) {
    await knex.raw('ALTER TABLE calendar_reminders ADD COLUMN IF NOT EXISTS stop_key text, ADD COLUMN IF NOT EXISTS google_place_id text');
    await knex.raw("CREATE UNIQUE INDEX IF NOT EXISTS calendar_reminders_one_live_stop ON calendar_reminders (assigned_to_id, reminder_date, stop_key) WHERE stop_key IS NOT NULL AND status = 'active'");
  }
  if (await knex.schema.hasTable('gas_lookups')) return;
  await knex.schema.createTable('gas_lookups', (t) => {
    t.text('month').primary();
    t.integer('lookups').notNullable().defaultTo(0);
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('gas_lookups');
};
