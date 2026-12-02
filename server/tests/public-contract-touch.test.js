const {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  findContractTouchViolations,
} = require('../../scripts/check-public-contract-touch');

describe('check-public-contract-touch', () => {
  const allowlist = {
    mounts: [
      { router: 'server/index.js' },
      { router: 'server/routes/estimate-public.js' },
      { router: 'server/routes/receipt-v2.js' },
    ],
  };
  const files = {
    'server/index.js': "require('./routes/admin-only');",
    'server/routes/admin-only.js': 'router.get("/", fn);',
    'server/routes/estimate-public.js': "const svc = require('../services/estimate-helper');",
    'server/services/estimate-helper.js': 'module.exports = {};',
    'server/routes/receipt-v2.js': 'module.exports = {};',
  };
  const watched = buildPublicSurfaceMap(
    allowlist,
    (p) => files[p] || '',
    (p) => Object.prototype.hasOwnProperty.call(files, p),
  );

  test('tracks public routes and their direct requires while excluding server/index.js requires', () => {
    expect(watched.has('server/routes/estimate-public.js')).toBe(true);
    expect(watched.has('server/services/estimate-helper.js')).toBe(true);
    expect(watched.has('server/routes/admin-only.js')).toBe(false);
  });

  test('blocks when GATE_*, error code, status(4xx/5xx), or multiline .json() payload keys change without contract doc update', () => {
    const base = {
      'server/routes/receipt-v2.js': [
        'router.get("/:token", (req, res) => {',
        '  return res.json({',
        '    ok: true,',
        '    invoice: { id: 1 },',
        '  });',
        '});',
      ].join('\n'),
    };
    const head = {
      'server/routes/receipt-v2.js': [
        'router.get("/:token", (req, res) => {',
        '  return res.json({',
        '    ok: true,',
        '    receipt: { id: 1 },',
        '  });',
        '});',
      ].join('\n'),
    };
    const hits = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      (p) => base[p] || '',
      (p) => head[p] || '',
      watched,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].owners).toEqual(['server/routes/receipt-v2.js']);
    expect(hits[0].sample).toContain('.json() response keys changed');
  });

  test('passes when docs/public-route-contracts.md is updated or only non-contract code changes', () => {
    const base = {
      'server/services/estimate-helper.js': 'function run() { return 1; }',
    };
    const headChanged = {
      'server/services/estimate-helper.js': "function run(res) { if (!GATE_X) return res.status(404).json({ code: 'NOT_FOUND' }); }",
    };
    const headSafe = {
      'server/services/estimate-helper.js': 'function run() { return 2; }',
    };
    expect(findContractTouchViolations(
      ['server/services/estimate-helper.js', CONTRACTS_DOC],
      (p) => base[p] || '',
      (p) => headChanged[p] || '',
      watched,
    )).toEqual([]);
    expect(findContractTouchViolations(
      ['server/services/estimate-helper.js'],
      (p) => base[p] || '',
      (p) => headSafe[p] || '',
      watched,
    )).toEqual([]);
  });
});
