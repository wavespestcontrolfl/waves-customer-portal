/**
 * Owner ruling 2026-11-28 (service pricing audit A4, "fix german + hide blank,
 * no after-hours fee"): the blank-price specialty rows wildlife_trapping,
 * tick_control and mud_dauber_removal stop being self-bookable
 * (services.booking_enabled → false). Their catalog price is blank, so a
 * self-booked visit lands with no price.
 *
 * The one self-booking surface that reads this flag for these keys is the
 * AI call/text catalog (call-booking-catalog.js loadBookableCallServices:
 * is_active AND booking_enabled). With the rows off, a caller who asks for one
 * of them falls back to the generic "Waves Pest Control Appointment"
 * (general_appointment, untouched here) or Waves Assessment, and the office
 * prices the job. The office booking screen, estimates and the public quote
 * menu do not read booking_enabled for these keys, so nothing else changes.
 * The Service Library "Booking Enabled" checkbox is the one-click revert per
 * row.
 *
 * Same contract as 20260903000020: flip only rows still true, record the ids
 * touched, never re-flip a recorded row (an admin who re-enabled it keeps that
 * choice). down() is a documented no-op — a "still false" row cannot be told
 * apart from an admin choice.
 */
const STATE_KEY = 'migration.20261129231000.state';

const HIDE_KEYS = ['wildlife_trapping', 'tick_control', 'mud_dauber_removal'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  if (!(await knex.schema.hasColumn('services', 'booking_enabled'))) return;

  let prior = [];
  const hasState = await knex.schema.hasTable('system_settings');
  if (hasState) {
    const row = await knex('system_settings').where({ key: STATE_KEY }).first();
    try { prior = row ? (JSON.parse(row.value).disabledIds || []) : []; } catch { prior = []; }
  }
  const rows = await knex('services')
    .whereIn('service_key', HIDE_KEYS)
    .where({ booking_enabled: true })
    .select('id', 'service_key');
  const ids = rows.map((r) => r.id).filter((id) => !prior.includes(id));
  if (ids.length) {
    await knex('services').whereIn('id', ids).where({ booking_enabled: true })
      .update({ booking_enabled: false, updated_at: knex.fn.now() });
  }
  if (hasState) {
    await knex('system_settings').where({ key: STATE_KEY }).del();
    await knex('system_settings').insert({ key: STATE_KEY, value: JSON.stringify({ disabledIds: [...new Set([...prior, ...ids])] }) });
  }
};

// Documented no-op (see header). The state row is kept so a later up() stays
// idempotent.
exports.down = async function down() {};

exports.HIDE_KEYS = HIDE_KEYS;
