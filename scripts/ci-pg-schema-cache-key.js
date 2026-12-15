#!/usr/bin/env node
'use strict';

// Deterministic cache key for the migrated CI Postgres schema.
// Hashes cache format + PG image + NODE_ENV + cache plumbing + Depth 0
// (server/knexfile.js + server/models/migrations/**) + Depth 1 (direct local
// & @waves/* imports via Acorn AST) + Depth 2 (direct .json/config/data files
// of Depth 1). Fails safe (cacheable=false) on parse/dynamic/unresolved Depth 0.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const acornWalk = require('acorn-walk');

const CACHE_FORMAT_VERSION = 'v1';
const DEFAULT_PG_IMAGE = 'pgvector/pgvector:pg18';
const RESOLVE_EXTS = ['', '.js', '.cjs', '.mjs', '.json', '/index.js', '/index.cjs', '/index.mjs'];
const MODULE_DECL_TYPES = new Set(['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration']);
const PLUMBING_FILES = [
  'package-lock.json',
  '.github/actions/pg-migrate-cached/action.yml',
  'scripts/ci-pg-schema-cache-key.js',
  'scripts/ci-pg-schema-cache.sh',
];

const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const isStaticDataOrConfig = (rel) => rel.endsWith('.json') || rel.startsWith('server/config/') || rel.startsWith('server/data/');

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

function resolveRepoFile(repoRoot, candidateRel) {
  const clean = toPosix(candidateRel).replace(/^\/+/, '');
  if (!clean || clean.startsWith('..') || path.isAbsolute(clean)) return null;
  for (const ext of RESOLVE_EXTS) {
    const abs = path.join(repoRoot, clean + ext);
    const relCheck = toPosix(path.relative(repoRoot, abs));
    if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return relCheck;
    }
  }
  return null;
}

function loadWorkspacePackages(repoRoot) {
  const map = new Map();
  const packagesDir = path.join(repoRoot, 'packages');
  if (!fs.existsSync(packagesDir)) return map;
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (pkg && typeof pkg.name === 'string') map.set(pkg.name, toPosix(path.relative(repoRoot, pkgDir)));
    } catch { /* surfaced if referenced */ }
  }
  return map;
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function parseJsAst(source, rel) {
  const primary = rel.endsWith('.mjs') ? 'module' : 'script';
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: primary, allowReturnOutsideFunction: true, allowHashBang: true });
  } catch {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  }
}

function extractModuleSpecifiers(source, rel) {
  const ast = parseJsAst(source, rel);
  const specs = [];
  let hasDynamicRequire = false;
  const recordArg = (arg) => {
    const str = staticStringValue(arg);
    if (str !== null) specs.push(str);
    else hasDynamicRequire = true;
  };
  acornWalk.full(ast, (node) => {
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') {
      recordArg(node.arguments?.[0]);
    } else if (node.type === 'ImportExpression') {
      recordArg(node.source);
    } else if (MODULE_DECL_TYPES.has(node.type) && node.source) {
      const str = staticStringValue(node.source);
      if (str !== null) specs.push(str);
    }
  });
  return { specs, hasDynamicRequire };
}

function resolveWorkspaceSpecifier(repoRoot, spec, workspacePackages) {
  const parts = spec.split('/');
  const wsDir = workspacePackages.get(`${parts[0]}/${parts[1]}`);
  if (!wsDir) return null;
  const subpath = parts.slice(2).join('/');
  if (subpath) {
    const hit = resolveRepoFile(repoRoot, path.posix.join(wsDir, subpath));
    return hit ? [hit] : null;
  }
  return walkFiles(path.join(repoRoot, wsDir)).map((abs) => toPosix(path.relative(repoRoot, abs)));
}

function resolveSpecifier(repoRoot, dirRel, spec, workspacePackages) {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const hit = resolveRepoFile(repoRoot, path.posix.normalize(path.posix.join(dirRel, spec)));
    return hit ? [hit] : null;
  }
  if (spec.startsWith('@waves/')) return resolveWorkspaceSpecifier(repoRoot, spec, workspacePackages);
  return [];
}

function resolveImportsFromFile(repoRoot, rel, workspacePackages, { strictDynamic = false } = {}) {
  const resolved = [];
  const unresolved = [];
  if (!/\.[cm]?js$/.test(rel)) return { resolved, unresolved };
  let parsed;
  try {
    parsed = extractModuleSpecifiers(fs.readFileSync(path.join(repoRoot, rel), 'utf8'), rel);
  } catch (err) {
    return { resolved, unresolved: [`${rel} (${err.message})`] };
  }
  if (strictDynamic && parsed.hasDynamicRequire) unresolved.push(`${rel} (dynamic require)`);
  const dirRel = path.posix.dirname(rel);
  for (const spec of parsed.specs) {
    const hits = resolveSpecifier(repoRoot, dirRel, spec, workspacePackages);
    if (hits === null) unresolved.push(`${rel} -> ${spec}`);
    else resolved.push(...hits);
  }
  return { resolved, unresolved };
}

