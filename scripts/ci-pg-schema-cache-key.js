#!/usr/bin/env node
'use strict';

// Deterministic primary cache key for the migrated CI Postgres schema.
// Hashes cache format + PG image + NODE_ENV + package-lock.json + cache
// plumbing + server/knexfile.js + every file in server/models/migrations/.
// Transitive runtime JS/JSON/data dependencies loaded during migration are
// recorded into deps-sha256.txt by scripts/ci-pg-record-migration-deps.js and
// verified byte-for-byte before any cached dump is restored.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CACHE_FORMAT_VERSION = 'v1';
const DEFAULT_PG_IMAGE = 'pgvector/pgvector:pg18';
const MANIFEST_FILES = ['package.json', 'package-lock.json', 'server/package.json'];
const PLUMBING_FILES = [
  ...MANIFEST_FILES,
  '.github/actions/pg-migrate-cached/action.yml',
  'scripts/ci-pg-schema-cache-key.js',
  'scripts/ci-pg-record-migration-deps.js',
  'scripts/ci-pg-schema-cache.sh',
];

function collectWorkspaceManifests(repoRoot) {
  const packagesDir = path.join(repoRoot, 'packages');
  if (!fs.existsSync(packagesDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const rel = `packages/${entry.name}/package.json`;
    if (fs.existsSync(path.join(repoRoot, rel))) out.push(rel);
  }
  return out;
}

const toPosix = (p) => String(p || '').replace(/\\/g, '/');

function walkFiles(dirAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function resolveOptions(options = {}) {
  return {
    repoRoot: options.repoRoot ?? path.resolve(__dirname, '..'),
    pgImage: options.pgImage ?? process.env.PG_IMAGE ?? DEFAULT_PG_IMAGE,
    nodeEnv: options.nodeEnv ?? process.env.NODE_ENV ?? 'test',
    seedDate: options.seedDate ?? process.env.PG_CACHE_DATE ?? new Date().toISOString().slice(0, 10),
    includePlumbing: options.includePlumbing ?? true,
  };
}

function computeSchemaCacheKey(options = {}) {
  const { repoRoot, pgImage, nodeEnv, seedDate, includePlumbing } = resolveOptions(options);

  const knexfileAbs = path.join(repoRoot, 'server/knexfile.js');
  if (!fs.existsSync(knexfileAbs)) {
    return { cacheable: false, reason: 'missing server/knexfile.js', cacheKey: '', fileCount: 0, files: [] };
  }

  const migrationFiles = walkFiles(path.join(repoRoot, 'server/models/migrations'))
    .map((abs) => toPosix(path.relative(repoRoot, abs)));
  if (migrationFiles.length === 0) {
    return { cacheable: false, reason: 'no migration files found', cacheKey: '', fileCount: 0, files: [] };
  }

  const files = new Set(['server/knexfile.js', ...migrationFiles, ...collectWorkspaceManifests(repoRoot)]);
  for (const rel of (includePlumbing ? PLUMBING_FILES : MANIFEST_FILES)) {
    if (fs.existsSync(path.join(repoRoot, rel))) files.add(rel);
  }

  const sortedFiles = [...files].sort();
  const hash = crypto.createHash('sha256');
  hash.update(`format=${CACHE_FORMAT_VERSION}\0pgImage=${pgImage}\0nodeEnv=${nodeEnv}\0seedDate=${seedDate}\0`);
  for (const rel of sortedFiles) {
    const bytes = fs.readFileSync(path.join(repoRoot, rel));
    hash.update(`file=${rel}\0len=${bytes.length}\0`);
    hash.update(bytes);
    hash.update('\0');
  }

  const pgTag = String(pgImage).replace(/[^a-zA-Z0-9._-]/g, '_');
  const cacheKey = `pg-schema-${CACHE_FORMAT_VERSION}-${pgTag}-${seedDate}-${hash.digest('hex').slice(0, 24)}`;
  return { cacheable: true, reason: 'ok', cacheKey, fileCount: sortedFiles.length, files: sortedFiles };
}

function main() {
  const result = computeSchemaCacheKey();
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `cacheable=${result.cacheable}\ncache_key=${result.cacheKey}\nfile_count=${result.fileCount}\nreason=${result.reason.replace(/[\r\n]+/g, ' ')}\n`,
    );
  }
  console.log(`pg-schema-cache-key: cacheable=${result.cacheable} files=${result.fileCount} key=${result.cacheKey || '(none)'} (${result.reason})`);
}

if (require.main === module) main();
module.exports = { computeSchemaCacheKey, DEFAULT_PG_IMAGE };
