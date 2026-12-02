const {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  extractIndexAllowlistPrefixes,
  extractRouterAllowedSuffixes,
  mergeSurfaceMaps,
  findContractTouchViolations,
} = require('../../scripts/check-public-contract-touch');

describe('check-public-contract-touch', () => {
  const allowlist = {
    mounts: [
      { router: 'server/index.js', mount: '/', routes: ['USE /api/estimates (darkEstimateRoutePreGuard#1)', 'USE /api/public/track'] },
      { router: 'server/routes/estimate-public.js', mount: '/api/estimates' },
      { router: 'server/routes/receipt-v2.js', mount: '/api/receipt' },
      { router: 'server/routes/auth.js', mount: '/api/auth', routes: ['POST /api/auth/login'] },
    ],
  };
  const files = {
    'server/index.js': [
      "const adminRouter = require('./routes/admin-only');",
      "const estGuard = require('./middleware/est-guard');",
      "app.use('/api/admin', adminRouter);",
      "app.use('/api/public/track', require('./middleware/track-public-preparser').trackPublicPreparser);",
      "app.use('/api/estimates', estGuard);",
    ].join('\n'),
    'server/routes/admin-only.js': 'router.get("/", fn);',
    'server/middleware/track-public-preparser.js': 'module.exports = { trackPublicPreparser: (req, res, next) => next() };',
    'server/middleware/est-guard.js': 'module.exports = (req, res, next) => next();',
    'server/routes/estimate-public.js': "const svc = require('../services/estimate-helper');\nconst eng = require('../services/pricing-engine');",
    'server/services/estimate-helper.js': 'module.exports = {};',
    'server/services/pricing-engine/index.js': 'module.exports = {};',
    'server/routes/receipt-v2.js': 'module.exports = {};',
    'server/routes/auth.js': 'module.exports = {};',
  };
  const watched = buildPublicSurfaceMap(
    allowlist,
    (p) => files[p] || '',
    (p) => Object.prototype.hasOwnProperty.call(files, p),
  );
  const filterOpts = {
    indexPrefixes: extractIndexAllowlistPrefixes(allowlist),
    routerAllowed: extractRouterAllowedSuffixes(allowlist),
  };

  test('tracks allowlisted routes, directory/index.js requires, and only allowlisted public guards in server/index.js', () => {
    expect(watched.has('server/index.js')).toBe(true);
    expect(watched.has('server/routes/estimate-public.js')).toBe(true);
    expect(watched.has('server/services/estimate-helper.js')).toBe(true);
    expect(watched.has('server/services/pricing-engine/index.js')).toBe(true);
    expect(watched.has('server/services/pricing-engine')).toBe(false);
    expect(watched.has('server/routes/admin-only.js')).toBe(false);
    expect(watched.has('server/middleware/track-public-preparser.js')).toBe(true);
    expect(watched.has('server/middleware/est-guard.js')).toBe(true);

    const guardSwap = findContractTouchViolations(
      ['server/index.js'],
      () => 'app.use("/api/estimates", estimatePublicRoutes.darkEstimateRoutePreGuard);',
      () => 'app.use("/api/estimates", estimatePublicRoutes.otherGuard);',
      watched,
      filterOpts,
    );
    expect(guardSwap).toHaveLength(1);
    expect(guardSwap[0].sample).toContain('route middleware/handlers changed');

    const reorderHits = findContractTouchViolations(
      ['server/index.js'],
      () => 'app.use("/api/estimates", darkGuard, limiter, handler);',
      () => 'app.use("/api/estimates", limiter, darkGuard, handler);',
      watched,
      filterOpts,
    );
    expect(reorderHits).toHaveLength(1);
    expect(reorderHits[0].sample).toContain('route middleware/handlers changed');

    const pathlessUseDrop = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      () => 'router.use(noStore);\nrouter.get("/:token", handler);',
      () => 'router.get("/:token", handler);',
      watched,
      filterOpts,
    );
    expect(pathlessUseDrop).toHaveLength(1);
    expect(pathlessUseDrop[0].sample).toContain('USE /#1: route removed');

    const mixedAuthRouterOpts = {
      indexPrefixes: filterOpts.indexPrefixes,
      routerAllowed: new Map([['server/routes/receipt-v2.js', new Set(['/:token'])]]),
    };
    const routerWideAuthAdd = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      () => 'router.use(noStore);\nrouter.get("/:token", handler);',
      () => 'router.use(noStore);\nrouter.use(authenticate);\nrouter.get("/:token", handler);',
      watched,
      mixedAuthRouterOpts,
    );
    expect(routerWideAuthAdd).toHaveLength(1);
    expect(routerWideAuthAdd[0].sample).toContain('USE /#2: route added');

    const adminSubUse = findContractTouchViolations(
      ['server/routes/receipt-v2.js'],
      () => 'router.get("/:token", handler);',
      () => 'router.use("/admin", authenticate);\nrouter.get("/:token", handler);',
      watched,
      mixedAuthRouterOpts,
    );
    expect(adminSubUse).toEqual([]);

    const adminMount = findContractTouchViolations(
      ['server/index.js'],
      () => 'app.use("/api/estimates", guard);',
      () => 'app.use("/api/estimates", guard);\napp.use("/api/admin/new-tab", adminAuth, handler);',
      watched,
      filterOpts,
    );
    expect(adminMount).toEqual([]);

    const arrayGuard = findContractTouchViolations(
      ['server/index.js'],
      () => 'app.use(["/api/estimates", "/api/other"], (req, res) => { if (!GATE_A) return res.status(404).json({ ok: false }); });',
      () => 'app.use(["/api/estimates", "/api/other"], (req, res) => { if (!GATE_B) return res.status(404).json({ ok: false }); });',
      watched,
      filterOpts,
    );
    expect(arrayGuard).toHaveLength(1);
    expect(arrayGuard[0].sample).toContain('USE /api/estimates#1');

    const authedRouteInMixedRouter = findContractTouchViolations(
      ['server/routes/auth.js'],
      () => 'router.get("/me", authenticate, (req, res) => res.json({ user: 1 }));',
      () => 'router.get("/me", authenticate, (req, res) => res.json({ customer: 1 }));',
      watched,
      filterOpts,
    );
    expect(authedRouteInMixedRouter).toEqual([]);
  });

  test('blocks deleting contracts doc alongside route changes and detects array/literal routes', () => {
    const deletedDoc = findContractTouchViolations(
      ['server/routes/receipt-v2.js', CONTRACTS_DOC],
      () => 'router.get("/:token", (req, res) => res.json({ ok: true }));',
      () => 'router.get("/:token", (req, res) => res.json({ changed: true }));',
      watched,
      filterOpts,
      false,
    );
    expect(deletedDoc).toHaveLength(1);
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
