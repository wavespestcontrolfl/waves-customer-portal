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
