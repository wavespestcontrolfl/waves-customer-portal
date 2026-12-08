'use strict';

/**
 * Per-contact opt-in list for Monday irrigation/rainfall emails (owner ruling
 * 2026-12-07). Stores lowercased email addresses explicitly opted in on a
 * customer's account; the weekly sender delivers to an address only while it
 * still occupies a live service_contact*_email slot on this customer row.
 */
exports.up = async function up(knex) {
  const hasCol = await knex.schema.hasColumn('customers', 'irrigation_email_contacts');
  if (!hasCol) {
    await knex.schema.alterTable('customers', (t) => {
      t.jsonb('irrigation_email_contacts').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    });
  }
};

exports.down = async function down(knex) {
  const hasCol = await knex.schema.hasColumn('customers', 'irrigation_email_contacts');
  if (hasCol) {
    await knex.schema.alterTable('customers', (t) => {
      t.dropColumn('irrigation_email_contacts');
    });
  }
};
