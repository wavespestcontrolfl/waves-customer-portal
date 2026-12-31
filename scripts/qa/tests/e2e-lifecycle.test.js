'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

const entry = path.resolve(__dirname, '../e2e.js');
const realRequire = createRequire(entry);

async function runHarness(t, { seedOnly = false, built = false, pageFails = false, buildCode = 0, buildSignal = null, buildError = false, cleanupOnly = false, hold = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-qa-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (built) {
    fs.mkdirSync(path.join(root, 'client/dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'client/dist/index.html'), 'fixture');
  }
  const events = [];
  const server = new EventEmitter();
  server.exitCode = null;
  server.kill = () => { events.push('server-stopped'); server.exitCode = 0; server.emit('exit'); };
  const browserContext = {
    tracing: { start: async () => {}, stop: async () => { throw new Error('trace write failed'); } },
    route: async () => {}, newPage: async () => {
      if (!pageFails) throw new Error('browser disconnected');
      return {
        goto: async () => { throw new Error('journey navigation failed'); },
        screenshot: async () => { throw new Error('screenshot disconnected'); },
      };
    },
  };
  const mocks = {
    '../dev/context': { readContext: () => ({ id: 'fixture', root, ports: { api: 12345 } }),
      childEnvironment: (_context, options) => options?.database
        ? { DATABASE_URL: 'postgresql://test:test@localhost/waves_qa_fixture' } : { WAVES_LOCAL_DEV: '1' } },
    '../dev/doctor': { doctor: async () => {} },
    './browser': { evidence: () => ({}), launchBrowser: async () => ({
      newContext: async () => browserContext, close: async () => { events.push('browser-closed'); },
    }) },
    './fixtures': { fixtureIdentity: () => ({ runId: 'fixture' }),
      seed: async () => { events.push('seeded'); }, cleanup: async () => {} },
    // Noon, so a harness test never waits for a run to clear midnight.
    '../../server/utils/datetime-et': { addETDays: (date) => date, startOfETDay: (date) => new Date(date.getTime() + 12 * 60 * 60 * 1000) },
    knex: () => ({ destroy: async () => { events.push('database-closed'); } }),
    'node:child_process': { spawn: (command, args, options) => {
      if (command !== 'npm') {
        events.push('server-started');
        serverGates = { hold: options.env.GATE_VISIT_HOLD, cron: options.env.GATE_CRON_JOBS };
        return server;
      }
      events.push('build-started');
      assert.deepEqual(Array.from(args), ['run', 'build']);
      assert.equal(options.cwd, root);
      assert.equal(options.env.DATABASE_URL, undefined);
      assert.equal(options.env.NODE_ENV, 'production');
      assert.equal(options.env.WAVES_LOCAL_DEV, '1');
      const build = new EventEmitter();
      queueMicrotask(() => {
        if (buildError) build.emit('error', new Error('npm unavailable'));
        else build.emit('exit', buildCode, buildSignal);
      });
      return build;
    } },
  };
  let serverGates;
  const processState = { argv: ['node', entry, ...(seedOnly ? ['--seed'] : []), ...(cleanupOnly ? ['--cleanup'] : []), ...(hold ? ['--hold', ...hold] : [])], execPath: process.execPath, once() {} };
  let reportName = 'report.json';
  if (cleanupOnly) reportName = 'cleanup.json';
  if (hold) reportName = 'hold-report.json';
  const holdFile = path.join(root, '.tmp/qa/e2e/hold.json');
  // Stands in for verify:stop: the app closes once hold.json is gone.
  const closer = hold && setInterval(() => { if (fs.existsSync(holdFile)) { events.push('held-open'); fs.rmSync(holdFile); } }, 20);
  t.after(() => clearInterval(closer));
  await vm.runInNewContext(fs.readFileSync(entry, 'utf8'), {
    require: (name) => mocks[name] || realRequire(name), process: processState,
    console: { log() {}, error() {} }, URL, AbortSignal, setTimeout, clearTimeout,
    fetch: async () => ({ ok: true }),
  }, { filename: entry });
  const report = JSON.parse(fs.readFileSync(path.join(root, '.tmp/qa/e2e', reportName), 'utf8'));
  return { events, processState, report, serverGates };
}

test('seed-only mode succeeds without a frontend build and closes its database', async (t) => {
  const result = await runHarness(t, { seedOnly: true });
  assert.deepEqual(result.events, ['seeded', 'database-closed']);
  assert.equal(result.processState.exitCode, undefined);
});

test('full QA still requires a frontend build before seeding', async (t) => {
  const result = await runHarness(t);
  assert.deepEqual(result.events, ['build-started', 'database-closed']);
  assert.equal(result.processState.exitCode, 1);
  assert.match(result.report.error, /did not produce/);
});

test('a failed trace preserves the journey error, report, and resource shutdown', async (t) => {
  const result = await runHarness(t, { built: true });
  assert.deepEqual(result.events, ['build-started', 'seeded', 'server-started', 'browser-closed', 'server-stopped', 'database-closed']);
  assert.equal(result.processState.exitCode, 1);
  assert.equal(result.report.error, 'browser disconnected');
  assert.deepEqual(result.report.cleanupErrors, ['Trace: trace write failed']);
});

test('a failed failure screenshot preserves the original journey error', async (t) => {
  const result = await runHarness(t, { built: true, pageFails: true });
  assert.equal(result.processState.exitCode, 1);
  assert.equal(result.report.error, 'journey navigation failed');
  assert.deepEqual(result.report.steps, [{ name: 'staff-login-and-role-isolation', passed: false,
    error: 'journey navigation failed', screenshotError: 'screenshot disconnected' }]);
  assert.deepEqual(result.events, ['build-started', 'seeded', 'server-started', 'browser-closed', 'server-stopped', 'database-closed']);
  assert.deepEqual(result.report.cleanupErrors, ['Trace: trace write failed']);
});

for (const failure of [{ buildCode: 1 }, { buildCode: null, buildSignal: 'SIGTERM' }, { buildError: true }]) {
  test(`failed build rejects existing stale assets: ${JSON.stringify(failure)}`, async (t) => {
    const result = await runHarness(t, { built: true, ...failure });
    assert.deepEqual(result.events, ['build-started', 'database-closed']);
    assert.equal(result.processState.exitCode, 1);
    assert.match(result.report.error, /build failed|npm unavailable/);
  });
}

test('cleanup-only mode never builds or seeds', async (t) => {
  const result = await runHarness(t, { cleanupOnly: true });
  assert.deepEqual(result.events, ['database-closed']);
  assert.equal(result.processState.exitCode, undefined);
});

test('the held test app applies the asked-for switch, stays open until told to close, and runs no journey', async (t) => {
  const result = await runHarness(t, { built: true, hold: ['--no-build', 'GATE_VISIT_HOLD=false'] });
  assert.deepEqual(result.events, ['seeded', 'server-started', 'held-open', 'server-stopped', 'database-closed']);
  assert.equal(result.serverGates.hold, 'false');
  assert.deepEqual(result.report.steps, []);
  assert.equal(result.processState.exitCode, undefined);
});

test('the held test app refuses background jobs, secrets and unset switches before anything starts', () => {
  for (const argument of ['GATE_CRON_JOBS=true', 'STRIPE_SECRET_KEY=sk_test_x', 'GATE_X']) {
    const result = spawnSync(process.execPath, [entry, '--hold', argument], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected GATE_NAME=value/);
  }
});
