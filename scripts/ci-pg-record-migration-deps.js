'use strict';

// Preloaded via `node -r ./scripts/ci-pg-record-migration-deps.js` during CI
// `knex migrate:latest`. Writes deps-sha256.txt, absent-files.txt, and
// resolutions.json into the cache dir; `--verify <cacheDir>` validates all three.

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const IGNORED_REL_RE = /^(?:\.env(?:\.|$)|\.git(?:\/|$)|node_modules\/)|\/node_modules\//;
const toPosix = (p) => String(p || '').replace(/\\/g, '/');

function canonicalRoot(dir) {
  const abs = path.resolve(dir);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

const REPO_ROOT = canonicalRoot(process.env.PG_DEPS_REPO_ROOT || path.resolve(__dirname, '..'));
const MANIFEST_PATH = process.env.PG_DEPS_MANIFEST || '';

function coercePathString(target) {
  if (typeof target === 'string') return target;
  if (Buffer.isBuffer(target)) return target.toString('utf8');
  if (target instanceof URL && target.protocol === 'file:') return fileURLToPath(target);
  return null;
}

function toRepoRelative(target, repoRoot = REPO_ROOT) {
  const str = coercePathString(target);
  if (!str) return null;
  const resolved = path.resolve(str);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch { /* absent path */ }
  const rel = toPosix(path.relative(canonicalRoot(repoRoot), real));
  return (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /[\r\n\\]/.test(rel) || IGNORED_REL_RE.test(rel)) ? null : rel;
}

function isLocalModuleRequest(request, parent, repoRoot = REPO_ROOT) {
  if (typeof request !== 'string') return false;
  if (request.startsWith('@waves/')) return true;
  if (request.startsWith('./') || request.startsWith('../')) {
    const parentFile = parent && typeof parent.filename === 'string' ? parent.filename : null;
    return !parentFile || toRepoRelative(parentFile, repoRoot) !== null;
  }
  return path.isAbsolute(request) && toRepoRelative(request, repoRoot) !== null;
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeManifests(recordedPaths, absentPaths, resolutionMap, manifestPath, repoRoot = REPO_ROOT) {
  const realFiles = [];
  for (const rel of [...recordedPaths].sort()) {
    const abs = path.join(repoRoot, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      realFiles.push(`${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}  ${rel}`);
    } catch { return -1; }
  }
  const cacheDir = path.dirname(manifestPath);
  const absentLines = [...absentPaths].filter((rel) => !recordedPaths.has(rel)).sort();
  const resolutions = [...resolutionMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, t]) => t);
  writeAtomic(path.join(cacheDir, 'absent-files.txt'), absentLines.length ? `${absentLines.join('\n')}\n` : '');
  writeAtomic(path.join(cacheDir, 'resolutions.json'), `${JSON.stringify(resolutions)}\n`);
  writeAtomic(manifestPath, `${realFiles.join('\n')}\n`);
  return realFiles.length;
}

function verifyResolutions(resolutions, repoRoot) {
  if (!Array.isArray(resolutions)) return { ok: false, reason: 'invalid resolutions.json' };
  for (const [parentRel, request, expectedRel] of resolutions) {
    try {
      const actualRel = toRepoRelative(Module.createRequire(path.join(repoRoot, parentRel)).resolve(request), repoRoot);
      if (actualRel !== expectedRel) return { ok: false, reason: `resolution shifted ${parentRel} -> ${request}: ${expectedRel} != ${actualRel}` };
    } catch { return { ok: false, reason: `resolution failed ${parentRel} -> ${request}` }; }
  }
  return { ok: true, reason: 'ok' };
}

function verifyRuntimeManifests(cacheDir, repoRoot = REPO_ROOT) {
  const depsRaw = fs.readFileSync(path.join(cacheDir, 'deps-sha256.txt'), 'utf8').trim();
  if (!depsRaw) return { ok: false, reason: 'empty deps-sha256.txt' };
  for (const line of depsRaw.split('\n')) {
    if (line.indexOf('  ') !== 64) return { ok: false, reason: `malformed manifest line: ${line}` };
    const abs = path.join(repoRoot, line.slice(66));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { ok: false, reason: `missing ${line.slice(66)}` };
    if (crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') !== line.slice(0, 64)) {
      return { ok: false, reason: `changed ${line.slice(66)}` };
    }
  }
  for (const rel of fs.readFileSync(path.join(cacheDir, 'absent-files.txt'), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)) {
    if (fs.existsSync(path.join(repoRoot, rel))) return { ok: false, reason: `newly created ${rel}` };
  }
  return verifyResolutions(JSON.parse(fs.readFileSync(path.join(cacheDir, 'resolutions.json'), 'utf8')), repoRoot);
}

