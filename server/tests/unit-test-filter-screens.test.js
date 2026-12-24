/**
 * A PR that changes only screen code (client/src) runs just the server suites that can read it. Apart from
 * unit-test-filter.test.js, because ci-scope-check.js takes a file that names both a database variable and screen code
 * for a database suite that reads screens.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const filter = require('./helpers/unit-test-filter');

let dir;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-filter-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const reads = (source) => {
  const file = path.join(dir, 'b.test.js');
  fs.writeFileSync(file, source);
  return filter.canReadScreens(file);
};

test.each([
  ['a path into client/src', "fs.readFileSync('../../client/src/App.jsx')"],
  ['a joined path', "path.join(__dirname, '..', '..', 'client', 'src')"],
  ['a repo script', "require('../../scripts/generate-gate-index')"],
  ['the tracked files', "execFileSync('git', ['ls-files'])"],
  ['the repo root', 'walk(REPO_ROOT)'],
])('a suite that names %s runs', (_name, source) => expect(reads(source)).toBe(true));

test('a suite that only talks to an API client does not', () => {
  expect(reads("const client = new Client(); test('the client retries', () => {});")).toBe(false);
});

test('an unreadable file runs', () => expect(filter.canReadScreens(path.join(dir, 'missing.test.js'))).toBe(true));

test('the known suites that read screens without naming a screen file run', () => {
  for (const name of ['gate-index-lifecycle-tags', 'public-contract-names-exist']) {
    expect(filter.canReadScreens(path.join(__dirname, `${name}.test.js`))).toBe(true);
  }
});

test('no server code outside tests reads client/src: such a read would hide from this rule', () => {
  const found = [];
  const visit = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && !['node_modules', 'tests', 'coverage'].includes(entry.name)) visit(full);
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const code = fs.readFileSync(full, 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
      if (/['"]client['"]\s*,\s*['"]src['"]|(?:join|resolve|read\w*|require)\([^)\n]*client\/src/.test(code)) found.push(path.relative(__dirname, full));
    }
  };
  visit(path.join(__dirname, '..'));
  expect(found).toEqual([]);
});
