'use strict';

// Preloaded via `node -r ./scripts/ci-pg-record-migration-deps.js` when running
// `knex migrate:latest` in CI. Records every repo-local file loaded via require
// or fs into $PG_DEPS_MANIFEST (sha256sum format) and every ENOENT fs probe
// (such as Knex's upward package.json discovery) into sibling absent-files.txt.
// Unresolved local require() calls omit the manifest so fallback rows are never cached.

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const REPO_ROOT = path.resolve(process.env.PG_DEPS_REPO_ROOT || path.resolve(__dirname, '..'));
const MANIFEST_PATH = process.env.PG_DEPS_MANIFEST || '';
const IGNORED_REL_RE = /^(?:\.env(?:\.|$)|\.git(?:\/|$)|node_modules\/)|\/node_modules\//;

const toPosix = (p) => String(p || '').replace(/\\/g, '/');

function coercePathString(target) {
  if (typeof target === 'string') return target;
  if (Buffer.isBuffer(target)) return target.toString('utf8');
  if (target instanceof URL && target.protocol === 'file:') return fileURLToPath(target);
  return null;
}

function toRepoRelative(target) {
  const str = coercePathString(target);
  if (!str) return null;
  const rel = toPosix(path.relative(REPO_ROOT, path.resolve(str)));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /[\r\n\\]/.test(rel) || IGNORED_REL_RE.test(rel)) {
    return null;
  }
  return rel;
}

function isLocalModuleRequest(request, parent) {
  if (typeof request !== 'string') return false;
  if (request.startsWith('@waves/')) return true;
  if (request.startsWith('./') || request.startsWith('../')) {
    const parentFile = parent && typeof parent.filename === 'string' ? parent.filename : null;
    return !parentFile || toRepoRelative(parentFile) !== null;
  }
  return path.isAbsolute(request) && toRepoRelative(request) !== null;
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeManifests(recordedPaths, absentPaths, manifestPath, repoRoot = REPO_ROOT) {
  const realFiles = [];
  for (const rel of [...recordedPaths].sort()) {
    const abs = path.join(repoRoot, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const digest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      realFiles.push(`${digest}  ${rel}`);
    } catch {
      return -1;
    }
  }
  const absentLines = [...absentPaths].filter((rel) => !recordedPaths.has(rel)).sort();
  const absentPath = path.join(path.dirname(manifestPath), 'absent-files.txt');
  writeAtomic(absentPath, absentLines.length ? `${absentLines.join('\n')}\n` : '');
  writeAtomic(manifestPath, `${realFiles.join('\n')}\n`);
  return realFiles.length;
}

function recordFsError(err, rel, absent, missingLocal) {
  if (!rel) return;
  if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) absent.add(rel);
  else missingLocal.push(rel);
}

function installRecorder(manifestPath = MANIFEST_PATH) {
  if (!manifestPath) return null;
  const recorded = new Set();
  const absent = new Set();
  const missingLocal = [];
  const track = (target) => { const rel = toRepoRelative(target); if (rel) recorded.add(rel); };

  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function patchedResolveFilename(request, parent, isMain, options) {
    try {
      const resolved = origResolveFilename.call(this, request, parent, isMain, options);
      if (typeof resolved === 'string' && path.isAbsolute(resolved)) track(resolved);
      return resolved;
    } catch (err) {
      if (isLocalModuleRequest(request, parent)) missingLocal.push(String(request));
      throw err;
    }
  };

  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    try {
      const data = origReadFileSync.call(this, filePath, ...rest);
      if (rel) recorded.add(rel);
      return data;
    } catch (err) {
      recordFsError(err, rel, absent, missingLocal);
      throw err;
    }
  };

  const origReadFile = fs.readFile;
  fs.readFile = function patchedReadFile(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    const cbIdx = rest.length - 1;
    if (rel && typeof rest[cbIdx] === 'function') {
      const origCb = rest[cbIdx];
      rest[cbIdx] = function wrappedCb(err, data) {
        if (err) recordFsError(err, rel, absent, missingLocal);
        else recorded.add(rel);
        return origCb.call(this, err, data);
      };
    } else if (rel) {
      recorded.add(rel);
    }
    return origReadFile.call(this, filePath, ...rest);
  };

  const origPromisesReadFile = fs.promises.readFile;
  fs.promises.readFile = async function patchedPromisesReadFile(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    try {
      const data = await origPromisesReadFile.call(this, filePath, ...rest);
      if (rel) recorded.add(rel);
      return data;
    } catch (err) {
      recordFsError(err, rel, absent, missingLocal);
      throw err;
    }
  };

  process.on('exit', (code) => {
    if (code !== 0) return;
    fs.readFileSync = origReadFileSync;
    if (missingLocal.length > 0) {
      process.stderr.write(`pg-record-migration-deps: skipping manifest due to unresolved local lookup(s): ${missingLocal.slice(0, 5).join(', ')}\n`);
      return;
    }
    for (const cachedPath of Object.keys(require.cache)) track(cachedPath);
    try {
      writeManifests(recorded, absent, manifestPath, REPO_ROOT);
    } catch (err) {
      process.stderr.write(`pg-record-migration-deps: failed to write manifest: ${err.message}\n`);
    }
  });

  return recorded;
}

if (MANIFEST_PATH) installRecorder(MANIFEST_PATH);
module.exports = { toRepoRelative, isLocalModuleRequest, writeManifests, installRecorder };
