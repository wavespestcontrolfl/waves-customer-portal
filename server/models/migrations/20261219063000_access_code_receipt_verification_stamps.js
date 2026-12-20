'use strict';

/**
 * Adds three nullable verification-stamp columns on data_hygiene_source_extractions
 * so access-code-capture.js can skip already-verified emails and calls without
 * detoasting ~88 MB of body_text/body_html/transcription or recomputing sha256
 * every 5 minutes (~2,570 s / 6 d prod DB CPU).
 *
 * Zero DDL on emails, call_log, or customers; O(1) metadata-only ADD COLUMN
 * under lock_timeout = '3s'; completely reversible and safe on code rollback.
 */
const COLUMNS = [
  ['verified_row_version', 'text'],
  ['verified_dep_fp', 'text'],
  ['verified_at', 'timestamptz'],
];

async function withLockTimeout(knex, fn) {
  await knex.raw("SET LOCAL lock_timeout = '3s'");
  return fn();
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('data_hygiene_source_extractions'))) return;
  await withLockTimeout(knex, async () => {
    for (const [col, type] of COLUMNS) {
      await knex.raw(`ALTER TABLE data_hygiene_source_extractions ADD COLUMN IF NOT EXISTS ?? ${type}`, [col]);
    }
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('data_hygiene_source_extractions'))) return;
  await withLockTimeout(knex, async () => {
    for (const [col] of [...COLUMNS].reverse()) {
      await knex.raw('ALTER TABLE data_hygiene_source_extractions DROP COLUMN IF EXISTS ??', [col]);
    }
  });
};
