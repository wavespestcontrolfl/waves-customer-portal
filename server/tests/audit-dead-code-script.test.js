const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '../../scripts/audit-dead-code.mjs');

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

describe('scripts/audit-dead-code.mjs', () => {
  let tmp;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-dead-code-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('classifies runtime-reached, SEO worker, dynamic loader, ops helper, test-only, and zero-caller files accurately', () => {
    writeFile(tmp, 'server/index.js', "require('./services/live-svc');\nrequire('./services/worker-parent');\n");
    writeFile(tmp, 'server/scripts/run-seo-pipeline-worker.js', "require('../services/seo-worker-only-svc');\n");
    writeFile(tmp, 'server/services/seo-worker-only-svc.js', 'module.exports = { seo: true };\n');
    writeFile(tmp, 'server/services/live-svc.js', 'module.exports = { computeRoomScore: () => 1 };\n');
    writeFile(tmp, 'server/services/worker-parent.js', "const path = require('path');\nconst W = path.join(__dirname, 'worker-child.js');\nmodule.exports = { W };\n");
    writeFile(tmp, 'server/services/worker-child.js', 'module.exports = { ok: true };\n');
    writeFile(tmp, 'server/services/dead-loader.js', "module.exports = (k) => require(`./dyn-dead/${k}`);\n");
    writeFile(tmp, 'server/services/dyn-dead/orphan-dyn.js', 'module.exports = { dead: true };\n');
    writeFile(tmp, 'ops/agents/runner.js', "const cfg = require(server('services', 'ops-only-svc'));\nmodule.exports = { cfg, computeRoomScore: () => 2 };\n");
    writeFile(tmp, 'server/services/ops-only-svc.js', 'module.exports = { computeRoomScore: () => 2 };\n');
    writeFile(tmp, 'server/services/test-only-svc.js', 'module.exports = { unused: true };\n');
    writeFile(tmp, 'server/tests/test-only-svc.test.js', "require('../services/test-only-svc');\n");
    writeFile(tmp, 'server/services/zero-caller-svc.js', 'module.exports = { orphan: true };\n');

    const raw = execFileSync(process.execPath, [SCRIPT, '--json', '--root', tmp], { encoding: 'utf8' });
    const report = JSON.parse(raw);
    const svc = report.scopes.server_services;

    expect(svc.total).toBe(9);
    expect(svc.reached).toBe(5);
    expect(svc.live_reached).toBe(4);
    expect(svc.script_only.map((x) => x.file)).toEqual(['server/services/ops-only-svc.js']);
    expect(svc.zero_callers.map((x) => x.file).sort()).toEqual([
      'server/services/dead-loader.js',
      'server/services/dyn-dead/orphan-dyn.js',
      'server/services/zero-caller-svc.js',
    ]);
    expect(svc.test_only.map((x) => x.file)).toEqual(['server/services/test-only-svc.js']);

    // --live-only keeps script_only distinct from zero_callers and scopes duplicate_exports to live runtime
    const liveRaw = execFileSync(process.execPath, [SCRIPT, '--json', '--live-only', '--root', tmp], { encoding: 'utf8' });
    const liveReport = JSON.parse(liveRaw);
    expect(liveReport.live_only).toBe(true);
    expect(liveReport.scopes.server_services.live_reached).toBe(4);
    expect(liveReport.scopes.server_services.script_only.map((x) => x.file)).toEqual(['server/services/ops-only-svc.js']);
    expect(liveReport.scopes.server_services.zero_callers.map((x) => x.file)).not.toContain('server/services/ops-only-svc.js');
    expect(liveReport.duplicate_exports).toEqual([]);
    expect(report.duplicate_exports).toEqual([
      {
        symbol: 'computeRoomScore',
        count: 2,
        files: ['server/services/live-svc.js', 'server/services/ops-only-svc.js'],
      },
    ]);
  });

  test('resolves declared dynamic registry targets without masking unregistered siblings and marks wildcard loaders dynamic_uncertain', () => {
    writeFile(tmp, 'server/index.js', "require('./services/reg/registry');\nrequire('./services/wild/loader');\n");
    writeFile(tmp, 'server/services/reg/registry.js', "const MODS = ['registered-tool'];\nmodule.exports = MODS.map((m) => require(`./${m}`));\n");
    writeFile(tmp, 'server/services/reg/registered-tool.js', 'module.exports = { ok: true };\n');
    writeFile(tmp, 'server/services/reg/unregistered-dead.js', 'module.exports = { dead: true };\n');
    writeFile(tmp, 'server/services/wild/loader.js', "const DEFAULT_KEY = 'vendor-a';\nmodule.exports = (k) => require(`./adapters/${k || DEFAULT_KEY}`);\n");
    writeFile(tmp, 'server/services/wild/adapters/vendor-a.js', 'module.exports = { vendor: true };\n');
    writeFile(tmp, 'server/services/wild/adapters/vendor-b.js', 'module.exports = { vendor: true };\n');

    const raw = execFileSync(process.execPath, [SCRIPT, '--json', '--root', tmp], { encoding: 'utf8' });
    const svc = JSON.parse(raw).scopes.server_services;
    expect(svc.live_reached).toBe(3); // registry, registered-tool, wild/loader
    expect(svc.zero_callers.map((x) => x.file)).toEqual(['server/services/reg/unregistered-dead.js']);
    expect(svc.dynamic_uncertain.map((x) => x.file).sort()).toEqual([
      'server/services/wild/adapters/vendor-a.js',
      'server/services/wild/adapters/vendor-b.js',
    ]);
  });
});
