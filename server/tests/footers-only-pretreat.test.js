'use strict';
// A pre-treat of footers only (owner 2026-12-28, "These prices are fine"): priced by its gallons, and never shown as slab square feet.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const path = require('path');
const esbuild = require('esbuild');
const { footerJob } = require('../../shared/estimate-termite-scope.cjs');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { buildEstimateScopeSummary } = require('../services/estimate-email-scope');
const { resolvePretreatEstimateJob } = require('../services/pretreat-estimate-job');

const PRESLAB = 'pre_slab_termiticide';
const PROFILE = { homeSqFt: 2400, stories: 1, lotSqFt: 9000, slabSqFt: 2400 };
const priced = (preslabFooters, preslabProductKey, more = {}) => {
  const input = translateV2CallToV1Input(PROFILE, ['PRESLAB'], {
    preslabFooters, preslabProductKey, preslabLabelConfirmed: true, bifenthrinLabelBottle: 'lesco_crosscheck_plus', ...more,
  });
  const result = generateEstimate(input);
  return { input, result, line: result.lineItems.find((item) => item.service === PRESLAB) };
};

function browserEngine() {
  const file = path.resolve(__dirname, '../../client/src/lib/estimateEngine.js');
  const built = esbuild.buildSync({ entryPoints: [file], bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const SIDE_60 = { linearFt: 60, depthFt: 1, sides: 1 };
const SIDE_180 = { linearFt: '180', depthFt: '1', sides: '1' };
const BOTH_180 = { linearFt: 180, depthFt: 1, sides: 2 };

test.each([
  [SIDE_60, 24, 191, 265],
  [SIDE_180, 72, 276, 437],
  [BOTH_180, 144, 510, 705],
])('%o takes %i gal: $%i with Crosscheck Plus, $%i with Termidor, in the server and the browser', (footers, gallons, crosscheck, termidor) => {
  const { calculateEstimate } = browserEngine();
  for (const [product, price] of [['talstar_p', crosscheck], ['termidor_sc', termidor]]) {
    const { line } = priced(footers, product);
    expect(line).toMatchObject({ price, quoteRequired: false, footers: { gallons } });
    const browser = calculateEstimate({ svcPreslab: true, preslabFooters: footerJob(footers), preslabProductKey: product, preslabLabelConfirmed: true });
    expect(browser.oneTime.items.find((item) => item.service === PRESLAB)).toMatchObject({ price, detail: expect.stringContaining('ft of footer') });
  }
});

test('the house slab size on file never prices or labels a footer job', () => {
  const { line, result } = priced(BOTH_180, 'termidor_sc', { preslabSqft: 2400 });
  expect(line).toMatchObject({ price: 705, slabSqFt: null });
  const row = [...mapV1ToLegacyShape(result).oneTime.items, ...mapV1ToLegacyShape(result).oneTime.specItems].find((item) => item.service === PRESLAB);
  expect(row.detail).toMatch(/^180 ft of footer, 1 ft deep, both sides \| Termidor/);
  expect(row.detail).not.toMatch(/\bsf\b/);
});

test.each([
  [{}], [{ linearFt: 180, depthFt: '', sides: 1 }], [{ linearFt: 0, depthFt: 1, sides: 1 }], [{ linearFt: 180, depthFt: 1, sides: 3 }], [{ linearFt: -5, depthFt: -1, sides: 1 }],
])('footers with a missing or wrong size (%o) are not priced', (footers) => {
  expect(priced(footers, 'termidor_sc', { preslabSqft: 2400 }).line).toMatchObject({ price: null, quoteRequired: true, requiresManualReview: true });
});

test('a big footer job never carries the large-slab warning', () => {
  expect(priced({ linearFt: 1000, depthFt: 1, sides: 2 }, 'termidor_sc').line.warnings.join()).not.toMatch(/Large slab/);
  expect(priced(undefined, 'termidor_sc', { preslabSqft: 8000 }).line.warnings.join()).toMatch(/Large slab/);
});

test('a slab still prices by its square feet', () => {
  expect(priced(undefined, 'termidor_sc', { preslabSqft: 2500 }).line).toMatchObject({ slabSqFt: 2500 });
});

test('the certificate and the card get the product sold, and no slab square feet', async () => {
  const { input, result } = priced(SIDE_180, 'termidor_sc');
  const estimate = { estimate_data: { engineInputs: input, result: mapV1ToLegacyShape(result) } };
  const visit = { id: 'v1', customer_id: 'c1', source_estimate_id: 'e1' };
  const query = (row) => ({ where: () => query(row), whereNull: () => query(row), first: async () => row });
  const job = await resolvePretreatEstimateJob((table) => query(table === 'estimates' ? estimate : visit), visit);
  expect(job).toMatchObject({ squareFootage: null, productName: 'Termidor SC' });
});

test('the estimate email names the footers', () => {
  const { result } = priced(SIDE_180, 'termidor_sc');
  const summary = buildEstimateScopeSummary({ estimate_data: { result: mapV1ToLegacyShape(result) } });
  expect(JSON.stringify(summary)).toContain('180 ft of footer, 1 ft deep, one side');
});
