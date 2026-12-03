/**
 * Intelligence Bar comms full-text search indexes.
 *
 *   sms_log.message_body   — partial GIN full-text index so search_messages
 *                            matches English word stems and multi-word phrases
 *                            without sequential ILIKE scans.
 *   call_log.transcription — partial GIN full-text index so get_call_log
 *                            search matches transcript stems and phrases
 *                            without sequential ILIKE scans.
 *
 * Both idempotent; down drops both indexes.
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('sms_log') && await knex.schema.hasColumn('sms_log', 'message_body')) {
    await knex.raw(`
      CREATE INDEX IF NOT EXISTS idx_sms_log_message_body_fts
        ON sms_log USING GIN (to_tsvector('english', message_body))
        WHERE message_body IS NOT NULL
    `);
  }

  if (await knex.schema.hasTable('call_log') && await knex.schema.hasColumn('call_log', 'transcription')) {
    await knex.raw(`
      CREATE INDEX IF NOT EXISTS idx_call_log_transcription_fts
        ON call_log USING GIN (to_tsvector('english', transcription))
        WHERE transcription IS NOT NULL
    `);
  }
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_call_log_transcription_fts');
  await knex.raw('DROP INDEX IF EXISTS idx_sms_log_message_body_fts');
};
