'use strict';

/**
 * High-impact Postgres indexes targeting the top continuous CPU & page-read
 * consumers identified on 2026-12-04:
 *   1. estimates_id_text_idx — eliminates nested seq scans in ANCHOR_HANDOFF_SQL
 *      (`a.id::text = estimates.estimate_data ->> 'groupPublishedByEstimateId'`)
 *      inside server/services/call-commitments.js (~82% of measured DB CPU).
 *   2. estimates_lead_id_idx — backs `estimate_data ->> 'lead_id'` lookups in
 *      directEstimatesSentAfter / estimateOwnershipSql.
 *   3. estimates_call_log_id_idx — backs `estimate_data #>> '{estimatorEngine,callLogId}'`
 *      lookups in directEstimatesSentAfter.
 *   4. emails_person_sent_received_at_idx — partial index matching
 *      personSentFilter('er') byte-for-byte on emails (~125 calls/min reading
 *      ~4.45 GB/min of heap/index pages to find ~3.4% SENT non-INBOX rows).
 *
 * Built CONCURRENTLY on a single pinned connection (lock_timeout = 5s) with
 * schema-qualified DDL, pinned catalog checks (no second pool connection), and
 * indisvalid recovery matching 20261203214000_messaging_audit_estimate_sms_index.
 * No VACUUM or autovacuum factor overrides are run here.
 */
exports.config = { transaction: false };

const INDEXES = [
  {
    name: 'estimates_id_text_idx',
    table: 'estimates',
    columns: ['id'],
    definition: '((id::text))',
  },
  {
    name: 'estimates_lead_id_idx',
    table: 'estimates',
    columns: ['estimate_data'],
    definition: "((estimate_data ->> 'lead_id'))",
  },
  {
    name: 'estimates_call_log_id_idx',
    table: 'estimates',
    columns: ['estimate_data'],
    definition: "((estimate_data #>> '{estimatorEngine,callLogId}'))",
  },
  {
    name: 'emails_person_sent_received_at_idx',
    table: 'emails',
    columns: ['received_at', 'label_ids'],
    definition: "(received_at) WHERE jsonb_exists(label_ids::jsonb, 'SENT') AND NOT jsonb_exists(label_ids::jsonb, 'INBOX')",
  },
];

const ANALYZE_TABLES = ['estimates', 'emails'];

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
  if (!(await tableHasColumns(exec, schema, def.table, def.columns))) return false;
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
