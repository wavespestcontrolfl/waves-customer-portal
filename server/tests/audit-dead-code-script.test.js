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

  test('classifies runtime-reached, worker_threads, ops helper, test-only, and zero-caller files accurately', () => {
    writeFile(tmp, 'server/index.js', "require('./services/live-svc');\nrequire('./services/worker-parent');\n");
    writeFile(tmp, 'server/services/live-svc.js', 'module.exports = { computeRoomScore: () => 1 };\n');
    writeFile(tmp, 'server/services/worker-parent.js', "const path = require('path');\nconst W = path.join(__dirname, 'worker-child.js');\nmodule.exports = { W };\n");
    writeFile(tmp, 'server/services/worker-child.js', 'module.exports = { ok: true };\n');
    writeFile(tmp, 'ops/agents/runner.js', "const cfg = require(server('services', 'ops-only-svc'));\nmodule.exports = { cfg, computeRoomScore: () => 2 };\n");
    writeFile(tmp, 'server/services/ops-only-svc.js', 'module.exports = { computeRoomScore: () => 2 };\n');
    writeFile(tmp, 'server/services/test-only-svc.js', 'module.exports = { unused: true };\n');
    writeFile(tmp, 'server/tests/test-only-svc.test.js', "require('../services/test-only-svc');\n");
    writeFile(tmp, 'server/services/zero-caller-svc.js', 'module.exports = { orphan: true };\n');

    const raw = execFileSync(process.execPath, [SCRIPT, '--json', '--root', tmp], { encoding: 'utf8' });
    const report = JSON.parse(raw);
    const svc = report.scopes.server_services;

    expect(svc.total).toBe(6);
    expect(svc.reached).toBe(4);
    expect(svc.live_reached).toBe(3);
    expect(svc.script_only.map((x) => x.file)).toEqual(['server/services/ops-only-svc.js']);
    expect(svc.zero_callers.map((x) => x.file)).toEqual(['server/services/zero-caller-svc.js']);
    expect(svc.test_only.map((x) => x.file)).toEqual(['server/services/test-only-svc.js']);

    const liveRaw = execFileSync(process.execPath, [SCRIPT, '--json', '--live-only', '--root', tmp], { encoding: 'utf8' });
    const liveReport = JSON.parse(liveRaw);
    expect(liveReport.live_only).toBe(true);
    expect(liveReport.scopes.server_services.reached).toBe(3);
    expect(liveReport.scopes.server_services.zero_callers.map((x) => x.file).sort()).toEqual([
      'server/services/ops-only-svc.js',
      'server/services/zero-caller-svc.js',
    ]);
    expect(report.duplicate_exports).toEqual([
      {
        symbol: 'computeRoomScore',
        count: 2,
        files: ['server/services/live-svc.js', 'server/services/ops-only-svc.js'],
      },
    ]);
  });
});
