#!/usr/bin/env node
'use strict';
/**
 * Fast plain-Node static ratchet check (~0.1s incremental) of committed git blobs at `--head`.
 * Runs before each push and in the CI `gates` job:
 *   1. internal-compat-shim (scripts/lib/compat-shim-scan.js), against its baseline file
 *   2. admin-alert-raw-callsite (scripts/lib/admin-alert-scan.js), against its baseline file
 *   3. admin-ui (scripts/lib/admin-ui-scan.js), against the same file on main. It has no baseline file: a cleanup lowers
 *      the count by itself, and a change is never blamed for what main already has. Needs @babel/parser (npm ci).
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isExcludedSource, scanSource, compareAgainstBaseline } = require('./lib/compat-shim-scan');
const { reportOutcome } = require('./lib/check-outcome');
const { ADMIN_ALERT_SKIP_DIRS, ADMIN_ALERT_EXCLUDED, countRawNotifyCalls } = require('./lib/admin-alert-scan');
const { RULES: ADMIN_UI_RULES, isAdminUiFile, addedAdminUi } = require('./lib/admin-ui-scan');

const COMPAT_BASELINE = 'scripts/compat-shim-baseline.json';
const ADMIN_ALERT_BASELINE = 'server/tests/fixtures/admin-alert-raw-callsites.json';
const ALL_BASELINES = new Set([COMPAT_BASELINE, ADMIN_ALERT_BASELINE]);

const normalizeLf = (text) => text.replace(/\r\n/g, '\n');
const MATCHER_FILES = ['scripts/lib/compat-shim-scan.js', 'scripts/lib/admin-alert-scan.js', 'scripts/lib/admin-ui-scan.js'];
const LOADED_MATCHER_TEXT = new Map(
  MATCHER_FILES.map((rel) => [rel, normalizeLf(fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8'))]),
);
const FULL_SCAN_TRIGGERS = new Set([
  ...ALL_BASELINES,
  ...MATCHER_FILES,
  'scripts/check-static-ratchets.js',
  'server/tests/internal-compat-shim-ratchet.test.js',
  'server/tests/admin-alert-raw-callsite-ratchet.test.js',
]);

const CLEAN_GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: CLEAN_GIT_ENV };

const gitStrict = (cwd, args) => execFileSync('git', args, { cwd, ...GIT_OPTS });
const hasSkipDir = (rel, skipDirs) => rel.split('/').slice(0, -1).some((p) => skipDirs.has(p));
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function readSingleBlob(cwd, headRef, rel) {
  try {
    const type = gitStrict(cwd, ['cat-file', '-t', `${headRef}:${rel}`]).trim();
    return type === 'blob' ? gitStrict(cwd, ['cat-file', 'blob', `${headRef}:${rel}`]) : null;
  } catch {
    return null;
  }
}

function batchReadBlobs(cwd, headRef, relPaths) {
  const unique = [...new Set(relPaths.filter(Boolean))];
  const map = new Map();
  const safe = [];
  for (const rel of unique) {
    if (rel.includes('\n') || rel.includes('\r')) map.set(rel, readSingleBlob(cwd, headRef, rel));
    else safe.push(rel);
  }
  if (safe.length === 0) return map;
  const buf = execFileSync('git', ['cat-file', '--batch'], {
    cwd,
    input: `${safe.map((r) => `${headRef}:${r}`).join('\n')}\n`,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: CLEAN_GIT_ENV,
  });
  let offset = 0;
  for (const rel of safe) {
    const nl = buf.indexOf(10, offset);
    if (nl < 0) throw new Error(`truncated git cat-file header for ${rel}`);
    const header = buf.toString('utf8', offset, nl);
    offset = nl + 1;
    if (header.endsWith(' missing')) { map.set(rel, null); continue; }
    const parts = header.split(' ');
    const size = parts.length === 3 && /^\d+$/.test(parts[2]) ? Number.parseInt(parts[2], 10) : -1;
    if (size < 0 || offset + size >= buf.length || buf[offset + size] !== 10) {
      throw new Error(`malformed git cat-file body for ${rel}`);
    }
    map.set(rel, parts[1] === 'blob' ? buf.toString('utf8', offset, offset + size) : null);
    offset += size + 1;
  }
  if (offset !== buf.length) throw new Error('unexpected trailing data from git cat-file --batch');
  return map;
}

function requireBaseline(blobs, rel, label, out) {
  const text = blobs.get(rel);
  if (text == null) { out.push(`[${label}] missing or invalid baseline ${rel} (missing)`); return null; }
  try {
    const parsed = JSON.parse(text);
    if (isPlainObj(parsed)) return parsed;
    out.push(`[${label}] missing or invalid baseline ${rel} (not a JSON object)`);
  } catch (err) {
    out.push(`[${label}] missing or invalid baseline ${rel} (${err.message})`);
  }
  return null;
}

function isServerJs(rel, skipDirs) {
  if (!rel.startsWith('server/')) return false;
  const sub = rel.slice(7);
  const base = path.posix.basename(sub);
  return base.endsWith('.js') && !base.includes('.test.') && !hasSkipDir(sub, skipDirs);
}

const isCompatSource = (rel) => (rel.startsWith('server/') || rel.startsWith('client/src/'))
  && !rel.split('/').some((p) => p === 'node_modules' || p.startsWith('.')) && !isExcludedSource(rel);

function parseNameStatusZ(raw) {
  const parts = String(raw || '').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    out.push({ status, oldPath: parts[i], newPath: isRenameOrCopy ? parts[i + 1] : parts[i] });
    i += isRenameOrCopy ? 2 : 1;
  }
  return out;
}

function checkCompatShims(blobs, files) {
  const out = [];
  const baseline = requireBaseline(blobs, COMPAT_BASELINE, 'internal-compat-shim', out);
  if (!baseline) return out;
  if (!isPlainObj(baseline.counts)) return [`[internal-compat-shim] invalid baseline ${COMPAT_BASELINE}: missing counts object`];
  const byFile = {};
  for (const rel of files) {
    const src = isCompatSource(rel) ? blobs.get(rel) : null;
    const hits = src != null ? scanSource(src, rel) : [];
    if (hits.length > 0) byFile[rel] = hits;
  }
  return compareAgainstBaseline(byFile, baseline).map(
    (r) => `[internal-compat-shim] ${r.file}: ${r.count} > ${r.cap} (${r.hits.map((h) => `L${h.line}:${h.kind}`).join(', ')})`,
  );
}

function checkAdminAlerts(blobs, files) {
  const out = [];
  const baseline = requireBaseline(blobs, ADMIN_ALERT_BASELINE, 'admin-alert-raw-callsite', out);
  if (!baseline) return out;
  for (const rel of files) {
    if (!isServerJs(rel, ADMIN_ALERT_SKIP_DIRS)) continue;
    const sub = rel.slice(7);
    const src = ADMIN_ALERT_EXCLUDED.has(sub) ? null : blobs.get(rel);
    if (src == null) continue;
    const n = countRawNotifyCalls(src);
    if (n > (baseline[sub] || 0)) out.push(`[admin-alert-raw-callsite] ${sub}: ${n} raw notifyAdmin( call(s), baseline ${baseline[sub] || 0} — use raiseAdminAlert`);
  }
  return out;
}

function checkAdminUi(cwd, mergeBase, head, entries) {
  const pairs = entries.map(({ status, oldPath, newPath }) => ({
    before: isAdminUiFile(oldPath) && !/^[AC]/.test(status) ? oldPath : null,
    after: isAdminUiFile(newPath) && status !== 'D' ? newPath : null,
  })).filter(({ before, after }) => before || after);
  if (pairs.length === 0) return [];
  const was = batchReadBlobs(cwd, mergeBase, pairs.map((pair) => pair.before));
  const now = batchReadBlobs(cwd, head, pairs.map((pair) => pair.after));
  try {
    return addedAdminUi(pairs.map(({ before, after }) => ({
      file: after || before, before: was.get(before) ?? null, after: now.get(after) ?? null,
    }))).map(({ file, rule, was: old, lines }) => `[admin-ui] ${file}: ${ADMIN_UI_RULES[rule]}. ${lines.length} now, ${old} on main (lines ${lines.join(', ')})`);
  } catch (err) {
    return [`[admin-ui] could not check the staff screens (${err.message.split('\n')[0]}). Fix the file, or run npm ci if a package is missing`];
  }
}

function classifyDiffEntries(entries) {
  const changedFiles = [];
  const deletedFiles = [];
  let needFullScan = false;
  for (const e of entries) {
    if (FULL_SCAN_TRIGGERS.has(e.oldPath) || FULL_SCAN_TRIGGERS.has(e.newPath)) needFullScan = true;
    if (e.status === 'D') deletedFiles.push(e.oldPath);
    else {
      if (e.status.startsWith('R') && e.oldPath !== e.newPath) deletedFiles.push(e.oldPath);
      changedFiles.push(e.newPath);
    }
  }
  return { changedFiles: [...new Set(changedFiles)], deletedFiles, needFullScan };
}

function checkMatcherParity(blobs, deletedFiles, head) {
  const deletedSet = new Set(deletedFiles);
  const out = [];
  for (const rel of MATCHER_FILES) {
    const committed = blobs.get(rel);
    if (committed == null) {
      if (deletedSet.has(rel)) out.push(`[static-ratchets] required matcher ${rel} was deleted in ${head.slice(0, 9)}`);
      continue;
    }
    if (normalizeLf(committed) !== LOADED_MATCHER_TEXT.get(rel)) {
      out.push(`[static-ratchets] loaded ${rel} differs from committed ${head.slice(0, 9)} — commit/stash matcher edits or check out the pushed branch`);
    }
  }
  return out;
}

function runStaticRatchets({ cwd, base, head }) {
  let mergeBase;
  try { mergeBase = gitStrict(cwd, ['merge-base', base, head]).trim(); } catch (err) {
    return { ok: false, skipped: true, failures: [`[static-ratchets] cannot establish git merge-base between ${base} and ${head}: ${(err.stderr && String(err.stderr).trim()) || err.message}`] };
  }
  if (!mergeBase) return { ok: false, skipped: true, failures: [`[static-ratchets] empty git merge-base between ${base} and ${head}`] };
  const entries = parseNameStatusZ(gitStrict(cwd, ['diff', '-z', '--name-status', '--diff-filter=AMDRTC', mergeBase, head]));
  if (entries.length === 0) return { ok: true, skipped: true, failures: [] };
  const { changedFiles, deletedFiles, needFullScan } = classifyDiffEntries(entries);
  const rawTargets = needFullScan ? gitStrict(cwd, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'server', 'client/src']).split('\0').filter(Boolean) : changedFiles;
  const adminUi = checkAdminUi(cwd, mergeBase, head, entries);
  const targetFiles = rawTargets.filter((rel) => isCompatSource(rel) || isServerJs(rel, ADMIN_ALERT_SKIP_DIRS));
  if (!needFullScan && deletedFiles.length === 0 && targetFiles.length === 0) return { ok: adminUi.length === 0, skipped: adminUi.length === 0, failures: adminUi };
  const blobs = batchReadBlobs(cwd, head, [...MATCHER_FILES, ...ALL_BASELINES, ...targetFiles]);
  const matcherErrors = checkMatcherParity(blobs, deletedFiles, head);
  if (matcherErrors.length > 0) return { ok: false, skipped: false, failures: matcherErrors };
  const failures = [
    ...checkCompatShims(blobs, targetFiles),
    ...checkAdminAlerts(blobs, targetFiles),
    ...adminUi,
  ];
  return { ok: failures.length === 0, skipped: false, failures };
}

// `skipped` = nothing was scanned: no source changed (ok), or git has no base to compare with (not ok).
function outcomeOf(res) {
  if (res.skipped) return res.ok ? ['none'] : ['skipped', 'git could not compare the commit with the base (push stopped)'];
  return res.ok ? ['ran', 'passed'] : ['blocked', `${res.failures.length} static ratchet problem(s)`];
}

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD', cwd: path.resolve(__dirname, '..') };
  const keys = { '--base': 'base', '--head': 'head', '--cwd': 'cwd' };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, eqVal] = argv[i].split(/=(.*)/s);
    const key = keys[flag];
    if (!key) throw new Error(`unknown argument: ${argv[i]}`);
    const val = eqVal !== undefined ? eqVal : argv[++i];
    if (val === undefined) throw new Error(`missing value for ${flag}`);
    opts[key] = key === 'cwd' ? path.resolve(val) : val;
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[static-ratchets] ${e.message}`); return 1; }
  const res = runStaticRatchets(opts);
  reportOutcome(...outcomeOf(res));
  if (!res.ok) {
    console.error('[static-ratchets] BLOCKED — static ratchet violation(s) in pushed commit:');
    res.failures.forEach((msg) => console.error(`  • ${msg}`));
    console.error('[static-ratchets] Fix before pushing so CI does not fail 7 minutes later (bypass: SKIP_STATIC_RATCHETS=1).');
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { runStaticRatchets };
