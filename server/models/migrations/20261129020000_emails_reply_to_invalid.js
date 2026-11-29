'use strict';

/**
 * Preserve whether Gmail Reply-To header parsing failed (multi-address,
 * duplicate Reply-To headers, or malformed syntax) on synced emails rows.
 *
 * gmail-client.parseMessage intentionally leaves emails.reply_to as NULL when
 * Reply-To is not a single valid mailbox so reply-address fallback stays safe.
 * Without a distinct flag, downstream customer-context guards cannot tell an
 * absent Reply-To apart from an unsafe Reply-To header that was dropped to
 * NULL during ingestion.
 *
 * Additive and safe: nullable boolean column, no default, no backfill;
 * idempotent via hasColumn. `down` drops the column.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('emails'))) return;
  if (!(await knex.schema.hasColumn('emails', 'reply_to_invalid'))) {
    await knex.schema.alterTable('emails', (t) => t.boolean('reply_to_invalid'));
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('emails'))) return;
  if (await knex.schema.hasColumn('emails', 'reply_to_invalid')) {
    await knex.schema.alterTable('emails', (t) => t.dropColumn('reply_to_invalid'));
  }
};
