const {
  parseArgs,
  normalizeBranch,
  repoFromRemote,
  findPrFileOverlaps,
  formatOverlaps,
} = require('../../scripts/check-pr-file-overlap');

describe('check-pr-file-overlap', () => {
  test('matches overlapping files across other open PRs and skips own branch', () => {
    const changed = ['server/routes/admin-customers.js', 'docs/lock-order.md'];
    const openPrs = [
      {
        number: 9050,
        title: 'feat(handoff): admin house-notes filter',
        headRefName: 'feat/tech2-handoff-pack',
        files: [{ path: 'server/routes/admin-customers.js' }, { path: 'client/src/pages/admin/CustomersPageV2.jsx' }],
      },
      {
        number: 9051,
        title: 'my own PR',
        headRefName: 'feat/my-branch',
        files: [{ path: 'server/routes/admin-customers.js' }, { path: 'docs/lock-order.md' }],
      },
    ];
    const overlaps = findPrFileOverlaps(changed, openPrs, 'refs/heads/feat/my-branch');
    expect(overlaps).toEqual([
      {
        file: 'server/routes/admin-customers.js',
        prs: [{ number: 9050, title: 'feat(handoff): admin house-notes filter', headRefName: 'feat/tech2-handoff-pack' }],
      },
    ]);
  });

  test('ignores dependabot lockfile-only collisions while keeping real dependabot file edits', () => {
    const changed = ['package.json', 'package-lock.json', 'server/index.js'];
    const openPrs = [
      {
        number: 9037,
        title: 'chore(deps): bump ws',
        headRefName: 'dependabot/npm_and_yarn/ws-8.23.0',
        files: [{ path: 'package.json' }, { path: 'package-lock.json' }],
      },
      {
        number: 9038,
        title: 'chore(deps): weird patch',
        headRefName: 'dependabot/npm_and_yarn/other',
        files: [{ path: 'server/index.js' }],
      },
    ];
    const overlaps = findPrFileOverlaps(changed, openPrs, 'feat/x');
    expect(overlaps.map((o) => o.file)).toEqual(['server/index.js']);
  });

  test('handles empty diffs, parses args, and formats warnings cleanly', () => {
    expect(findPrFileOverlaps([], [{ number: 1, headRefName: 'a', files: ['x.js'] }], 'b')).toEqual([]);
    expect(normalizeBranch('refs/heads/feat/x')).toBe('feat/x');
    expect(repoFromRemote('git@github.com:wavespestcontrolfl/waves-customer-portal.git')).toBe('wavespestcontrolfl/waves-customer-portal');
    expect(parseArgs(['--base', 'origin/main', '--head=abc', '--branch', 'feat/a'])).toEqual({
      base: 'origin/main',
      head: 'abc',
      branch: 'feat/a',
      repo: '',
    });
    const lines = formatOverlaps([{ file: 'a.js', prs: [{ number: 10, title: 'Fix thing', headRefName: 'fix/x' }] }]);
    expect(lines[0]).toContain('WARNING: 1 file(s)');
    expect(lines[1]).toContain('a.js -> #10 (Fix thing)');
  });
});
