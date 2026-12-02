const fs = require('fs');
const path = require('path');
const {
  BASELINE_PATH,
  scanSource,
  scanRepo,
  compareAgainstBaseline,
} = require('../../scripts/lib/compat-shim-scan');

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('internal-compat-shim-ratchet', () => {
  test('detects all three compat-shim patterns and ignores safe external/non-destructured code', () => {
    const sample = [
      "const svc = require('./billing-svc');",
      "const ext = require('lodash');",
      "const okRel = typeof svc.charge === 'function' ? svc.charge() : null;",
      "const okExt = typeof ext.clone === 'function' ? ext.clone() : null;",
      "function legacy(optsOrFlag, { mode = 'a' } = {}) {",
      "  if (typeof optsOrFlag === 'boolean') return optsOrFlag;",
      '  return mode;',
      '}',
      'function plain(flag, other) {',
      "  return typeof flag === 'boolean' ? flag : Boolean(other);",
      '}',
      "module.exports = { ...require('./old-helper') };",
    ].join('\n');

    const hits = scanSource(sample);
    expect(hits.map((h) => h.kind)).toEqual([
      'rel-fn-guard',
      'bool-obj-shim',
      'barrel-reexport',
    ]);
  });

  test('allows established UI/brand component barrel exports while catching legacy barrel shims elsewhere', () => {
    const esm = [
      "import * as helper from '../lib/helper';",
      "const fn = typeof helper.run === 'function' ? helper.run : () => {};",
      "export { foo, bar } from './legacy-foo';",
    ].join('\n');
    expect(scanSource(esm).map((h) => h.kind)).toEqual(['rel-fn-guard', 'barrel-reexport']);
    expect(scanSource("export { NewBtn } from './NewBtn';", 'client/src/components/ui/index.js')).toEqual([]);
  });

  test('no file in server/ or client/src/ exceeds scripts/compat-shim-baseline.json', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    const byFile = scanRepo(REPO_ROOT);
    const regressions = compareAgainstBaseline(byFile, baseline);
    if (regressions.length > 0) {
      const msg = regressions
        .map((r) => `${r.file}: ${r.count} > ${r.cap} (${r.hits.map((h) => `L${h.line}:${h.kind}`).join(', ')})`)
        .join('\n');
      throw new Error(`Internal compat shim(s) added — update callers/mocks instead of adding a shim:\n${msg}`);
    }
    expect(regressions).toEqual([]);
  });
});
