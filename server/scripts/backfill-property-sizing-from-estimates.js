#!/usr/bin/env node
'use strict';

/**
 * One-time idempotent backfill copying saved estimate measurements into
 * `customer_properties.service_area_measurements.estimateSizing` for active
 * customers (owner 2026-12-04).
 *
 * Usage:
 *   node server/scripts/backfill-property-sizing-from-estimates.js --dry-run
 *   node server/scripts/backfill-property-sizing-from-estimates.js --apply
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const db = require('../models/db');
const { syncPropertySizingFromEstimate } = require('../services/property-sizing-sync');

function tallyBackfillResult(stats, res, updatedProperties) {
  if (res.propertyId && (res.status === 'updated' || res.status === 'would_update' || res.reason === 'already_synced')) {
    updatedProperties.add(String(res.propertyId));
  }
  if (res.status === 'updated') stats.updated += 1;
  else if (res.status === 'would_update') stats.wouldUpdate += 1;
  else if (res.reason === 'already_synced') stats.skippedAlreadySynced += 1;
  else if (res.reason === 'no_measurements') stats.skippedNoMeasurements += 1;
  else if (res.status === 'error') stats.errors += 1;
  else stats.skippedMismatchOrMissingProperty += 1;
}

async function backfillPropertySizing(conn = db, { apply = false, limit = null } = {}) {
  let query = conn('estimates as e')
    .join('customers as c', 'c.id', 'e.customer_id')
    .whereNotNull('e.customer_id')
    .whereNotNull('e.estimate_data')
    .where('c.active', true)
    .whereNull('c.deleted_at')
    .select('e.id', 'e.customer_id', 'e.property_id', 'e.address', 'e.estimate_data', 'e.created_at')
    .orderBy('e.customer_id', 'asc')
    .orderBy('e.created_at', 'desc');
  if (limit && Number.isFinite(limit) && limit > 0) query = query.limit(limit);

  const estimates = await query;
  const stats = {
    scannedEstimates: estimates.length,
    updated: 0,
    wouldUpdate: 0,
    skippedAlreadySynced: 0,
    skippedNoMeasurements: 0,
    skippedMismatchOrMissingProperty: 0,
    errors: 0,
  };
  const updatedProperties = new Set();

  for (const est of estimates) {
    const res = await syncPropertySizingFromEstimate(conn, {
      customerId: est.customer_id,
      propertyId: est.property_id || null,
      estimateId: est.id,
      estimateData: est.estimate_data,
      estimateAddress: est.address || null,
      dryRun: !apply,
      skipPropertyIds: updatedProperties,
    });
    tallyBackfillResult(stats, res, updatedProperties);
  }
  return stats;
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  backfillPropertySizing(db, { apply })
    .then(async (stats) => {
      console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...stats }, null, 2));
      await db.destroy();
      process.exit(stats.errors > 0 ? 1 : 0);
    })
    .catch(async (err) => {
      console.error('[backfill-property-sizing] fatal:', err);
      await db.destroy().catch(() => {});
      process.exit(1);
    });
}

module.exports = { backfillPropertySizing };
