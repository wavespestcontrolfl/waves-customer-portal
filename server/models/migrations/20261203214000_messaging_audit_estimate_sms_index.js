// Public estimate page loads join messaging_audit_log -> sms_log by estimate_id
// to route the "Text Us" CTA back to the office line that sent the estimate.
// Without a partial index on estimate_id, every public estimate view scans
// unrelated messaging_audit_log history.
exports.up = async function up(knex) {
  if (!await knex.schema.hasTable('messaging_audit_log')) return;
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS messaging_audit_estimate_sms_idx
      ON messaging_audit_log (estimate_id)
      WHERE channel = 'sms'
        AND estimate_id IS NOT NULL
        AND provider_message_id IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  if (!await knex.schema.hasTable('messaging_audit_log')) return;
  await knex.raw('DROP INDEX IF EXISTS messaging_audit_estimate_sms_idx');
};
