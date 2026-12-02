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
    'server/routes/estimate-public.js': "const svc = require('../services/estimate-helper');\nconst eng = require('../services/pricing-engine');",
    'server/services/estimate-helper.js': 'module.exports = {};',
    'server/services/pricing-engine/index.js': 'module.exports = {};',
    'server/routes/receipt-v2.js': 'module.exports = {};',
  };
  const watched = buildPublicSurfaceMap(
    allowlist,
    (p) => files[p] || '',
    (p) => Object.prototype.hasOwnProperty.call(files, p),
  );

  test('tracks public routes and their direct requires (including directory/index.js) while excluding server/index.js', () => {
    expect(watched.has('server/index.js')).toBe(false);
    expect(watched.has('server/routes/estimate-public.js')).toBe(true);
    expect(watched.has('server/services/estimate-helper.js')).toBe(true);
    expect(watched.has('server/services/pricing-engine/index.js')).toBe(true);
    expect(watched.has('server/services/pricing-engine')).toBe(false);
    expect(watched.has('server/routes/admin-only.js')).toBe(false);
  });

  test('ignores req.get("Origin") header reads while detecting actual Express route registrations', () => {
    const originHeaderHits = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      () => 'router.get("/:token", (req, res) => res.json({ ok: true }));',
      () => 'router.get("/:token", (req, res) => { const o = req.get("Origin"); return res.json({ ok: true }); });',
      watched,
    );
    expect(originHeaderHits).toEqual([]);

    const hits = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      () => 'router.get("/:token", handler);',
      () => 'router.get("/:token", handler);\nrouter.post("/:token/confirm", confirmHandler);',
      watched,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].sample).toContain('POST /:token/confirm#1: route added');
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
