#!/usr/bin/env node
'use strict';
// MUTATES this machine only: `start` makes a throwaway Postgres on loopback for this worktree and migrates it,
// `stop` deletes it. It never touches a database.env that selects any other database.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { availablePort, readContext, rootDirectory, setup } = require('./context');
const { checkRuntime } = require('./runtime');

const USER = 'waves_verify';
const AS_ROOT = process.getuid?.() === 0;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status}). ${result.stderr || ''}`.trim());
  return (result.stdout || '').trim();
}

// Postgres refuses to run as root, which is what a cloud session is.
function postgres(program, args) {
  return AS_ROOT ? run('runuser', ['-u', 'postgres', '--', program, ...args], { cwd: '/' }) : run(program, args, { cwd: '/' });
}

function paths(context) {
  const cluster = path.join(os.tmpdir(), `waves-verify-${context.id}`);
  return { cluster, data: path.join(cluster, 'data'), log: path.join(cluster, 'postgres.log'),
    selection: path.join(context.root, '.tmp/dev/database.env'), backup: path.join(context.root, '.tmp/dev/cluster.env'),
    fixture: path.join(context.root, '.tmp/qa/e2e/fixture.json'), hold: path.join(context.root, '.tmp/qa/e2e/hold.json') };
}

// The URL this worktree selected, when it is a throwaway database made here. Null when nothing is selected.
function ownSelection(selection) {
  if (!fs.existsSync(selection)) return null;
  let url;
  try { url = new URL(require('dotenv').parse(fs.readFileSync(selection)).DATABASE_URL); } catch { /* refused below */ }
  if (url?.username !== USER || url.hostname !== '127.0.0.1') {
    throw new Error('.tmp/dev/database.env selects another database, so nothing was changed. Use that one (docs/development.md), or move the file away first.');
  }
  return url;
}

function installedPostgres() {
  const roots = ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt'];
  return roots.flatMap((root) => (fs.existsSync(root) ? fs.readdirSync(root).map((name) => path.join(root, name, 'bin')) : []))
    .filter((bin) => fs.existsSync(path.join(bin, 'initdb')) && fs.existsSync(path.join(bin, 'pg_config')))
    .map((bin) => ({ bin, major: Number(run(path.join(bin, 'pg_config'), ['--version']).match(/\d+/)[0]) }))
    .sort((a, b) => b.major - a.major);
}

function hasVector({ bin }) {
  return fs.existsSync(path.join(run(path.join(bin, 'pg_config'), ['--sharedir']), 'extension/vector.control'));
}

function postgresWithVector() {
  const installed = installedPostgres();
  const ready = installed.find(hasVector);
  if (ready) return ready.bin;
  if (!installed.length) throw new Error('PostgreSQL is not installed here. Install PostgreSQL 16 or newer with pgvector, then retry.');
  const [{ bin, major }] = installed;
  const name = `postgresql-${major}-pgvector`;
  if (!AS_ROOT || !fs.existsSync('/usr/bin/apt-get')) throw new Error(`PostgreSQL ${major} has no pgvector here. Install pgvector for it, then retry.`);
  console.log(`Installing ${name}.`);
  const install = () => run('apt-get', ['install', '-y', name]);
  try { install(); } catch { run('apt-get', ['update', '-qq']); install(); }
  return bin;
}

async function freePort() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = crypto.randomInt(40000, 60000);
    if (await availablePort(port)) return port;
  }
  throw new Error('No free loopback port found.');
}

function startCluster(bin, files, port) {
  postgres(path.join(bin, 'pg_ctl'), ['-D', files.data, '-l', files.log, '-w', '-o',
    `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off`, 'start']);
}

function isRunning(bin, files) {
  try { postgres(path.join(bin, 'pg_ctl'), ['-D', files.data, 'status']); return true; } catch { return false; }
}

async function createCluster(bin, files) {
  const port = await freePort();
  const password = crypto.randomBytes(24).toString('hex');
  const passwordFile = path.join(files.cluster, 'password');
  fs.mkdirSync(files.cluster, { mode: 0o700 });
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  if (AS_ROOT) run('chown', ['-R', 'postgres', files.cluster]);
  postgres(path.join(bin, 'initdb'), ['-D', files.data, '-U', USER, '-A', 'scram-sha-256', `--pwfile=${passwordFile}`, '-E', 'UTF8', '--no-sync']);
  startCluster(bin, files, port);
  fs.writeFileSync(files.selection, `WAVES_DATABASE_ENVIRONMENT=test\nDATABASE_URL=postgresql://${USER}:${password}@127.0.0.1:${port}/postgres\n`, { mode: 0o600, flag: 'wx' });
}

// Deletes the throwaway database and every local file that names it. Callers prove ownership first (ownSelection).
function removeCluster(files) {
  if (fs.existsSync(files.data)) {
    const bin = postgresWithVector();
    if (isRunning(bin, files)) postgres(path.join(bin, 'pg_ctl'), ['-D', files.data, '-m', 'fast', '-w', 'stop']);
  }
  for (const target of [files.cluster, files.selection, files.backup, files.fixture]) fs.rmSync(target, { recursive: true, force: true });
}

async function start() {
  const root = rootDirectory();
  checkRuntime(root);
  const context = await setup(root);
  const files = paths(context);
  const selected = ownSelection(files.selection);
  const bin = postgresWithVector();
  if (selected && fs.existsSync(files.data)) {
    if (!isRunning(bin, files)) startCluster(bin, files, selected.port);
  } else {
    if (selected || fs.existsSync(files.cluster)) removeCluster(files);
    await createCluster(bin, files);
  }
  // The second migration pass settles a ledger entry that a legacy repair migration removes in the first.
  for (const script of [['qa/database.js'], ['dev/run.js', 'migrate'], ['dev/run.js', 'migrate'], ['dev/doctor.js']]) {
    run(process.execPath, [path.join(root, 'scripts', script[0]), ...script.slice(1)], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  }
  console.log('Test database ready. Next: npm run verify:app');
}

async function stop() {
  const context = readContext();
  const files = paths(context);
  if (!ownSelection(files.selection)) { console.log('No throwaway test database is selected here.'); return; }
  // Removing hold.json is how a running verify:app is asked to close (scripts/qa/e2e.js).
  fs.rmSync(files.hold, { force: true });
  for (let attempt = 0; attempt < 60 && !await availablePort(context.ports.api); attempt++) await new Promise((resolve) => setTimeout(resolve, 250));
  if (!await availablePort(context.ports.api)) throw new Error('The test app is still running. Stop it, then retry.');
  removeCluster(files);
  console.log('Test app closed and its database deleted.');
}

if (require.main === module) {
  const action = { start, stop }[process.argv[2]];
  Promise.resolve().then(() => {
    if (!action) throw new Error('Expected start or stop.');
    return action();
  }).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { ownSelection };
