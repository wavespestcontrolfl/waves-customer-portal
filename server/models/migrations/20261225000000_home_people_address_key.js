'use strict';

/**
 * A tie saves WHICH of the home's addresses it was made at (customer_properties.address_key), not the property row: that row
 * is rewritten in place when the customer moves, and would show the new address for the person who stayed. Supersedes
 * `property_id` of 20261224220000 before any tie was made, so nothing is copied. Read by services/home-people.js.
 */
const TABLE = 'home_people';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, 'address_key'))) await knex.schema.alterTable(TABLE, (t) => t.text('address_key').nullable());
  if (await knex.schema.hasColumn(TABLE, 'property_id')) await knex.schema.alterTable(TABLE, (t) => t.dropColumn('property_id'));
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, 'property_id'))) {
    await knex.schema.alterTable(TABLE, (t) => t.uuid('property_id').nullable().references('id').inTable('customer_properties').onDelete('SET NULL'));
  }
  if (await knex.schema.hasColumn(TABLE, 'address_key')) await knex.schema.alterTable(TABLE, (t) => t.dropColumn('address_key'));
};
