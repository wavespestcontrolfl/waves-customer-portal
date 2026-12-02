const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  splitChangedFiles,
  extractSearchBasenames,
  findBasenameMatches,
  normalizeServerTests,
  normalizeClientTests,
  buildVitestRelatedArgs,
  checkWorktreeMatchesHead,
} = require('../../scripts/run-related-tests');

describe('run-related-tests', () => {
  test('splits server/scripts from client/src and skips generic/test basenames', () => {
    const changed = [
      'server/services/billing-core.js',
      'scripts/check-pr-file-overlap.js',
      'server/tests/billing-core.test.js',
      'client/src/pages/admin/index.jsx',
      'client/src/pages/admin/QuotesPage.jsx',
      'docs/lock-order.md',
    ];
    expect(splitChangedFiles(changed)).toEqual({
      serverSide: [
        'server/services/billing-core.js',
        'scripts/check-pr-file-overlap.js',
        'server/tests/billing-core.test.js',
      ],
      clientSide: [
        'client/src/pages/admin/index.jsx',
        'client/src/pages/admin/QuotesPage.jsx',
      ],
    });
    expect(extractSearchBasenames(changed)).toEqual([
      'QuotesPage.jsx',
      'billing-core.js',
      'check-pr-file-overlap.js',
    ]);
  });

  test('finds source-text guard tests referencing changed file basenames', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-tests-'));
    try {
      const a = path.join(tmp, 'guard.test.js');
      const b = path.join(tmp, 'other.test.js');
      fs.writeFileSync(a, "const src = fs.readFileSync('billing-core.js', 'utf8');");
      fs.writeFileSync(b, 'expect(1).toBe(1);');
      expect(findBasenameMatches(['billing-core.js'], [a, b])).toEqual([a]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('normalizeServerTests excludes client tests and skips db.test.js without DATABASE_URL', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const unit = path.join(repoRoot, 'server/tests/changed-complexity.test.js');
    const db = path.join(repoRoot, 'server/tests/admin-compliance-check-limits-arena.db.test.js');
    const clientTest = path.join(repoRoot, 'client/src/pages/admin/CustomersPageV2.test.jsx');
    expect(normalizeServerTests([unit, 'server/tests/changed-complexity.test.js', db, clientTest], repoRoot, false))
      .toEqual(['tests/changed-complexity.test.js']);
    expect(normalizeServerTests([unit, db], repoRoot, true))
      .toEqual(['tests/admin-compliance-check-limits-arena.db.test.js', 'tests/changed-complexity.test.js']);
    expect(normalizeClientTests([unit, clientTest], repoRoot))
      .toEqual(['src/pages/admin/CustomersPageV2.test.jsx']);
  });

  test('buildVitestRelatedArgs includes --passWithNoTests and checkWorktreeMatchesHead enforces clean matching HEAD', () => {
    expect(buildVitestRelatedArgs(['src/App.jsx'])).toEqual(['related', '--run', '--passWithNoTests', 'src/App.jsx']);
    expect(checkWorktreeMatchesHead('abc123', 'abc123', '')).toEqual({ ok: true, reason: '' });
    expect(checkWorktreeMatchesHead('abc123', 'def456', '').ok).toBe(false);
    expect(checkWorktreeMatchesHead('abc123', 'abc123', ' M server/a.js\n').ok).toBe(false);
  });
});
