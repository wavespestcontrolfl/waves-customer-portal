#!/usr/bin/env node
'use strict';

// MUTATES with --execute (dry-run default: read only)
//
// Route-anchored Neighbor-Parcel Pest-Only Blitz Pilot CLI (owner 2026-12-18).
// - Route-date mode only, hard-capped at 15 anchor stops and 5 neighbors/stop.
// - Requires explicit --allow-subdivisions (deny-by-default HOA guard).
// - Dry-run default writes preview files (DRY_RUN tokens only) to a private 0700
//   subdirectory outside any git checkout.
// - --execute persists mail_prospects rows (list_key = 'neighbor_blitz') and writes
//   exclusive 0600 print artifacts (including live /h/<token> URLs) into a separate
//   live-<timestamp> subdirectory. Never sends customer comms or orders printing.
//
// Usage:
//   node ops/agents/neighbor-blitz-pilot.js \
//     --route-date 2026-12-22 \
//     --allow-subdivisions "SILVERLEAF,HARRISON RANCH" \
//     [--max-stops 15] [--per-stop 5] [--execute] [--out-dir ~/neighbor-blitz-out]
//   node ops/agents/neighbor-blitz-pilot.js \
//     --reprint-batch nb-20261222-abc123 [--out-dir ~/neighbor-blitz-out]

const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../../server/models/db');
const { stampedAddressDiverges } = require('../../server/services/stamped-address');
const {
  MAX_STOPS_PER_RUN,
  MAX_NEIGHBORS_PER_STOP,
  buildNeighborBlitzPlan,
  loadBatchForReprint,
  buildOfficeReviewCsv,
  buildTechRouteSheetMarkdown,
  buildAvery22805ManifestCsv,
} = require('../../server/services/mail/neighbor-parcel-blitz');

const VALUE_FLAGS = new Set(['--route-date', '--allow-subdivisions', '--max-stops', '--per-stop', '--out-dir', '--reprint-batch']);
const BARE_FLAGS = new Set(['--execute', '--dry-run']);

function parseArgs(argv) {
  const args = {
    routeDate: null,
    allowSubdivisions: '',
    maxStops: MAX_STOPS_PER_RUN,
    perStop: MAX_NEIGHBORS_PER_STOP,
    execute: false,
    outDir: null,
    reprintBatch: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (VALUE_FLAGS.has(flag)) {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) throw Object.assign(new Error(`${flag} requires a value`), { code: 'USAGE' });
      i += 1;
      if (flag === '--route-date') args.routeDate = val;
      else if (flag === '--allow-subdivisions') args.allowSubdivisions = val;
      else if (flag === '--max-stops') args.maxStops = Number(val) || MAX_STOPS_PER_RUN;
      else if (flag === '--per-stop') args.perStop = Number(val) || MAX_NEIGHBORS_PER_STOP;
      else if (flag === '--out-dir') args.outDir = val;
      else if (flag === '--reprint-batch') args.reprintBatch = val;
    } else if (BARE_FLAGS.has(flag)) {
      args.execute = flag === '--execute';
    } else {
      throw Object.assign(new Error(`Unknown argument: ${String(flag).split('=')[0]}`), { code: 'USAGE' });
    }
  }
  return args;
}

function inferCountyFromZip(zip) {
  const z = String(zip || '').slice(0, 5);
  if (/^342(0[1-9]|1[0-2]|19|21|22|51|8[0-2])$/.test(z)) return 'Manatee';
  if (/^342(3[0-9]|4[0-3]|75|8[5-9]|9[2-3])$/.test(z)) return 'Sarasota';
  if (/^339(4[6-8]|5[0-5]|8[0-3])$/.test(z)) return 'Charlotte';
  return 'Manatee';
}

