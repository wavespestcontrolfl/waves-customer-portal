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
 * indisvalid recovery matching 20261203214000_messaging_audit_estimate_sms_index.
 * No VACUUM or autovacuum factor overrides are run here.
 */
exports.config = { transaction: false };

const INDEXES = [
  {
    name: 'estimates_id_text_idx',
    table: 'estimates',
    columns: ['id'],
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS estimates_id_text_idx ON estimates ((id::text))',
  },
  {
    name: 'estimates_lead_id_idx',
    table: 'estimates',
    columns: ['estimate_data'],
    createSql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS estimates_lead_id_idx ON estimates ((estimate_data ->> 'lead_id'))",
  },
  {
    name: 'estimates_call_log_id_idx',
    table: 'estimates',
    columns: ['estimate_data'],
    createSql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS estimates_call_log_id_idx ON estimates ((estimate_data #>> '{estimatorEngine,callLogId}'))",
  },
  {
    name: 'emails_person_sent_received_at_idx',
    table: 'emails',
    columns: ['received_at', 'label_ids'],
    createSql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS emails_person_sent_received_at_idx ON emails (received_at) WHERE jsonb_exists(label_ids::jsonb, 'SENT') AND NOT jsonb_exists(label_ids::jsonb, 'INBOX')",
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

async function hasColumns(knex, table, columns) {
  if (!(await knex.schema.hasTable(table))) return false;
  for (const col of columns) {
    if (!(await knex.schema.hasColumn(table, col))) return false;
  }
  return true;
}

async function indexStatus(exec, indexName) {
  const res = await exec(`
    SELECT i.indisvalid
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = ?
      AND n.nspname = current_schema()
  `, [indexName]);
  return res?.rows?.[0] || null;
}

async function ensureIndex(knex, exec, def) {
  if (!(await hasColumns(knex, def.table, def.columns))) return false;
  const existing = await indexStatus(exec, def.name);
  if (existing?.indisvalid === true) return false;
  if (existing?.indisvalid === false) {
    await exec(`DROP INDEX CONCURRENTLY IF EXISTS ${def.name}`);
  }
  await exec(def.createSql);
  return true;
}

exports.up = async function up(knex) {
  await withPinnedConnection(knex, async (exec) => {
    for (const def of INDEXES) {
      await ensureIndex(knex, exec, def);
    }
    for (const table of ANALYZE_TABLES) {
      if (await knex.schema.hasTable(table)) {
        await exec(`ANALYZE ${table}`);
      }
    }
  });
};

exports.down = async function down(knex) {
  await withPinnedConnection(knex, async (exec) => {
    for (const def of [...INDEXES].reverse()) {
      await exec(`DROP INDEX CONCURRENTLY IF EXISTS ${def.name}`);
    }
  });
};
