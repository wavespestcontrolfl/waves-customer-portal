const {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  mergeSurfaceMaps,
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

  test('blocks when nested multiline .json() key path changes or when one endpoint drops a GATE_* still used elsewhere in file', () => {
    const base = {
      'server/routes/receipt-v2.js': [
        'router.get("/:token", (req, res) => {',
        '  if (!GATE_A) return res.status(404).json({ ok: false });',
        '  return res.json({',
        '    ok: true,',
        '    data: { invoice: 1 },',
        '  });',
        '});',
        'router.post("/:token", (req, res) => {',
        '  if (!GATE_A) return res.status(404).json({ ok: false });',
        '  return res.json({ ok: true });',
        '});',
      ].join('\n'),
    };
    const head = {
      'server/routes/receipt-v2.js': [
        'router.get("/:token", (req, res) => {',
        '  return res.json({',
        '    ok: true,',
        '    data: { receipt: 1 },',
        '  });',
        '});',
        'router.post("/:token", (req, res) => {',
        '  if (!GATE_A) return res.status(404).json({ ok: false });',
        '  return res.json({ ok: true });',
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
    expect(hits[0].sample).toContain('GET /:token#1:');
    expect(hits[0].sample).toContain('GATE_* reads changed');
    expect(hits[0].sample).toContain('.json() response keys changed');
  });

  test('blocks deleted public routers when contract doc is unchanged and passes when contract doc updates', () => {
    const baseSurface = buildPublicSurfaceMap(
      { mounts: [{ router: 'server/routes/old-public.js' }] },
      () => '',
      () => false,
    );
    const merged = mergeSurfaceMaps(baseSurface, watched);
    const deletedHits = findContractTouchViolations(
      ['server/routes/old-public.js'],
      () => 'router.get("/", (req, res) => res.json({ ok: true }));',
      () => '',
      merged,
    );
    expect(deletedHits).toHaveLength(1);

    expect(findContractTouchViolations(
      ['server/routes/old-public.js', CONTRACTS_DOC],
      () => 'router.get("/", (req, res) => res.json({ ok: true }));',
      () => '',
      merged,
    )).toEqual([]);
  });
});
