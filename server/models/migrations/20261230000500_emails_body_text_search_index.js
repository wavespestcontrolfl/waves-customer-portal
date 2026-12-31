'use strict';

/**
 * The Email search reads all mail, not only the inbox: 27,000 messages on 2026-12-29. A trigram index lets
 * `body_text ILIKE '%word%'` read the index instead of every message (about 1 s to under 1 ms on a copy that size).
 * Built CONCURRENTLY, so mail keeps arriving meanwhile. A database without pg_trgm keeps the slower search.
 */
exports.config = { transaction: false };

const INDEX = 'emails_body_text_trgm_idx';

async function withPinnedConnection(knex, fn) {
  const conn = await knex.client.acquireConnection();
  const exec = (sql, bindings = []) => knex.raw(sql, bindings).connection(conn);
  try {
    await exec("SET lock_timeout = '5s'");
    return await fn(exec);
  } finally {
    await exec('RESET lock_timeout').catch(() => {});
    await knex.client.releaseConnection(conn);
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('emails', 'body_text'))) return;
  await withPinnedConnection(knex, async (exec) => {
    const { rows: offered } = await exec("SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm'");
    if (!offered.length) {
      console.warn(`[migration] pg_trgm is not available: ${INDEX} was not built`);
      return;
    }
    await exec('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    const { rows: [home] } = await exec(`SELECT n.nspname AS schema FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`);
    // A build that stopped halfway leaves an index nothing uses.
    const { rows: [built] } = await exec('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(?)', [INDEX]);
    if (built && !built.indisvalid) await exec('DROP INDEX CONCURRENTLY IF EXISTS ??', [INDEX]);
    await exec('CREATE INDEX CONCURRENTLY IF NOT EXISTS ?? ON emails USING gin (body_text ??.gin_trgm_ops)', [INDEX, home.schema]);
  });
};

// The extension stays: something else may use it by then.
exports.down = async function down(knex) {
  await withPinnedConnection(knex, (exec) => exec('DROP INDEX CONCURRENTLY IF EXISTS ??', [INDEX]));
};
