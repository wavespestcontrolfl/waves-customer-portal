'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  PRELAUNCH_BASELINE_REL,
  emptyScanned,
  checkDirectVisitStatusInSource,
  checkDuplicateStopDurationsInSource,
  checkClientUiHygieneInSource,
  reportPrelaunchFenceViolations,
  reportStalePrelaunchFenceBaseline,
  checkPrelaunchFenceBaselineGrowth,
} = require('../../scripts/lib/prelaunch-fences');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');

const statusKinds = (src, rel = 'server/services/example.js') => checkDirectVisitStatusInSource(rel, src).map((h) => h.kind);
const durationKinds = (src, rel = 'server/services/example.js') => checkDuplicateStopDurationsInSource(rel, src).map((h) => h.kind);
const clientKinds = (src, rel = 'client/src/pages/admin/Example.jsx') => checkClientUiHygieneInSource(rel, src).map((h) => h.kind);

describe('scripts/lib/prelaunch-fences (Rules 22–24)', () => {
  describe('Rule 22: no-direct-visit-status', () => {
    test.each([
      ['direct literal status update', `await db('scheduled_services').where({ id }).update({ status: 'completed' });`, ['direct-status-update']],
      ['two-arg knex status update', `await trx('scheduled_services').where({ id }).update('status', 'cancelled');`, ['direct-status-update']],
      ['onConflict().merge() with status', `await db('scheduled_services').insert(row).onConflict('id').merge({ status: 'scheduled' });`, ['direct-status-update']],
      ['raw SQL UPDATE scheduled_services SET status', `await db.raw("UPDATE scheduled_services SET status = 'completed' WHERE id = ?", [id]);`, ['raw-sql-status-update']],
      ['raw SQL multi-col SET (status, notes)', `await db.raw("UPDATE scheduled_services SET (status, internal_notes) = (?, ?) WHERE id = ?", [s, n, id]);`, ['raw-sql-status-update']],
      ['uppercase raw SQL UPDATE SCHEDULED_SERVICES SET STATUS', `await db.raw("UPDATE SCHEDULED_SERVICES SET STATUS = 'completed' WHERE id = ?", [id]);`, ['raw-sql-status-update']],
      ['unparseable syntax fails closed', `await db('scheduled_services').update({ status: ;`, ['parse-error']],
    ])('flags %s', (_name, src, expected) => {
      expect(statusKinds(src)).toEqual(expected);
    });

    test.each([
      ['non-status scheduled_services update', `await db('scheduled_services').where({ id }).update({ internal_notes: 'ok', route_order: 2 });`, 'server/services/example.js'],
      ['different table status update', `await db('invoices').where({ id }).update({ status: 'paid' });`, 'server/services/example.js'],
      ['raw SQL status only in WHERE clause', `await db.raw("UPDATE scheduled_services SET internal_notes = ? WHERE status = 'scheduled'", ['ok']);`, 'server/services/example.js'],
      ['raw SQL billing_status column not status', `await db.raw("UPDATE scheduled_services SET billing_status = 'billed' WHERE id = ?", [id]);`, 'server/services/example.js'],
      ['tests/migrations exempt', `await db('scheduled_services').update({ status: 'completed' });`, 'server/tests/foo.test.js'],
    ])('allows %s', (_name, src, rel) => {
      expect(statusKinds(src, rel)).toEqual([]);
    });
  });

  describe('Rule 23: no-duplicate-stop-durations', () => {
    test.each([
      ['duplicate PLANNING_MINUTES literal', `const PLANNING_MINUTES = { recurringPest: 25, recurringLawn: 20 };`, ['duplicate-duration-table']],
      ['duplicate Object.freeze SERVICE_TIME_STANDARDS', `const SERVICE_TIME_STANDARDS = Object.freeze({ quarterlyPest: { planMinutes: 25, workMinutes: 25 } });`, ['duplicate-duration-table']],
      ['renamed duplicate recurring pest/lawn map', `const STOP_MINS = { recurringPest: 25, recurringLawn: 20 };`, ['duplicate-duration-table']],
      ['duplicate map using lawnSpot and oneTimePest', `const durations = { lawnSpot: 15, oneTimePest: 40 };`, ['duplicate-duration-table']],
      ['admin-only pest floor constant', `const ADMIN_RECURRING_PEST_MINUTES = 33;`, ['admin-duration-floor']],
      ['admin-only lawn floor constant', `const ADMIN_LAWN_MINUTES = 32;`, ['admin-duration-floor']],
    ])('flags %s', (_name, src, expected) => {
      expect(durationKinds(src)).toEqual(expected);
    });

    test.each([
      ['importing canonical PLANNING_MINUTES', `const { PLANNING_MINUTES } = require('./scheduling/service-time-standards');`, 'server/services/example.js'],
      ['canonical file itself', `const PLANNING_MINUTES = Object.freeze({ recurringPest: 25, recurringLawn: 20 });`, 'server/services/scheduling/service-time-standards.js'],
      ['ADMIN_DAY_END_MINUTES boundary allowed', `const ADMIN_DAY_END_MINUTES = 1200;`, 'server/services/scheduling/window-rules.js'],
      ['single non-numeric key ignored', `const flags = { recurringLawn: true, quarterlyPest: false };`, 'server/services/example.js'],
    ])('allows %s', (_name, src, rel) => {
      expect(durationKinds(src, rel)).toEqual([]);
    });
  });

  describe('Rule 24: client-ui-hygiene', () => {
    test.each([
      ['window.confirm', `if (!window.confirm('Delete?')) return;`, 'client/src/pages/admin/X.jsx', ['browser-popup']],
      ['window.alert', `window.alert('Failed');`, 'client/src/components/tech/X.jsx', ['browser-popup']],
      ['window.prompt', `const v = window.prompt('Why?');`, 'client/src/lib/x.js', ['browser-popup']],
      ['globalThis.confirm', `globalThis.confirm('Sure?');`, 'client/src/pages/tech/X.jsx', ['browser-popup']],
      ['computed window["confirm"] bracket call', `window['confirm']('Delete?'); globalThis["alert"]('Failed');`, 'client/src/pages/admin/X.jsx', ['browser-popup', 'browser-popup']],
      ['unshadowed bare confirm()', `if (!confirm('Remove?')) return;`, 'client/src/pages/admin/X.jsx', ['browser-popup']],
      ['raw hex in admin JSX', `const s = { color: '#18181b', bg: '#fff' };`, 'client/src/pages/admin/X.jsx', ['raw-hex-color', 'raw-hex-color']],
      ['raw hex in tech template literal', 'const s = `1px solid #a32d2d`;', 'client/src/components/tech/X.jsx', ['raw-hex-color']],
      ['unparseable client file fails closed', `const x = window.confirm(;`, 'client/src/pages/admin/X.jsx', ['parse-error']],
    ])('flags %s', (_name, src, rel, expected) => {
      expect(clientKinds(src, rel)).toEqual(expected);
    });

    test.each([
      ['shadowed useConfirmDialog confirm()', `function Page() { const [confirm, dlg] = useConfirmDialog(); return () => confirm('Delete?'); }`, 'client/src/pages/admin/X.jsx'],
      ['parameter-injected confirm()', `export function run(confirm) { return confirm('Continue?'); }`, 'client/src/lib/x.js'],
      ['commented window.confirm ignored', `// replaced window.confirm('old')\nexport const ok = true;`, 'client/src/pages/tech/X.jsx'],
      ['hex outside admin/field scope (customer/lib)', `const brand = '#fde047';`, 'client/src/lib/service-colors.js'],
      ['SVG data URI skipped', `const img = 'data:image/svg+xml,<svg fill="#fff"/>';`, 'client/src/pages/admin/X.jsx'],
      ['anchor hash skipped', `const href = '#section-123';`, 'client/src/pages/admin/X.jsx'],
    ])('allows %s', (_name, src, rel) => {
      expect(clientKinds(src, rel)).toEqual([]);
    });
  });

  test('enforces shrink-only baselines, stale caps, and git diff growth block', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const baseline = {
        directVisitStatus: { 'server/services/a.js': { 'direct-status-update': 1 } },
        duplicateStopDurations: {},
        clientUiHygiene: {
          'client/src/pages/tech/A.jsx': { 'browser-popup': 1 },
          'client/src/pages/admin/Bad.jsx': { 'raw-hex-color': 0 },
        },
      };
      const scanned = emptyScanned();
      expect(reportPrelaunchFenceViolations('server/services/a.js', `await db('scheduled_services').update({ status: 'completed' });`, baseline, scanned)).toBe(0);
      expect(reportPrelaunchFenceViolations('client/src/pages/tech/A.jsx', `window.confirm('1'); window.confirm('2');`, baseline)).toBe(1);
      // directVisitStatus enforces strict stale caps (1) + clientUiHygiene rejects invalid cap 0 (1), while allowing improved client counts without breaking sibling UI PRs.
      expect(reportStalePrelaunchFenceBaseline(baseline, emptyScanned())).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const growth = checkPrelaunchFenceBaselineGrowth(
      { directVisitStatus: { 'server/services/a.js': { 'direct-status-update': 1 } }, duplicateStopDurations: {}, clientUiHygiene: {} },
      { directVisitStatus: { 'server/services/a.js': { 'direct-status-update': 2 } }, duplicateStopDurations: {}, clientUiHygiene: { 'client/src/pages/admin/B.jsx': { 'browser-popup': 1 } } },
    );
    expect(growth).toHaveLength(2);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prelaunch-fence-'));
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      git('init', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      const basePath = path.join(tmp, PRELAUNCH_BASELINE_REL);
      fs.mkdirSync(path.dirname(basePath), { recursive: true });
      fs.writeFileSync(basePath, JSON.stringify({ directVisitStatus: { 'server/services/a.js': { 'direct-status-update': 1 } }, duplicateStopDurations: {}, clientUiHygiene: {} }) + '\n');
      git('add', '.');
      git('commit', '-m', 'base');
      git('checkout', '-b', 'feat/bump-prelaunch');
      fs.writeFileSync(basePath, JSON.stringify({ directVisitStatus: { 'server/services/a.js': { 'direct-status-update': 2 } }, duplicateStopDurations: {}, clientUiHygiene: {} }) + '\n');
      git('add', '.');
      git('commit', '-m', 'bump');

      const res = runAiFenceChecks({ cwd: tmp, baseRef: 'main', headRef: 'HEAD', env: cleanEnv });
      expect(res.ok).toBe(false);
      expect(res.baselineErrors.some((e) => e.includes('prelaunchFence.directVisitStatus[server/services/a.js.direct-status-update]'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
