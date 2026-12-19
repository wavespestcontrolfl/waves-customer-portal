'use strict';

/**
 * Migration: Phase 2a wide-net gated call SMS offers & atomic send/reply ledger
 * (owner 2026-12-18 "go all", ships DARK behind 4 OFF-by-default gates).
 *
 * Enforces three hard DB invariants:
 *   1. At most one active/completed offer of a given kind per call_log_id.
 *   2. At most one open interactive question (route_slot_offer / address_clarify)
 *      per phone_last10 at any moment.
 *   3. At most one booked scheduled_service per call_log_id via wide-net SMS.
 */

const TABLE = 'call_wide_net_sms_offers';

exports.up = async function up(knex) {
  const exists = await knex.schema.hasTable(TABLE);
  if (!exists) {
    await knex.schema.createTable(TABLE, (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('call_log_id').notNullable();
      t.text('offer_kind').notNullable();
      t.text('phone_last10').notNullable();
      t.text('to_phone_e164').notNullable();
      t.text('from_phone_e164');
      t.uuid('customer_id');
      t.uuid('lead_id');
      t.uuid('estimate_id');
      t.text('status').notNullable().defaultTo('reserved');
      t.jsonb('slot_options');
      t.integer('replied_choice');
      t.uuid('replied_sms_log_id');
      t.text('replied_message_sid');
      t.uuid('booked_service_id');
      t.text('provider_message_id');
      t.timestamp('sent_at', { useTz: true });
      t.timestamp('expires_at', { useTz: true });
      t.text('closed_reason');
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS call_wide_net_sms_offers_call_kind_active_uidx
      ON ${TABLE} (call_log_id, offer_kind)
      WHERE status IN ('reserved', 'sent', 'uncertain', 'replied_booked')
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS call_wide_net_sms_offers_open_question_phone_uidx
      ON ${TABLE} (phone_last10)
      WHERE status IN ('reserved', 'sent', 'uncertain')
        AND offer_kind IN ('route_slot_offer', 'address_clarify')
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS call_wide_net_sms_offers_single_visit_call_uidx
      ON ${TABLE} (call_log_id)
      WHERE booked_service_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS call_wide_net_sms_offers_phone_created_idx
      ON ${TABLE} (phone_last10, created_at DESC)
  `);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
