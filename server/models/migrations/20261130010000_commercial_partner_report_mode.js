/**
 * Phase 3 Service Reports Redesign — Commercial Partner Mode tables:
 *  1. service_report_inspector_links: revocable, hashed read-only tokens for health/food-safety inspectors.
 *  2. commercial_capa_items: Corrective and Preventive Action (CAPA) tracker items per commercial visit
 *     (Phase 3 ships strictly read-only; manager sign-off columns are present for a future interactive follow-up).
 */

exports.up = async function up(knex) {
  const hasLinks = await knex.schema.hasTable('service_report_inspector_links');
  if (!hasLinks) {
    await knex.schema.createTable('service_report_inspector_links', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('service_record_id').notNullable().references('id').inTable('service_records').onDelete('CASCADE');
      t.string('token_hash', 64).notNullable().unique();
      t.string('created_by_role', 32).notNullable().defaultTo('customer_report');
      t.timestamp('revoked_at').nullable();
      t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      t.index(['service_record_id', 'revoked_at'], 'idx_sr_inspector_links_record_active');
    });
  }

  const hasCapa = await knex.schema.hasTable('commercial_capa_items');
  if (!hasCapa) {
    await knex.schema.createTable('commercial_capa_items', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('service_record_id').notNullable().references('id').inTable('service_records').onDelete('CASCADE');
      t.uuid('customer_id').nullable().references('id').inTable('customers').onDelete('SET NULL');
      t.string('category', 32).notNullable().defaultTo('sanitation');
      t.string('title', 200).notNullable();
      t.text('detail').nullable();
      t.string('status', 32).notNullable().defaultTo('open');
      t.string('source', 32).notNullable().defaultTo('finding');
      t.string('manager_name', 120).nullable();
      t.string('manager_role', 80).nullable();
      t.timestamp('manager_marked_at').nullable();
      t.uuid('verified_by_service_record_id').nullable().references('id').inTable('service_records').onDelete('SET NULL');
      t.timestamp('verified_at').nullable();
      t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
      t.index(['service_record_id', 'status'], 'idx_commercial_capa_record_status');
      t.index(['customer_id', 'status'], 'idx_commercial_capa_customer_status');
    });
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('commercial_capa_items');
  await knex.schema.dropTableIfExists('service_report_inspector_links');
};
