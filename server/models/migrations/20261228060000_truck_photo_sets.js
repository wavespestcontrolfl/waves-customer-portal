'use strict';

/**
 * Truck photos (owner 2026-12-27): twice a month, after a wash, the technician takes the same seven pictures of the truck.
 * One row is one full set. Nothing judges them: the office looks at the last set beside the new one.
 *
 * - photos: { slot: { key, mimeType } }, storage keys for the seven slots of services/truck-photos.js.
 * - client_key: the page's key for one Save, so a retry after a lost answer is not a second set.
 *
 * Additive. The down keeps the table: dropping it would lose the only record of how a truck looked.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('truck_photo_sets')) return;
  await knex.schema.createTable('truck_photo_sets', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('vehicle_id').notNullable().references('id').inTable('equipment').onDelete('CASCADE');
    t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.jsonb('photos').notNullable();
    t.string('client_key', 64).notNullable();
    t.timestamp('taken_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['vehicle_id', 'client_key']);
    t.index(['vehicle_id', 'taken_at']);
  });
};

exports.down = async function down() {};
