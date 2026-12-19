'use strict';

/**
 * High-impact Postgres partial/functional indexes targeting top continuous
 * background CPU burners in live pg_stat_statements (2026-12-18):
 *   1. estimates_wedged_pending_invalidation_idx — backs the every-5-min
 *      sweepWedgedPendingInvalidations scan in admin-estimate-persistence.js
 *      (668.9 s DB CPU, 348.9 ms mean, 0 live matching rows).
 *   2. call_log_spoken_notes_pending_idx — backs the every-2-min extractPending
 *      scan in live-call-spoken-notes.js (484.7 s DB CPU, 101.5 ms mean,
 *      0 live matching rows).
 *   3. emails_unlinked_lower_from_received_idx +
 *      emails_unlinked_nonbare_from_received_idx — backs loadCustomerEmails in
 *      sms-commitment-fulfillment.js (928.3 s DB CPU, 80,177 calls). Splits
 *      93,574 unlinked emails into bare-address exact matches (93,564 rows,
 *      0 exceptions vs extractEmailAddresses) and a tiny non-bare fallback
 *      (10 rows) so Postgres uses BitmapOr instead of scanning 7,300+ rows/call.
 *
 * Built CONCURRENTLY on a single pinned connection (lock_timeout = 5s) with
 * schema-qualified DDL, pinned catalog checks, indisvalid verification, and
 * ANALYZE matching 20261219031500_hot_sms_and_customer_email_indexes.js.
 */
exports.config = { transaction: false };

const UNLINKED_FROM_BARE_EMAIL_REGEX = "^[^[:space:]<>(),;:\"']+@[^[:space:]<>(),;:\"']+$";
const BARE_EMAIL_REGEX_SQL = UNLINKED_FROM_BARE_EMAIL_REGEX.replace(/'/g, "''");

const INDEXES = [
  {
    name: 'estimates_wedged_pending_invalidation_idx',
    table: 'estimates',
    columns: ['updated_at', 'estimate_data'],
    definition: `(updated_at ASC) WHERE (COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') <> '' OR COALESCE(estimate_data->'estimatorEngine'->>'delivering_at', '') <> '') AND COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''`,
  },
  {
    name: 'call_log_spoken_notes_pending_idx',
    table: 'call_log',
    columns: ['created_at', 'metadata'],
    definition: `(created_at ASC) WHERE (metadata -> 'live_transcription' -> 'spoken_notes' ->> 'checked_at') IS NULL AND ((metadata -> 'live_transcription' ->> 'stopped_at') IS NOT NULL OR (metadata -> 'live_transcription' ->> 'live_at') IS NOT NULL)`,
  },
  {
    name: 'emails_unlinked_lower_from_received_idx',
    table: 'emails',
    columns: ['from_address', 'received_at', 'customer_id'],
    definition: '(LOWER(from_address), received_at DESC) WHERE customer_id IS NULL',
  },
  {
    name: 'emails_unlinked_nonbare_from_received_idx',
    table: 'emails',
    columns: ['from_address', 'received_at', 'customer_id'],
    definition: `(received_at DESC) WHERE customer_id IS NULL AND from_address !~ '${BARE_EMAIL_REGEX_SQL}'`,
  },
];

const ANALYZE_TABLES = ['estimates', 'call_log', 'emails'];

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

exports.UNLINKED_FROM_BARE_EMAIL_REGEX = UNLINKED_FROM_BARE_EMAIL_REGEX;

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
