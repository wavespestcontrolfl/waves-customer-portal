/**
 * Atomic dedupe & audit ledger for automatic link-free resends of
 * `tech_en_route` SMS blocked by Twilio error 30007 (carrier violation).
 *
 * Owner ruling 2026-12-04 ("Yes (build resend):"), dark behind
 * GATE_SMS_30007_LINK_FALLBACK ('off' | 'shadow' | 'true').
 *
 * - `original_twilio_sid` is UNIQUE so duplicate or retried Twilio status
 *   callbacks can never double-send a fallback text.
 * - `fallback_twilio_sid` is indexed so a failed fallback can never trigger
 *   a second fallback (infinite-loop guard).
 */
exports.up = async function up(knex) {
  await knex.schema.createTable('sms_30007_fallback_claims', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('original_twilio_sid', 64).notNullable().unique();
    t.uuid('customer_id').nullable();
    t.uuid('scheduled_service_id').nullable();
    t.string('to_phone', 32).notNullable();
    t.string('mode', 16).notNullable(); // 'shadow' | 'live'
    t.string('outcome', 32).notNullable().defaultTo('claimed'); // 'claimed' | 'shadow_would_send' | 'sent' | 'suppressed' | 'failed'
    t.string('fallback_twilio_sid', 64).nullable();
    t.text('reason').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    t.index(['fallback_twilio_sid'], 'idx_sms_30007_fallback_claims_fallback_sid');
    t.index(['scheduled_service_id'], 'idx_sms_30007_fallback_claims_service_id');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('sms_30007_fallback_claims');
};
