'use strict';

// What public records say about each home (services/property-county-facts.js). Its own column, so a record can never
// replace a size a person entered: property_sqft, lot_sqft, bed_sqft and linear_ft_perimeter are not touched.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('customer_properties'))) return;
  if (await knex.schema.hasColumn('customer_properties', 'county_facts')) return;
  await knex.schema.alterTable('customer_properties', (t) => {
    t.jsonb('county_facts').nullable();
    t.timestamp('county_facts_next_check_at').nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('customer_properties', 'county_facts'))) return;
  await knex.schema.alterTable('customer_properties', (t) => t.dropColumns('county_facts', 'county_facts_next_check_at'));
};
