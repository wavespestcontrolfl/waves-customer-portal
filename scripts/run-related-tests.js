#!/usr/bin/env node
'use strict';
/**
 * Pre-push related-tests runner (Codex lessons Nov 30 Draft #8).
 *
 * Splits changed files into:
 *   - server/ & scripts/ -> Jest `--listTests --findRelatedTests` + basename
 *     scan across server/tests/, run via `~/.claude/bin/jest-slot --runInBand`
 *     (fallback `./node_modules/.bin/jest --runInBand` when jest-slot is absent).
 *   - client/src/ -> Vitest `related --run` + basename scan across client/src/
 *     test files (client uses Vitest, never Jest).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_EXT = /\.(?:js|jsx|cjs|mjs)$/;
const TEST_FILE = /\.(?:test|spec)\.(?:js|jsx|cjs|mjs)$/;
const DB_TEST = /\.db\.test\.(?:js|jsx|cjs|mjs)$/;
const GENERIC_NAMES = new Set(['index.js', 'index.jsx', 'index.cjs', 'index.mjs']);
const DEFAULT_MAX_SERVER_SUITES = 40;
const DEFAULT_VITEST_MAX_WORKERS = 2;

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return fallback;
  return Number.parseInt(s, 10);
}

function parsePositiveInt(raw, fallback) {
  const n = parseNonNegativeInt(raw, fallback);
  return n >= 1 ? n : fallback;
}

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function splitChangedFiles(files) {
  const serverSide = [];
  const clientSide = [];
  for (const f of files || []) {
    if (!SOURCE_EXT.test(f)) continue;
    if (f.startsWith('server/') || f.startsWith('scripts/')) serverSide.push(f);
    else if (f.startsWith('client/src/')) clientSide.push(f);
  }
  return { serverSide, clientSide };
}

function extractSearchBasenames(files) {
  const names = new Set();
  for (const f of files || []) {
    if (!SOURCE_EXT.test(f) || TEST_FILE.test(f)) continue;
    const base = path.posix.basename(f);
    if (base.length < 6 || GENERIC_NAMES.has(base)) continue;
    names.add(base);
  }
  return [...names].sort();
}

function walkTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTestFiles(full, out);
    else if (TEST_FILE.test(ent.name)) out.push(full);
  }
  return out;
}

function findBasenameMatches(basenames, testFiles) {
  if (!basenames || basenames.length === 0) return [];
  const hits = [];
  for (const tf of testFiles || []) {
    let text;
    try {
      text = fs.readFileSync(tf, 'utf8');
    } catch {
      continue;
    }
    if (basenames.some((b) => text.includes(b))) hits.push(tf);
  }
  return hits;
}

function normalizeServerTests(paths, repoRoot = REPO_ROOT, hasDatabaseUrl = Boolean(process.env.DATABASE_URL)) {
  const out = new Set();
  for (const p of paths || []) {
    if (!p) continue;
    const abs = path.isAbsolute(p) ? p : path.resolve(repoRoot, p);
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (!rel.startsWith('server/')) continue;
    if (!hasDatabaseUrl && DB_TEST.test(rel)) continue;
    if (fs.existsSync(abs)) out.add(rel.slice('server/'.length));
  }
  return [...out].sort();
}

function normalizeClientTests(paths, repoRoot = REPO_ROOT) {
  const out = new Set();
  for (const p of paths || []) {
    if (!p) continue;
    const abs = path.isAbsolute(p) ? p : path.resolve(repoRoot, p);
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (!rel.startsWith('client/')) continue;
    if (fs.existsSync(abs)) out.add(rel.slice('client/'.length));
  }
  return [...out].sort();
}

function findBin(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function listJestRelated(localJest, serverDir, changedFromRepo) {
  if (!localJest || changedFromRepo.length === 0) return [];
  const absFiles = changedFromRepo.map((f) => path.join(REPO_ROOT, f));
  const res = spawnSync(localJest, ['--listTests', '--findRelatedTests', ...absFiles], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

function getChangedFiles(base, head) {
  const mergeBase = execFileSync('git', ['merge-base', base, head], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, head], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

function selectLocalServerSuites({
  serverSide = [],
  byJest = [],
  byGrep = [],
  maxSuites = DEFAULT_MAX_SERVER_SUITES,
  repoRoot = REPO_ROOT,
  hasDatabaseUrl = Boolean(process.env.DATABASE_URL),
} = {}) {
  const serverSideChangedTests = serverSide.filter((f) => TEST_FILE.test(f));
  const changedTests = normalizeServerTests(serverSideChangedTests, repoRoot, hasDatabaseUrl);
  const allSuites = normalizeServerTests(
    [...byJest, ...byGrep, ...serverSideChangedTests],
    repoRoot,
    hasDatabaseUrl,
  );
  if (!maxSuites || maxSuites <= 0 || allSuites.length <= maxSuites) {
    return { suites: allSuites, truncated: false, totalMatched: allSuites.length };
  }

  const grepSuites = normalizeServerTests(byGrep, repoRoot, hasDatabaseUrl);
  const picked = [];
  const seen = new Set();

  // Always run directly edited test files; fill remaining budget with direct basename matches.
  for (const s of changedTests) {
    if (seen.has(s)) continue;
    seen.add(s);
    picked.push(s);
  }
  for (const s of grepSuites) {
    if (picked.length >= maxSuites) break;
    if (seen.has(s)) continue;
    seen.add(s);
    picked.push(s);
  }

  const finalSuites = picked.length > 0 ? picked : allSuites.slice(0, maxSuites);
  return {
    suites: finalSuites,
    truncated: finalSuites.length < allSuites.length,
    totalMatched: allSuites.length,
  };
}

function runServerRelated(serverSide, allBasenames) {
  const serverDir = path.join(REPO_ROOT, 'server');
  const localJest = findBin([
    path.join(REPO_ROOT, 'node_modules', '.bin', 'jest'),
    path.join(serverDir, 'node_modules', '.bin', 'jest'),
  ]);
  const jestSlot = findBin([path.join(os.homedir(), '.claude', 'bin', 'jest-slot')]);
  const runner = jestSlot || localJest;
  if (!localJest || !runner) {
    console.error('[related-tests] jest or node_modules missing — skipping server related tests.');
    return 0;
  }
  const byJest = listJestRelated(localJest, serverDir, serverSide);
  const byGrep = findBasenameMatches(allBasenames, walkTestFiles(path.join(serverDir, 'tests')));
  const maxSuites = parseNonNegativeInt(process.env.RELATED_TESTS_MAX_SERVER_SUITES, DEFAULT_MAX_SERVER_SUITES);
  const { suites, truncated, totalMatched } = selectLocalServerSuites({ serverSide, byJest, byGrep, maxSuites });
  if (suites.length === 0) return 0;

  if (truncated) {
    console.error(
      `[related-tests] ${totalMatched} server suites matched (local cap: ${maxSuites}); running ${suites.length} direct/changed suite(s) locally (full suite runs in CI; override with RELATED_TESTS_MAX_SERVER_SUITES=0).`,
    );
  }
  console.error(`[related-tests] running ${suites.length} server suite(s) via ${path.basename(runner)} --runInBand...`);
  const res = spawnSync(runner, ['--runInBand', ...suites], { cwd: serverDir, stdio: 'inherit' });
  return res.status === 0 ? 0 : 1;
}

function buildVitestRelatedArgs(clientChangedRel, maxWorkers = DEFAULT_VITEST_MAX_WORKERS) {
  return ['related', '--run', '--passWithNoTests', `--maxWorkers=${maxWorkers}`, ...clientChangedRel];
}

function buildVitestRunArgs(clientTestPaths, maxWorkers = DEFAULT_VITEST_MAX_WORKERS) {
  return ['run', `--maxWorkers=${maxWorkers}`, ...clientTestPaths];
}

function checkWorktreeMatchesHead(headSha, currentHeadSha, porcelainOutput) {
  if (!headSha || !currentHeadSha || headSha !== currentHeadSha) {
    return {
      ok: false,
      reason: `pushed revision (${String(headSha || '?').slice(0, 10)}) does not match checked-out HEAD (${String(currentHeadSha || '?').slice(0, 10)})`,
    };
  }
  const dirty = String(porcelainOutput || '').trim();
  if (dirty.length > 0) {
    return {
      ok: false,
      reason: 'worktree has uncommitted edits under server/, client/src/, or scripts/; commit or stash before pushing',
    };
  }
  return { ok: true, reason: '' };
}

function runClientRelated(clientSide) {
  if (clientSide.length === 0) return 0;
  const clientDir = path.join(REPO_ROOT, 'client');
  const vitest = findBin([
    path.join(REPO_ROOT, 'node_modules', '.bin', 'vitest'),
    path.join(clientDir, 'node_modules', '.bin', 'vitest'),
  ]);
  if (!vitest) {
    console.error('[related-tests] vitest missing — skipping client related tests.');
    return 0;
  }
  const clientChangedRel = clientSide.map((f) => f.slice('client/'.length));
  const byGrep = normalizeClientTests(
    findBasenameMatches(extractSearchBasenames(clientSide), walkTestFiles(path.join(clientDir, 'src'))),
  );
  const maxWorkers = parsePositiveInt(
    process.env.RELATED_TESTS_VITEST_WORKERS || process.env.VITEST_MAX_WORKERS,
    DEFAULT_VITEST_MAX_WORKERS,
  );
  console.error(`[related-tests] running client Vitest related check for ${clientChangedRel.length} file(s) (maxWorkers=${maxWorkers})...`);
  const r1 = spawnSync(vitest, buildVitestRelatedArgs(clientChangedRel, maxWorkers), { cwd: clientDir, stdio: 'inherit' });
  if (r1.status !== 0) return 1;
  if (byGrep.length > 0) {
    const r2 = spawnSync(vitest, buildVitestRunArgs(byGrep, maxWorkers), { cwd: clientDir, stdio: 'inherit' });
    if (r2.status !== 0) return 1;
  }
  return 0;
}

function gitStdout(args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[related-tests] ${e.message}`);
    return 0;
  }

  let changed;
  try {
    changed = getChangedFiles(opts.base, opts.head);
  } catch (e) {
    console.error(`[related-tests] could not diff ${opts.base}...${opts.head} (${e.message}) — skipping.`);
    return 0;
  }

  const { serverSide, clientSide } = splitChangedFiles(changed);
  if (serverSide.length === 0 && clientSide.length === 0) {
    console.error('[related-tests] OK: no changed server/, scripts/, or client/src/ JS files.');
    return 0;
  }

  try {
    const headSha = gitStdout(['rev-parse', opts.head]);
    const currentHeadSha = gitStdout(['rev-parse', 'HEAD']);
    const porcelain = execFileSync(
      'git',
      ['status', '--porcelain', '--untracked-files=all', '--', 'server', 'client/src', 'scripts'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const wtCheck = checkWorktreeMatchesHead(headSha, currentHeadSha, porcelain);
    if (!wtCheck.ok) {
      console.error(`[related-tests] BLOCKED: ${wtCheck.reason} (override with SKIP_RELATED_TESTS=1).`);
      return 1;
    }
  } catch (e) {
    console.error(`[related-tests] BLOCKED: could not verify clean worktree against ${opts.head} (${e.message}).`);
    return 1;
  }

  const allBasenames = extractSearchBasenames([...serverSide, ...clientSide]);
  if (runServerRelated(serverSide, allBasenames) !== 0 || runClientRelated(clientSide) !== 0) {
    console.error('[related-tests] FAILED — fix failing related suite(s) before pushing (skip with SKIP_RELATED_TESTS=1).');
    return 1;
  }
  console.error('[related-tests] OK: related tests passed.');
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  DEFAULT_MAX_SERVER_SUITES,
  DEFAULT_VITEST_MAX_WORKERS,
  parseArgs,
  parseNonNegativeInt,
  parsePositiveInt,
  splitChangedFiles,
  extractSearchBasenames,
  findBasenameMatches,
  normalizeServerTests,
  normalizeClientTests,
  selectLocalServerSuites,
  buildVitestRelatedArgs,
  buildVitestRunArgs,
  checkWorktreeMatchesHead,
};
