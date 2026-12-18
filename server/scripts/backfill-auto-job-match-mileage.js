#!/usr/bin/env node
'use strict';

/**
 * Dry-run-by-default backfill for legacy job-matched Bouncie mileage rows
 * (owner 2026-12-18 "miles rec"). Re-runs worked-status + non-test guards and
 * stamps passing rows 'auto_job_match' so the 1-step revert covers them.
 *
 * Usage: node server/scripts/backfill-auto-job-match-mileage.js [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--include-unmatched] [--apply]
 */
const db = require('../models/db');
const mileageService = require('../services/bouncie-mileage');
const { dateOnlyString } = require('../utils/datetime-et');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  const opts = { apply: false, includeUnmatched: false, since: null, until: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') opts.apply = true;
    else if (argv[i] === '--include-unmatched') opts.includeUnmatched = true;
    else if (argv[i] === '--since' && argv[i + 1]) opts.since = argv[++i];
    else if (argv[i] === '--until' && argv[i + 1]) opts.until = argv[++i];
  }
  if ((opts.since && !ISO_DATE_RE.test(opts.since)) || (opts.until && !ISO_DATE_RE.test(opts.until))) {
    throw new Error('--since and --until must be YYYY-MM-DD');
  }
  if (opts.since && opts.until && opts.until < opts.since) throw new Error('--until must be on or after --since');
  return opts;
}

async function resolveMatch(conn, row, tripDay, endTimes) {
  const linked = await mileageService.loadWorkedNonTestJob(conn, row.job_id);
  if (linked) return linked;
  if (row.end_lat == null || row.end_lng == null) return null;
  const eventTime = row.bouncie_trip_id ? (endTimes.get(String(row.bouncie_trip_id)) || null) : null;
  return mileageService.matchTripToJob(parseFloat(row.end_lat), parseFloat(row.end_lng), tripDay, {
    technicianId: row.technician_id, eventTime, conn,
  });
}

async function processRow(conn, row, apply, summary, touched, { personalFences, endTimes }) {
  if (mileageService.tripHitsPersonalFence(row, personalFences)) { summary.skippedPersonal += 1; return; }
  const tripDay = dateOnlyString(row.trip_date) || String(row.trip_date || '').slice(0, 10);
  const jobMatch = await resolveMatch(conn, row, tripDay, endTimes);
  if (!jobMatch) { summary[row.job_id ? 'skippedUnworked' : 'skippedNoMatch'] += 1; return; }
  const patch = mileageService.buildJobMatchClassification({ distanceMiles: row.distance_miles, tripDate: tripDay, jobMatch, currentPurpose: row.purpose });
  if (!patch || patch.method !== mileageService.AUTO_JOB_MATCH_METHOD) { summary.skippedNoRate += 1; return; }
  summary.eligible += 1;
  summary.miles += parseFloat(row.distance_miles || 0);
  summary.deduction += patch.deduction_amount;
  if (!apply) return;
  const changed = await conn('mileage_log').where({ id: row.id, source: 'bouncie', classification_method: row.classification_method })
    .whereRaw("purpose IS DISTINCT FROM 'personal'")
    .update({
      customer_id: jobMatch.customer_id, job_id: jobMatch.job_id, is_business: true, purpose: 'business',
      classification_method: mileageService.AUTO_JOB_MATCH_METHOD, irs_rate: patch.irs_rate,
      deduction_amount: patch.deduction_amount, classification_notes: patch.notes, updated_at: conn.fn.now(),
    });
  if (changed) { summary.updated += 1; touched.push({ equipment_id: row.equipment_id, trip_date: tripDay }); }
}

async function runBackfill(conn, { apply = false, includeUnmatched = false, since = null, until = null } = {}) {
  const methods = includeUnmatched ? ['job_match_suggested', 'needs_review'] : ['job_match_suggested'];
  let q = conn('mileage_log').where('source', 'bouncie').whereIn('classification_method', methods)
    .whereRaw("purpose IS DISTINCT FROM 'personal'");
  if (since) q = q.where('trip_date', '>=', since);
  if (until) q = q.where('trip_date', '<=', until);
  const rows = await q.select('id', 'trip_date', 'distance_miles', 'job_id', 'bouncie_trip_id', 'vehicle_id', 'technician_id', 'equipment_id', 'start_lat', 'start_lng', 'end_lat', 'end_lng', 'purpose', 'classification_method');
  const personalFences = rows.length ? await mileageService.loadActivePersonalFences(conn) : [];
  const endTimes = rows.length ? await mileageService.loadTripEndTimes(conn, rows) : new Map();

  const summary = { apply, scanned: rows.length, eligible: 0, updated: 0, skippedUnworked: 0, skippedNoMatch: 0, skippedNoRate: 0, skippedPersonal: 0, miles: 0, deduction: 0 };
  const touched = [];
  for (const row of rows) await processRow(conn, row, apply, summary, touched, { personalFences, endTimes });
  summary.miles = parseFloat(summary.miles.toFixed(2));
  summary.deduction = parseFloat(summary.deduction.toFixed(2));
  if (apply && touched.length) summary.summaries = await mileageService.recomputeSummariesForTrips(touched);
  return summary;
}

if (require.main === module) {
  (async () => {
    console.log(JSON.stringify(await runBackfill(db, parseArgs(process.argv.slice(2))), null, 2));
    await db.destroy();
  })().catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { parseArgs, runBackfill };
