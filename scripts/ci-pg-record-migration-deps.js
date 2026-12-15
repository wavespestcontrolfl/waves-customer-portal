'use strict';

// Preloaded via `node -r ./scripts/ci-pg-record-migration-deps.js` when running
// `knex migrate:latest` in CI. Records every repo-local file loaded via require
// or read via fs into a sha256sum manifest ($PG_DEPS_MANIFEST) so cached PG18
// schema restores invalidate automatically whenever ANY transitive JS, JSON, or
// data file touched by migrations changes.

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const REPO_ROOT = path.resolve(process.env.PG_DEPS_REPO_ROOT || path.resolve(__dirname, '..'));
const MANIFEST_PATH = process.env.PG_DEPS_MANIFEST || '';

const toPosix = (p) => String(p || '').replace(/\\/g, '/');

function toRepoRelative(target) {
  if (!target) return null;
  let str;
  if (target instanceof URL) {
    if (target.protocol !== 'file:') return null;
    str = fileURLToPath(target);
  } else if (Buffer.isBuffer(target)) {
    str = target.toString('utf8');
  } else if (typeof target === 'string') {
    str = target;
  } else {
    return null;
  }
  const abs = path.resolve(str);
  const rel = toPosix(path.relative(REPO_ROOT, abs));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /[\r\n\\]/.test(rel)) return null;
  if (rel.startsWith('.git/') || rel === '.git' || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) {
    return null;
  }
  return rel;
}

function writeManifest(recordedPaths, manifestPath, repoRoot = REPO_ROOT) {
  const realFiles = [];
  for (const rel of [...recordedPaths].sort()) {
    const abs = path.join(repoRoot, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const digest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      realFiles.push(`${digest}  ${rel}`);
    } catch {
      // Ignore transient/deleted paths not present as regular files.
    }
  }
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const tmpPath = `${manifestPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${realFiles.join('\n')}\n`, 'utf8');
  fs.renameSync(tmpPath, manifestPath);
  return realFiles.length;
}

function installRecorder(manifestPath = MANIFEST_PATH) {
  if (!manifestPath) return null;
  const recorded = new Set();
  const track = (target) => {
    const rel = toRepoRelative(target);
    if (rel) recorded.add(rel);
  };

  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function patchedResolveFilename(request, parent, isMain, options) {
    const resolved = origResolveFilename.call(this, request, parent, isMain, options);
    track(resolved);
    return resolved;
  };

  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(filePath, ...rest) {
    track(filePath);
    return origReadFileSync.call(this, filePath, ...rest);
  };

  const origReadFile = fs.readFile;
  fs.readFile = function patchedReadFile(filePath, ...rest) {
    track(filePath);
    return origReadFile.call(this, filePath, ...rest);
  };

  const origPromisesReadFile = fs.promises.readFile;
  fs.promises.readFile = function patchedPromisesReadFile(filePath, ...rest) {
    track(filePath);
    return origPromisesReadFile.call(this, filePath, ...rest);
  };

  process.on('exit', (code) => {
    if (code !== 0) return;
    for (const cachedPath of Object.keys(require.cache)) track(cachedPath);
    // Restore original readFileSync before hashing files so manifest creation is clean.
    fs.readFileSync = origReadFileSync;
    try {
      writeManifest(recorded, manifestPath, REPO_ROOT);
    } catch (err) {
      process.stderr.write(`pg-record-migration-deps: failed to write manifest: ${err.message}\n`);
    }
  });

  return recorded;
}

if (MANIFEST_PATH) installRecorder(MANIFEST_PATH);

module.exports = { toRepoRelative, writeManifest, installRecorder };
