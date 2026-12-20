'use strict';

const { TERMINAL_STATUSES } = require('./data-hygiene/source-extraction-store');

// Cross-table dependency fingerprint for receipt verification stamps: covers
// every external row that callOwnerSql, emailOwnerSql, ownerAvailable,
// EMAIL_HASH_SQL, or the blank-body/filed-row guards read (~1,740 rows total,
// ~5 ms per tick). Uses row(...)::text so NULL positions stay explicit and
// extract(epoch from deleted_at) so session timezone never shifts the digest.
const OWNER_DEP_FP_SQL = `md5(
  coalesce((SELECT string_agg(row(id, email, phone, extract(epoch from deleted_at))::text, '|' ORDER BY id) FROM customers), '')
  || '||' ||
  coalesce((SELECT string_agg(row(id, email_id)::text, '|' ORDER BY id) FROM bid_opportunity_emails), '')
  || '||' ||
  coalesce((SELECT string_agg(row(id, source_type, source_id)::text, '|' ORDER BY id) FROM customer_access_codes WHERE status = 'found'), '')
)`;

const LATER_RECEIPT_NOT_EXISTS_SQL = `NOT EXISTS (
  SELECT 1 FROM data_hygiene_source_extractions y
  WHERE y.source_id = x.source_id AND y.source_type = x.source_type
    AND y.extractor_version = x.extractor_version
    AND y.source_hash <> x.source_hash AND y.last_attempted_at > x.last_attempted_at
)`;

// Single-snapshot receipt-stamp candidate lookup:
//   1. Computes the cross-table dependency fingerprint once (dep).
//   2. Reads only fixed-size window columns + heap tuple identity
//      (xmin:cmin:ctid — changes on every UPDATE across or within transactions,
//      including raw SQL) without touching TOASTed body_text/body_html/transcription.
//   3. Skips rows whose latest terminal receipt already verified that exact
//      (row_version, dep_fp) within the last 24 hours.
//   4. Runs the unchanged eligibility filters and hash SQL only on unstamped
//      rows, stamps receipts that still match (0 extra LLM reads), and returns
//      the first `limit` unreceipted candidates in deterministic order.
async function selectOwnerCandidatesWithStamps(conn, {
  table, alias, type, version, hashSql, limit,
  windowQuery, eligibleSql, selectColumns,
}) {
  const win = windowQuery.toSQL();
  const selectSql = selectColumns.map((col) => (typeof col === 'string' ? col : col.toSQL().sql)).join(', ');
  const sql = `
    WITH dep AS MATERIALIZED (SELECT ${OWNER_DEP_FP_SQL} AS fp),
    window_rows AS MATERIALIZED (${win.sql}),
    unstamped AS MATERIALIZED (
      SELECT w.id, w.order_at, w.row_ver, d.fp AS dep_fp
      FROM window_rows w CROSS JOIN dep d
      WHERE NOT EXISTS (
        SELECT 1 FROM data_hygiene_source_extractions x
        WHERE x.source_id = w.id AND x.source_type = ? AND x.extractor_version = ?
          AND x.status = ANY(?::text[])
          AND x.verified_row_version = w.row_ver AND x.verified_dep_fp = d.fp
          AND x.verified_at >= now() - interval '24 hours'
          AND ${LATER_RECEIPT_NOT_EXISTS_SQL}
      )
    ),
    evaluated AS MATERIALIZED (
      SELECT u.id, u.order_at, u.row_ver, u.dep_fp,
        (
          SELECT x.id FROM data_hygiene_source_extractions x
          WHERE x.source_id = ${alias}.id AND x.source_type = ? AND x.extractor_version = ?
            AND x.source_hash = ${hashSql} AND x.status = ANY(?::text[])
            AND ${LATER_RECEIPT_NOT_EXISTS_SQL}
          LIMIT 1
        ) AS matched_receipt_id
      FROM unstamped u
      JOIN ${table} ${alias} ON ${alias}.id = u.id
      WHERE (${eligibleSql})
    ),
    stamped AS (
      UPDATE data_hygiene_source_extractions x
      SET verified_row_version = ev.row_ver, verified_dep_fp = ev.dep_fp, verified_at = now()
      FROM evaluated ev
      WHERE ev.matched_receipt_id IS NOT NULL AND x.id = ev.matched_receipt_id
      RETURNING x.id
    )
    SELECT ${selectSql}
    FROM evaluated ev
    JOIN ${table} ${alias} ON ${alias}.id = ev.id
    WHERE ev.matched_receipt_id IS NULL
    ORDER BY ev.order_at, ${alias}.id
    LIMIT ?
  `;
  const bindings = [...win.bindings, type, version, TERMINAL_STATUSES, type, version, TERMINAL_STATUSES, limit];
  return (await conn.raw(sql, bindings)).rows || [];
}

module.exports = { selectOwnerCandidatesWithStamps };
