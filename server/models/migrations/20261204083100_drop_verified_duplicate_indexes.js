'use strict';

/**
 * Drops 16 verified duplicate non-unique indexes flagged by database audit
 * (hygiene: eliminates redundant write/autovacuum maintenance with $0 risk).
 *
 * Runs strictly on a single pinned connection (no second pool checkout) using
 * schema-qualified DDL, and verifies at runtime in pg_index that:
 *   - the candidate is non-primary, non-unique, and backs no pg_constraint, AND
 *   - ANOTHER valid, ready index on the same table has identical relam,
 *     indnkeyatts, indkey, indclass, indcollation, indoption, indexprs, and
 *     indpred.
 * If no live identical twin is present (or the table is absent), skips cleanly.
 */
exports.config = { transaction: false };

const DUPLICATE_CANDIDATES = [
  { table: 'business_credentials', index: 'idx_business_credentials_slug' },
  { table: 'document_share_links', index: 'document_share_links_share_token_index' },
  { table: 'invoices', index: 'invoices_token_index' },
  { table: 'lead_callback_requests', index: 'lead_callback_requests_due_idx' },
  { table: 'lead_sources', index: 'lead_sources_is_active_index' },
  { table: 'leads', index: 'leads_customer_id_index' },
  { table: 'leads', index: 'leads_email_index' },
  { table: 'leads', index: 'leads_first_contact_at_index' },
  { table: 'leads', index: 'leads_phone_index' },
  { table: 'leads', index: 'leads_status_index' },
  { table: 'onboarding_sessions', index: 'onboarding_sessions_token_index' },
  { table: 'review_requests', index: 'review_requests_token_index' },
  { table: 'service_outline_packets', index: 'idx_service_outline_packets_token_hash' },
  { table: 'service_outline_public_tokens', index: 'idx_service_outline_public_tokens_hash' },
  { table: 'stripe_payout_transactions', index: 'stripe_payout_transactions_stripe_txn_id_index' },
  { table: 'vendors', index: 'vendors_code_index' },
];

const SURVIVING_TWIN_SQL = `
  SELECT twin_cls.relname AS twin_name
  FROM pg_index cand
  JOIN pg_class cand_cls ON cand_cls.oid = cand.indexrelid
  JOIN pg_class tbl ON tbl.oid = cand.indrelid
  JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
  JOIN pg_index twin ON twin.indrelid = cand.indrelid
    AND twin.indexrelid <> cand.indexrelid
    AND twin.indisvalid = true
    AND twin.indisready = true
  JOIN pg_class twin_cls ON twin_cls.oid = twin.indexrelid
  WHERE ns.nspname = ?
    AND tbl.relname = ?
    AND cand_cls.relname = ?
    AND cand.indisprimary = false
    AND cand.indisunique = false
    AND NOT EXISTS (
      SELECT 1 FROM pg_constraint con WHERE con.conindid = cand.indexrelid
    )
    AND twin_cls.relam = cand_cls.relam
    AND twin.indnkeyatts = cand.indnkeyatts
    AND twin.indkey = cand.indkey
    AND twin.indclass = cand.indclass
    AND twin.indcollation = cand.indcollation
    AND twin.indoption = cand.indoption
    AND pg_get_expr(twin.indexprs, twin.indrelid) IS NOT DISTINCT FROM pg_get_expr(cand.indexprs, cand.indrelid)
    AND pg_get_expr(twin.indpred, twin.indrelid) IS NOT DISTINCT FROM pg_get_expr(cand.indpred, cand.indrelid)
  LIMIT 1
`;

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

async function dropIfDuplicate(exec, schema, { table, index }) {
  const proof = await exec(SURVIVING_TWIN_SQL, [schema, table, index]);
  if (!proof?.rows?.length) return false;
  await exec('DROP INDEX CONCURRENTLY IF EXISTS ??.??', [schema, index]);
  return true;
}

exports.up = async function up(knex) {
  await withPinnedConnection(knex, async (exec) => {
    const schema = await currentSchema(exec);
    for (const candidate of DUPLICATE_CANDIDATES) {
      await dropIfDuplicate(exec, schema, candidate);
    }
  });
};

// No-op: surviving canonical/unique indexes remain intact; re-adding redundant
// non-unique indexes on rollback adds lock churn with no schema benefit.
exports.down = async function down() {};
