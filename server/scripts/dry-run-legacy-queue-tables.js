#!/usr/bin/env node
'use strict';

/**
 * Track 5D — Read-only dry-run audit for 4 legacy queue tables
 * (`admin_alerts`, `seo_actions`, `gbp_updates`, `maintenance_alerts`).
 *
 * Strictly read-only (zero writes, zero PII). Prints JSON summary of table
 * existence, total row counts, open/pending counts (when a status column
 * exists), and latest write timestamps so deprecation PRs can be sized safely.
 */

const db = require('../models/db');

const LEGACY_QUEUE_TABLES = Object.freeze([
  'admin_alerts',
  'seo_actions',
  'gbp_updates',
  'maintenance_alerts',
]);

async function inspectLegacyTable(database, tableName) {
  const existsRes = await database.raw('SELECT to_regclass(?) AS reg', [`public.${tableName}`]);
  const reg = existsRes?.rows?.[0]?.reg || null;
  if (!reg) {
    return { table: tableName, exists: false, totalRows: 0, latestCreatedAt: null, latestUpdatedAt: null };
  }
  const colsRes = await database('information_schema.columns')
    .where({ table_schema: 'public', table_name: tableName })
    .select('column_name');
  const cols = new Set((colsRes || []).map((c) => c.column_name));
  const selectParts = [database.raw('COUNT(*)::int AS total_rows')];
  if (cols.has('created_at')) selectParts.push(database.raw('MAX(created_at) AS latest_created_at'));
  if (cols.has('updated_at')) selectParts.push(database.raw('MAX(updated_at) AS latest_updated_at'));
  const stats = await database(tableName).select(selectParts).first();
  let statusBreakdown = null;
  if (cols.has('status')) {
    const grouped = await database(tableName)
      .select('status')
      .count('* as count')
      .groupBy('status');
    statusBreakdown = Object.fromEntries((grouped || []).map((r) => [String(r.status || 'null'), Number(r.count || 0)]));
  }
  return {
    table: tableName,
    exists: true,
    totalRows: Number(stats?.total_rows || 0),
    latestCreatedAt: stats?.latest_created_at || null,
    latestUpdatedAt: stats?.latest_updated_at || null,
    statusBreakdown,
  };
}

async function auditLegacyQueueTables(database = db) {
  const tables = [];
  for (const tableName of LEGACY_QUEUE_TABLES) {
    tables.push(await inspectLegacyTable(database, tableName));
  }
  return { auditedAt: new Date().toISOString(), readOnly: true, tables };
}

if (require.main === module) {
  auditLegacyQueueTables(db)
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return db.destroy();
    })
    .catch((err) => {
      process.stderr.write(`dry-run-legacy-queue-tables failed: ${err.message}\n`);
      return db.destroy().finally(() => process.exit(1));
    });
}

module.exports = {
  LEGACY_QUEUE_TABLES,
  inspectLegacyTable,
  auditLegacyQueueTables,
};
