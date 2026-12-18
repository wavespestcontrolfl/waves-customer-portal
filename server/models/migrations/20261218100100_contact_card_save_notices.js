'use strict';

// Atomic, multi-worker-safe deduplication table for holder email notices
// sent when a full-access added contact saves a payment method via POST /cards
// or a deferred Stripe setup_intent.succeeded webhook (GATE_CONTACT_FULL_ACCESS).
// Uses a text primary key so Stripe SetupIntent IDs (seti_...) persist cleanly
// and supports retryable 'sending' -> 'failed' / 'sent' state transitions.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('contact_card_save_notices')) return;
  await knex.schema.createTable('contact_card_save_notices', (t) => {
    t.text('setup_intent_id').primary();
    t.uuid('customer_id').notNullable();
    t.text('status').notNullable().defaultTo('sending');
    t.timestamp('claimed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('sent_at', { useTz: true });
    t.index(['customer_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('contact_card_save_notices');
};
