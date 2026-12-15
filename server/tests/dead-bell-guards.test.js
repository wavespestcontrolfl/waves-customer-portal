'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  DEAD_BELL_BASELINE_REL,
  loadBellCatalog,
  loadBellCatalogFromSources,
  checkBellRegistryConsistency,
  checkDeadBellWiresInSource,
  checkDeadBellBaselineGrowth,
  reportDeadBellViolations,
  reportStaleDeadBellBaseline,
} = require('../../scripts/lib/dead-bell-guards');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('scripts/lib/dead-bell-guards (Rule 19: no-dead-bell-wire)', () => {
  const catalog = loadBellCatalog(REPO_ROOT);

  describe('AST catalog extraction parity with runtime exports', () => {
    test('matches live notification-bell-policy.js sets and TRIGGER_REGISTRY 1:1', () => {
      const bellPolicy = require('../services/notification-bell-policy');
      const { TRIGGER_REGISTRY } = require('../services/notification-triggers');

      expect([...catalog.triggerAllowlist].sort()).toEqual([...bellPolicy._private.TRIGGER_BELL_ALLOWLIST].sort());
      expect([...catalog.gatedTriggerAllowlist].sort()).toEqual([...bellPolicy._private.GATED_TRIGGER_BELL_ALLOWLIST].sort());
      expect([...catalog.triggerDenylist].sort()).toEqual([...bellPolicy._private.TRIGGER_BELL_DENYLIST].sort());
      expect([...catalog.categoryAllowlist].sort()).toEqual([...bellPolicy._private.CATEGORY_BELL_ALLOWLIST].sort());
      expect([...catalog.defaultOnCategories].sort()).toEqual([...bellPolicy.DEFAULT_ON_CATEGORIES].sort());
      expect([...catalog.overridableCategories].sort()).toEqual([...bellPolicy.OVERRIDABLE_CATEGORIES].sort());

      const runtimeEntries = Object.entries(TRIGGER_REGISTRY)
        .map(([k, v]) => [k, v.category || null])
        .sort(([a], [b]) => a.localeCompare(b));
      const astEntries = [...catalog.triggerRegistry.entries()]
        .sort(([a], [b]) => a.localeCompare(b));
      expect(astEntries).toEqual(runtimeEntries);
    });

    test('fails closed when policy or registry source has non-literal or unparseable syntax', () => {
      expect(() => loadBellCatalogFromSources('const broken = {', 'const TRIGGER_REGISTRY = {};')).toThrow(/Failed to parse/);
      expect(() => loadBellCatalogFromSources(
        `const TRIGGER_BELL_ALLOWLIST = new Set([dynKey]);
         const GATED_TRIGGER_BELL_ALLOWLIST = new Set([]);
         const TRIGGER_BELL_DENYLIST = new Set([]);
         const CATEGORY_BELL_ALLOWLIST = new Set(['new_lead']);
         const DEFAULT_ON_CATEGORIES = new Set([]);
         const OVERRIDABLE_CATEGORIES = ['alert'];`,
        `const TRIGGER_REGISTRY = { new_lead: { category: 'new_lead' } };`,
      )).toThrow(/Non-literal element/);
    });
  });

  describe('checkBellRegistryConsistency', () => {
    test('flags orphan allowlist triggers, un-overridable default-on categories, unknown registry categories, and stale baselines', () => {
      const badCatalog = {
        ...catalog,
        triggerAllowlist: new Set([...catalog.triggerAllowlist, 'ghost_trigger_key']),
        defaultOnCategories: new Set([...catalog.defaultOnCategories, 'unoverridable_cat']),
        triggerRegistry: new Map([...catalog.triggerRegistry, ['new_ghost_event', 'ghost_cat']]),
      };
      const problems = checkBellRegistryConsistency(badCatalog, { registryUnknownCategories: ['live_call_upset', 'live_call_next_step', 'already_fixed_key'] });
      expect(problems.map((p) => p.kind).sort()).toEqual([
        'orphan-allowlist-trigger',
        'registry-unknown-category',
        'stale-registry-baseline',
        'unoverridable-default-on-category',
      ]);
    });
  });

  describe('checkDeadBellWiresInSource hostile bypass matrix', () => {
    const f = 'server/services/sample-alert.js';
    const kinds = (src) => checkDeadBellWiresInSource(f, src, catalog).map((h) => h.kind);

    test.each([
      ['unknown literal triggerNotification', `triggerNotification('ghost_trigger', {});`, ['unknown-trigger-key']],
      ['dynamic template triggerNotification', 'triggerNotification(`email_${kind}`, {});', ['dynamic-trigger-key']],
      ['identifier triggerNotification (non-const)', `let k = 'new_lead'; triggerNotification(k, {});`, ['dynamic-trigger-key']],
      ['shadowed const triggerNotification', `const K = 'new_lead'; function run(K) { triggerNotification(K, {}); }`, ['dynamic-trigger-key']],
      ['spread args triggerNotification', `triggerNotification(...args);`, ['dynamic-trigger-key']],
      ['alias + .call unknown trigger', `const { triggerNotification: fire } = require('./notification-triggers'); fire.call(null, 'bad_key', {});`, ['unknown-trigger-key']],
      ['.apply dynamic trigger', `const nt = require('./notification-triggers'); nt.triggerNotification.apply(nt, args);`, ['dynamic-trigger-key']],
      ['.bind missing arg fails closed', `triggerNotification.bind(null);`, ['dynamic-trigger-key']],
      ['Reflect.apply unknown trigger', `Reflect.apply(triggerNotification, null, ['nope', {}]);`, ['unknown-trigger-key']],
      ['computed member unknown notifyAdmin category', `NotificationService['notifyAdmin']('Leads', 't', 'b');`, ['unknown-bell-category']],
      ['destructured from module identifier unknown category', `const { notifyAdmin: send } = NotificationService; send('Leads', 't', 'b');`, ['unknown-bell-category']],
      ['let alias to writeAdmin dynamic category', `let fn = NotificationService.writeAdmin; fn(cat, 't', 'b');`, ['dynamic-bell-category']],
      ['unknown metadata.triggerKey', `NotificationService.notifyAdmin('alert', 't', 'b', { metadata: { triggerKey: 'ghost_meta_key' } });`, ['unknown-meta-trigger-key']],
      ['dynamic bannerKind', `NotificationService.notifyAdmin('alert', 't', 'b', { bannerKind: dynKind });`, ['dynamic-meta-trigger-key']],
      ['silenced needs-you raiseAdminAlert on default-off category', `raiseAdminAlert('system', { area: 'System', severity: 'needs-you', who: 'person', action: 'check' }, { dedupeKey: 'k' });`, ['silenced-needs-you-bell']],
      ['unknown category + silenced needs-you raiseAdminAlert', `raiseAdminAlert('Leads', { area: 'Leads', severity: 'needs-you', who: 'person', action: 'check' }, { dedupeKey: 'k' });`, ['unknown-bell-category', 'silenced-needs-you-bell']],
      ['NotificationService.create admin unknown category', `NotificationService.create({ recipientType: 'admin', category: 'ghost_cat', title: 't' });`, ['unknown-bell-category']],
      ['NotificationService.create spread payload fails closed', `NotificationService.create({ ...payload });`, ['dynamic-bell-category']],
      ['NotificationService.create variable payload fails closed', `NotificationService.create(payload);`, ['dynamic-bell-category']],
      ['later spread overrides NotificationService.create category', `NotificationService.create({ recipientType: 'admin', category: 'alert', ...{ category: 'ghost_cat' } });`, ['unknown-bell-category']],
      ['later unresolved spread invalidates earlier category', `NotificationService.create({ recipientType: 'admin', category: 'alert', ...extra });`, ['dynamic-bell-category']],
      ['later spread over customer recipient triggers category check', `NotificationService.create({ recipientType: 'customer', category: 'ghost_cat', ...extra });`, ['dynamic-bell-category']],
      ['bannerKind alone does not satisfy bellAllowed', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { bannerKind: 'new_lead' });`, ['silenced-needs-you-bell']],
      ['denylisted metadata.triggerKey beats allowlisted category', `raiseAdminAlert('inbound_sms', { severity: 'needs-you', who: 'person' }, { metadata: { triggerKey: 'internal_admin_alert' } });`, ['silenced-needs-you-bell']],
      ['denylisted metadata.triggerKey beats bellDefault', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { bellDefault: true, metadata: { triggerKey: 'internal_admin_alert' } });`, ['silenced-needs-you-bell']],
      ['conditional metadata.triggerKey with denylisted branch fails closed', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { metadata: { triggerKey: ok ? 'new_lead' : 'internal_admin_alert' } });`, ['silenced-needs-you-bell']],
      ['conditional metadata.triggerKey with non-ringing neutral branch fails closed', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { metadata: { triggerKey: ok ? 'new_lead' : 'property_lookup_canary_failed' } });`, ['silenced-needs-you-bell']],
      ['referenced const alert spec still checked for silenced needs-you', `const spec = { severity: 'needs-you', who: 'person' }; raiseAdminAlert('system', spec, {});`, ['silenced-needs-you-bell']],
      ['unresolved parameter severity fails closed when default-off', `function emit(severity) { raiseAdminAlert('system', { severity, who: 'person' }, {}); }`, ['silenced-needs-you-bell']],
      ['unknown non-const alert spec fails closed when default-off', `raiseAdminAlert('system', buildSpec(), {});`, ['silenced-needs-you-bell']],
      ['partially bound raiseAdminAlert tracked at invocation', `const { raiseAdminAlert } = require('./admin-alert-compose'); const raiseSystem = raiseAdminAlert.bind(null, 'system'); raiseSystem({ severity: 'needs-you', who: 'person' }, {});`, ['silenced-needs-you-bell']],
      ['immediately invoked bound raiseAdminAlert checked', `raiseAdminAlert.bind(null, 'system')({ severity: 'needs-you', who: 'person' }, {});`, ['silenced-needs-you-bell']],
      ['unparseable syntax fails closed', `triggerNotification('new_lead', { ;`, ['parse-error']],
    ])('%s', (_name, src, expected) => {
      expect(kinds(src)).toEqual(expected);
    });

    test.each([
      ['registered literal triggerNotification', `triggerNotification('new_lead', { leadId: 1 });`],
      ['const string + ternary triggerNotification', `const A = 'new_lead'; triggerNotification(ok ? A : 'sms_reply', {});`],
      ['notifyAdmin known category', `NotificationService.notifyAdmin('alert', 'title', 'body');`],
      ['raiseAdminAlert needs-you with bell: true', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { bell: true });`],
      ['raiseAdminAlert needs-you with bellDefault: true', `raiseAdminAlert('system', { severity: 'needs-you', who: 'person' }, { bellDefault: true });`],
      ['raiseAdminAlert needs-you with contact: true', `raiseAdminAlert('alert', { severity: 'needs-you', who: 'person', contact: true }, {});`],
      ['raiseAdminAlert needs-you with promise: true', `raiseAdminAlert('alert', { severity: 'needs-you', who: 'person', promise: true }, {});`],
      ['raiseAdminAlert needs-you on default-on category', `raiseAdminAlert('schedule_conflict', { severity: 'needs-you', who: 'person' }, {});`],
      ['raiseAdminAlert needs-you on allowlisted category', `raiseAdminAlert('inbound_sms', { severity: 'needs-you', who: 'person' }, {});`],
      ['raiseAdminAlert needs-you routed to claude', `raiseAdminAlert('system', { severity: 'needs-you', who: 'claude' }, {});`],
      ['raiseAdminAlert unresolved severity routed to claude', `function emit(severity) { raiseAdminAlert('system', { severity, who: 'claude' }, {}); }`],
      ['raiseAdminAlert conditional triggerKey where every branch rings', `raiseAdminAlert('inbound_sms', { severity: 'needs-you', who: 'person' }, { metadata: { triggerKey: ok ? 'new_lead' : 'property_lookup_canary_failed' } });`],
      ['raiseAdminAlert needs-you explicitly muted with bell: false', `raiseAdminAlert('billing', { severity: 'needs-you', who: 'person' }, { bell: false });`],
      ['raiseAdminAlert needs-you explicitly activity feed', `raiseAdminAlert('billing', { severity: 'needs-you', who: 'person' }, { metadata: { feed: 'activity' } });`],
      ['NotificationService.create customer recipient ignored', `NotificationService.create({ recipientType: 'customer', category: dynCat, title: 't' });`],
      ['unrelated object create ignored', `const svc = { create: () => null }; svc.create(payload);`],
    ])('allows valid shape: %s', (_name, src) => {
      expect(kinds(src)).toEqual([]);
    });
  });

  describe('shrink-only baseline and stale-cap enforcement', () => {
    test('blocks new violations, parse errors, stale caps, invalid caps, and baseline growth', () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const baseline = {
          registryUnknownCategories: ['live_call_upset'],
          files: {
            'server/services/a.js': { 'unknown-bell-category': 1 },
            'server/services/zero.js': { 'unknown-bell-category': 0 },
          },
        };
        const scanned = {};
        expect(reportDeadBellViolations('server/services/a.js', `NotificationService.notifyAdmin('bad', 't', 'b');`, catalog, baseline, scanned)).toBe(0);
        expect(reportDeadBellViolations('server/services/a.js', `NotificationService.notifyAdmin('bad1', 't', 'b'); NotificationService.notifyAdmin('bad2', 't', 'b');`, catalog, baseline)).toBe(1);
        expect(reportDeadBellViolations('server/services/a.js', `NotificationService.notifyAdmin( ;`, catalog, baseline)).toBe(1);
        // zero.js has invalid cap 0, and if a.js drops from 1 -> 0 it flags stale cap
        expect(reportStaleDeadBellBaseline(baseline, {})).toBe(2);
      } finally {
        spy.mockRestore();
      }

      const growth = checkDeadBellBaselineGrowth(
        { registryUnknownCategories: ['live_call_upset'], files: { 'server/services/a.js': { 'unknown-bell-category': 1 } } },
        {
          registryUnknownCategories: ['live_call_upset', 'new_dead_reg'],
          files: {
            'server/services/a.js': { 'unknown-bell-category': 2 },
            'server/services/b.js': { 'dynamic-trigger-key': 1 },
          },
        },
      );
      expect(growth).toHaveLength(3);
    });

    test('check-ai-fences blocks increasing dead-bell-wire-baseline.json in git diff', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-bell-fence-'));
      const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
      const git = (...args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        git('init', '-b', 'main');
        git('config', 'user.email', 'test@example.com');
        git('config', 'user.name', 'Test');
        const basePath = path.join(tmp, DEAD_BELL_BASELINE_REL);
        fs.mkdirSync(path.dirname(basePath), { recursive: true });
        fs.writeFileSync(basePath, JSON.stringify({ registryUnknownCategories: [], files: { 'server/services/a.js': { 'unknown-bell-category': 1 } } }) + '\n');
        git('add', '.');
        git('commit', '-m', 'base');
        git('checkout', '-b', 'feat/bump-dead-bell');
        fs.writeFileSync(basePath, JSON.stringify({ registryUnknownCategories: [], files: { 'server/services/a.js': { 'unknown-bell-category': 2 } } }) + '\n');
        git('add', '.');
        git('commit', '-m', 'bump');

        const res = runAiFenceChecks({ cwd: tmp, baseRef: 'main', headRef: 'HEAD', env: cleanEnv });
        expect(res.ok).toBe(false);
        expect(res.baselineErrors.some((e) => e.includes('deadBell[server/services/a.js.unknown-bell-category]'))).toBe(true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
