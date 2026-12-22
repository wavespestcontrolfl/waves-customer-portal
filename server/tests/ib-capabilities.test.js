const fs = require('fs');
const os = require('os');
const path = require('path');
const { BASE, ROWS_DIR, loadCapabilities } = require('../../scripts/lib/ib-capabilities');
const { checkCoverage, frontendSourceCensus, withRowHint } = require('../../scripts/check-ib-coverage');

let root;
const write = (file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-rows-'));
  fs.mkdirSync(path.join(root, ROWS_DIR), { recursive: true });
  write(BASE, { version: 1, actions: [{ id: 'base' }], backend: {} });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('rows from the folder follow the base rows in file-name order', () => {
  write(`${ROWS_DIR}/2026-12-25-b.json`, [{ id: 'b' }]);
  write(`${ROWS_DIR}/2026-12-24-a.json`, [{ id: 'a2' }, { id: 'a1' }]);
  expect(loadCapabilities(root)).toEqual({ version: 1, backend: {}, actions: ['base', 'a2', 'a1', 'b'].map(id => ({ id })) });
});

test('an id used twice is refused and both files are named', () => {
  write(`${ROWS_DIR}/one.json`, [{ id: 'base' }]);
  expect(() => loadCapabilities(root)).toThrow(`base is in both ${BASE} and ${ROWS_DIR}/one.json`);
  write(`${ROWS_DIR}/one.json`, [{ id: 'new' }]);
  write(`${ROWS_DIR}/two.json`, [{ id: 'new' }]);
  expect(() => loadCapabilities(root)).toThrow(`new is in both ${ROWS_DIR}/one.json and ${ROWS_DIR}/two.json`);
});

test('a file that is not an array of rows is refused by name', () => {
  write(`${ROWS_DIR}/one.json`, { actions: [] });
  expect(() => loadCapabilities(root)).toThrow(`${ROWS_DIR}/one.json: must be a JSON array`);
});

test('a row in a folder file covers a new request site; without it the error says where the row goes', () => {
  const [site] = frontendSourceCensus("function load() { return adminFetch('/admin/new-thing'); }", 'client/src/pages/admin/NewThing.jsx');
  expect(withRowHint(checkCoverage([site], loadCapabilities(root), {}))).toEqual([
    expect.stringContaining('New unmapped UI action'), expect.stringContaining(`${ROWS_DIR}/YYYY-MM-DD-short-title.json`)]);
  expect(withRowHint([])).toEqual([]);
  write(`${ROWS_DIR}/one.json`, [{ ...site, status: 'reviewed_unmapped', reviewedFingerprint: site.fingerprint,
    exception: { review: 'Fixture review', reason: 'No tool yet' } }]);
  expect(checkCoverage([site], loadCapabilities(root), {})).toEqual([]);
});
