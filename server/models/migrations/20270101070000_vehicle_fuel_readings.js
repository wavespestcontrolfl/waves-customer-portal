'use strict';

/** A vehicle's gas gauge at the end of each trip (services/fuel-readings.js). Bouncie only tells the level of now, so it is kept as it happens. */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('vehicle_fuel_readings')) return;
  await knex.schema.createTable('vehicle_fuel_readings', (t) => {
    t.increments('id');
    t.string('vehicle_imei', 50).notNullable();
    t.string('bouncie_trip_id', 100).notNullable();
    t.timestamp('trip_ended_at').notNullable();
    t.decimal('fuel_percent', 5, 2).notNullable();
    t.timestamp('gauge_read_at').notNullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.unique(['vehicle_imei', 'bouncie_trip_id']);
    t.index(['vehicle_imei', 'trip_ended_at']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('vehicle_fuel_readings');
};