function validCoordPair(rawLat, rawLng) {
  if (rawLat == null || rawLat === '' || rawLng == null || rawLng === '') return null;
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

function resolveAnchorCoordinates(r) {
  const visit = validCoordPair(r.lat, r.lng);
  if (visit) return visit;
  const prop = validCoordPair(r.prop_latitude, r.prop_longitude);
  const stampDivergesFromProp = Boolean(r.service_address_line1 && r.prop_address_line1) && stampedAddressDiverges({
    service_address_line1: r.service_address_line1,
    service_address_city: r.service_address_city,
    service_address_zip: r.service_address_zip,
    customer_address_line1: r.prop_address_line1,
    customer_city: r.prop_city,
    customer_zip: r.prop_zip,
  });
  if (prop && !stampDivergesFromProp) return prop;
  const diverges = stampedAddressDiverges({
    service_address_line1: r.service_address_line1 || r.prop_address_line1 || null,
    service_address_city: r.service_address_city || r.prop_city || null,
    service_address_zip: r.service_address_zip || r.prop_zip || null,
    customer_address_line1: r.address_line1,
    customer_city: r.city,
    customer_zip: r.zip,
  });
  if (diverges) return null;
  return validCoordPair(r.latitude, r.longitude);
}

async function loadRouteAnchors(conn, routeDate, limit) {
  const rows = await conn('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('customer_properties as cp', 'cp.id', 'ss.property_id')
    .where('ss.scheduled_date', routeDate)
    .whereNotIn('ss.status', ['cancelled', 'skipped', 'rescheduled', 'no_show'])
    .whereNull('c.deleted_at')
    .orderByRaw('ss.window_start ASC NULLS LAST, ss.id ASC')
    .limit(limit)
    .select(
      'ss.id', 'ss.property_id',
      'ss.service_address_line1', 'ss.service_address_city', 'ss.service_address_zip', 'ss.lat', 'ss.lng',
      'cp.address_line1 as prop_address_line1', 'cp.city as prop_city', 'cp.zip as prop_zip',
      'cp.latitude as prop_latitude', 'cp.longitude as prop_longitude',
      'c.address_line1', 'c.city', 'c.zip', 'c.latitude', 'c.longitude', 'c.monthly_rate',
    );
  const out = [];
  for (const r of rows || []) {
    const coords = resolveAnchorCoordinates(r);
    const addressLine1 = r.service_address_line1 || r.prop_address_line1 || r.address_line1 || '';
    if (!addressLine1 || !coords) continue;
    const zip = r.service_address_zip || r.prop_zip || r.zip || '';
    out.push({
      addressLine1,
      city: r.service_address_city || r.prop_city || r.city || '',
      zip,
      county: inferCountyFromZip(zip),
      lat: coords.lat,
      lng: coords.lng,
      anchorMonthlyRate: Number(r.monthly_rate) || null,
    });
  }
  return out;
}

function assertOutsideGitRepo(realDir, repoRoot) {
  for (let d = realDir; ; d = path.dirname(d)) {
    if (d === repoRoot || fs.existsSync(path.join(d, '.git'))) {
      throw Object.assign(new Error('--out-dir must be outside any git repository'), { code: 'OUT_DIR' });
    }
    if (path.dirname(d) === d) break;
  }
}

function ensurePrivateOutputDir(baseDirArg, routeDate, modeLabel = 'preview') {
  const repoRoot = fs.realpathSync(path.resolve(__dirname, '..', '..'));
  const baseDir = path.resolve(baseDirArg || path.join(os.homedir(), '.waves-neighbor-blitz'));
  let existed = false;
  try {
    const lst = fs.lstatSync(baseDir);
    existed = true;
    if (lst.isSymbolicLink()) throw Object.assign(new Error('--out-dir must not be a symlink'), { code: 'OUT_DIR' });
    if (!lst.isDirectory()) throw Object.assign(new Error('--out-dir must be a directory'), { code: 'OUT_DIR' });
    if ((lst.mode & 0o002) !== 0) {
      throw Object.assign(new Error('--out-dir must not be world-writable'), { code: 'OUT_DIR' });
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!existed) {
    let ancestor = path.dirname(baseDir);
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    assertOutsideGitRepo(fs.realpathSync(ancestor), repoRoot);
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  }
  const realBase = fs.realpathSync(baseDir);
  assertOutsideGitRepo(realBase, repoRoot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeTag = String(routeDate || 'batch').replace(/[^A-Za-z0-9_-]/g, '');
  const runDir = path.join(realBase, `${String(modeLabel)}-${safeTag}-${stamp}`);
  fs.mkdirSync(runDir, { mode: 0o700 });
  return runDir;
}

function writeExclusivePrivateFile(dir, filename, content) {
  fs.writeFileSync(path.join(dir, filename), content, { mode: 0o600, flag: 'wx' });
}

function writeBatchArtifacts(runDir, plan) {
  writeExclusivePrivateFile(runDir, 'office-review.csv', buildOfficeReviewCsv(plan));
  writeExclusivePrivateFile(runDir, 'tech-route-sheet.md', buildTechRouteSheetMarkdown(plan));
  writeExclusivePrivateFile(runDir, 'avery-22805-qr.csv', buildAvery22805ManifestCsv(plan));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.reprintBatch) {
    if (args.execute) {
      throw Object.assign(new Error('--reprint-batch is read-only and cannot be combined with --execute'), { code: 'USAGE' });
    }
    const runDir = ensurePrivateOutputDir(args.outDir, args.reprintBatch, 'reprint');
    const plan = await loadBatchForReprint(db, args.reprintBatch);
    if (!plan.ok) throw Object.assign(new Error(`Batch not found: ${args.reprintBatch}`), { code: 'USAGE' });
    writeBatchArtifacts(runDir, plan);
    console.log(JSON.stringify({
      ok: true,
      mode: 'reprint',
      batchName: plan.batchName,
      routeDate: plan.routeDate,
      totalNeighbors: plan.totalNeighbors,
      outDir: runDir,
    }, null, 2));
    return;
  }
  if (!args.routeDate || !/^\d{4}-\d{2}-\d{2}$/.test(args.routeDate)) {
    throw Object.assign(new Error('Usage: --route-date YYYY-MM-DD --allow-subdivisions "SUB1,SUB2" [--dry-run|--execute] | --reprint-batch <batch>'), { code: 'USAGE' });
  }
  const allow = args.allowSubdivisions || process.env.NEIGHBOR_BLITZ_APPROVED_SUBDIVISIONS || '';
  if (!allow.trim()) {
    throw Object.assign(new Error('--allow-subdivisions is required (deny-by-default HOA guard)'), { code: 'USAGE' });
  }
  // Prepare and verify private output directory BEFORE any database writes
  const runDir = ensurePrivateOutputDir(args.outDir, args.routeDate, args.execute ? 'live' : 'preview');
  const stopCap = Math.min(args.maxStops, MAX_STOPS_PER_RUN);
  const anchors = await loadRouteAnchors(db, args.routeDate, stopCap);
  const plan = await buildNeighborBlitzPlan({
    conn: db,
    anchors,
    approvedSubdivisions: allow,
    routeDate: args.routeDate,
    maxStops: stopCap,
    perStop: args.perStop,
    execute: args.execute,
  });
  try {
    writeBatchArtifacts(runDir, plan);
  } catch (writeErr) {
    if (plan.batchName) {
      console.error(`[neighbor-blitz-pilot] DB batch committed (reprint with --reprint-batch ${plan.batchName})`);
    }
    throw writeErr;
  }
  console.log(JSON.stringify({
    ok: plan.ok,
    mode: args.execute ? 'execute' : 'dry_run',
    batchName: plan.batchName,
    routeDate: args.routeDate,
    anchorStops: plan.stops.length,
    totalNeighbors: plan.totalNeighbors,
    outDir: runDir,
  }, null, 2));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => {
    const code = (err && (err.code || err.name)) || 'ERROR';
    const safeMsg = code === 'USAGE' || code === 'OUT_DIR' ? ` (${err.message})` : '';
    console.error(`[neighbor-blitz-pilot] failed: code=${code}${safeMsg}`);
    process.exit(code === 'USAGE' || code === 'OUT_DIR' ? 2 : 1);
  });
}

module.exports = { parseArgs, inferCountyFromZip, resolveAnchorCoordinates, loadRouteAnchors, ensurePrivateOutputDir };
