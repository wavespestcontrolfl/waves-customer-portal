/** The `server-unit` shards may leave out a suite only when every one of its tests would skip without a database. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const filter = require('./helpers/unit-test-filter');

const GATE = "const SKIP = !process.env.DATABASE_URL;\nconst pg = SKIP ? describe.skip : describe;\n";
const NO_DB = { NODE_ENV: 'test' };
let dir;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-filter-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const leftOut = (source, env = NO_DB) => {
  const file = path.join(dir, 'a.test.js');
  fs.writeFileSync(file, source);
  return filter.skipsWithoutDatabase(file, env);
};

test.each([
  ['a named gate', `${GATE}jest.mock('../models/db');\nbeforeAll(() => {});\npg('a', () => { test('b', () => {}); });`],
  ['a gate in place', "(process.env.DATABASE_URL ? describe : describe.skip)('a', () => { test('b', () => {}); });"],
  ['a gate over a table', `${GATE}pg.each([1, 2])('a %s', () => { test('b', () => {}); });`],
  ['its own variable', "const url = process.env.IB_TEST_DATABASE_URL;\n(url ? describe : describe.skip)('a', () => {});"],
])('a suite behind %s is left out without a database, and runs with one', (_name, source) => {
  expect(leftOut(source)).toBe(true);
  expect(leftOut(source, { DATABASE_URL: 'postgresql://x/waves_test', IB_TEST_DATABASE_URL: 'postgresql://x/y' })).toBe(false);
});

test.each([
  ['one test has no gate', `${GATE}pg('a', () => {});\ntest('b', () => {});`],
  ['a describe has no gate', `${GATE}pg('a', () => {});\ndescribe('b', () => { test('c', () => {}); });`],
  ['tests are declared in a loop', `${GATE}pg('a', () => {});\nfor (const n of [1]) test(String(n), () => {});`],
  ['tests are declared by a helper', `${GATE}pg('a', () => {});\nconst suite = (n) => test(n, () => {});\nsuite('b');`],
  ['tests are declared in a branch', `${GATE}pg('a', () => {});\nif (SKIP) test('b', () => {});`],
  ['the gate is not about a database', "const pg = process.env.CI ? describe : describe.skip;\npg('a', () => {}); // DATABASE_URL"],
  ['the condition cannot be worked out', "const { on } = require('./x');\nconst pg = on(process.env.DATABASE_URL) ? describe : describe.skip;\npg('a', () => {});"],
  ['it cannot be parsed', `${GATE}pg('a', () => {`],
])('a suite runs as before when %s', (_name, source) => expect(leftOut(source)).toBe(false));

test('the filter keeps every other file, in order', async () => {
  const [plain, gated] = ['plain.test.js', 'gated.test.js'].map((name) => path.join(dir, name));
  fs.writeFileSync(plain, "test('a', () => {});");
  fs.writeFileSync(gated, `${GATE}pg('a', () => {});`);
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  // Not this run's settings: UNIT_TESTS shortens the list on a PR that changes only screens.
  const env = jest.replaceProperty(process, 'env', NO_DB);
  await expect(filter([plain, gated, __filename])).resolves.toEqual({ filtered: [plain, __filename] });
  env.restore();
  log.mockRestore();
});
