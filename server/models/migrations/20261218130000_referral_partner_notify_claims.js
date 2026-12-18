/**
 * Atomic per-referral idempotency claim ledger for optional zero-PII partner
 * heads-up SMS (POST /api/admin/communications/referral-partners/:id/notify).
 * Prevents double-taps and retries from sending duplicate paid texts and
 * retains uncertain outcomes so operators never blindly resend.
 */
exports.up = async function up(knex) {
  await knex.schema.createTable('referral_partner_notifications', (table) => {
    table.bigIncrements('id').primary();
    table.integer('partner_id').notNullable()
      .references('id').inTable('referral_partners').onDelete('CASCADE');
    table.string('idempotency_key', 128).notNullable();
    table.string('status', 24).notNullable().defaultTo('pending');
    table.string('provider_message_id', 128).nullable();
    table.string('admin_user_id', 128).nullable();
    table.timestamps(true, true);
    table.unique(['partner_id', 'idempotency_key'], { indexName: 'referral_partner_notifications_partner_key_unique' });
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('referral_partner_notifications');
};
