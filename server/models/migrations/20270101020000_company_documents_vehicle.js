'use strict';

/** The vehicle an insurance file belongs to, picked by the office (owner 2026-12-31). Its technician opens that card on the Truck tab (services/truck-insurance.js). */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('company_documents')) || await knex.schema.hasColumn('company_documents', 'equipment_id')) return;
  await knex.schema.alterTable('company_documents', (t) => {
    t.uuid('equipment_id').nullable().references('id').inTable('equipment').onDelete('SET NULL');
    t.index('equipment_id');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('company_documents')) || !(await knex.schema.hasColumn('company_documents', 'equipment_id'))) return;
  await knex.schema.alterTable('company_documents', (t) => t.dropColumn('equipment_id'));
};
