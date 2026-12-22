#!/usr/bin/env node
'use strict';
/**
 * Related-tests runner (Codex lessons Nov 30 Draft #8). GitHub runs it for every push
 * (.github/workflows/push-tests.yml, with --strict: a check that could not run fails);
 * the pre-push hook runs it on this machine only with RUN_RELATED_TESTS_LOCALLY=1.
 *
 * Splits changed files into:
 *   - server/ & scripts/ -> Jest `--listTests --findRelatedTests` + basename
 *     scan across server/tests/, run via `~/.claude/bin/jest-slot --runInBand`
 *     (fallback `./node_modules/.bin/jest --runInBand` when jest-slot is absent).
 *   - client/src/ -> Vitest `related --run` + basename scan across client/src/
 *     test files (client uses Vitest, never Jest).
 * Either side over its cap runs only the edited test files and the ones that
 * name a changed file. CI runs both full suites before a merge.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { reportOutcome } = require('./lib/check-outcome');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_EXT = /\.(?:js|jsx|cjs|mjs)$/;
const TEST_FILE = /\.(?:test|spec)\.(?:js|jsx|cjs|mjs)$/;
const DB_TEST = /\.db\.test\.(?:js|jsx|cjs|mjs)$/;
const GENERIC_NAMES = new Set(['index.js', 'index.jsx', 'index.cjs', 'index.mjs']);
const DEFAULT_MAX_SERVER_SUITES = 40;
const DEFAULT_MAX_CLIENT_SUITES = 40;
const DEFAULT_VITEST_MAX_WORKERS = 1;
// A GitHub runner is not shared: three workers, and the 15 s limit tests.yml uses for cold loads.
const CI_JEST_ARGS = ['--ci', '--maxWorkers=3', '--testTimeout=15000'];
const CLIENT_TEST_SETUP = 'client/src/test-setup.js'; // Vitest loads it before every test file
const RELATIVE_IMPORT = /(?:from\s*|import\s*\(\s*|import\s+|vi\.(?:mock|importActual)\(\s*|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const RESOLVE_ENDINGS = ['', '.jsx', '.js', '.mjs', '/index.js', '/index.jsx'];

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
  const opts = { base: 'origin/main', head: 'HEAD', strict: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--strict') opts.strict = true;
    else if (a === '--base') opts.base = argv[++i];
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

function walkFiles(dir, pattern, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, pattern, out);
    else if (pattern.test(ent.name)) out.push(full);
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

// null = Jest could not list them.
function listJestRelated(localJest, serverDir, changedFromRepo) {
  if (!localJest || changedFromRepo.length === 0) return [];
  const absFiles = changedFromRepo.map((f) => path.join(REPO_ROOT, f));
  const res = spawnSync(localJest, ['--listTests', '--findRelatedTests', ...absFiles], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  return String(res.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

// The client test files that import a changed file: `direct`, and `related` also through others.
// Reading the imports takes about 2 seconds; asking Vitest for the same list starts Vitest.
function listClientRelated(clientSide, repoRoot = REPO_ROOT) {
  const files = walkFiles(path.join(repoRoot, 'client', 'src'), SOURCE_EXT);
  const importers = new Map(files.map((f) => [f, []]));
  importers.set(path.join(repoRoot, CLIENT_TEST_SETUP), files.filter((f) => TEST_FILE.test(f)));
  for (const file of files) {
    for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(RELATIVE_IMPORT)) {
      const target = path.resolve(path.dirname(file), spec.split('?')[0]);
      const ending = RESOLVE_ENDINGS.find((e) => importers.has(target + e));
      if (ending !== undefined) importers.get(target + ending).push(file);
    }
  }
  const changed = clientSide.map((f) => path.join(repoRoot, f));
  const direct = changed.filter((f) => f !== path.join(repoRoot, CLIENT_TEST_SETUP)).flatMap((f) => importers.get(f) || []);
  const reached = new Set(changed);
  // A Set also visits what is added while it is read.
  for (const file of reached) for (const importer of importers.get(file) || []) reached.add(importer);
  return { related: [...reached].filter((f) => TEST_FILE.test(f)), direct: direct.filter((f) => TEST_FILE.test(f)) };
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

// Over the cap: every edited test file, then the ones that name or (client) import a changed file, up to the cap.
function capSuites({ all, edited, byName, maxSuites }) {
  if (!maxSuites || maxSuites <= 0 || all.length <= maxSuites) {
    return { suites: all, truncated: false, totalMatched: all.length };
  }
  const picked = [...new Set([...edited, ...byName])].slice(0, Math.max(maxSuites, edited.length));
  const suites = picked.length > 0 ? picked : all.slice(0, maxSuites);
  return { suites, truncated: suites.length < all.length, totalMatched: all.length };
}

function selectLocalClientSuites({
  clientSide = [], related = [], direct = [], byGrep = [], maxSuites = DEFAULT_MAX_CLIENT_SUITES, repoRoot = REPO_ROOT,
} = {}) {
  const edited = clientSide.filter((f) => TEST_FILE.test(f));
  return capSuites({
    all: normalizeClientTests([...related, ...byGrep, ...edited], repoRoot),
    edited: normalizeClientTests(edited, repoRoot),
    byName: normalizeClientTests([...byGrep, ...direct], repoRoot),
    maxSuites,
  });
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
  return capSuites({ all: allSuites, edited: changedTests, byName: normalizeServerTests(byGrep, repoRoot, hasDatabaseUrl), maxSuites });
}

// What one side of the check did. Only ran and skipped let the push go on. A test
// runner that ends with anything but 0 (passed) or 1 (a test failed) broke.
const PASSED = { result: 'ran', why: 'passed' };
function runnerOutcome({ status, signal }, side) {
  if (status === 0) return PASSED;
  if (status === 1) return { result: 'blocked', why: `${side} tests failed` };
  return { result: 'crashed', why: `${side} test run ended with ${signal || `exit code ${status}`} (push stopped)` };
}

function jestRunArgs(suites, isCI = Boolean(process.env.CI)) {
  return [...(isCI ? CI_JEST_ARGS : ['--runInBand']), ...suites];
}

function runServerRelated(serverSide, allBasenames, strict) {
  const serverDir = path.join(REPO_ROOT, 'server');
  const localJest = findBin([
    path.join(REPO_ROOT, 'node_modules', '.bin', 'jest'),
    path.join(serverDir, 'node_modules', '.bin', 'jest'),
  ]);
  const jestSlot = findBin([path.join(os.homedir(), '.claude', 'bin', 'jest-slot')]);
  const runner = jestSlot || localJest;
  if (!localJest || !runner) {
    console.error('[related-tests] jest or node_modules missing — skipping server related tests.');
    return { result: 'skipped', why: 'jest or node_modules is missing' };
  }
  const listed = listJestRelated(localJest, serverDir, serverSide);
  const unlisted = { result: 'skipped', why: 'jest could not list the related tests' };
  if (!listed && strict) return unlisted;
  const byJest = listed || [];
  const byGrep = findBasenameMatches(allBasenames, walkFiles(path.join(serverDir, 'tests'), TEST_FILE));
  const maxSuites = parseNonNegativeInt(process.env.RELATED_TESTS_MAX_SERVER_SUITES, DEFAULT_MAX_SERVER_SUITES);
  const { suites, truncated, totalMatched } = selectLocalServerSuites({ serverSide, byJest, byGrep, maxSuites });
  if (suites.length === 0) return listed ? PASSED : unlisted;

  if (truncated) {
    console.error(
      `[related-tests] ${totalMatched} server suites matched (local cap: ${maxSuites}); running ${suites.length} direct/changed suite(s) locally (full suite runs in CI; override with RELATED_TESTS_MAX_SERVER_SUITES=0).`,
    );
  }
  console.error(`[related-tests] running ${suites.length} server suite(s) via ${path.basename(runner)}...`);
  const res = spawnSync(runner, jestRunArgs(suites), { cwd: serverDir, stdio: 'inherit' });
  return runnerOutcome(res, 'server');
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

function supportsVitestSlot(slotBin, readFile = fs.readFileSync) {
  try {
    return String(readFile(slotBin, 'utf8')).includes('--vitest');
  } catch {
    return false;
  }
}

function resolveVitestRunner(clientDir, opts = {}) {
  const find = opts.findBin || findBin;
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const homeDir = opts.homeDir || os.homedir();
  const isCI = opts.isCI ?? Boolean(process.env.CI);
  const disableSlot = opts.disableSlot ?? process.env.RELATED_TESTS_VITEST_SLOT === '0';
  const vitest = find([
    path.join(repoRoot, 'node_modules', '.bin', 'vitest'),
    path.join(clientDir, 'node_modules', '.bin', 'vitest'),
  ]);
  if (!vitest) return null;
  if (!isCI && !disableSlot) {
    const jestSlot = find([path.join(homeDir, '.claude', 'bin', 'jest-slot')]);
    if (jestSlot && supportsVitestSlot(jestSlot, opts.readFile)) {
      return { bin: jestSlot, prefixArgs: ['--vitest'], label: 'jest-slot --vitest' };
    }
  }
  return { bin: vitest, prefixArgs: [], label: path.basename(vitest) };
}

function runClientRelated(clientSide) {
  if (clientSide.length === 0) return PASSED;
  const clientDir = path.join(REPO_ROOT, 'client');
  const runner = resolveVitestRunner(clientDir);
  if (!runner) {
    console.error('[related-tests] vitest missing — skipping client related tests.');
    return { result: 'skipped', why: 'vitest is missing' };
  }
  const runVitest = (args) => (
    runnerOutcome(spawnSync(runner.bin, [...runner.prefixArgs, ...args], { cwd: clientDir, stdio: 'inherit' }), 'client')
  );
  const clientChangedRel = clientSide.map((f) => f.slice('client/'.length));
  const byGrep = findBasenameMatches(extractSearchBasenames(clientSide), walkFiles(path.join(clientDir, 'src'), TEST_FILE));
  const maxWorkers = parsePositiveInt(
    process.env.RELATED_TESTS_VITEST_WORKERS || process.env.VITEST_MAX_WORKERS,
    DEFAULT_VITEST_MAX_WORKERS,
  );
  const maxSuites = parseNonNegativeInt(process.env.RELATED_TESTS_MAX_CLIENT_SUITES, DEFAULT_MAX_CLIENT_SUITES);
  const { suites, truncated, totalMatched } = selectLocalClientSuites({
    clientSide, ...listClientRelated(clientSide), byGrep, maxSuites,
  });
  if (truncated) {
    console.error(
      `[related-tests] ${totalMatched} client test files matched (local cap: ${maxSuites}); running ${suites.length} direct/changed file(s) locally via ${runner.label} (full suite runs in CI; override with RELATED_TESTS_MAX_CLIENT_SUITES=0).`,
    );
    return runVitest(buildVitestRunArgs(suites, maxWorkers));
  }
  console.error(`[related-tests] running client Vitest related check via ${runner.label} for ${clientChangedRel.length} file(s) (maxWorkers=${maxWorkers})...`);
  const related = runVitest(buildVitestRelatedArgs(clientChangedRel, maxWorkers));
  if (related.result !== 'ran' || byGrep.length === 0) return related;
  return runVitest(buildVitestRunArgs(normalizeClientTests(byGrep), maxWorkers));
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
    reportOutcome('crashed', e.message);
    return process.argv.includes('--strict') ? 1 : 0;
  }

  let changed;
  try {
    changed = getChangedFiles(opts.base, opts.head);
  } catch (e) {
    console.error(`[related-tests] could not diff ${opts.base}...${opts.head} (${e.message}) — skipping.`);
    reportOutcome('skipped', 'git could not compare the commit with the base');
    return opts.strict ? 1 : 0;
  }

  const { serverSide, clientSide } = splitChangedFiles(changed);
  if (serverSide.length === 0 && clientSide.length === 0) {
    console.error('[related-tests] OK: no changed server/, scripts/, or client/src/ JS files.');
    reportOutcome('none');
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
      reportOutcome('skipped', `${wtCheck.reason} (push stopped)`);
      return 1;
    }
  } catch (e) {
    console.error(`[related-tests] BLOCKED: could not verify clean worktree against ${opts.head} (${e.message}).`);
    reportOutcome('skipped', 'git could not read the worktree (push stopped)');
    return 1;
  }

  const allBasenames = extractSearchBasenames([...serverSide, ...clientSide]);
  const stopped = ({ result }) => result === 'blocked' || result === 'crashed';
  let outcome = runServerRelated(serverSide, allBasenames, opts.strict);
  if (!stopped(outcome)) {
    const client = runClientRelated(clientSide);
    if (client.result !== 'ran') outcome = client;
  }
  reportOutcome(outcome.result, outcome.why);
  if (stopped(outcome)) {
    console.error('[related-tests] FAILED — fix the failing related suite(s).');
    return 1;
  }
  if (opts.strict && outcome.result !== 'ran') {
    console.error(`[related-tests] FAILED — could not check this push: ${outcome.why}.`);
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
  jestRunArgs,
  parseNonNegativeInt,
  parsePositiveInt,
  splitChangedFiles,
  extractSearchBasenames,
  findBasenameMatches,
  normalizeServerTests,
  normalizeClientTests,
  listClientRelated,
  selectLocalClientSuites,
  selectLocalServerSuites,
  buildVitestRelatedArgs,
  buildVitestRunArgs,
  supportsVitestSlot,
  resolveVitestRunner,
  checkWorktreeMatchesHead,
};
