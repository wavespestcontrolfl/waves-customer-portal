const {
  CONTRACTS_DOC,
  buildPublicSurfaceMap,
  parseAddedRemovedDiffLines,
  findContractTouchViolations,
} = require('../../scripts/check-public-contract-touch');

describe('check-public-contract-touch', () => {
  const allowlist = {
    mounts: [
      { router: 'server/index.js' },
      { router: 'server/routes/estimate-public.js' },
    ],
  };
  const files = {
    'server/index.js': "require('./routes/admin-only');",
    'server/routes/admin-only.js': 'router.get("/", fn);',
    'server/routes/estimate-public.js': "const svc = require('../services/estimate-helper');",
    'server/services/estimate-helper.js': 'module.exports = {};',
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

  test('blocks when GATE_*, error code, status(4xx/5xx), or json payload changes without contract doc update', () => {
    const diff = [
      '+++ b/server/services/estimate-helper.js',
      "+  if (err) return res.status(409).json({ code: 'SLOT_TAKEN' });",
    ].join('\n');
    const hits = findContractTouchViolations(
      ['server/services/estimate-helper.js'],
      parseAddedRemovedDiffLines(diff),
      watched,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].owners).toEqual(['server/routes/estimate-public.js']);
  });

  test('passes when docs/public-route-contracts.md is updated in the same change', () => {
    const diff = [
      '+++ b/server/routes/estimate-public.js',
      '+  if (!GATE_NEW_THING) return res.status(404).json({ ok: false });',
    ].join('\n');
    const hits = findContractTouchViolations(
      ['server/routes/estimate-public.js', CONTRACTS_DOC],
      parseAddedRemovedDiffLines(diff),
      watched,
    );
    expect(hits).toEqual([]);
  });
});
