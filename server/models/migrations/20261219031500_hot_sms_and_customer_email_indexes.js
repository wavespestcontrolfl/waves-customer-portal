'use strict';

/**
 * High-impact Postgres partial/functional indexes targeting continuous background
 * CPU burners identified in live pg_stat_statements on 2026-12-18:
 *   1. sms_log_reply_reservation_sweep_idx — backs the per-minute outbound reply
 *      reservation sweep in server/services/sms-auto-send.js (~1,262 s / 6 d,
 *      663 ms mean returning 0 rows due to scanning ~10.9k outbound rows and
 *      crossing Postgres's jit_optimize_above_cost threshold at cost ~704k).
 *   2. sms_log_review_ask_reservation_sweep_idx — backs the review-ask
 *      reservation expiry sweep in server/services/sms-auto-send.js (0 live rows).
 *   3. customers_lower_email_active_idx — backs plain `LOWER(email) = $1 AND
 *      deleted_at IS NULL` lookups across 40+ callsites (~147k calls / 6 d,
 *      306 s DB CPU); existing customers_live_email_key_idx indexes
 *      lower(btrim(coalesce(email, ''))) so Postgres cannot match LOWER(email).
 *
 * Built CONCURRENTLY on a single pinned connection (lock_timeout = 5s) with
 * schema-qualified DDL, pinned catalog checks, and indisvalid verification
 * matching 20261204083000_postgres_hot_query_indexes.js.
 */
exports.config = { transaction: false };

const INDEXES = [
  {
    name: 'sms_log_reply_reservation_sweep_idx',
    table: 'sms_log',
    columns: ['created_at', 'direction', 'metadata'],
    definition: "(created_at) WHERE direction = 'outbound' AND (metadata->>'manual_send_reservation' = 'true' OR metadata->>'auto_send_reservation' = 'true' OR metadata->>'provider_handoff_reservation' = 'true')",
  },
  {
    name: 'sms_log_review_ask_reservation_sweep_idx',
    table: 'sms_log',
    columns: ['created_at', 'direction', 'status', 'metadata', 'scheduled_for'],
    definition: "(created_at) WHERE direction = 'outbound' AND status = 'sending' AND metadata->>'review_ask_reservation' = 'true' AND scheduled_for IS NULL",
  },
  {
    name: 'customers_lower_email_active_idx',
    table: 'customers',
    columns: ['email', 'deleted_at'],
    definition: '(LOWER(email)) WHERE deleted_at IS NULL',
  },
];

const ANALYZE_TABLES = ['sms_log', 'customers'];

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
