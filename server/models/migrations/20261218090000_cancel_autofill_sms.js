'use strict';

/**
 * Cancellation autofill SMS tables (owner 2026-12-18 "autofill", GATE_CANCEL_AUTOFILL_SMS).
 *
 * - cancel_autofill_campaigns: one idempotent campaign per cancelled future slot
 *   (UNIQUE cancelled_service_id), locked FOR UPDATE on claim so only one customer
 *   can win the opening.
 * - cancel_autofill_offers: up to 3 nearby candidate offers per campaign, with a
 *   partial unique index allowing at most ONE active offer per phone_last10
 *   (shared-phone guard).
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('cancel_autofill_campaigns'))) {
    await knex.schema.createTable('cancel_autofill_campaigns', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('cancelled_service_id').notNullable().unique();
      t.uuid('technician_id').notNullable();
      t.date('slot_date').notNullable();
      t.string('slot_start', 5).notNullable();
      t.string('slot_end', 5).notNullable();
      t.integer('slot_duration_min').notNullable();
      t.string('mode', 16).notNullable().defaultTo('shadow');
      t.string('status', 20).notNullable().defaultTo('open');
      t.uuid('claimed_by_offer_id');
      t.timestamp('claimed_at', { useTz: true });
      t.timestamp('expires_at', { useTz: true }).notNullable();
      t.string('skip_reason', 60);
      t.timestamps(true, true);
      t.index(['slot_date', 'technician_id']);
      t.index(['status', 'expires_at']);
    });
  }

  if (!(await knex.schema.hasTable('cancel_autofill_offers'))) {
    await knex.schema.createTable('cancel_autofill_offers', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('campaign_id').notNullable()
        .references('id').inTable('cancel_autofill_campaigns').onDelete('CASCADE');
      t.uuid('customer_id').notNullable();
      t.uuid('scheduled_service_id').notNullable();
      t.string('phone_last10', 10).notNullable();
      t.string('waves_line', 20);
      t.date('offered_date').notNullable();
      t.string('offered_start', 5).notNullable();
      t.string('offered_end', 5).notNullable();
      t.date('from_date').notNullable();
      t.string('from_start', 5);
      t.integer('added_drive_min').notNullable();
      t.jsonb('visit_snapshot').notNullable();
      t.string('status', 20).notNullable().defaultTo('shadow');
      t.string('provider_message_id', 64);
      t.timestamp('sent_at', { useTz: true });
      t.uuid('replied_sms_log_id');
      t.string('replied_message_sid', 64);
      t.timestamp('slot_taken_notified_at', { useTz: true });
      t.timestamp('closed_at', { useTz: true });
      t.string('closed_reason', 60);
      t.timestamps(true, true);
      t.index(['campaign_id', 'status']);
      t.index(['customer_id', 'created_at']);
      t.index(['status', 'created_at']);
    });

    await knex.raw(
      "CREATE UNIQUE INDEX cancel_autofill_offers_one_open_phone ON cancel_autofill_offers (phone_last10) WHERE status IN ('pending_send', 'sent')",
    );
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('cancel_autofill_offers');
  await knex.schema.dropTableIfExists('cancel_autofill_campaigns');
};
