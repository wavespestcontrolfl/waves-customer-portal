'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const yaml = require('js-yaml');
const { computeSchemaCacheKey, DEFAULT_PG_IMAGE } = require('../../scripts/ci-pg-schema-cache-key');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeMiniRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-schema-key-'));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write('server/knexfile.js', "module.exports = { development: { client: 'pg' } };\n");
  write('server/config/seed-data.json', '{"items":["a"]}\n');
  write('server/services/helper.js', "const data = require('../config/seed-data.json');\nmodule.exports = { data };\n");
  write('server/models/migrations/20260101000001_init.js', "const h = require('../../services/helper');\nexports.up = async () => h.data;\n");
  return { dir, write };
}

describe('ci-pg-schema-cache-key', () => {
  test('real repo is cacheable, hashes migration deps, and stays compact', () => {
    const res = computeSchemaCacheKey({ repoRoot: REPO_ROOT });
    expect(res.cacheable).toBe(true);
    expect(res.cacheKey).toMatch(/^pg-schema-v1-pgvector_pgvector_pg18-[0-9a-f]{24}$/);
    expect(res.files).toContain('server/knexfile.js');
    expect(res.files).toContain('package-lock.json');
    expect(res.files).toContain('server/config/twilio-numbers.js');
    expect(res.files).toContain('server/config/protocols.json');
    expect(res.files).toContain('scripts/ci-pg-schema-cache.sh');

    const nonMigrationFiles = res.files.filter((f) => !f.startsWith('server/models/migrations/'));
    expect(nonMigrationFiles.length).toBeLessThan(200);
  });

  test('changing migration, direct helper, 1-hop JSON, or pgImage rotates the key', () => {
    const { dir, write } = makeMiniRepo();
    try {
      const base = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(base.cacheable).toBe(true);

      const pg19 = computeSchemaCacheKey({ repoRoot: dir, pgImage: 'pgvector/pgvector:pg19', includePlumbing: false });
      expect(pg19.cacheKey).not.toBe(base.cacheKey);

      write('server/config/seed-data.json', '{"items":["a","b"]}\n');
      const jsonChanged = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(jsonChanged.cacheKey).not.toBe(base.cacheKey);

      write('server/services/helper.js', "const data = require('../config/seed-data.json');\nmodule.exports = { data, v: 2 };\n");
      const helperChanged = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(helperChanged.cacheKey).not.toBe(jsonChanged.cacheKey);

      write('server/models/migrations/20260101000002_next.js', 'exports.up = async () => {};\n');
      const migAdded = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(migAdded.cacheKey).not.toBe(helperChanged.cacheKey);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('unresolved or dynamic require in a migration fails safe (cacheable=false)', () => {
    const { dir, write } = makeMiniRepo();
    try {
      write('server/models/migrations/20260101000002_bad.js', "const x = require('./missing-file');\nexports.up = async () => x;\n");
      const missing = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(missing.cacheable).toBe(false);

      write('server/models/migrations/20260101000002_bad.js', 'const name = "foo";\nconst x = require(name);\nexports.up = async () => x;\n');
      const dynamic = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(dynamic.cacheable).toBe(false);

      // Commented-out require must not break caching.
      write('server/models/migrations/20260101000002_bad.js', "// require('./not-real')\nexports.up = async () => {};\n");
      const commented = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(commented.cacheable).toBe(true);

      // Regex literal with an odd single quote must not mask a real require below it.
      write('server/models/migrations/20260101000002_bad.js', "const re = /don't/;\nconst x = require('./missing-after-regex');\nexports.up = async () => [re, x];\n");
      const afterRegex = computeSchemaCacheKey({ repoRoot: dir, includePlumbing: false });
      expect(afterRegex.cacheable).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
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
