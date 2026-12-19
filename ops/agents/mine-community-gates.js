#!/usr/bin/env node
'use strict';

// MUTATES (dry-run default; pass --execute to write).
// Mines Bouncie van GPS tracks into status='observed' community_gates candidates and
// address_key-bound property_gate_tracks (owner ruling 2026-12-19).
// Usage:
//   node ops/agents/mine-community-gates.js
//   node ops/agents/mine-community-gates.js --execute [--days 210] [--neighborhood <uuid>]
const path = require('node:path');
const knex = require('knex');
const { mineCommunityGates } = require(path.join(__dirname, '../../server/services/community-gates-miner'));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(msg) { console.error(msg); process.exit(1); }

function parseArgs(argv) {
  let dryRun = true; let lookbackDays = 210; let neighborhoodId = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') { dryRun = false; continue; }
    if (arg === '--days') {
      const val = argv[i + 1];
      if (!val || !/^\d+$/.test(val)) fail('--days requires an integer 7..365');
      lookbackDays = Number(val);
      if (lookbackDays < 7 || lookbackDays > 365) fail('--days must be between 7 and 365');
      i += 1; continue;
    }
    if (arg === '--neighborhood') {
      const val = argv[i + 1];
      if (!val || !UUID_RE.test(val)) fail('--neighborhood requires a valid UUID');
      neighborhoodId = val;
      i += 1; continue;
    }
    fail(`Unknown argument: ${arg}`);
  }
  return { dryRun, lookbackDays, neighborhoodId };
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  if (!url) fail('Set DATABASE_URL or DATABASE_PUBLIC_URL');
  const ssl = /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false };
  const conn = knex({ client: 'pg', connection: { connectionString: url, ssl }, pool: { min: 0, max: 2 } });
  try {
    const res = await mineCommunityGates(conn, opts);
    console.log(JSON.stringify(res, null, 2));
  } finally {
    await conn.destroy();
  }
})().catch((err) => fail(`mine-community-gates failed (${(err && (err.code || err.name)) || 'error'})`));
