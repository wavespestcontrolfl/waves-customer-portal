#!/usr/bin/env node
'use strict';

/**
 * Read-only dry-run audit for Wave 1B call-promised quotes backlog.
 * Reconciles open `send_estimate` call_commitments and unsent `estimator_engine`
 * drafts against sent estimates without mutating any records or printing PII.
 *
 * Usage:
 *   node server/scripts/dry-run-call-quote-backlog.js [--days=90]
 */

const { Client } = require('pg');

function parseDaysArg(argv) {
  const hit = argv.find((a) => a.startsWith('--days='));
  const n = hit ? Number.parseInt(hit.slice('--days='.length), 10) : 90;
  return Number.isFinite(n) && n > 0 && n <= 365 ? n : 90;
}

async function runDryRun(days = 90) {
  const connectionString = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL or DATABASE_PUBLIC_URL is required');
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    const commitments = await client.query(
      `
      SELECT
        COUNT(*)::int AS total_open,
        COUNT(*) FILTER (WHERE cc.due_at < NOW())::int AS overdue,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM estimates e
          WHERE e.sent_at IS NOT NULL
            AND e.sent_at > cl.created_at
            AND (e.estimate_data#>>'{estimatorEngine,callLogId}' = cc.call_log_id::text
                 OR (cl.customer_id IS NOT NULL AND e.customer_id = cl.customer_id))
        ))::int AS already_sent_after_call,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM estimates e
          WHERE e.status = 'draft' AND e.archived_at IS NULL
            AND e.estimate_data#>>'{estimatorEngine,callLogId}' = cc.call_log_id::text
        ))::int AS has_linked_draft,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM estimates e
          WHERE e.status = 'draft' AND e.archived_at IS NULL
            AND e.estimate_data#>>'{estimatorEngine,callLogId}' = cc.call_log_id::text
            AND e.estimate_data#>>'{estimatorEngine,autoSendShadow,verdict}' = 'would_send'
        ))::int AS has_would_send_draft
      FROM call_commitments cc
      JOIN call_log cl ON cl.id = cc.call_log_id
      WHERE cc.status = 'open'
        AND cc.kind = 'send_estimate'
        AND cc.created_at >= NOW() - ($1::int * INTERVAL '1 day')
      `,
      [days],
    );
    const triage = await client.query(
      `
      SELECT
        COUNT(*)::int AS open_quote_promised_cards,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM estimates e
          WHERE e.sent_at IS NOT NULL
            AND e.sent_at > t.created_at
            AND (e.estimate_data#>>'{estimatorEngine,callLogId}' = t.call_log_id::text
                 OR (cl.customer_id IS NOT NULL AND e.customer_id = cl.customer_id))
        ))::int AS cards_with_later_sent_estimate
      FROM triage_items t
      JOIN call_log cl ON cl.id = t.call_log_id
      WHERE t.status = 'open' AND t.reason_code = 'quote_promised'
        AND t.created_at >= NOW() - ($1::int * INTERVAL '1 day')
      `,
      [days],
    );
    return {
      windowDays: days,
      generatedAt: new Date().toISOString(),
      sendEstimateCommitments: commitments.rows[0],
      quotePromisedTriage: triage.rows[0],
    };
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  runDryRun(parseDaysArg(process.argv.slice(2)))
    .then((report) => { console.log(JSON.stringify(report, null, 2)); })
    .catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { runDryRun, parseDaysArg };
