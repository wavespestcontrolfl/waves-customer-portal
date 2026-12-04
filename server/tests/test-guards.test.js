const fs = require('fs');
const path = require('path');
const {
  BASELINE_PATH,
  LOCKED_GOLDEN_PATH,
  checkMutedTestsInSource,
  checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource,
  checkBaselineGrowth,
  loadLockedGoldenFiles,
} = require('../../scripts/lib/test-guards');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SAMPLE_SERVER_TEST = path.join(REPO_ROOT, 'server/tests/sample-guard-target.test.js');

describe('test-guards AST rules (owner 2026-12-04)', () => {
  describe('Rule 14: no-muted-tests (zero bypass)', () => {
    test.each([
      ['test.skip()', "test.skip('a', () => {});"],
      ['it.skip()', "it.skip('a', () => {});"],
      ['describe.skip()', "describe.skip('a', () => {});"],
      ['suite.skip()', "suite.skip('a', () => {});"],
      ['test.only()', "test.only('a', () => {});"],
      ['it.only()', "it.only('a', () => {});"],
      ['describe.only()', "describe.only('a', () => {});"],
      ['test.todo()', "test.todo('later');"],
      ['it.todo()', "it.todo('later');"],
      ['xit()', "xit('a', () => {});"],
      ['xtest()', "xtest('a', () => {});"],
      ['xdescribe()', "xdescribe('a', () => {});"],
      ['fdescribe()', "fdescribe('a', () => {});"],
      ['ftest()', "ftest('a', () => {});"],
      ['unshadowed fit()', "fit('focused', () => {});"],
      ['test.skip.each()', "test.skip.each([1])('a %i', () => {});"],
      ['test.each().skip()', "test.each([1]).skip('a %i', () => {});"],
      ['test.concurrent.only()', "test.concurrent.only('a', () => {});"],
      ['computed string test["skip"]', "test['skip']('a', () => {});"],
      ['computed template describe[`only`]', 'describe[`only`]("a", () => {});'],
      ['optional chain test?.skip()', "test?.skip('a', () => {});"],
      ['dynamic computed test[k]', "const k = 'sk' + 'ip'; test[k]('a', () => {});"],
      ['destructuring test', "const { skip } = test; skip('a', () => {});"],
      ['destructuring describe.concurrent', 'const { only } = describe.concurrent; only("a", () => {});'],
      ['aliased test root', "const t = test; t.skip('a', () => {});"],
      ['chained alias test root', "const t1 = test; const t2 = t1; t2.only('a', () => {});"],
      ['globalThis.test.skip', "globalThis.test.skip('a', () => {});"],
      ['global.xit', "global.xit('a', () => {});"],
      ['destructure from globalThis', "const { test: g } = globalThis; g('a', () => {});"],
      ['Reflect.get on test', "Reflect.get(test, 'skip')('a', () => {});"],
      ['constant ternary true ? test.skip : test', "(true ? test.skip : test)('a', () => {});"],
      ['constant ternary false ? test : test.skip', "(false ? test : test.skip)('a', () => {});"],
      ['constant ternary !0 ? describe.skip : describe', "(!0 ? describe.skip : describe)('a', () => {});"],
      ['constant ternary Boolean(1)', "(Boolean(1) ? it.skip : it)('a', () => {});"],
      ['dynamic ternary with .only (never allowed)', "(SKIP ? test.only : test)('a', () => {});"],
      ['dynamic ternary with .todo (never allowed)', "(SKIP ? test.todo : test)('a');"],
      ['dynamic ternary skipping in both branches', "(SKIP ? describe.skip : describe.skip)('a', () => {});"],
      ['const binding true in ternary', "const ALWAYS = true; (ALWAYS ? describe.skip : describe)('a', () => {});"],
      ['top-level fit() not shadowed by inner helper param', "function helper(fit) { return fit(1); } fit('focused', () => {});"],
      ['renamed vitest test import + .only()', "import { test as myTest } from 'vitest'; myTest.only('a', () => {});"],
      ['namespace vitest import + .skip()', "import * as vt from 'vitest'; vt.describe.skip('a', () => {});"],
      ['require(@jest/globals) alias + .skip()', "const { it: myIt } = require('@jest/globals'); myIt.skip('a', () => {});"],
      ['vitest skipIf(true)', "test.skipIf(true)('a', () => {});"],
      ['vitest runIf(false)', "describe.runIf(false)('a', () => {});"],
      ['vitest skipIf(const true)', "const OFF = true; it.skipIf(OFF)('a', () => {});"],
      ['explicit @jest/globals fit import', "import { fit } from '@jest/globals'; fit('focused', () => {});"],
      ['aliased @jest/globals xit import', "import { xit as skipCase } from '@jest/globals'; skipCase('muted', () => {});"],
      ['conditional DB-skip alias + .only()', "const describeDb = process.env.DATABASE_URL ? describe : describe.skip; describeDb.only('focused', () => {});"],
      ['conditional DB-skip alias + .skip()', "const maybeTest = SKIP ? test.skip : test; maybeTest.skip('muted', () => {});"],
      ['skipIf() alias + .only()', "const d = describe.skipIf(!process.env.DATABASE_URL); d.only('focused', () => {});"],
      ['Vitest test.extend() alias + .skip()', "const custom = test.extend({ value: 1 }); custom.skip('muted', () => {});"],
      ['Vitest test.fails.skip()', "test.fails.skip('muted', () => {});"],
      ['second lexical scope const SKIP=true after first SKIP=false', "describe('a', () => { const SKIP = false; test.skipIf(SKIP)('ok', () => {}); }); describe('b', () => { const SKIP = true; test.skipIf(SKIP)('bad', () => {}); });"],
      ['unparseable syntax fails closed', "test.skip('broken' => {{{{"],
    ])('flags %s', (_label, src) => {
      const hits = checkMutedTestsInSource(SAMPLE_SERVER_TEST, src);
      expect(hits.length).toBeGreaterThan(0);
    });

    test('allows dynamic conditional DB/env skips, local fit helpers, and ordinary tests', () => {
      const safe = `
        const SKIP = !process.env.DATABASE_URL;
        const describeDb = SKIP ? describe.skip : describe;
        (process.env.DATABASE_URL ? describe : describe.skip)('pg suite', () => {
          const maybeTest = hasDb() ? test : test.skip;
          maybeTest('runs with db', () => expect(1).toBe(1));
        });
        function fit(minutes) { return minutes <= 60; }
        function helper(test) { const t = test; return t.skip; }
        test('local fit helper and shadowed test param/const/alias stay allowed', () => {
          const obj = { skip: true, only: false, xit: 1 };
          const items = [{ skip: true }];
          const test = { skip: true };
          const aliasLocal = test;
          expect(items.filter((t) => t.skip)).toHaveLength(1);
          expect(items.filter((test) => test.skip)).toHaveLength(1);
          expect(test.skip).toBe(true);
          expect(aliasLocal.skip).toBe(true);
          expect(helper({ skip: true })).toBe(true);
          expect(fit(30)).toBe(true);
          expect(obj.skip).toBe(true);
        });
        test.skipIf(!process.env.DATABASE_URL)('dynamic skipIf allowed', () => expect(1).toBe(1));
        describe.runIf(Boolean(process.env.DATABASE_URL))('dynamic runIf allowed', () => {});
        test.skipIf(false)('always-running skipIf(false) allowed', () => expect(1).toBe(1));
        describe.runIf(true)('always-running runIf(true) allowed', () => {});
        (\`\${process.env.DATABASE_URL}\` ? describe : describe.skip)('env template literal allowed', () => {});
        test.each([1, 2])('row %i', (n) => expect(n).toBeGreaterThan(0));
      `;
      expect(checkMutedTestsInSource(SAMPLE_SERVER_TEST, safe)).toEqual([]);
      expect(checkMutedTestsInSource(path.join(REPO_ROOT, `${'client/src'}/demo.spec.mts`), "import { test } from 'vitest'; const n: number = 1; test('ts', () => expect(n).toBe(1));")).toEqual([]);
    });
  });

  describe('Rule 15: no-feature-gates-mock', () => {
    test.each([
      ['jest.mock relative', "jest.mock('../config/feature-gates', () => ({ isEnabled: () => true }));"],
      ['jest.doMock with .js', "jest.doMock('../config/feature-gates.js', () => ({}));"],
      ['jest.setMock', "jest.setMock('../config/feature-gates', { isEnabled: () => true });"],
      ['jest.unstable_mockModule', "jest.unstable_mockModule('../config/feature-gates', () => ({}));"],
      ['vi.mock', "vi.mock('../config/feature-gates', () => ({}));"],
      ['renamed vitest vi import', "import { vi as v } from 'vitest'; v.mock('../config/feature-gates', () => ({}));"],
      ['namespace vitest vi.mock', "import * as vt from 'vitest'; vt.vi.mock('../config/feature-gates', () => ({}));"],
      ['computed jest["mock"]', "jest['mock']('../config/feature-gates', () => ({}));"],
      ['dynamic specifier mentioning feature-gates', "const p = '../config/feature-gates'; jest.mock(p, () => ({}));"],
      ['spread args mentioning feature-gates', "const a = ['../config/feature-gates', () => ({})]; jest.mock(...a);"],
      ['dynamic jest[m] mentioning feature-gates', "const m = 'mock'; jest[m]('../config/feature-gates', () => ({}));"],
    ])('flags %s', (_label, src) => {
      const hits = checkFeatureGatesMockInSource(SAMPLE_SERVER_TEST, src);
      expect(hits.length).toBeGreaterThan(0);
    });

    test('allows env-var toggles, spyOn, and mocking other modules alongside real feature-gates', () => {
      const safe = `
        const fg = require('../config/feature-gates');
        jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
        beforeEach(() => { process.env.GATE_EXAMPLE = 'true'; });
        afterEach(() => { delete process.env.GATE_EXAMPLE; });
        test('reads env live', () => {
          jest.spyOn(fg, 'isEnabled').mockReturnValue(true);
          expect(fg.isEnabled('example')).toBe(true);
        });
      `;
      expect(checkFeatureGatesMockInSource(SAMPLE_SERVER_TEST, safe)).toEqual([]);
    });
  });

  describe('Rule 16: no-source-char-slice-guard', () => {
    test.each([
      ['var + indexOf', "const src = fs.readFileSync(require.resolve('../routes/booking'), 'utf8'); expect(src.indexOf('foo')).toBeGreaterThan(-1);"],
      ['var + slice', "const body = readFileSync(path.join(__dirname, '../services/x.js'), 'utf8'); expect(body.slice(0, 400)).toContain('ok');"],
      ['direct chain substring', "const part = fs.readFileSync(require.resolve('../routes/x'), 'utf8').substring(0, 200);"],
      ['computed lastIndexOf', "const txt = fs.readFileSync(p, 'utf8'); txt['lastIndexOf']('bar');"],
    ])('flags %s', (_label, src) => {
      const hits = checkSourceCharSliceInSource(SAMPLE_SERVER_TEST, src);
      expect(hits.length).toBeGreaterThan(0);
    });

    test('allows reading JSON fixtures/docs and slicing normal data arrays', () => {
      const safe = `
        const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sample.json'), 'utf8'));
        const doc = fs.readFileSync(path.join(__dirname, '../../docs/guide.md'), 'utf8');
        test('works with fixtures and arrays', () => {
          expect(data.items.slice(0, 2)).toHaveLength(2);
          expect(doc.slice(0, 10)).toBeTruthy();
        });
        test('readFileSync in one scope does not taint unrelated same-named array in another scope', () => {
          const body = fs.readFileSync(require.resolve('../routes/booking'), 'utf8');
          expect(body.length).toBeGreaterThan(0);
        });
        test('same variable name as array slices safely', () => {
          const body = [1, 2, 3];
          expect(body.slice(0, 2)).toEqual([1, 2]);
        });
      `;
      expect(checkSourceCharSliceInSource(SAMPLE_SERVER_TEST, safe)).toEqual([]);
    });
  });

  describe('baseline growth & golden lock manifest integrity', () => {
    test('checkBaselineGrowth allows shrinking/removal and rejects additions or increases', () => {
      const base = {
        featureGatesMocks: { 'server/tests/a.test.js': 2, 'server/tests/b.test.js': 1 },
        sourceCharSlice: { 'server/tests/c.test.js': 4 },
      };
      expect(checkBaselineGrowth(base, {
        featureGatesMocks: { 'server/tests/a.test.js': 1 },
        sourceCharSlice: { 'server/tests/c.test.js': 4 },
      })).toEqual([]);

      const grew = checkBaselineGrowth(base, {
        featureGatesMocks: { 'server/tests/a.test.js': 3, 'server/tests/new.test.js': 1 },
        sourceCharSlice: { 'server/tests/c.test.js': -1 },
      });
      expect(grew).toHaveLength(3);
    });

    test('locked-golden-files.json exists, locks itself, and every entry exists on disk', () => {
      const files = loadLockedGoldenFiles(LOCKED_GOLDEN_PATH);
      expect(files).toContain('scripts/locked-golden-files.json');
      expect(files).toContain('server/tests/pricing-engine.baseline.json');
      expect(files).toContain('server/tests/fixtures/lawn-pricing-golden-master.json');
      for (const relPath of files) {
        expect(fs.existsSync(path.join(REPO_ROOT, relPath))).toBe(true);
      }
      expect(fs.existsSync(BASELINE_PATH)).toBe(true);
    });
  });
});
