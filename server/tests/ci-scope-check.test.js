const fs = require('node:fs');
const path = require('node:path');
const {
  collectRuntimeClientServerDeps,
  collectServerClientRefs,
  classifyScope,
  runMobileJobsHealthy,
} = require('../../scripts/ci-scope-check');

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('ci-scope-check', () => {
  const runtimeDeps = collectRuntimeClientServerDeps(REPO_ROOT);
  const serverRefs = collectServerClientRefs(REPO_ROOT);

  test('fails open when file list is empty or manifest changes', () => {
    expect(classifyScope({ files: [], runtimeDeps, ...serverRefs })).toEqual({
      mobile: true,
      client: 'full',
      server_db: true,
      server_unit: true,
      browser: true,
    });
    expect(classifyScope({ files: ['package-lock.json'], runtimeDeps, ...serverRefs })).toEqual({
      mobile: true,
      client: 'full',
      server_db: true,
      server_unit: true,
      browser: true,
    });
  });

  test('pure server service edit uses client parity only and respects runtimeDeps.nonJson for mobile', () => {
    const jsonOnlyDeps = { files: new Set(['server/config/warranty.json']), unresolved: false, nonJson: false };
    expect(classifyScope({
      files: ['server/services/rain-pass.js'],
      runtimeDeps: jsonOnlyDeps,
      ...serverRefs,
    })).toEqual({
      mobile: false,
      client: 'parity',
      server_db: true,
      server_unit: true,
      browser: true,
    });
    const jsDeps = { files: new Set(['server/config/warranty.js']), unresolved: false, nonJson: true };
    expect(classifyScope({
      files: ['server/services/rain-pass.js'],
      runtimeDeps: jsDeps,
      ...serverRefs,
    }).mobile).toBe(true);
  });

  test('server file imported by runtime shared/client triggers full client and mobile', () => {
    const runtimeServerFile = [...runtimeDeps.files][0];
    expect(runtimeServerFile).toBeTruthy();
    expect(classifyScope({
      files: [runtimeServerFile],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'full',
      server_db: true,
      server_unit: true,
      browser: true,
    });
  });

  test('pure UI edit skips Postgres server_db jobs unless referenced by a DB test', () => {
    expect(classifyScope({
      files: ['client/src/pages/admin/QuotesPage.jsx'],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'full',
      server_db: false,
      server_unit: true,
      browser: true,
    });
    expect(classifyScope({
      files: ['client/src/pages/admin/TriageInboxTabV2.jsx'],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'full',
      server_db: true,
      server_unit: true,
      browser: true,
    });
  });

  test('pure client test edit skips server_db, server_unit, and browser unless referenced by server tests', () => {
    const standaloneTest = `${'client/src'}/pages/PortalPage.silent-failures.test.jsx`;
    const referencedTest = `${'client/src'}/pages/PayPageV2.part-payments.test.jsx`;
    expect(classifyScope({
      files: [standaloneTest],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'full',
      server_db: false,
      server_unit: false,
      browser: false,
    });
    expect(classifyScope({
      files: [referencedTest],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'full',
      server_db: false,
      server_unit: true,
      browser: false,
    });
  });

  test('docs-only markdown skips everything except public-route-contracts', () => {
    expect(classifyScope({
      files: ['docs/workflow.md'],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: false,
      client: 'false',
      server_db: false,
      server_unit: false,
      browser: false,
    });
    expect(classifyScope({
      files: ['docs/public-route-contracts.md'],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: false,
      client: 'false',
      server_db: true,
      server_unit: true,
      browser: false,
    });
  });

  test('separate mobileFiles lets main skip mobile when earlier failure was server-only', () => {
    const out = classifyScope({
      files: ['client/src/pages/admin/QuotesPage.jsx', 'server/services/rain-pass.js'],
      mobileFiles: ['server/services/rain-pass.js'],
      runtimeDeps,
      ...serverRefs,
    });
    expect(out.mobile).toBe(false);
    expect(out.client).toBe('full');
  });

  test('unresolved runtime server import fails open even on server/tests edits', () => {
    const brokenDeps = { files: new Set(), unresolved: true, nonJson: false };
    const out = classifyScope({
      files: ['server/tests/deleted-helper.js'],
      runtimeDeps: brokenDeps,
      ...serverRefs,
    });
    expect(out.client).toBe('full');
    expect(out.mobile).toBe(true);
  });

  test('unresolved DB test client paths fail open on client edits', () => {
    expect(classifyScope({
      files: ['client/src/pages/admin/QuotesPage.jsx'],
      runtimeDeps,
      ...serverRefs,
      dbClientUnresolved: true,
    }).server_db).toBe(true);
  });

  describe('server unit tests on a pull request', () => {
    const unit = (files, pullRequest = true) => classifyScope({ files, runtimeDeps, ...serverRefs, pullRequest }).server_unit;

    test('screen code alone needs only the suites that read it; main runs them all', () => {
      expect(unit(['client/src/pages/admin/QuotesPage.jsx', 'docs/workflow.md'])).toBe('client');
      expect(unit(['client/src/pages/admin/QuotesPage.jsx'], false)).toBe(true);
    });

    test.each(['server/services/rain-pass.js', 'client/public/sw.js', 'client/index.html', 'client/package.json', 'shared/x.js', 'docs/public-route-contracts.md', 'scripts/x.js'])(
      'with %s they all run', (file) => expect(unit(['client/src/pages/admin/QuotesPage.jsx', file])).toBe(true),
    );
  });

  describe('native builds on a pull request', () => {
    const mobile = (file, pullRequest = true) => classifyScope({ files: ['client/src/App.jsx', file], runtimeDeps, ...serverRefs, pullRequest }).mobile;

    test.each(['client/src/pages/LoginPage.jsx', 'client/index.html', 'shared/x.js', 'server/services/rain-pass.js', 'docs/a.md'])(
      '%s builds them on main only', (file) => expect([mobile(file), mobile(file, false)]).toEqual([false, true]),
    );

    test.each([
      'scripts/mobile/bootstrap-ios.sh', 'client/capacitor.config.json', 'client/resources/icon.png', 'client/native-shell/index.html',
      'client/ios/App/ci_scripts/ci_post_clone.sh', 'client/package.json', 'package-lock.json', '.nvmrc', '.github/workflows/tests.yml',
    ])('%s builds them on the PR too', (file) => expect(mobile(file)).toBe(true));

    test('an unreadable diff builds them', () => {
      expect(classifyScope({ files: [], runtimeDeps, ...serverRefs, pullRequest: true }).mobile).toBe(true);
    });

    test('the rule names every client file the bootstrap scripts use', () => {
      const text = ['bootstrap-ios.sh', 'bootstrap-android.sh', 'ios_push.py', 'test_ios_push.py']
        .map((name) => fs.readFileSync(path.join(REPO_ROOT, 'scripts/mobile', name), 'utf8').replace(/^\s*#.*$/gm, '')).join('\n');
      const skip = ['src', 'public', 'node_modules', 'dist'];
      const names = fs.readdirSync(path.join(REPO_ROOT, 'client')).filter((name) => !skip.includes(name));
      const used = names.filter((name) => new RegExp(`(?:^|[^\\w./-]|client/)${name.replaceAll('.', '\\.')}\\b`, 'm').test(text));
      const target = (name) => (fs.statSync(path.join(REPO_ROOT, 'client', name)).isDirectory() ? `client/${name}/x` : `client/${name}`);
      expect(used).toEqual(expect.arrayContaining(['native-shell', 'resources', 'ios']));
      expect(used.filter((name) => !mobile(target(name)))).toEqual([]);
      expect(text).not.toMatch(/client\/src|\.\.\/(?:shared|server)|\bcp [^\n]*(?:src|public)\//);
    });
  });

  test('scripts/mobile edits keep server_unit active for mobile-bootstrap-pinning tests', () => {
    expect(classifyScope({
      files: ['scripts/mobile/bootstrap.sh'],
      runtimeDeps,
      ...serverRefs,
    })).toEqual({
      mobile: true,
      client: 'false',
      server_db: false,
      server_unit: true,
      browser: false,
    });
  });

  test('runMobileJobsHealthy accepts both native jobs green or intentionally skipped on failure, and rejects cancelled/partial runs', () => {
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'success' },
      { name: 'native-android', status: 'completed', conclusion: 'success' },
      { name: 'server-db (1)', status: 'completed', conclusion: 'failure' },
    ], 'failure')).toBe(true);
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'skipped' },
      { name: 'native-android', status: 'completed', conclusion: 'skipped' },
      { name: 'server-db (1)', status: 'completed', conclusion: 'failure' },
    ], 'failure')).toBe(true);
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'skipped' },
      { name: 'native-android', status: 'completed', conclusion: 'skipped' },
    ], 'cancelled')).toBe(false);
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'skipped' },
      { name: 'native-android', status: 'completed', conclusion: 'success' },
      { name: 'server-db (1)', status: 'completed', conclusion: 'failure' },
    ], 'failure')).toBe(false);
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'skipped' },
      { name: 'native-android', status: 'completed', conclusion: 'skipped' },
      { name: 'server-db (1)', status: 'completed', conclusion: 'cancelled' },
    ], 'failure')).toBe(false);
    expect(runMobileJobsHealthy([
      { name: 'scope', status: 'completed', conclusion: 'success' },
      { name: 'native-ios', status: 'completed', conclusion: 'failure' },
      { name: 'native-android', status: 'completed', conclusion: 'success' },
    ], 'failure')).toBe(false);
    expect(runMobileJobsHealthy([], 'failure')).toBe(false);
  });
});
