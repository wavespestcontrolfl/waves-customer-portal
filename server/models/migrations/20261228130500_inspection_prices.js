/**
 * Inspection prices (owner 2026-12-27: "the inspection needs to only be when we charge $75. So this will only be for
 * [termite] inspection and rodent inspection"; the Waves Assessment "is free").
 *
 * Termite Inspection turns on for staff at $75. It stays off online booking, phone booking and the public service list.
 * The Assessment's office note stops saying it costs $75. Each row changes only while it still reads as it did, so an
 * office edit stays. down() puts back what up() changed. Rodent Inspection is already $75.
 */
const STATE_KEY = 'migration.20261228130500.state';
const same = (now, was) => (typeof was === 'number' && now != null ? Number(now) === was : now === was);
const ROWS = {
  termite_inspection: { from: { is_active: false, base_price: 0 }, to: { is_active: true, base_price: 75, booking_enabled: false, customer_visible: false } },
  lawn_inspection: { from: { internal_notes: 'Free for WaveGuard members. $75 for non-members.' }, to: { internal_notes: 'Free for everyone.' } },
};
const matches = (row, values) => Object.entries(values).every(([field, value]) => same(row[field], value));
const ready = async (knex) => (await knex.schema.hasTable('services')) && (await knex.schema.hasTable('system_settings'));

exports.up = async function up(knex) {
  if (!(await ready(knex)) || (await knex('system_settings').where({ key: STATE_KEY }).first('key'))) return;
  const before = {};
  for (const [service_key, { from, to }] of Object.entries(ROWS)) {
    const row = await knex('services').where({ service_key }).forUpdate().first();
    if (!row || row.is_archived || !matches(row, from)) continue;
    before[service_key] = Object.fromEntries(Object.keys(to).map((field) => [field, row[field]]));
    await knex('services').where({ id: row.id }).update({ ...to, updated_at: knex.fn.now() });
  }
  await knex('system_settings').insert({ key: STATE_KEY, value: JSON.stringify(before) });
};

exports.down = async function down(knex) {
  const state = (await ready(knex)) && (await knex('system_settings').where({ key: STATE_KEY }).first('value'));
  if (!state) return;
  for (const [service_key, before] of Object.entries(JSON.parse(state.value))) {
    const row = await knex('services').where({ service_key }).forUpdate().first();
    if (row && matches(row, ROWS[service_key].to)) await knex('services').where({ id: row.id }).update({ ...before, updated_at: knex.fn.now() });
  }
  await knex('system_settings').where({ key: STATE_KEY }).del();
};
