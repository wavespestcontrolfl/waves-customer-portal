'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const yaml = require('js-yaml');
const { computeSchemaCacheKey, DEFAULT_PG_IMAGE } = require('../../scripts/ci-pg-schema-cache-key');
const { verifyRuntimeManifests } = require('../../scripts/ci-pg-record-migration-deps');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeMiniRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-schema-key-'));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write('package-lock.json', '{"lockfileVersion":3}\n');
  write('server/knexfile.js', "module.exports = { development: { client: 'pg' } };\n");
  write('server/models/migrations/20260101000001_init.js', 'exports.up = async () => {};\n');
  return { dir, write };
}

describe('ci-pg-schema-cache-key and runtime dependency manifest', () => {
  test('real repo is cacheable and hashes knexfile, lockfile, migrations, date, and plumbing', () => {
    const res = computeSchemaCacheKey({ repoRoot: REPO_ROOT, seedDate: '2026-12-15' });
    expect(res.cacheable).toBe(true);
    expect(res.cacheKey).toMatch(/^pg-schema-v1-pgvector_pgvector_pg18-2026-12-15-[0-9a-f]{24}$/);
    const nextDay = computeSchemaCacheKey({ repoRoot: REPO_ROOT, seedDate: '2026-12-16' });
    expect(nextDay.cacheKey).not.toBe(res.cacheKey);
    expect(res.files).toContain('server/knexfile.js');
    expect(res.files).toContain('package.json');
    expect(res.files).toContain('package-lock.json');
    expect(res.files).toContain('server/package.json');
    expect(res.files).toContain('packages/report-redaction/package.json');
    expect(res.files).toContain('scripts/ci-pg-record-migration-deps.js');
    expect(res.files).toContain('scripts/ci-pg-schema-cache.sh');
  });

  test('changing migration, lockfile, or pgImage rotates the primary key', () => {
    const { dir, write } = makeMiniRepo();
    try {
      const base = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(base.cacheable).toBe(true);

      const pg19 = computeSchemaCacheKey({ repoRoot: dir, pgImage: 'pgvector/pgvector:pg19', includePlumbing: false });
      expect(pg19.cacheKey).not.toBe(base.cacheKey);

      write('package-lock.json', '{"lockfileVersion":3,"packages":{"a":{}}}\n');
      const lockChanged = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(lockChanged.cacheKey).not.toBe(base.cacheKey);

      write('server/models/migrations/20260101000002_next.js', 'exports.up = async () => {};\n');
      const migAdded = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(migAdded.cacheKey).not.toBe(lockChanged.cacheKey);

      write('packages/sample/package.json', '{"name":"@waves/sample","main":"index.js"}\n');
      const wsAdded = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(wsAdded.cacheKey).not.toBe(migAdded.cacheKey);

      write('packages/sample/package.json', '{"name":"@waves/sample","main":"v2.js"}\n');
      const wsEntryChanged = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(wsEntryChanged.cacheKey).not.toBe(wsAdded.cacheKey);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runtime recorder captures transitive JS deps (including server/constants/business.js) and fs reads', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deps-rec-'));
    try {
      const manifest = path.join(tmpDir, 'deps-sha256.txt');
      execFileSync(
        process.execPath,
        [
          '-r', path.join(REPO_ROOT, 'scripts/ci-pg-record-migration-deps.js'),
          '-e',
          "require('./server/knexfile'); require('./server/services/payment-method-consent-text'); require('fs').readFileSync('./server/config/protocols.json', 'utf8');",
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PG_DEPS_MANIFEST: manifest, PG_DEPS_REPO_ROOT: REPO_ROOT },
          stdio: 'pipe',
        },
      );

      const lines = fs.readFileSync(manifest, 'utf8').trim().split('\n');
      const byFile = new Map(lines.map((line) => {
        const [digest, rel] = line.split('  ');
        return [rel, digest];
      }));

      // Regression guard: transitive dep `server/constants/business.js` loaded via
      // `payment-method-consent-text.js` must be recorded with its exact SHA-256.
      expect(byFile.has('server/knexfile.js')).toBe(true);
      expect(byFile.has('server/services/payment-method-consent-text.js')).toBe(true);
      expect(byFile.has('server/constants/business.js')).toBe(true);
      expect(byFile.has('server/config/protocols.json')).toBe(true);

      const expectedHash = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(REPO_ROOT, 'server/constants/business.js')))
        .digest('hex');
      expect(byFile.get('server/constants/business.js')).toBe(expectedHash);

      // Zero node_modules entries leak into the manifest.
      expect([...byFile.keys()].some((k) => k.includes('node_modules'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('runtime recorder omits manifest when a migration catches an unresolved optional local require', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deps-missing-'));
    try {
      const manifest = path.join(tmpDir, 'deps-sha256.txt');
      execFileSync(
        process.execPath,
        [
          '-r', path.join(REPO_ROOT, 'scripts/ci-pg-record-migration-deps.js'),
          '-e',
          "require('./server/knexfile'); try { require('./server/services/does-not-exist-optional'); } catch {}",
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PG_DEPS_MANIFEST: manifest, PG_DEPS_REPO_ROOT: REPO_ROOT },
          stdio: 'pipe',
        },
      );
      expect(fs.existsSync(manifest)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('missing optional bare npm packages (e.g. bufferutil, pg-native) do not disable manifest', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deps-opt-npm-'));
    try {
      const manifest = path.join(tmpDir, 'deps-sha256.txt');
      execFileSync(
        process.execPath,
        [
          '-r', path.join(REPO_ROOT, 'scripts/ci-pg-record-migration-deps.js'),
          '-e',
          "require('./server/knexfile'); try { require('bufferutil'); } catch {} try { require('pg-native'); } catch {}",
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PG_DEPS_MANIFEST: manifest, PG_DEPS_REPO_ROOT: REPO_ROOT },
          stdio: 'pipe',
        },
      );
      expect(fs.existsSync(manifest)).toBe(true);
      expect(fs.readFileSync(manifest, 'utf8')).toMatch(/  server\/knexfile\.js$/m);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Knex actual FsMigrations loader writes manifest and records package.json probes as absent', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deps-knex-'));
    try {
      const manifest = path.join(tmpDir, 'deps-sha256.txt');
      const absentPath = path.join(tmpDir, 'absent-files.txt');
      execFileSync(
        process.execPath,
        [
          '-r', path.join(REPO_ROOT, 'scripts/ci-pg-record-migration-deps.js'),
          '-e',
          `require('./server/knexfile');
           const { FsMigrations } = require('knex/lib/migrations/migrate/sources/fs-migrations');
           (async () => {
             const src = new FsMigrations(['server/models/migrations'], false);
             const list = await src.getMigrations();
             await src.getMigration(list[0]);
             await src.getMigration(list[list.length - 1]);
           })().catch((e) => { console.error(e); process.exit(1); });`,
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PG_DEPS_MANIFEST: manifest, PG_DEPS_REPO_ROOT: REPO_ROOT },
          stdio: 'pipe',
        },
      );
      expect(fs.existsSync(manifest)).toBe(true);
      expect(fs.readFileSync(manifest, 'utf8')).toMatch(/  server\/knexfile\.js$/m);
      expect(fs.readFileSync(manifest, 'utf8')).toMatch(/  server\/package\.json$/m);
      const absent = fs.readFileSync(absentPath, 'utf8').trim().split('\n').filter(Boolean);
      expect(absent).toContain('server/models/migrations/package.json');
      expect(absent).toContain('server/models/package.json');
      expect(verifyRuntimeManifests(tmpDir, REPO_ROOT)).toEqual({ ok: true, reason: 'ok' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('verifyRuntimeManifests invalidates when a newly added file shadows a directory index resolution', () => {
    const { dir, write } = makeMiniRepo();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deps-shadow-'));
    try {
      write('server/cfg/index.js', 'module.exports = { v: 1 };\n');
      write('server/use-cfg.js', "module.exports = require('./cfg');\n");
      const manifest = path.join(cacheDir, 'deps-sha256.txt');
      const script = path.join(REPO_ROOT, 'scripts/ci-pg-record-migration-deps.js');
      execFileSync(
        process.execPath,
        ['-r', script, '-e', "require('./server/use-cfg');"],
        { cwd: dir, env: { ...process.env, PG_DEPS_MANIFEST: manifest, PG_DEPS_REPO_ROOT: dir }, stdio: 'pipe' },
      );
      const resolutions = JSON.parse(fs.readFileSync(path.join(cacheDir, 'resolutions.json'), 'utf8'));
      expect(resolutions).toContainEqual(['server/use-cfg.js', './cfg', 'server/cfg/index.js']);

      // Fresh process verify passes before shadowing file exists.
      execFileSync(process.execPath, [script, '--verify', cacheDir], {
        cwd: dir,
        env: { ...process.env, PG_DEPS_REPO_ROOT: dir },
        stdio: 'pipe',
      });

      // Adding server/cfg.js shadows server/cfg/index.js without editing any existing file.
      write('server/cfg.js', 'module.exports = { v: 2 };\n');
      let stderr = '';
      try {
        execFileSync(process.execPath, [script, '--verify', cacheDir], {
          cwd: dir,
          env: { ...process.env, PG_DEPS_REPO_ROOT: dir },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        stderr = String(err.stderr || '');
      }
      expect(stderr).toMatch(/resolution shifted/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('tests.yml keeps server on unconditional from-empty migration and matches pg-image', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/tests.yml'), 'utf8'));
    const action = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/actions/pg-migrate-cached/action.yml'), 'utf8'));
    const actionDefault = action.inputs['pg-image'].default;
    expect(actionDefault).toBe(DEFAULT_PG_IMAGE);

    const images = new Set();
    for (const jobName of ['server', 'server-pg', 'server-db']) {
      for (const svc of Object.values(workflow.jobs[jobName].services || {})) {
        if (svc && svc.image) images.add(svc.image);
      }
    }
    expect([...images]).toEqual([actionDefault]);

    const serverMigrateStep = workflow.jobs.server.steps.find((s) => s.uses === './.github/actions/pg-migrate-cached');
    expect(serverMigrateStep?.with?.['from-empty']).toBe('true');
  });

  test('ci-pg-schema-cache.sh passes bash syntax check and refuses non-CI execution', () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'ci-pg-schema-cache.sh');
    execFileSync('bash', ['-n', scriptPath], { stdio: 'pipe' });
    const env = { ...process.env, PG_PORTS: '5432', CACHE_DIR: '/tmp/unused' };
    delete env.GITHUB_ACTIONS;
    expect(() => execFileSync('bash', [scriptPath], { env, stdio: 'pipe' })).toThrow();
  });
});
