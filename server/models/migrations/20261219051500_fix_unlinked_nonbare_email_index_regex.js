'use strict';

/**
 * Follow-up to 20261219050000_hot_sweep_and_unlinked_email_indexes.js:
 * exclude `@` from both character classes of the bare-email regex so malformed
 * multi-`@` headers (e.g. `@user@example.invalid`, from which
 * extractEmailAddresses still parses `user@example.invalid`) fall into the
 * non-bare partial index instead of missing both BitmapOr arms.
 *
 * Uses a zero-downtime swap (`_v2_idx` created CONCURRENTLY and verified valid
 * before dropping the v1 index CONCURRENTLY) on a single pinned connection so
 * re-runs are fully idempotent and production never has an unindexed gap.
 */
exports.config = { transaction: false };

const UNLINKED_FROM_BARE_EMAIL_REGEX = "^[^[:space:]<>(),;:\"'@]+@[^[:space:]<>(),;:\"'@]+$";
const PRIOR_BARE_EMAIL_REGEX = "^[^[:space:]<>(),;:\"']+@[^[:space:]<>(),;:\"']+$";

const V1_INDEX = 'emails_unlinked_nonbare_from_received_idx';
const V2_INDEX = 'emails_unlinked_nonbare_from_received_v2_idx';
const TABLE = 'emails';
const COLUMNS = ['from_address', 'received_at', 'customer_id'];

const sqlRegex = (re) => re.replace(/'/g, "''");

async function withPinnedConnection(knex, fn) {
  if (!knex?.client?.acquireConnection) {
    return fn((sql, bindings) => knex.raw(sql, bindings));
  }
  const conn = await knex.client.acquireConnection();
  const exec = (sql, bindings) => (
    bindings === undefined ? knex.raw(sql) : knex.raw(sql, bindings)
  ).connection(conn);
  try {
    await exec("SET lock_timeout = '5s'");
    return await fn(exec);
  } finally {
    await exec('RESET lock_timeout').catch(() => {});
    await knex.client.releaseConnection(conn);
  }
}

async function currentSchema(exec) {
  const res = await exec('SELECT current_schema() AS schema');
  const schema = res?.rows?.[0]?.schema;
  if (!schema) throw new Error('Could not resolve current_schema()');
  return schema;
}

async function tableHasColumns(exec, schema, table, columns) {
  const res = await exec(`
    SELECT a.attname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = ?
      AND c.relname = ?
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname = ANY(?)
  `, [schema, table, columns]);
  const found = new Set((res?.rows || []).map((r) => r.attname));
  return columns.every((col) => found.has(col));
}

async function indexStatus(exec, schema, indexName) {
  const res = await exec(`
    SELECT i.indisvalid
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ?
      AND c.relname = ?
  `, [schema, indexName]);
  return res?.rows?.[0] || null;
}

async function ensureIndex(exec, schema, indexName, regex) {
  const existing = await indexStatus(exec, schema, indexName);
  if (existing && !existing.indisvalid) {
    await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, indexName]);
  }
  const def = `(received_at DESC) WHERE customer_id IS NULL AND from_address !~ '${sqlRegex(regex)}'`;
  await exec(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ?? ON ??.?? ${def}`, [
    indexName, schema, TABLE,
  ]);
  const verified = await indexStatus(exec, schema, indexName);
  if (!verified || !verified.indisvalid) {
    throw new Error(`Index ${schema}.${indexName} is missing or invalid after CONCURRENTLY build`);
  }
}

exports.UNLINKED_FROM_BARE_EMAIL_REGEX = UNLINKED_FROM_BARE_EMAIL_REGEX;

exports.up = async function up(knex) {
  await withPinnedConnection(knex, async (exec) => {
    const schema = await currentSchema(exec);
    if (!(await tableHasColumns(exec, schema, TABLE, COLUMNS))) return;
    await ensureIndex(exec, schema, V2_INDEX, UNLINKED_FROM_BARE_EMAIL_REGEX);
    await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, V1_INDEX]);
    await exec('ANALYZE ??.??', [schema, TABLE]);
  });
};

exports.down = async function down(knex) {
  await withPinnedConnection(knex, async (exec) => {
    const schema = await currentSchema(exec);
    if (await tableHasColumns(exec, schema, TABLE, COLUMNS)) {
      await ensureIndex(exec, schema, V1_INDEX, PRIOR_BARE_EMAIL_REGEX);
    }
    await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, V2_INDEX]);
    if (await tableHasColumns(exec, schema, TABLE, COLUMNS)) {
      await exec('ANALYZE ??.??', [schema, TABLE]);
    }
  });
};
