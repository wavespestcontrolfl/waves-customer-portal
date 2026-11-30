'use strict';

/**
 * Durable tenant marker (tenant_at) + visit-list flag (listed_for_visits) on customer_reminder_contacts
 * (owner 2026-11-27, "Give app access").
 *
 * Every call naming a number as a tenant upserts customer_reminder_contacts with tenant_at set and
 * never clears it. Non-list tenant calls (this_visit, wants_appointment_texts=false, SMS-blocked, or
 * non-booking calls) store listed_for_visits=false so the number is never materialized onto future
 * visits or shown in "Also gets visit texts", while the durable tenant_at lock protects every later
 * contact save under the customers row lock.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('customer_reminder_contacts'))) return;

  await knex.raw('ALTER TABLE customer_reminder_contacts ADD COLUMN IF NOT EXISTS tenant_at timestamptz');
  await knex.raw('ALTER TABLE customer_reminder_contacts ADD COLUMN IF NOT EXISTS listed_for_visits boolean NOT NULL DEFAULT true');
  await knex.raw(
    `UPDATE customer_reminder_contacts
        SET tenant_at = COALESCE(tenant_at, created_at)
      WHERE lower(trim(coalesce(role, ''))) = 'tenant'
        AND tenant_at IS NULL`,
  );
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS idx_customer_reminder_contacts_tenant
       ON customer_reminder_contacts (customer_id, phone_key)
       WHERE tenant_at IS NOT NULL`,
  );
};

// Saved tenant_at markers and non-list marker rows are safety state (tenants must never read withheld
// service reports). Refuse rollback under an exclusive table lock whenever any exist.
exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable('customer_reminder_contacts'))) return;
    const hasTenantAt = await trx.schema.hasColumn('customer_reminder_contacts', 'tenant_at');
    const hasListed = await trx.schema.hasColumn('customer_reminder_contacts', 'listed_for_visits');
    if (!hasTenantAt && !hasListed) return;

    await trx.raw('LOCK TABLE customer_reminder_contacts IN SHARE ROW EXCLUSIVE MODE');
    if (hasTenantAt && await trx('customer_reminder_contacts').whereNotNull('tenant_at').first(trx.raw('1 AS x'))) {
      throw new Error('customer_reminder_contacts has saved tenant markers; refusing a rollback that would drop them');
    }
    if (hasListed && await trx('customer_reminder_contacts').where('listed_for_visits', false).first(trx.raw('1 AS x'))) {
      throw new Error('customer_reminder_contacts has non-list tenant markers; refusing a rollback that would drop them');
    }

    await trx.raw('DROP INDEX IF EXISTS idx_customer_reminder_contacts_tenant');
    if (hasListed) await trx.raw('ALTER TABLE customer_reminder_contacts DROP COLUMN IF EXISTS listed_for_visits');
    if (hasTenantAt) await trx.raw('ALTER TABLE customer_reminder_contacts DROP COLUMN IF EXISTS tenant_at');
  });
};