function recordFsError(err, rel, absent, missingLocal) {
  if (!rel) return;
  if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) absent.add(rel);
  else missingLocal.push(rel);
}

function patchFsReads(recorded, absent, missingLocal) {
  const origSync = fs.readFileSync;
  fs.readFileSync = function patchedSync(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    try { const data = origSync.call(this, filePath, ...rest); if (rel) recorded.add(rel); return data; }
    catch (err) { recordFsError(err, rel, absent, missingLocal); throw err; }
  };
  const origAsync = fs.readFile;
  fs.readFile = function patchedAsync(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    const cbIdx = rest.length - 1;
    if (rel && typeof rest[cbIdx] === 'function') {
      const cb = rest[cbIdx];
      rest[cbIdx] = function wrappedCb(err, data) {
        if (err) recordFsError(err, rel, absent, missingLocal); else recorded.add(rel);
        return cb.call(this, err, data);
      };
    } else if (rel) recorded.add(rel);
    return origAsync.call(this, filePath, ...rest);
  };
  const origProm = fs.promises.readFile;
  fs.promises.readFile = async function patchedProm(filePath, ...rest) {
    const rel = toRepoRelative(filePath);
    try { const data = await origProm.call(this, filePath, ...rest); if (rel) recorded.add(rel); return data; }
    catch (err) { recordFsError(err, rel, absent, missingLocal); throw err; }
  };
  return origSync;
}

function installRecorder(manifestPath = MANIFEST_PATH) {
  if (!manifestPath) return null;
  const recorded = new Set();
  const absent = new Set();
  const resolutions = new Map();
  const missingLocal = [];
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    const localReq = isLocalModuleRequest(request, parent);
    try {
      const resolved = origResolve.call(this, request, parent, isMain, options);
      const resolvedRel = typeof resolved === 'string' && path.isAbsolute(resolved) ? toRepoRelative(resolved) : null;
      if (resolvedRel) {
        recorded.add(resolvedRel);
        const parentRel = parent && typeof parent.filename === 'string' ? toRepoRelative(parent.filename) : null;
        if (localReq && parentRel && !path.isAbsolute(request)) resolutions.set(`${parentRel}\0${request}`, [parentRel, request, resolvedRel]);
      }
      return resolved;
    } catch (err) {
      if (localReq) missingLocal.push(String(request));
      throw err;
    }
  };
  const origSync = patchFsReads(recorded, absent, missingLocal);
  process.on('exit', (code) => {
    if (code !== 0) return;
    fs.readFileSync = origSync;
    if (missingLocal.length > 0) {
      process.stderr.write(`pg-record-migration-deps: skipping manifest due to unresolved local lookup(s): ${missingLocal.slice(0, 5).join(', ')}\n`);
      return;
    }
    for (const p of Object.keys(require.cache)) { const rel = toRepoRelative(p); if (rel) recorded.add(rel); }
    try { writeManifests(recorded, absent, resolutions, manifestPath, REPO_ROOT); }
    catch (err) { process.stderr.write(`pg-record-migration-deps: failed to write manifest: ${err.message}\n`); }
  });
  return recorded;
}

if (require.main === module && process.argv[2] === '--verify') {
  const dir = process.argv[3];
  if (!dir) { process.stderr.write('usage: ci-pg-record-migration-deps.js --verify <cacheDir>\n'); process.exit(2); }
  const res = verifyRuntimeManifests(dir, REPO_ROOT);
  if (!res.ok) { process.stderr.write(`pg-runtime-verify: ${res.reason}\n`); process.exit(1); }
  process.exit(0);
} else if (MANIFEST_PATH) installRecorder(MANIFEST_PATH);

module.exports = { toRepoRelative, isLocalModuleRequest, writeManifests, verifyRuntimeManifests, installRecorder };