function collectSeedFiles(repoRoot, includePlumbing) {
  const knexfile = resolveRepoFile(repoRoot, 'server/knexfile.js');
  if (!knexfile) return { error: 'missing server/knexfile.js', unresolved: ['server/knexfile.js'] };
  const migrationFiles = walkFiles(path.join(repoRoot, 'server', 'models', 'migrations'))
    .map((abs) => toPosix(path.relative(repoRoot, abs)));
  if (migrationFiles.length === 0) return { error: 'no migration files found', unresolved: ['server/models/migrations'] };
  const lockfile = resolveRepoFile(repoRoot, 'package-lock.json');
  const plumbing = includePlumbing ? PLUMBING_FILES.filter((pf) => fs.existsSync(path.join(repoRoot, pf))) : [];
  if (lockfile && !plumbing.includes(lockfile)) plumbing.push(lockfile);
  return { depth0: new Set([knexfile, ...migrationFiles]), plumbing };
}

function hashFilesToKey(repoRoot, files, pgImage, nodeEnv) {
  const hash = crypto.createHash('sha256');
  hash.update(`format=${CACHE_FORMAT_VERSION}\0pgImage=${pgImage}\0nodeEnv=${nodeEnv}\0`);
  for (const rel of files) {
    const bytes = fs.readFileSync(path.join(repoRoot, rel));
    hash.update(`file=${rel}\0len=${bytes.length}\0`);
    hash.update(bytes);
    hash.update('\0');
  }
  const pgTag = String(pgImage).replace(/[^a-zA-Z0-9._-]/g, '_');
  return `pg-schema-${CACHE_FORMAT_VERSION}-${pgTag}-${hash.digest('hex').slice(0, 24)}`;
}

function computeSchemaCacheKey(options = {}) {
  const repoRoot = options.repoRoot ?? path.resolve(__dirname, '..');
  const pgImage = options.pgImage ?? process.env.PG_IMAGE ?? DEFAULT_PG_IMAGE;
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'test';
  const seed = collectSeedFiles(repoRoot, options.includePlumbing ?? true);
  if (seed.error) {
    return { cacheable: false, reason: seed.error, cacheKey: '', fileCount: 0, files: [], unresolved: seed.unresolved };
  }
  const workspacePackages = loadWorkspacePackages(repoRoot);
  const included = new Set([...seed.plumbing, ...seed.depth0]);
  const depth1 = new Set();
  const unresolved = [];
  for (const rel of seed.depth0) {
    const { resolved, unresolved: errs } = resolveImportsFromFile(repoRoot, rel, workspacePackages, { strictDynamic: true });
    unresolved.push(...errs);
    for (const hit of resolved) {
      included.add(hit);
      if (!seed.depth0.has(hit)) depth1.add(hit);
    }
  }
  for (const rel of depth1) {
    const { resolved } = resolveImportsFromFile(repoRoot, rel, workspacePackages, { strictDynamic: false });
    resolved.filter(isStaticDataOrConfig).forEach((hit) => included.add(hit));
  }
  const sortedFiles = [...included].sort();
  if (unresolved.length > 0) {
    return { cacheable: false, reason: `unresolved imports (${unresolved.slice(0, 5).join(', ')})`, cacheKey: '', fileCount: sortedFiles.length, files: sortedFiles, unresolved };
  }
  return { cacheable: true, reason: 'ok', cacheKey: hashFilesToKey(repoRoot, sortedFiles, pgImage, nodeEnv), fileCount: sortedFiles.length, files: sortedFiles, unresolved: [] };
}

function main() {
  const result = computeSchemaCacheKey();
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `cacheable=${result.cacheable}\ncache_key=${result.cacheKey}\nfile_count=${result.fileCount}\nreason=${result.reason.replace(/[\r\n]+/g, ' ')}\n`);
  }
  console.log(`pg-schema-cache-key: cacheable=${result.cacheable} files=${result.fileCount} key=${result.cacheKey || '(none)'} (${result.reason})`);
  if (process.argv.includes('--list-files')) result.files.forEach((f) => console.log(`  ${f}`));
}

if (require.main === module) main();
module.exports = { computeSchemaCacheKey, extractModuleSpecifiers, isStaticDataOrConfig, DEFAULT_PG_IMAGE };
