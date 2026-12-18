'use strict';

/**
 * visit_onsite_contacts: optional single-visit on-site contact (owner 2026-12-15, "build onsite").
 *
 * Stored in its own table keyed by scheduled_service_id (never as columns on scheduled_services)
 * for two structural guarantees:
 *   1. Privacy by construction: `scheduled_services.*` selects across tech, customer, public-token,
 *      and AI endpoints can never accidentally leak the on-site phone number.
 *   2. Single-visit scope by construction: recurring children, boosters, and auto-extensions never
 *      inherit a visit's on-site contact; in-place reschedules keep the same scheduled_service_id,
 *      and cascading delete cleans up automatically.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('visit_onsite_contacts')) return;

  await knex.schema.createTable('visit_onsite_contacts', (t) => {
    t.uuid('scheduled_service_id')
      .primary()
      .references('id')
      .inTable('scheduled_services')
      .onDelete('CASCADE');
    t.string('name', 120).notNullable();
    t.string('phone_e164', 20).notNullable();
    t.string('phone_key', 10).notNullable();
    t.string('role', 40);
    t.uuid('updated_by');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    t.index(['phone_key'], 'idx_visit_onsite_contacts_phone_key');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('visit_onsite_contacts');
};
