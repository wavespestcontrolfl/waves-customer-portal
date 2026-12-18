'use strict';

/**
 * Key cancel_autofill_campaigns uniqueness on (cancelled_service_id, cancel_generation)
 * so a compensated restore followed by a later re-cancellation can create a fresh campaign
 * while retries of the same cancellation stay idempotent.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('cancel_autofill_campaigns', 'cancel_generation'))) {
    await knex.schema.alterTable('cancel_autofill_campaigns', (t) => {
      t.integer('cancel_generation').notNullable().defaultTo(0);
    });
  }
  await knex.raw('ALTER TABLE cancel_autofill_campaigns DROP CONSTRAINT IF EXISTS cancel_autofill_campaigns_cancelled_service_id_unique');
  await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS cancel_autofill_campaigns_service_generation_unique ON cancel_autofill_campaigns (cancelled_service_id, cancel_generation)');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS cancel_autofill_campaigns_service_generation_unique');
  if (await knex.schema.hasColumn('cancel_autofill_campaigns', 'cancel_generation')) {
    await knex.schema.alterTable('cancel_autofill_campaigns', (t) => {
      t.dropColumn('cancel_generation');
    });
  }
  await knex.raw(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cancel_autofill_campaigns_cancelled_service_id_unique') THEN
        ALTER TABLE cancel_autofill_campaigns ADD CONSTRAINT cancel_autofill_campaigns_cancelled_service_id_unique UNIQUE (cancelled_service_id);
      END IF;
    END $$;
  `);
};
