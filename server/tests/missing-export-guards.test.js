const fs = require('fs');
const os = require('os');
const path = require('path');
const { findMissingExports, reportMissingExports } = require('../../scripts/lib/missing-export-guards');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-export-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); jest.restoreAllMocks(); });

const write = (name, src) => { const file = path.join(root, name); fs.writeFileSync(file, src); return file; };
// The names `use` takes that `lib` does not export.
function missing(lib, use, more = {}) {
  write('lib.js', lib);
  Object.entries(more).forEach(([name, src]) => write(name, src));
  return findMissingExports([write('use.js', use)], root).map(({ key }) => key.replace('lib.js#', ''));
}

const LIB = 'function a() {}\nmodule.exports = { a };';

test.each([
  ['a destructured name', "const { a, b } = require('./lib');"],
  ['a renamed name', "const { a: x, b: y } = require('./lib');"],
  ['a name on the module', "const M = require('./lib'); M.a(); M.b();"],
  ['a name on the require itself', "require('./lib').b();"],
  ['a name taken from the module later', "const M = require('./lib'); function f() { const { b } = M; return b; }"],
  ['an assignment to names', "let b; ({ b } = require('./lib'));"],
  ['a require inside a function', "function f() { const M = require('./lib'); return M?.b; }"],
  ['a literal name in brackets', "const M = require('./lib'); M['b']();"],
])('finds %s', (_what, use) => {
  expect(missing(LIB, use)).toEqual(['b']);
});

test('a name that only _test exports is missing on the module (the shape of #12119 B1)', () => {
  expect(missing('const P = {}; module.exports = P; P._test = { b() {} };', "const P = require('./lib'); P.b(); P._test.b();")).toEqual(['b']);
});

test.each([
  ['a local of the same name', "const M = require('./lib'); function f(M) { return M.b; }"],
  ['a caught error of the same name', "const M = require('./lib'); try { M.a(); } catch (M) { M.b(); }"],
  ['a name the file adds', "const M = require('./lib'); M.b = 1;"],
  ['a built-in name', "const M = require('./lib'); M.hasOwnProperty('a'); (M.default || M).a();"],
  ['a package', "const { b } = require('lib');"],
  ['a name held in a variable', "const M = require('./lib'); const k = 'b'; M[k];"],
])('leaves alone %s', (_what, use) => {
  expect(missing(LIB, use)).toEqual([]);
});

test.each([
  ['exports.x', 'exports.a = 1; exports.b = 2;'],
  ['module.exports.x', 'module.exports = function lib() {}; module.exports.b = 2;'],
  ['a named object', 'const api = { b: 2 }; module.exports = api;'],
  ['a name added to it later', 'const api = {}; module.exports = api; api.b = 2;'],
  ['a frozen object', 'module.exports = Object.freeze({ b: 2 });'],
  ['Object.assign', 'module.exports = {}; Object.assign(module.exports, { b: 2 });'],
  ['defineProperty', "module.exports = {}; Object.defineProperty(module.exports, 'b', { get() {} });"],
  ['another module spread in', "module.exports = { ...require('./more') };"],
  ['another module passed on', "module.exports = require('./more');"],
  ['a class', 'class L { static b() {} } module.exports = L;'],
  ['an instance', 'class L { constructor() { this.c = 1; } b() {} } module.exports = new L();'],
  ['a router', "const router = require('express').Router(); module.exports = router; module.exports.b = 1;"],
])('reads exports written as %s', (_what, lib) => {
  const more = { 'more.js': 'module.exports = { b: 2 };' };
  expect(missing(lib, "const { b } = require('./lib');", more)).toEqual([]);
  expect(missing(lib, "const { nope } = require('./lib');", more)).toEqual(['nope']);
});

test('exports the source does not spell out are not judged', () => {
  for (const lib of ['module.exports = make();', 'module.exports = { ...make() };', 'module.exports = { [key]: 1 };', 'fill(module.exports);', "class L extends Base {} module.exports = new L();"]) {
    expect(missing(lib, "const { b } = require('./lib');")).toEqual([]);
  }
});

test('the baseline allows only what it lists, and an entry that is fixed must go', () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  write('lib.js', LIB);
  const once = write('use.js', "const { b } = require('./lib');");
  const report = (files) => reportMissingExports([once], { root, baseline: { files } });
  expect(report({})).toBe(1);
  expect(error.mock.calls.join('\n')).toContain('use.js:1  [no-missing-export]\n    lib.js#b');
  expect(report({ 'use.js': { 'lib.js#b': 1 } })).toBe(0);
  expect(report({ 'use.js': { 'lib.js#b': 1, 'lib.js#c': 1 } })).toBe(1);
});
