// Time on site starts when the truck parks (owner 2026-12-28). Near the house the GPS marked the arrival at up to 20 mph,
// so the clock started while the truck was still rolling in. 2 mph or less is standing still. A value changed by hand stays.
const KEY = 'gps_arrival.immediate_max_speed_mph';

async function change(knex, from, to, description) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  await knex('system_settings').where({ key: KEY, value: from }).update({ value: to, description });
}

exports.up = (knex) => change(knex, '20', '2', 'Maximum speed for arrival inside the inner radius: standing still');

exports.down = (knex) => change(knex, '2', '20', 'Maximum speed for arrival inside the inner radius');
