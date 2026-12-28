/**
 * Every Postgres suite that skips itself without its database variable must
 * reach a CI step under which it actually runs.
 *
 * Sweep #7246 B1 (2026-10-31): 143 suites skipped in every CI job and still
 * showed green. Each one read its own variable (REPAIR_TEST_DATABASE_URL,
 * APP_TEST_DATABASE_URL, ...), and no CI step both named the suite and set
 * that variable. This test reads .github/workflows/tests.yml and fails when
 * such a suite is added. A suite that cannot run in CI yet is listed in
 * fixtures/ci-db-suites-not-run.json with its reason; the list may only
 * shrink, so wiring a listed suite in means removing its line.
 *
 * A suite's skip gates are its `cond ? describe : describe.skip` style
 * conditionals (describe, test or it). Each gate's condition is evaluated,
 * with the top-level declarations it reads, against the environment of every
 * CI command that names the file (by path, by a `grep -l '<text>'` lane whose
 * text the file contains, or in a node-spawned jest call). The suite reaches
 * CI when one command runs every gate that reads an environment variable,
 * whatever its name, in the file itself or in a ./helpers module it uses. A
 * gate that cannot be evaluated here (its declarations call require, say)
 * counts as running when the command sets one of the variables it reads.
 * Deterministic, filesystem only, no DB.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const yaml = require('js-yaml');
const { DB_VAR, skipGates, suiteGates, readsOnlyEnv, gateRuns } = require('./helpers/db-skip-gates');

const SERVER_ROOT = path.join(__dirname, '..');
const WORKFLOW_PATH = path.join(SERVER_ROOT, '..', '.github', 'workflows', 'tests.yml');
const BASELINE_PATH = path.join(__dirname, 'fixtures', 'ci-db-suites-not-run.json');
const DB_NAMED = /[.-](?:db|postgres|pg)\.test\.js$/;
const SUITE_PATH = /tests\/[\w./-]+\.test\.js/g;
// What a node-spawned step's generated `waves_qa_<32 hex>` database name stands for.
const SPAWNED_QA_NAME = `waves_qa_${'0'.repeat(32)}`;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(path.join(dir, entry.name), out);
    else if (entry.name.endsWith('.test.js')) out.push(path.join(dir, entry.name));
  }
  return out;
}

const expand = (value, shellVars) => value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_, name) => shellVars[name] ?? '');

// Leading `NAME=value` words of a shell command, with $NAME taken from earlier lines.
function leadingEnv(line, shellVars) {
  const env = {};
  for (const token of line.trim().split(/\s+/)) {
    const assignment = token.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!assignment) break;
    env[assignment[1]] = expand(assignment[2], shellVars);
  }
  return env;
}

// The env object of a node-spawned run, evaluated with the script's own base URL
// and a stand-in for each generated waves_qa_ name.
function spawnedEnv(envBody, run, stepEnv) {
  const bindings = { process: { env: { ...stepEnv } } };
  const base = run.match(/const base = '([^']+)'/);
  if (base) bindings.base = base[1];
  for (const [, id] of run.matchAll(/const (\w+) = `waves_qa_\$\{randomBytes\(16\)\.toString\('hex'\)\}`/g)) bindings[id] = SPAWNED_QA_NAME;
  try {
    return vm.runInNewContext(`({ ...process.env,${envBody} })`, bindings, { timeout: 100 });
  } catch {
    return { ...stepEnv, ...Object.fromEntries([...envBody.matchAll(/([A-Z][A-Z0-9_]*):/g)].map((m) => [m[1], ''])) };
  }
}

// One entry per CI command that can run a suite: { env, files, grep, exclude }.
function ciCommands() {
  const workflow = yaml.load(fs.readFileSync(WORKFLOW_PATH, 'utf8'));
  const commands = [];
  for (const job of Object.values(workflow.jobs)) {
    for (const step of (job.steps || []).flatMap((s) => s.parallel || [s])) {
      if (!step.run) continue;
      // GitHub sets CI=true on every runner.
      const stepEnv = { CI: 'true', ...workflow.env, ...job.env, ...step.env };
      const run = String(step.run);
      // run([...jest args...], { cwd: 'server', env: { ...process.env, VAR: `...`, VAR2: ... } })
      const spawned = [...run.matchAll(/run\(\[([^\]]*)\]\s*,\s*\{[^}]*?env:\s*\{\s*\.\.\.process\.env,([\s\S]*?)\}\s*\}\s*\)/g)];
      for (const [, args, envBody] of spawned) {
        commands.push({ env: spawnedEnv(envBody, run, stepEnv), files: new Set(args.match(SUITE_PATH) || []) });
      }
      if (spawned.length) continue;
      const shellVars = {};
      for (const line of run.replace(/\\\n/g, ' ').split('\n')) {
        const shellVar = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(\S+)\s*$/);
        if (shellVar) shellVars[shellVar[1]] = expand(shellVar[2], shellVars);
        const grepLane = line.match(/grep -l '([^']+)' tests\/\*\.test\.js/);
        const files = new Set(grepLane ? [] : line.match(SUITE_PATH) || []);
        if (!files.size && !grepLane) continue;
        commands.push({
          env: { ...stepEnv, ...leadingEnv(line, shellVars) },
          files,
          grep: grepLane && grepLane[1],
          exclude: [...line.matchAll(/grep -v ([\w.-]+)/g)].map((m) => m[1]),
        });
      }
    }
  }
  return commands;
}

function names(command, rel, source) {
  if (command.files.has(rel)) return true;
  return Boolean(command.grep) && /^tests\/[^/]+$/.test(rel) && source.includes(command.grep)
    && !command.exclude.some((name) => rel.includes(name));
}

function suitesNotRun() {
  const commands = ciCommands();
  const notRun = [];
  for (const file of walk(path.join(SERVER_ROOT, 'tests'))) {
    const rel = path.relative(SERVER_ROOT, file).split(path.sep).join('/');
    const source = fs.readFileSync(file, 'utf8');
    let gates = [];
    try { gates = suiteGates(file); } catch { gates = []; }
    if (!gates.length) {
      // No readable gate: fall back to every database variable the file reads. A file named for a database has to be
      // in a CI step even when it reads none (an early `return` instead of a skip shows green too).
      const skips = /\b(?:describe|test|it)\.skip\b/.test(source);
      const dbVars = [...new Set([...source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))].filter((n) => skips && DB_VAR.test(n));
      if (!dbVars.length && !DB_NAMED.test(rel)) continue;
      gates = dbVars.length ? [{ code: null, skipWhenTrue: false, dbVars }] : [];
    }
    const reached = commands.some((command) => names(command, rel, source) && gates.every((gate) => gateRuns(gate, command.env)));
    if (!reached) notRun.push(rel);
  }
  return notRun.sort();
}

test('every self-skipping Postgres suite reaches a CI step under which it runs', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const notRun = suitesNotRun();
  const unlisted = notRun.filter((rel) => !Object.prototype.hasOwnProperty.call(baseline, rel));
  const stale = Object.keys(baseline).filter((rel) => !notRun.includes(rel));
  expect(unlisted.length
    ? 'These suites skip in every CI job. Name each one in .github/workflows/tests.yml on a step whose environment lets it run (or give it the exact `const SKIP = !process.env.DATABASE_URL` line):\n  '
      + unlisted.join('\n  ')
    : '').toBe('');
  expect(stale.length
    ? `These suites now run in CI or no longer exist. Remove them from ${path.relative(SERVER_ROOT, BASELINE_PATH)}:\n  ${stale.join('\n  ')}`
    : '').toBe('');
});

test('a gate is the skip condition, not every database variable the file mentions', () => {
  const source = [
    "const databaseUrl = process.env.NEW_IB_TEST_DATABASE_URL;",
    'const suite = databaseUrl ? describe : describe.skip;',
    "suite('x', () => { beforeAll(() => { process.env.DATABASE_URL = databaseUrl; }); });",
  ].join('\n');
  const [gate] = skipGates(source);
  expect(gate.dbVars).toEqual(['NEW_IB_TEST_DATABASE_URL']);
  expect(gateRuns(gate, { DATABASE_URL: 'postgresql://localhost/waves_test' })).toBe(false);
  expect(gateRuns(gate, { NEW_IB_TEST_DATABASE_URL: 'postgresql://localhost/waves_test' })).toBe(true);
  const audit = skipGates("(process.env.DATABASE_URL?.includes('waves_audit_') ? describe : describe.skip)('y', () => {});")[0];
  expect(gateRuns(audit, { DATABASE_URL: 'postgresql://localhost/waves_test' })).toBe(false);
  expect(gateRuns(audit, { DATABASE_URL: 'postgresql://localhost/waves_audit_ci' })).toBe(true);
});

// #7246 B1: two suites waited on a `*_QA_URL` and a third took its variable from a helper, so none was seen.
test.each([
  ['a variable with any name', "const url = process.env.SOME_QA_URL;\n(url ? describe : describe.skip)('x', () => {});", 'SOME_QA_URL'],
  ['a variable a helper reads', "const { databaseUrl } = require('./helpers/property-db');\n(databaseUrl ? describe : describe.skip)('x', () => {});", 'IB_TEST_DATABASE_URL'],
  ['a gate a helper exports', "const { describeDb } = require('./helpers/scheduling-capacity-db');\ndescribeDb('x', () => {});", 'SCHEDULING_CAPACITY_TEST_DATABASE_URL'],
])('the guard sees %s', (_name, source, envVar) => {
  const read = fs.readFileSync;
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => (file === path.join(__dirname, 'made-up.test.js') ? source : read(file, ...rest)));
  try {
    const gates = suiteGates(path.join(__dirname, 'made-up.test.js'));
    expect(gates.map((gate) => gate.envVars)).toEqual([[envVar]]);
    expect(gateRuns(gates[0], {})).toBe(false);
    expect(gateRuns(gates[0], { [envVar]: 'postgresql://localhost/waves_test' })).toBe(true);
  } finally { spy.mockRestore(); }
});

test('a condition that is not only about the environment is left alone', () => {
  const [gate] = skipGates("const ok = !require('child_process').spawnSync(process.env.FFMPEG_PATH).error;\n(ok ? describe : describe.skip)('x', () => {});");
  expect(readsOnlyEnv(gate)).toBe(false);
});

test('the guard sees the lanes it relies on', () => {
  const commands = ciCommands();
  // The DB-gated lane's marker and at least one explicit file list.
  expect(commands.some((c) => c.grep === 'const SKIP = !process.env.DATABASE_URL')).toBe(true);
  expect(commands.filter((c) => c.files.size).length).toBeGreaterThan(10);
  expect(commands.some((c) => c.env.C360_TEST_DATABASE_URL === `postgresql://waves:waves@localhost:5432/${SPAWNED_QA_NAME}`
    && c.files.has('tests/customer360-workspace-postgres.test.js'))).toBe(true);
});
