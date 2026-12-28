'use strict';

// The vehicle job is a choice inside Cockroach Treatment (owner 2026-12-28). Same row, price and two visits; only its
// name changes, and only while it still reads as this file expects. Visits already booked keep the name they carry.
const SERVICE_KEY = 'vehicle_german_roach';
const BEFORE = { name: 'Vehicle German Roach Treatment (2 Visits)', short_name: 'Vehicle Roach' };
const AFTER = { name: 'Cockroach Treatment Service (Vehicle)', short_name: 'Cockroach (Vehicle)' };

async function rename(knex, from, to) {
  if (!(await knex.schema.hasTable('services'))) return;
  await knex('services').where({ service_key: SERVICE_KEY, ...from }).update({ ...to, updated_at: knex.fn.now() });
}

exports.up = (knex) => rename(knex, BEFORE, AFTER);
exports.down = (knex) => rename(knex, AFTER, BEFORE);
exports._test = { SERVICE_KEY, BEFORE, AFTER };
