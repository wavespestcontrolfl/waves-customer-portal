// Public estimate page loads join messaging_audit_log -> sms_log by estimate_id
// to route the "Text Us" CTA back to the office line that sent the estimate.
// Built CONCURRENTLY (outside a migration transaction) so deployment never
// blocks messaging_audit_log inserts across channels, and cleans up any INVALID
// index left by an earlier interrupted run before creating it.
exports.config = { transaction: false };

const INDEX_NAME = 'messaging_audit_estimate_sms_idx';

exports.up = async function up(knex) {
  if (!await knex.schema.hasTable('messaging_audit_log')) return;
  const existing = await knex.raw(`
    SELECT i.indisvalid
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = ?
      AND n.nspname = current_schema()
  `, [INDEX_NAME]);
  const row = existing?.rows?.[0];
  if (row && row.indisvalid === true) return;
  if (row && row.indisvalid === false) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX_NAME}`);
  }
  await knex.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX_NAME}
      ON messaging_audit_log (estimate_id)
      WHERE channel = 'sms'
        AND estimate_id IS NOT NULL
        AND provider_message_id IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  if (!await knex.schema.hasTable('messaging_audit_log')) return;
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX_NAME}`);
};
