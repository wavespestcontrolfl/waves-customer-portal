'use strict';

/**
 * Wave 4A concurrent Postgres partial indexes targeting background CPU burners
 * identified in live pg_stat_statements on 2026-12-19:
 *   1. notifications_admin_open_dedupe_prefix_idx — backs prefix scans
 *      (`starts_with(metadata->>'dedupeKey', ?)`) in admin-alert-episodes.js
 *      (~350 s / 6 d, 15.6k calls, 2,159 buffers/call). Existing
 *      notifications_admin_dedupe_key_hash_idx is HASH (cannot serve prefix
 *      ranges) because full dedupeKeys can exceed B-tree's 2.7 kB entry limit.
 *      Indexing left(..., 120) COLLATE "C" bounds entry size <= 480 bytes while
 *      enabling Postgres 15+ starts_with B-tree index scans on open admin alerts.
 *   2. emails_siteone_received_at_idx — backs SiteOne invoice sweeps and
 *      copyReceivedBefore lookups in purchase-receipts/siteone-invoices.js
 *      (~322 s / 6 d, 1,663 calls, 22,417 buffers/call scanning ~728 MB emails
 *      for ~73 matching rows).
 *
 * Built CONCURRENTLY on a single pinned connection (lock_timeout = 5s) with
 * schema-qualified DDL, pinned catalog checks, and indisvalid verification.
 */
exports.config = { transaction: false };

const INDEXES = [
  {
    name: 'notifications_admin_open_dedupe_prefix_idx',
    table: 'notifications',
    columns: ['recipient_type', 'metadata'],
    definition: "((left(metadata->>'dedupeKey', 120) COLLATE \"C\")) WHERE recipient_type = 'admin' AND metadata->>'autoCleared' IS DISTINCT FROM 'true' AND metadata->>'dedupeKey' IS NOT NULL",
  },
  {
    name: 'emails_siteone_received_at_idx',
    table: 'emails',
    columns: ['from_address', 'received_at'],
    definition: "(received_at) WHERE LOWER(from_address) LIKE '%@siteone.com' OR LOWER(from_address) = 'siteoneus@billtrust.com'",
  },
];

const ANALYZE_TABLES = ['notifications', 'emails'];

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

async function tableExists(exec, schema, table) {
  const res = await exec(`
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ?
      AND c.relname = ?
      AND c.relkind IN ('r', 'p')
    LIMIT 1
  `, [schema, table]);
  return Boolean(res?.rows?.length);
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

async function ensureIndex(exec, schema, def) {
  if (!(await tableHasColumns(exec, schema, def.table, def.columns))) {
    throw new Error(`Missing required columns on ${schema}.${def.table} for index ${def.name}`);
  }
  const existing = await indexStatus(exec, schema, def.name);
  if (existing?.indisvalid === true) return false;
  if (existing?.indisvalid === false) {
    await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, def.name]);
  }
  await exec(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ?? ON ??.?? ${def.definition}`, [
    def.name,
    schema,
    def.table,
  ]);
  const verified = await indexStatus(exec, schema, def.name);
  if (verified?.indisvalid !== true) {
    throw new Error(`Index ${schema}.${def.name} is not valid after creation`);
  }
  return true;
}

exports.up = async function up(knex) {
  await withPinnedConnection(knex, async (exec) => {
    const schema = await currentSchema(exec);
    for (const def of INDEXES) {
      await ensureIndex(exec, schema, def);
    }
    for (const table of ANALYZE_TABLES) {
      if (await tableExists(exec, schema, table)) {
        await exec('ANALYZE ??.??', [schema, table]);
      }
    }
  });
};

exports.down = async function down(knex) {
  await withPinnedConnection(knex, async (exec) => {
    const schema = await currentSchema(exec);
    for (const def of [...INDEXES].reverse()) {
      await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, def.name]);
    }
  });
};
