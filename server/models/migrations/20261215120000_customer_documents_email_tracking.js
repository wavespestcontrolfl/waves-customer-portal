// Track one-time manual admin email delivery on uploaded customer_documents
// rows (owner ruling 2026-12-15 "EMAIL TOO", dark GATE_CUSTOMER_DOC_UPLOAD_EMAIL).
exports.up = async function up(knex) {
  await knex.schema.alterTable('customer_documents', (t) => {
    t.text('email_send_state').nullable();
    t.timestamp('emailed_at', { useTz: true }).nullable();
    t.text('emailed_to').nullable();
    t.text('emailed_by').nullable();
    t.text('email_provider_message_id').nullable();
  });
  await knex.raw(`
    ALTER TABLE customer_documents
    ADD CONSTRAINT customer_documents_email_send_state_check
    CHECK (email_send_state IS NULL OR email_send_state IN ('sending', 'sent', 'uncertain'))
  `);
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE customer_documents DROP CONSTRAINT IF EXISTS customer_documents_email_send_state_check');
  await knex.schema.alterTable('customer_documents', (t) => {
    t.dropColumn('email_provider_message_id');
    t.dropColumn('emailed_by');
    t.dropColumn('emailed_to');
    t.dropColumn('emailed_at');
    t.dropColumn('email_send_state');
  });
};
