/**
 * Three categories now follow one alert's own switch (alert-settings-catalog.js `claims`). 20261224180000 wrote Off on the
 * category for every admin where it was closed for the shared bell; the alert is closed here too, or it would start ringing.
 * An alert somebody already picked a level for keeps it.
 */
const ONE_ALERT = { 'category:customer_landline_from_call': 'customer_landline_from_call', 'category:estimate_stuck': 'estimate_stuck', 'category:dispute': 'dispute_opened' };
const OFF = { push_enabled: false, bell_enabled: false, sound_enabled: false, level: 'off' };

exports.up = async function up(knex) {
  const closed = await knex('notification_preferences').whereIn('trigger_key', Object.keys(ONE_ALERT)).where({ level: 'off' }).select('admin_user_id', 'trigger_key');
  for (const row of closed) {
    await knex('notification_preferences').insert({ admin_user_id: row.admin_user_id, trigger_key: ONE_ALERT[row.trigger_key], ...OFF })
      .onConflict(['admin_user_id', 'trigger_key']).merge(OFF).whereNull('notification_preferences.level');
  }
};

// The rows are ordinary picks, which the settings page can change; the level column goes with 20261224180000.
exports.down = async function down() {};
